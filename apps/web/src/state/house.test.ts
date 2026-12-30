// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RoomShell, SceneObject, SceneSpec } from "@house/contracts";
import { buildHouse, roomAtPoint, stableUuid } from "@house/reconstruct";
import { fountainPlazaA1 } from "../../../../packages/reconstruct/src/__fixtures__/fountainPlazaA1";
import { createEditor } from "./editor";
import {
  clearHouses,
  defaultViewFor,
  fetchHouseScene,
  houseEntries,
  houseOfRoom,
  houseViewForRoom,
  houseViewInsteadOf,
  houseViews,
  viewFromSearch,
  loadCloudHouses,
  pushHouseScene,
  registerHouse,
  variantsOf,
  viewIdFor,
  HOUSE_DESIGN_KIND,
} from "./house";
import { LocalStorageSceneRepository } from "./repository";
import { roomById, rooms } from "./rooms";

const built = (() => {
  const out = buildHouse(fountainPlazaA1(), { sqft: 634, idSeed: "web-house" });
  if (!out.ok) throw new Error(out.reason);
  return out;
})();
const layout = built.layout;
const HOUSE = "55555555-5555-4555-8555-555555555555";
const shells = new Map<string, RoomShell>(built.shells.map((s) => [s.id, s]));
const roomOf = (planId: string) => layout.rooms.find((r) => r.planRoomId === planId)!;
const piece = (key: string, x: number, z: number, size = 0.5): SceneObject => ({
  id: stableUuid("web-obj", key),
  assetId: null,
  displayName: key,
  category: "table",
  dimensionsM: [size, 0.5, size],
  locked: false,
  source: "catalog",
  placement: { support: "floor" },
  transform: { position: [x, 0, z], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
});
const roomScene = (roomId: string, objects: SceneObject[], id = stableUuid(roomId, "scene"), revision = 0): SceneSpec => ({
  schemaVersion: 1,
  id,
  roomId: id === stableUuid(roomId, "scene") ? roomId : id,
  shellId: roomId,
  revision,
  objects,
  lightingPreset: "daylight",
  updatedAt: "2026-12-30T00:00:00.000Z",
});
const bedroom = roomOf("bedroom"),
  bath = roomOf("bath"),
  kitchen = roomOf("kitchen");
const designId = (roomId: string) => stableUuid("claude-design", roomId);
/** Empty = the rooms' own scenes; Claude = per-room design rows with their own finishes. */
const scenes = () => ({
  empty: new Map(layout.rooms.map((r) => [r.roomId, { table: "rooms" as const, rowId: r.roomId, scene: roomScene(r.roomId, r.roomId === kitchen.roomId ? [piece("fridge box", 0, 0, 0.4)] : []) }])),
  claude: new Map(
    layout.rooms.map((r) => [
      r.roomId,
      {
        table: "designs" as const,
        rowId: designId(r.roomId),
        scene: {
          ...roomScene(r.roomId, r.roomId === bedroom.roomId ? [piece("bed", 0, 0, 0.6)] : [], designId(r.roomId), 2),
          appearance: r.roomId === bath.roomId ? { floorMaterial: "tile-hex", wallColor: "#f4f3ef" } : { floorMaterial: "carpet-light" },
        },
      },
    ]),
  ),
});
const register = () => registerHouse({ houseId: HOUSE, name: "Fountain Plaza · A1 (from floor plan)", layout, shells, scenes: scenes() });

function memoryStorage() {
  const data = new Map<string, string>();
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
}
/** A chainable fake of the Supabase query builder: records calls, answers per table. */
function fakeDb(answers: Record<string, unknown[] | ((calls: unknown[][]) => unknown[])> = {}) {
  const calls: { table: string; ops: unknown[][] }[] = [];
  return {
    calls,
    from(table: string) {
      const entry = { table, ops: [] as unknown[][] };
      calls.push(entry);
      const b: Record<string, unknown> = {};
      for (const op of ["select", "eq", "in", "not", "order", "update", "lt"])
        b[op] = (...args: unknown[]) => {
          entry.ops.push([op, ...args]);
          return b;
        };
      b.then = (res: (v: unknown) => unknown) => {
        const a = answers[table];
        return res({ data: typeof a === "function" ? a(entry.ops) : (a ?? []), error: null });
      };
      return b;
    },
  };
}

beforeEach(() => clearHouses());
afterEach(() => clearHouses());

describe("house views: composition", () => {
  it("registers one view per available design, Claude first, and lists it", () => {
    const ids = register();
    expect(variantsOf(HOUSE)).toEqual(["claude", "empty"]);
    expect(ids).toEqual([viewIdFor(HOUSE, "claude"), viewIdFor(HOUSE, "empty")]);
    expect(defaultViewFor(HOUSE)).toBe(viewIdFor(HOUSE, "claude"));
    expect(houseEntries()).toEqual([{ houseId: HOUSE, name: "Fountain Plaza · A1", viewId: viewIdFor(HOUSE, "claude") }]);
    const def = roomById(viewIdFor(HOUSE, "claude"))!;
    expect(def.name).toBe("Fountain Plaza · A1 · Whole home");
    expect(def.shell.walls.length).toBeLessThan(built.shells.reduce((n, s) => n + s.walls.length, 0));
  });

  it("composes each variant from its own per-room scenes and finishes", () => {
    register();
    const claude = roomById(viewIdFor(HOUSE, "claude"))!.createScene();
    expect(claude.objects.map((o) => o.displayName)).toEqual(["bed"]);
    expect(claude.appearance?.byRoom?.[bath.roomId]).toEqual({ floorMaterial: "tile-hex", wallColor: "#f4f3ef" });
    const bed = claude.objects[0];
    expect(bed.transform.position[0]).toBeCloseTo(bedroom.placement.position[0], 9);
    const empty = roomById(viewIdFor(HOUSE, "empty"))!.createScene();
    expect(empty.objects.map((o) => o.displayName)).toEqual(["fridge box"]);
  });

  it("opens a house view for any room of the apartment once it is known", async () => {
    const db = fakeDb({
      houses: [
        { id: HOUSE, name: "Fountain Plaza · A1 (from floor plan)", layout },
        { id: stableUuid("scan-house"), name: "My scan", layout: { ...layout, rooms: layout.rooms.slice(0, 1) } },
      ],
      rooms: (ops) =>
        ops.some((o) => o[0] === "in" && o[1] === "house_id")
          ? [...layout.rooms.map((r) => ({ id: r.roomId, house_id: HOUSE, source: "floor_plan" })), { id: stableUuid("whole"), house_id: HOUSE, source: "floor_plan" }]
          : layout.rooms.map((r) => ({ id: r.roomId, scene: roomScene(r.roomId, []) })),
      designs: layout.rooms.map((r) => ({ id: designId(r.roomId), house_id: HOUSE, room_id: r.roomId, brief: { kind: HOUSE_DESIGN_KIND, model: "codex" }, scene: roomScene(r.roomId, [], designId(r.roomId)) })),
    });
    const ids = await loadCloudHouses(db, { shellOf: (id) => shells.get(id), settle: (s) => s });
    expect(ids).toEqual([viewIdFor(HOUSE, "codex"), viewIdFor(HOUSE, "empty")]);
    expect(houseOfRoom.get(stableUuid("whole"))).toBe(HOUSE);
    expect(houseViewForRoom(bedroom.roomId)).toBe(viewIdFor(HOUSE, "codex"));
    expect(houseViewForRoom(stableUuid("elsewhere"))).toBeUndefined();
    // Only proposed per-room designs are read.
    const q = db.calls.find((c) => c.table === "designs")!.ops;
    expect(q).toContainEqual(["eq", "status", "proposed"]);
    expect(q).toContainEqual(["eq", "brief->>kind", HOUSE_DESIGN_KIND]);
  });

  it("opens ?house= links whole, and the old whole-apartment rooms as house views", () => {
    register();
    houseOfRoom.set(stableUuid("whole"), HOUSE);
    for (const r of layout.rooms) houseOfRoom.set(r.roomId, HOUSE);
    expect(viewFromSearch(`?house=${HOUSE}`)).toBe(viewIdFor(HOUSE, "claude"));
    expect(viewFromSearch("?room=x")).toBeUndefined();
    expect(houseViewInsteadOf(stableUuid("whole"))).toBe(viewIdFor(HOUSE, "claude"));
    // The apartment's own rooms still open on their own.
    expect(houseViewInsteadOf(bedroom.roomId)).toBeUndefined();
    expect(houseViewInsteadOf(stableUuid("scan"))).toBeUndefined();
  });

  it("skips houses that were scanned rather than rebuilt from a plan", async () => {
    const db = fakeDb({
      houses: [{ id: HOUSE, name: "Scanned home", layout }],
      rooms: (ops) => (ops.some((o) => o[0] === "in" && o[1] === "house_id") ? layout.rooms.map((r) => ({ id: r.roomId, house_id: HOUSE, source: null })) : []),
    });
    expect(await loadCloudHouses(db, { shellOf: (id) => shells.get(id), settle: (s) => s })).toEqual([]);
    expect(houseViews.size).toBe(0);
  });
});

describe("house views: saving back to each room", () => {
  it("writes only the edited room, to its design row, in room coordinates at revision + 1", async () => {
    register();
    const view = houseViews.get(viewIdFor(HOUSE, "claude"))!;
    const scene = structuredClone(view.scene);
    scene.objects[0].transform.position[0] += 0.2;
    const db = fakeDb();
    const r = await pushHouseScene(db, scene);
    expect(r.written).toEqual([bedroom.roomId]);
    const update = db.calls.find((c) => c.table === "designs")!.ops;
    expect(update).toContainEqual(["eq", "id", designId(bedroom.roomId)]);
    const saved = (update.find((o) => o[0] === "update")![1] as { scene: SceneSpec }).scene;
    expect(saved.revision).toBe(3);
    expect(saved.id).toBe(designId(bedroom.roomId));
    expect(saved.objects[0].transform.position[0]).toBeCloseTo(0.2, 9);
    expect(saved.appearance).toEqual({ floorMaterial: "carpet-light" });
    // Saved again unchanged: nothing to write.
    expect((await pushHouseScene(fakeDb(), scene)).written).toEqual([]);
  });

  it("saves the empty variant to the rooms themselves (guarded by revision) and per-room finishes from byRoom", async () => {
    register();
    const view = houseViews.get(viewIdFor(HOUSE, "empty"))!;
    const scene = structuredClone(view.scene);
    scene.appearance = { byRoom: { ...scene.appearance!.byRoom, [kitchen.roomId]: { floorMaterial: "tile-dark" } } };
    const db = fakeDb();
    expect((await pushHouseScene(db, scene)).written).toEqual([kitchen.roomId]);
    const ops = db.calls.find((c) => c.table === "rooms")!.ops;
    expect(ops).toContainEqual(["eq", "id", kitchen.roomId]);
    expect(ops).toContainEqual(["lt", "revision", 1]);
    expect((ops.find((o) => o[0] === "update")![1] as { scene: SceneSpec }).scene.appearance).toEqual({ floorMaterial: "tile-dark" });
  });

  it("re-reads the rooms when a view opens", async () => {
    register();
    const id = viewIdFor(HOUSE, "empty");
    const db = fakeDb({ rooms: layout.rooms.map((r) => ({ id: r.roomId, scene: roomScene(r.roomId, r.roomId === bath.roomId ? [piece("tub box", 0, 0, 0.4)] : [], undefined, 4) })) });
    const scene = await fetchHouseScene(db, id, (s) => s);
    expect(scene.objects.map((o) => o.displayName)).toEqual(["tub box"]);
    expect(scene.revision).toBe(4 * layout.rooms.length);
    expect(houseViews.get(id)!.objectRoom[scene.objects[0].id]).toBe(bath.roomId);
  });
});

describe("house views: editing", () => {
  const open = () => {
    register();
    const def = roomById(viewIdFor(HOUSE, "claude"))!;
    const e = createEditor(new LocalStorageSceneRepository(memoryStorage(), roomById), def);
    return { e, def, view: houseViews.get(def.roomId)! };
  };
  const inRoom = (e: ReturnType<typeof open>["e"], id: string) => {
    const o = e.scene.getState().scene.objects.find((x) => x.id === id)!;
    return roomAtPoint(houseViews.get(e.room.getState().room.roomId)!.house.rooms, [o.transform.position[0], o.transform.position[2]])?.roomId;
  };

  it("moves, rotates, deletes and undoes a piece in its room", async () => {
    const { e } = open();
    await e.load();
    const bed = e.scene.getState().scene.objects[0];
    e.select(bed.id);
    const [x, y, z] = bed.transform.position;
    expect(e.suggest({ type: "move", objectId: bed.id, transform: { ...bed.transform, position: [x + 0.1, y, z] } })).toBe(true);
    expect(e.accept()).toBe(true);
    expect(e.scene.getState().scene.objects[0].transform.position[0]).toBeCloseTo(x + 0.1, 6);
    e.rotate();
    expect(e.accept()).toBe(true);
    expect(e.scene.getState().scene.objects[0].transform.rotation[1]).not.toBe(0);
    e.select(bed.id);
    e.remove();
    expect(e.accept()).toBe(true);
    expect(e.scene.getState().scene.objects).toHaveLength(0);
    e.travel("undo");
    expect(e.scene.getState().scene.objects.map((o) => o.id)).toEqual([bed.id]);
    expect(inRoom(e, bed.id)).toBe(bedroom.roomId);
  });

  it("keeps a piece in its own room: a move into another room never lands there", async () => {
    const { e } = open();
    await e.load();
    const bed = e.scene.getState().scene.objects[0];
    const [kx, , kz] = kitchen.placement.position;
    e.select(bed.id);
    e.suggest({ type: "move", objectId: bed.id, transform: { ...bed.transform, position: [kx, 0, kz] } }, { snap: false });
    expect(e.draft.getState().conflicts[bed.id]).toMatch(/inside the room/);
    e.accept();
    expect(inRoom(e, bed.id)).toBe(bedroom.roomId);
  });

  it("checks collisions with the other pieces of the room", async () => {
    const { e } = open();
    await e.load();
    const bed = e.scene.getState().scene.objects[0];
    const [x, , z] = bed.transform.position;
    e.select(null);
    const added = { ...piece("chair", x, z, 0.4), id: stableUuid("chair-new") };
    e.suggest({ type: "add", object: added });
    expect(e.draft.getState().conflicts[added.id]).toMatch(/collide/);
  });

  it("keeps rooms that are not house views exactly as before", () => {
    expect(rooms.slice(0, 4).every((r) => !houseViews.has(r.roomId))).toBe(true);
  });
});
