import { describe, expect, it } from "vitest";
import { assetById, type PlanIR, type SceneSpec } from "@house/contracts";
import { buildHouse, wholeApartmentShell } from "@house/reconstruct";
import { doorClearances, footprint, insidePolygon, overlaps, validateObject } from "@house/scene-engine";
import { fixtureObjects } from "./build";
import { catalogFor, designRooms, finishAppearance, floorFinishFor, furnish, NUDGE_M, roomFinishes, slidingDoors } from "./place";
import type { Realism } from "./realism";

// Living (r1) | bedroom (r2) on top, kitchen (r3) open under the living room; 1 px = 1 cm.
const PLAN: PlanIR = {
  units: "plan_px",
  rooms: [
    { id: "r1", type: "living", label: "Living", polygon: [[0, 0], [400, 0], [400, 500], [0, 500]] },
    { id: "r2", type: "bedroom", label: "Bedroom", polygon: [[400, 0], [750, 0], [750, 500], [400, 500]] },
    { id: "r3", type: "kitchen", label: "Kitchen", polygon: [[0, 500], [400, 500], [400, 700], [0, 700]] },
  ],
  openings: [
    { kind: "door", roomIds: ["r1", "r2"], at: [400, 420], width_px: 80 },
    { kind: "door", roomIds: ["r1"], at: [200, 0], width_px: 90 },
    { kind: "window", roomIds: ["r2"], at: [750, 250], width_px: 120 },
  ],
  edges: [{ roomIds: ["r1", "r3"], kind: "open" }],
  fixtures: [{ kind: "counter", roomId: "r3", at: [200, 670], size_px: [300, 60] }],
  confidence: 0.9,
  notes: [],
};

function setup() {
  const built = buildHouse(PLAN, { sqft: (455000 * 1e-4) / 0.09290304, idSeed: "t" });
  if (!built.ok) throw new Error(built.reason);
  const { shell } = wholeApartmentShell(built, { id: "00000000-0000-4000-8000-0000000000aa" });
  const objects = built.layout.rooms.flatMap((r) => fixtureObjects(built.layout.fixtures, "t", r.roomId, [r.placement.position[0], r.placement.position[2]]));
  const scene: SceneSpec = { schemaVersion: 1, id: "00000000-0000-4000-8000-0000000000ab", roomId: shell.id, shellId: shell.id, revision: 0, objects, lightingPreset: "daylight", updatedAt: new Date(0).toISOString() };
  return { built, shell, scene, rooms: designRooms(built.layout, built.shells) };
}

const item = (category: string, x: number, z: number, facing: "N" | "E" | "S" | "W", extra: Partial<Realism["rooms"][number]["furniture"][number]> = {}) => ({
  category,
  x,
  z,
  facing,
  source: "default" as const,
  ...extra,
});

const PLAN_REPLY: Realism = {
  rooms: [
    {
      room: "r1",
      finishes: { floor: "wood", floorTone: "dark", wallColor: "#d8d2c4", trimColor: "#ffffff" },
      furniture: [
        // the front door is mid-north wall, the bedroom door low on the east wall, the kitchen open to the south
        item("sofa", 0.5, 2.0, "E", { wall: "W", size: [2.2, 0.9, 0.85], source: "render" }),
        item("rug", 1.7, 2.0, "E"),
        item("coffee_table", 1.6, 2.0, "E"),
        item("armchair", 1.8, 3.3, "N"),
        item("tv_stand", 3.6, 2.0, "W", { wall: "E" }),
      ],
    },
    {
      room: "r2",
      finishes: { floor: "carpet", floorTone: "light", wallColor: "#ffffff" },
      furniture: [
        item("bed", 1.75, 1.1, "S", { wall: "N", size: [1.6, 2.1, 1.0] }),
        item("nightstand", 0.6, 0.35, "S", { wall: "N" }),
        item("nightstand", 2.9, 0.35, "S", { wall: "N" }),
        item("dresser", 2.0, 4.6, "N", { wall: "S" }),
      ],
    },
    {
      room: "r3",
      finishes: { floor: "tile", floorTone: "light", wallColor: "#ffffff", cabinet: { style: "shaker", colorHex: "#2b3a4a" }, counter: { material: "quartz", colorHex: "#eeeeee" } },
      furniture: [item("dining_table", 2, 1, "S")],
    },
  ],
  photos: [],
  notes: [],
};

const ctx = (shell: ReturnType<typeof setup>["shell"]) => ({ room: shell, assets: assetById });

describe("catalogFor", () => {
  it("maps categories to the catalog by nearest size, noting stand-ins", () => {
    const bed = catalogFor("bed", [1.9, 2.1, 1]);
    expect(bed.asset?.category).toBe("bed");
    const night = catalogFor("nightstand");
    expect(night.asset?.category).toBe("side-table");
    expect(night.note).toMatch(/side table/i);
    const tv = catalogFor("tv_stand", [1.6, 0.45, 0.6]);
    expect(tv.asset?.category).toBe("sideboard");
    expect(tv.note).toMatch(/sideboard/i);
    // closest size among the coffee tables: the 0.9 m round travertine one
    expect(catalogFor("coffee_table", [0.9, 0.9, 0.4]).asset?.title).toBe("Round travertine coffee table");
    expect(catalogFor("coffee_table", [1.2, 0.6, 0.4]).asset?.title).toBe("Concrete-top coffee table");
    expect(catalogFor("dining_table", [1.4, 1.4, 0.75]).asset?.category).toBe("table");
    const none = catalogFor("television");
    expect(none.asset).toBeNull();
    expect(none.note).toMatch(/no catalog/i);
  });
});

describe("furnish", () => {
  it("places furniture inside its room, clear of doors, without collisions", () => {
    const { shell, scene, rooms } = setup();
    const r = furnish(scene, shell, rooms, PLAN_REPLY, { seed: "t:claude" });
    const added = r.scene.objects.filter((o) => o.source === "agent");
    expect(added.length).toBe(r.placed.length);
    expect(r.placed.length).toBeGreaterThanOrEqual(8);
    const doors = doorClearances(shell);
    for (const p of r.placed) {
      const o = added.find((a) => a.id === p.objectId)!;
      const room = rooms.find((x) => x.key === p.room)!;
      expect(insidePolygon(footprint(o), room.polygonXZ), `${p.category} in ${p.room}`).toBe(true);
      expect(doors.some((d) => overlaps(footprint(o), d)), `${p.category} clear of doors`).toBe(false);
      expect(validateObject(r.scene, o, ctx(shell)).ok, `${p.category} valid in final scene`).toBe(true);
      expect(Math.hypot(p.nudgeM[0], p.nudgeM[1])).toBeLessThanOrEqual(NUDGE_M * Math.SQRT2 + 1e-9);
    }
    // The rug lies under the coffee table: allowed.
    expect(r.placed.map((p) => p.category)).toEqual(expect.arrayContaining(["rug", "coffee_table", "sofa", "bed", "nightstand"]));
    // Non-rug pieces never overlap each other.
    const solid = added.filter((o) => o.category !== "rug");
    for (const a of solid) for (const b of r.scene.objects) if (a.id !== b.id && b.category !== "rug") expect(overlaps(footprint(a), footprint(b)) && Math.min(a.dimensionsM[1], b.dimensionsM[1]) > 0.05 ? `${a.displayName}/${b.displayName}` : "").toBe("");
  });

  it("keeps kitchens and baths free of furniture, and notes stand-ins", () => {
    const { shell, scene, rooms } = setup();
    const r = furnish(scene, shell, rooms, PLAN_REPLY, { seed: "t:claude" });
    expect(r.placed.some((p) => p.room === "r3")).toBe(false);
    expect(r.dropped.find((d) => d.category === "dining_table")?.reason).toMatch(/kitchen/i);
    expect(r.notes.join(" ")).toMatch(/side table/i);
  });

  it("nudges a piece off a doorway, and drops one it can't fit with a note", () => {
    const { shell, scene, rooms } = setup();
    const reply: Realism = {
      rooms: [
        {
          room: "r1",
          finishes: { floor: "wood", floorTone: "light", wallColor: "#ffffff" },
          // in front of the bedroom door (east wall, near the bottom), and far outside the room
          furniture: [item("armchair", 3.5, 4.2, "W"), item("sofa", 12, 12, "S")],
        },
      ],
      photos: [],
      notes: [],
    };
    const r = furnish(scene, shell, rooms, reply, { seed: "t:codex" });
    const chair = r.placed.find((p) => p.category === "armchair");
    if (chair) expect(Math.hypot(...chair.nudgeM)).toBeGreaterThan(0);
    else expect(r.dropped.some((d) => d.category === "armchair")).toBe(true);
    const sofa = r.dropped.find((d) => d.category === "sofa");
    expect(sofa?.reason).toMatch(/0\.5 m/);
  });

  it("is deterministic and never touches the existing objects", () => {
    const { shell, scene, rooms } = setup();
    const a = furnish(scene, shell, rooms, PLAN_REPLY, { seed: "t:claude" });
    const b = furnish(scene, shell, rooms, PLAN_REPLY, { seed: "t:claude" });
    expect(a.scene.objects).toEqual(b.scene.objects);
    const before = scene.objects.map((o) => o.id);
    expect(a.scene.objects.slice(0, before.length).map((o) => o.id)).toEqual(before);
  });
});

describe("finishes", () => {
  it("maps the main room's floor and walls onto the editor's finish settings", () => {
    const { rooms } = setup();
    const f = finishAppearance(rooms, PLAN_REPLY);
    expect(f.appearance).toEqual({ wallColor: "#d8d2c4", trimColor: "#ffffff", floorMaterial: "walnut" });
    // the carpeted bedroom and the tiled kitchen can't be shown per room (one finish per scene)
    expect(f.notes.join(" ")).toMatch(/carpet/);
  });

  it("maps floor kinds exactly: woods by tone, carpet to carpet, tile to tile (mosaic in baths), concrete to concrete", () => {
    const f = (floor: Realism["rooms"][number]["finishes"]["floor"], floorTone: "light" | "medium" | "dark", type: Parameters<typeof floorFinishFor>[1] = "living") =>
      floorFinishFor({ floor, floorTone, wallColor: "#ffffff" }, type);
    expect(f("wood", "light")).toBe("oak");
    expect(f("vinyl_plank", "medium")).toBe("honey");
    expect(f("laminate", "dark")).toBe("walnut");
    expect(f("other", "medium")).toBe("honey");
    expect(f("carpet", "light")).toBe("carpet-light");
    expect(f("carpet", "medium")).toBe("carpet-light");
    expect(f("carpet", "dark")).toBe("carpet-dark");
    expect(f("tile", "light", "kitchen")).toBe("tile-light");
    expect(f("tile", "medium", "kitchen")).toBe("tile-light");
    expect(f("tile", "dark", "kitchen")).toBe("tile-dark");
    expect(f("tile", "light", "bathroom")).toBe("tile-hex");
    expect(f("tile", "dark", "bathroom")).toBe("tile-dark");
    expect(f("concrete", "medium")).toBe("concrete");
  });

  it("shows a carpeted or tiled main room as carpet or tile, not wood", () => {
    const { rooms } = setup();
    const main = (floor: Realism["rooms"][number]["finishes"]["floor"], floorTone: "light" | "medium" | "dark") =>
      finishAppearance(rooms, { ...PLAN_REPLY, rooms: [{ ...PLAN_REPLY.rooms[0], finishes: { floor, floorTone, wallColor: "#ffffff" } }] }).appearance.floorMaterial;
    expect(main("carpet", "medium")).toBe("carpet-light");
    expect(main("tile", "light")).toBe("tile-light");
  });

  it("lists every room's own finishes, ready for a per-room view", () => {
    const { rooms } = setup();
    const per = roomFinishes(rooms, PLAN_REPLY);
    expect(per.map((r) => [r.room, r.floorMaterial])).toEqual([
      ["r1", "walnut"],
      ["r2", "carpet-light"],
      ["r3", "tile-light"],
    ]);
    expect(per[0]).toMatchObject({ name: "Living", type: "living", wallColor: "#d8d2c4", trimColor: "#ffffff" });
  });
});

describe("slidingDoors", () => {
  it("marks glazed (sliding) doors as non-swinging, so they keep a walkway instead of a door-width arc", () => {
    const { shell } = setup();
    const door = shell.openings.find((o) => o.kind === "door")!;
    const glazed = { ...shell, openings: shell.openings.map((o) => (o.id === door.id ? { ...o, widthM: 0.8, glazing: { panels: 2 } } : o)) };
    const out = slidingDoors(glazed as typeof shell);
    expect(out.openings.find((o) => o.id === door.id)?.swing).toBe("none");
    expect(out.openings.filter((o) => o.id !== door.id).every((o) => o.swing === undefined)).toBe(true);
    expect(out.walls).toBe(glazed.walls);
  });
});
