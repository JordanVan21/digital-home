import { describe, expect, it } from "vitest";
import { RoomShellSchema, SceneSpecSchema, type HouseLayout, type RoomShell, type SceneObject, type SceneSpec, type Wall } from "@house/contracts";
import { buildHouse } from "./assemble";
import { fountainPlazaA1 } from "./__fixtures__/fountainPlazaA1";
import {
  HOUSE_CEILING_M,
  composeHouseScene,
  composeHouseShell,
  roomFinishFor,
  splitHouseScene,
  type HouseShell,
} from "./houseView";
import { stableUuid } from "./ids";
import { WALL_M } from "./shells";

type Built = Extract<ReturnType<typeof buildHouse>, { ok: true }>;
const built = (() => {
  const out = buildHouse(fountainPlazaA1(), { sqft: 634, idSeed: "unit-1" });
  if (!out.ok) throw new Error(out.reason);
  return out as Built;
})();
const HOUSE_ID = "22222222-2222-4222-8222-222222222222";
const house = composeHouseShell(built.layout, built.shells, { id: HOUSE_ID });

type P = [number, number];
const len = (w: Wall) => Math.hypot(w.toXZ[0] - w.fromXZ[0], w.toXZ[1] - w.fromXZ[1]);
const dir = (w: Wall): P => [(w.toXZ[0] - w.fromXZ[0]) / len(w), (w.toXZ[1] - w.fromXZ[1]) / len(w)];
/** Length of `w` lying along the segment a-b (same line within 2 cm). */
function overlapOn(w: Wall, a: P, b: P): number {
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const u: P = [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
  const d = dir(w);
  if (Math.abs(u[0] * d[1] - u[1] * d[0]) > 0.02) return 0;
  const off = (p: readonly number[]) => Math.abs((p[0] - a[0]) * u[1] - (p[1] - a[1]) * u[0]);
  if (off(w.fromXZ) > 0.02 || off(w.toXZ) > 0.02) return 0;
  const t = (p: readonly number[]) => (p[0] - a[0]) * u[0] + (p[1] - a[1]) * u[1];
  const [t0, t1] = [t(w.fromXZ), t(w.toXZ)].sort((x, y) => x - y);
  return Math.max(0, Math.min(l, t1) - Math.max(0, t0));
}
const edgeLen = (e: HouseLayout["sharedEdges"][number]) => Math.hypot(e.toXZ[0] - e.fromXZ[0], e.toXZ[1] - e.fromXZ[1]);
/** Opening's centre in house XZ. */
function openingCentre(shell: RoomShell, id: string): P {
  const o = shell.openings.find((x) => x.id === id)!;
  const w = shell.walls.find((x) => x.id === o.wallId)!;
  const d = dir(w),
    s = o.offsetM + o.widthM / 2;
  return [w.fromXZ[0] + d[0] * s, w.fromXZ[1] + d[1] * s];
}

describe("composeHouseShell: shared walls drawn once", () => {
  const walled = built.layout.sharedEdges.filter((e) => e.kind === "wall");
  const open = built.layout.sharedEdges.filter((e) => e.kind === "open");

  it("is a valid shell in house coordinates, ceiling 2.7 m", () => {
    expect(RoomShellSchema.safeParse(house.shell).success).toBe(true);
    expect(house.shell.ceilingHeightM).toBe(HOUSE_CEILING_M);
    expect(house.shell.walls.every((w) => w.heightM === HOUSE_CEILING_M)).toBe(true);
    for (const r of house.rooms) expect(RoomShellSchema.safeParse(r.shell).success).toBe(true);
  });

  it("puts exactly one 0.12 m wall along each shared wall edge", () => {
    expect(walled.length).toBeGreaterThan(0);
    for (const e of walled) {
      const covering = house.shell.walls.filter((w) => overlapOn(w, e.fromXZ, e.toXZ) > 0.05);
      expect(covering, `${e.roomA}/${e.roomB}`).toHaveLength(1);
      expect(covering[0].thicknessM).toBeCloseTo(WALL_M, 6);
      // It spans the whole edge.
      expect(overlapOn(covering[0], e.fromXZ, e.toXZ)).toBeGreaterThan(edgeLen(e) - 0.01);
    }
  });

  it("never draws two walls on top of each other", () => {
    const walls = house.shell.walls;
    for (let i = 0; i < walls.length; i++)
      for (let j = i + 1; j < walls.length; j++)
        expect(overlapOn(walls[j], walls[i].fromXZ as P, walls[i].toXZ as P), `${i}/${j}`).toBeLessThan(0.01);
    const perRoom = built.shells.reduce((s, sh) => s + sh.walls.length, 0);
    expect(walls.length).toBe(perRoom - house.mergedWalls);
    expect(house.mergedWalls).toBeGreaterThanOrEqual(walled.length);
  });

  it("leaves open edges without a wall", () => {
    expect(open.length).toBeGreaterThan(0);
    for (const e of open)
      expect(house.shell.walls.filter((w) => overlapOn(w, e.fromXZ, e.toXZ) > 0.05)).toHaveLength(0);
  });

  it("cuts each door between two rooms once, through the shared wall, serving both rooms", () => {
    const doors = built.layout.connections.filter((c) => c.kind !== "open");
    expect(doors.length).toBeGreaterThan(0);
    for (const c of doors) {
      const kept = [c.openingA, c.openingB].filter((id) => house.shell.openings.some((o) => o.id === id));
      expect(kept, "one cut per door").toHaveLength(1);
      const o = house.shell.openings.find((x) => x.id === kept[0])!;
      const sides = house.wallSides[o.wallId];
      expect([sides.plus, sides.minus].sort()).toEqual([c.roomA, c.roomB].sort());
      // Where both rooms had it.
      const roomA = house.rooms.find((r) => r.roomId === c.roomA)!.shell;
      const at = openingCentre(house.shell, o.id),
        was = openingCentre(roomA, c.openingA!);
      expect(Math.hypot(at[0] - was[0], at[1] - was[1])).toBeLessThan(0.02);
      // A swinging door gets one leaf, opening into one of its two rooms.
      const leaf = house.doors[o.id];
      if (!o.glazing) expect([c.roomA, c.roomB]).toContain(leaf.into);
    }
    const total = built.shells.reduce((s, sh) => s + sh.openings.length, 0);
    expect(house.shell.openings).toHaveLength(total - doors.length);
  });

  it("knows which room each wall face looks into (null = outside)", () => {
    for (const w of house.shell.walls) {
      const s = house.wallSides[w.id];
      expect(s.plus !== null || s.minus !== null).toBe(true);
    }
    const exterior = house.shell.walls.filter((w) => !house.wallSides[w.id].plus || !house.wallSides[w.id].minus);
    expect(exterior.length).toBeGreaterThan(3);
  });

  it("swings doors into the private room (bedroom, bath, closet)", () => {
    const type = new Map(built.layout.rooms.map((r) => [r.roomId, r.type]));
    for (const c of built.layout.connections.filter((x) => x.kind === "door")) {
      const id = [c.openingA, c.openingB].find((x) => house.doors[x!])!;
      const a = type.get(c.roomA)!,
        b = type.get(c.roomB)!;
      const privateA = ["bedroom", "bathroom", "closet", "laundry", "utility"].includes(a);
      const privateB = ["bedroom", "bathroom", "closet", "laundry", "utility"].includes(b);
      if (privateA !== privateB) expect(house.doors[id].into).toBe(privateA ? c.roomA : c.roomB);
    }
  });

  it("merges collinear overlapping walls even without sharedEdges ids", () => {
    const layout: HouseLayout = { ...built.layout, sharedEdges: built.layout.sharedEdges.map((e) => ({ ...e, wallA: undefined, wallB: undefined })) };
    const again = composeHouseShell(layout, built.shells, { id: HOUSE_ID });
    expect(again.shell.walls).toHaveLength(house.shell.walls.length);
    expect(again.shell.openings).toHaveLength(house.shell.openings.length);
  });

  it("uses the plan's ceiling height when the layout has one", () => {
    const tall = composeHouseShell({ ...built.layout, ceilingHeightM: 3 }, built.shells, { id: HOUSE_ID });
    expect(tall.shell.ceilingHeightM).toBe(3);
    expect(tall.rooms[0].shell.ceilingHeightM).toBe(3);
  });
});

describe("roomFinishFor: per-room finishes", () => {
  it("uses the room's saved finishes", () => {
    expect(roomFinishFor({ floorMaterial: "tile-hex", wallColor: "#c8d3dc" }, "bathroom", false)).toEqual({
      floorMaterial: "tile-hex",
      wallColor: "#c8d3dc",
      trimColor: "#f7f3ec",
    });
  });
  it("falls back by room type when nothing is saved", () => {
    expect(roomFinishFor(undefined, "bathroom", false).floorMaterial).toBe("tile-light");
    expect(roomFinishFor(undefined, "laundry", false).floorMaterial).toBe("tile-light");
    expect(roomFinishFor(undefined, "balcony", true).floorMaterial).toBe("concrete");
    expect(roomFinishFor(undefined, "bedroom", false).floorMaterial).toBe("oak");
    expect(roomFinishFor({ floorMaterial: "not-a-finish" }, "living", false).floorMaterial).toBe("oak");
    expect(roomFinishFor({}, "living", false).wallColor).toBe("#ece6dc");
  });
});

// ---------- scenes ----------

const room = (planId: string) => built.layout.rooms.find((r) => r.planRoomId === planId)!;
const roomIds = built.layout.rooms.map((r) => r.roomId);
const item = (key: string, x: number, z: number): SceneObject => ({
  id: stableUuid("obj", key),
  assetId: null,
  displayName: key,
  category: "table",
  dimensionsM: [0.4, 0.5, 0.4],
  locked: false,
  source: "user",
  placement: { support: "floor" },
  transform: { position: [x, 0, z], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
});
const roomScene = (roomId: string, objects: SceneObject[], revision = 2): SceneSpec => ({
  schemaVersion: 1,
  id: stableUuid(roomId, "scene"),
  roomId,
  shellId: roomId,
  revision,
  objects,
  lightingPreset: "daylight",
  appearance: { floorMaterial: "oak", wallColor: "#ece6dc" },
  updatedAt: "2026-12-30T00:00:00.000Z",
});
const VIEW = stableUuid("view");

describe("composeHouseScene / splitHouseScene", () => {
  const bedroom = room("bedroom");
  const scenes = built.layout.rooms.map((r) =>
    roomScene(r.roomId, r.roomId === bedroom.roomId ? [item("bed", 0.2, -0.1), item("lamp", -0.5, 0.4)] : [], r.roomId === bedroom.roomId ? 5 : 1),
  );
  const composed = composeHouseScene({ id: VIEW, house, scenes });

  it("puts every room's objects in house coordinates, remembering their rooms", () => {
    expect(SceneSpecSchema.safeParse(composed.scene).success).toBe(true);
    expect(composed.scene.shellId).toBe(house.shell.id);
    expect(composed.scene.roomId).toBe(VIEW);
    const bed = composed.scene.objects.find((o) => o.displayName === "bed")!;
    const [px, , pz] = bedroom.placement.position;
    expect(bed.transform.position[0]).toBeCloseTo(0.2 + px, 9);
    expect(bed.transform.position[2]).toBeCloseTo(-0.1 + pz, 9);
    expect(composed.objectRoom[bed.id]).toBe(bedroom.roomId);
    expect(composed.scene.revision).toBe(5 + roomIds.length - 1);
    expect(Object.keys(composed.scene.appearance!.byRoom!).sort()).toEqual([...roomIds].sort());
  });

  it("round-trips: splitting the composed scene gives each room its own scene back", () => {
    const previous = new Map(scenes.map((s) => [s.roomId, s.objects]));
    const split = splitHouseScene({ scene: composed.scene, house, objectRoom: composed.objectRoom, previous });
    for (const s of scenes) {
      const back = split.get(s.roomId)!;
      expect(back.objects).toEqual(s.objects);
      expect(back.appearance).toEqual(s.appearance);
    }
  });

  it("keeps a moved piece in its own room and files a new piece under the room it stands in", () => {
    const living = room("living");
    const [lx, , lz] = living.placement.position;
    const moved = composed.scene.objects.map((o) =>
      o.displayName === "lamp" ? { ...o, transform: { ...o.transform, position: [o.transform.position[0] + 0.3, 0, o.transform.position[2]] as [number, number, number] } } : o,
    );
    const added = item("chair", lx + 0.1, lz + 0.1);
    const split = splitHouseScene({ scene: { ...composed.scene, objects: [...moved, added] }, house, objectRoom: composed.objectRoom });
    const lamp = split.get(bedroom.roomId)!.objects.find((o) => o.displayName === "lamp")!;
    expect(lamp.transform.position[0]).toBeCloseTo(-0.2, 9);
    expect(split.get(living.roomId)!.objects.map((o) => o.displayName)).toEqual(["chair"]);
    expect(split.get(living.roomId)!.objects[0].transform.position[0]).toBeCloseTo(0.1, 9);
  });

  it("writes a room's own finishes back from byRoom", () => {
    const kitchen = room("kitchen");
    const appearance = { byRoom: { ...composed.scene.appearance!.byRoom!, [kitchen.roomId]: { floorMaterial: "tile-dark", wallColor: "#c9d0bf" } } };
    const split = splitHouseScene({ scene: { ...composed.scene, appearance }, house, objectRoom: composed.objectRoom });
    expect(split.get(kitchen.roomId)!.appearance).toEqual({ floorMaterial: "tile-dark", wallColor: "#c9d0bf" });
  });

  it("drops a duplicate object id with a note instead of failing", () => {
    const dup = scenes.map((s) => (s.roomId === room("living").roomId ? { ...s, objects: [item("bed", 0, 0)] } : s));
    const again = composeHouseScene({ id: VIEW, house, scenes: dup });
    expect(again.scene.objects.filter((o) => o.displayName === "bed")).toHaveLength(1);
    expect(again.notes.join(" ")).toMatch(/twice/);
  });
});

describe("rotated placements", () => {
  it("rotates objects and walls with a room's yaw", () => {
    const yaw = Math.PI / 2;
    const q: [number, number, number, number] = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
    const layout: HouseLayout = { ...built.layout, rooms: built.layout.rooms.map((r, i) => (i === 0 ? { ...r, placement: { position: [1, 0, 2], rotation: q } } : r)) };
    const h: HouseShell = composeHouseShell(layout, built.shells, { id: HOUSE_ID });
    const r0 = layout.rooms[0];
    const scenes = layout.rooms.map((r) => roomScene(r.roomId, r.roomId === r0.roomId ? [item("box", 1, 0)] : []));
    const c = composeHouseScene({ id: VIEW, house: h, scenes });
    const box = c.scene.objects[0];
    // Ry(+90°) maps local +X to world (cos, -sin) = (0, -1).
    expect(box.transform.position[0]).toBeCloseTo(1, 9);
    expect(box.transform.position[2]).toBeCloseTo(1, 9);
    const back = splitHouseScene({ scene: c.scene, house: h, objectRoom: c.objectRoom }).get(r0.roomId)!;
    expect(back.objects[0].transform.position[0]).toBeCloseTo(1, 9);
    expect(back.objects[0].transform.position[2]).toBeCloseTo(0, 9);
    expect(back.objects[0].transform.rotation[3]).toBeCloseTo(1, 9);
  });
});
