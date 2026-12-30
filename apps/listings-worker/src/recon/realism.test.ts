import { describe, expect, it } from "vitest";
import type { PlanIR } from "@house/contracts";
import { buildHouse, wholeApartmentShell } from "@house/reconstruct";
import { SceneSpecSchema, RoomShellSchema } from "@house/contracts";
import { fixtureObjects } from "./build";
import { designName, designRoom, layoutSvg, listDesignsFirst, parseRealismReply, roomBriefs, type Realism, type StoredRoom } from "./realism";
import { realismPrompt, REALISM_PROMPT_VERSION } from "./realismPrompt";

const REPLY = {
  rooms: [
    {
      room: "r1",
      finishes: { floor: "wood", floorTone: "medium", wallColor: "#E9E4DA", trimColor: "#ffffff" },
      furniture: [
        { category: "Sofa", x: 2, z: 0.5, wall: "N", facing: "S", size: [2.1, 0.9, 0.85], source: "render" },
        { category: "coffee table", x: 2, z: 1.8, facing: "S", source: "photo" },
      ],
    },
    {
      room: "r3",
      finishes: { floor: "tile", floorTone: "light", wallColor: "#ffffff", cabinet: { style: "shaker", colorHex: "#2b3a4a" }, counter: { material: "quartz", colorHex: "#eeeeee" } },
      furniture: [],
    },
  ],
  photos: [{ photo: "photo-2.jpg", room: "r1", shows: "living room with plank floor" }, { photo: "photo-3.jpg", room: null, shows: "pool" }],
  notes: [],
};

describe("parseRealismReply", () => {
  it("accepts a fenced reply and normalises categories and colours", () => {
    const r = parseRealismReply("```json\n" + JSON.stringify(REPLY) + "\n```");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.rooms[0].finishes.wallColor).toBe("#e9e4da");
    expect(r.plan.rooms[0].furniture.map((f) => f.category)).toEqual(["sofa", "coffee_table"]);
    // null photo room reads as "not assigned"
    expect(r.plan.photos[1].room).toBeUndefined();
  });

  it("rejects bad colours, sources, facings and missing finishes", () => {
    const bad = (patch: (r: typeof REPLY) => unknown) => parseRealismReply(JSON.stringify(patch(structuredClone(REPLY)))).ok;
    expect(bad((r) => ((r.rooms[0].finishes.wallColor = "beige"), r))).toBe(false);
    expect(bad((r) => ((r.rooms[0].furniture[0].source = "guess"), r))).toBe(false);
    expect(bad((r) => ((r.rooms[0].furniture[0].facing = "up"), r))).toBe(false);
    expect(bad((r) => ({ ...r, rooms: [{ room: "r1", furniture: [] }] }))).toBe(false);
    expect(parseRealismReply("no json here").ok).toBe(false);
  });
});

// Living (r1) | bedroom (r2) on top, kitchen (r3) under the living room; 1 px = 1 cm.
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

describe("roomBriefs and the prompt", () => {
  const built = buildHouse(PLAN, { sqft: 455000 * 1e-4 / 0.09290304, idSeed: "t" });
  if (!built.ok) throw new Error(built.reason);

  it("describes each room in its own top-left frame: size, doors by wall side, fixtures", () => {
    const briefs = roomBriefs(built.layout, built.shells);
    const living = briefs.find((b) => b.key === "r1")!;
    expect(living.widthM).toBeGreaterThan(3.5);
    expect(living.widthM).toBeLessThan(4.1);
    expect(living.depthM).toBeGreaterThan(4.5);
    const sides = living.openings.map((o) => `${o.kind}:${o.wall}`).sort();
    expect(sides).toEqual(["door:E", "door:N"]);
    const bedroom = briefs.find((b) => b.key === "r2")!;
    expect(bedroom.openings.map((o) => `${o.kind}:${o.wall}`).sort()).toEqual(["door:W", "window:E"]);
    const kitchen = briefs.find((b) => b.key === "r3")!;
    expect(kitchen.fixtures[0].kind).toBe("counter");
    expect(kitchen.fixtures[0].z).toBeGreaterThan(kitchen.depthM / 2);
    expect(kitchen.openTo).toContain("r1");
  });

  it("names every room, the image order and the version", () => {
    const p = realismPrompt({ briefs: roomBriefs(built.layout, built.shells), photos: ["photo-1.jpg", "photo-2.jpg"], beds: 1, style: "2d" });
    for (const k of ["r1", "r2", "r3", "plan.png", "layout.png", "photo-2.jpg"]) expect(p).toContain(k);
    expect(REALISM_PROMPT_VERSION).toMatch(/^r\d+$/);
  });
});

describe("designRoom", () => {
  const built = buildHouse(PLAN, { sqft: 455000 * 1e-4 / 0.09290304, idSeed: "t" });
  if (!built.ok) throw new Error(built.reason);
  const wholeId = "00000000-0000-4000-8000-0000000000aa";
  const { shell } = wholeApartmentShell(built, { id: wholeId });
  const objects = built.layout.rooms.flatMap((r) => fixtureObjects(built.layout.fixtures, "t", r.roomId, [r.placement.position[0], r.placement.position[2]]));
  const whole: StoredRoom = {
    id: wholeId,
    user_id: "00000000-0000-4000-8000-0000000000u1",
    house_id: "00000000-0000-4000-8000-0000000000h1",
    name: "Test · A · Whole apartment",
    placement: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
    shell,
    scene: { schemaVersion: 1, id: "00000000-0000-4000-8000-0000000000ab", roomId: wholeId, shellId: wholeId, revision: 0, objects, lightingPreset: "daylight", updatedAt: new Date(0).toISOString() },
    revision: 0,
    render_report: { source: "floor_plan", planId: "t", model: "claude", warnings: [] },
  };
  const parsed = parseRealismReply(JSON.stringify(REPLY));
  if (!parsed.ok) throw new Error(parsed.error);
  const realism: Realism = parsed.plan;
  const input = { whole, layout: built.layout, shells: built.shells, model: "claude" as const, realism, planId: "t", promptVersion: "r1" };

  it("clones the whole-apartment room under its own id, furnished and finished, leaving the original alone", () => {
    const before = structuredClone(whole);
    const out = designRoom(input, null);
    expect(whole).toEqual(before);
    expect(out.status).toBe("created");
    expect(out.row.id).not.toBe(wholeId);
    expect(out.row.name).toBe(designName(whole.name, "claude"));
    expect(out.row.name).toBe("Test · A · Whole apartment · Claude design");
    expect(out.row.house_id).toBe(whole.house_id);
    expect(RoomShellSchema.safeParse(out.row.shell).success).toBe(true);
    expect(SceneSpecSchema.safeParse(out.row.scene).success).toBe(true);
    expect(out.row.scene.shellId).toBe(out.row.id);
    expect(out.row.shell.walls).toEqual(shell.walls);
    expect(out.row.scene.appearance).toEqual({ wallColor: "#e9e4da", trimColor: "#ffffff", floorMaterial: "honey" });
    // fixtures carried over under new ids, plus the placed furniture
    const ids = new Set(objects.map((o) => o.id));
    expect(out.row.scene.objects.some((o) => ids.has(o.id))).toBe(false);
    expect(out.row.scene.objects.length).toBe(objects.length + out.placed.length);
    expect(out.placed.length).toBeGreaterThan(0);
    expect(designRoom({ ...input, model: "codex" }, null).row.id).not.toBe(out.row.id);
  });

  it("re-runs in place: same inputs unchanged, new inputs a new revision of the same room", () => {
    const first = designRoom(input, null);
    const stored: StoredRoom = { ...first.row, render_report: first.row.render_report as StoredRoom["render_report"] };
    expect(designRoom(input, stored).status).toBe("unchanged");
    const changed = structuredClone(realism);
    changed.rooms[0].finishes.wallColor = "#ffffff";
    const again = designRoom({ ...input, realism: changed }, stored);
    expect(again.status).toBe("updated");
    expect(again.row.id).toBe(first.row.id);
    expect(again.row.revision).toBe(1);
  });

  it("lists each apartment's designs, then its whole view, newest first", async () => {
    const stamps = new Map<string, string>();
    await listDesignsFirst({ setRoomCreatedAt: async (id, at) => void stamps.set(id, at) }, [["a-claude", "a-codex", "a-whole"], ["b-claude", "b-whole"]], new Date(0));
    expect([...stamps.entries()].sort((x, y) => y[1].localeCompare(x[1])).map(([id]) => id)).toEqual(["a-claude", "a-codex", "a-whole", "b-claude", "b-whole"]);
  });

  it("draws the built layout with every room key", () => {
    const svg = layoutSvg(built.layout, built.shells);
    for (const k of ["r1", "r2", "r3", "counter", "N ↑"]) expect(svg).toContain(k);
  });
});
