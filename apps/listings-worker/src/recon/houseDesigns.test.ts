import { describe, expect, it } from "vitest";
import { SceneSpecSchema, type HouseLayout, type RoomShell, type SceneObject, type SceneSpec } from "@house/contracts";
import { buildHouse, stableUuid } from "@house/reconstruct";
import { fountainPlazaA1 } from "../../../../packages/reconstruct/src/__fixtures__/fountainPlazaA1";
import { HOUSE_DESIGN_VERSION, MemoryHouseDesignStore, houseRoomDesigns, runHouseDesigns, type DesignRow } from "./houseDesigns";
import type { StoredRoom } from "./realism";

const built = (() => {
  const out = buildHouse(fountainPlazaA1(), { sqft: 634, idSeed: "unit-hd" });
  if (!out.ok) throw new Error(out.reason);
  return out;
})();
const USER = "33333333-3333-4333-8333-333333333333";
const HOUSE = "44444444-4444-4444-8444-444444444444";
const layout: HouseLayout = built.layout;
const placementOf = (planId: string) => layout.rooms.find((r) => r.planRoomId === planId)!;
const roomRow = (shell: RoomShell): StoredRoom => {
  const r = layout.rooms.find((x) => x.roomId === shell.id)!;
  return {
    id: shell.id,
    name: `Fountain · A1 · ${r.name}`,
    placement: r.placement,
    shell,
    scene: { schemaVersion: 1, id: stableUuid(shell.id, "s"), roomId: shell.id, shellId: shell.id, revision: 0, objects: [], lightingPreset: "daylight", updatedAt: "2026-12-30T00:00:00.000Z" },
    revision: 0,
    house_id: HOUSE,
    user_id: USER,
    render_report: { source: "floor_plan", planId: "fp", model: "claude", warnings: [] },
  };
};
/** An object at house XZ (the whole-apartment frame the designs use). */
const at = (key: string, planId: string, dx: number, dz: number): SceneObject => {
  const [px, , pz] = placementOf(planId).placement.position;
  return {
    id: stableUuid("design-obj", key),
    assetId: null,
    displayName: key,
    category: "table",
    dimensionsM: [0.4, 0.5, 0.4],
    locked: false,
    source: "catalog",
    placement: { support: "floor" },
    transform: { position: [px + dx, 0, pz + dz], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
  };
};
const DESIGN_ID = stableUuid("whole", "design", "claude");
const designRoom = (objects: SceneObject[], revision = 3): StoredRoom => ({
  id: DESIGN_ID,
  name: "Fountain · A1 · Whole apartment · Claude design",
  placement: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
  shell: built.shells[0],
  scene: { schemaVersion: 1, id: stableUuid(DESIGN_ID, "scene"), roomId: DESIGN_ID, shellId: DESIGN_ID, revision, objects, lightingPreset: "daylight", appearance: { floorMaterial: "honey", wallColor: "#eeeae3", trimColor: "#ffffff" }, updatedAt: "2026-12-30T00:00:00.000Z" },
  revision,
  house_id: HOUSE,
  user_id: USER,
  render_report: {
    source: "floor_plan",
    planId: "fp",
    model: "claude",
    warnings: [],
    realism: {
      model: "claude",
      inputsHash: "x",
      roomFinishes: [
        { room: "bath", name: "Bath", type: "bathroom", floorMaterial: "tile-hex", wallColor: "#f4f3ef", trimColor: "#ffffff" },
        { room: "bedroom", name: "Bedroom", type: "bedroom", floorMaterial: "carpet-light", wallColor: "#c8d3dc" },
        { room: "kitchen", name: "Kitchen", type: "kitchen", floorMaterial: "tile-light", wallColor: "#eeeae3" },
      ],
    },
  } as StoredRoom["render_report"],
});
const objects = [at("bed", "bedroom", 0.3, 0), at("nightstand", "bedroom", -0.6, 0.4), at("vanity", "bath", 0, 0.2), at("sofa", "living", 0, 0)];
const rooms = () => [...built.shells.map(roomRow), designRoom(objects)];

describe("houseRoomDesigns", () => {
  const out = houseRoomDesigns({ houseId: HOUSE, layout, rooms: rooms(), existing: [] });

  it("writes one design per room of the house for each design, even rooms with no furniture", () => {
    expect(out.rows).toHaveLength(layout.rooms.length);
    expect(new Set(out.rows.map((r) => r.room_id))).toEqual(new Set(layout.rooms.map((r) => r.roomId)));
    for (const row of out.rows) {
      expect(row.status).toBe("proposed");
      expect(row.house_id).toBe(HOUSE);
      expect(row.user_id).toBe(USER);
      expect(row.brief).toMatchObject({ kind: "house-room-design", model: "claude", designRoomId: DESIGN_ID, version: HOUSE_DESIGN_VERSION });
      expect(row.id).toBe(stableUuid(DESIGN_ID, "house-room", row.room_id));
      expect(SceneSpecSchema.safeParse(row.scene).success).toBe(true);
      expect(row.scene).toMatchObject({ id: row.id, roomId: row.id, shellId: row.room_id, revision: 0 });
    }
  });

  it("files each piece under the room it stands in, in that room's coordinates", () => {
    const of = (planId: string) => out.rows.find((r) => r.room_id === placementOf(planId).roomId)!.scene as SceneSpec;
    expect(of("bedroom").objects.map((o) => o.displayName).sort()).toEqual(["bed", "nightstand"]);
    const bed = of("bedroom").objects.find((o) => o.displayName === "bed")!;
    expect(bed.transform.position[0]).toBeCloseTo(0.3, 9);
    expect(bed.transform.position[2]).toBeCloseTo(0, 9);
    expect(bed.id).toBe(objects[0].id);
    expect(of("bath").objects.map((o) => o.displayName)).toEqual(["vanity"]);
    expect(of("living").objects.map((o) => o.displayName)).toEqual(["sofa"]);
    expect(out.rows.reduce((n, r) => n + r.scene.objects.length, 0)).toBe(objects.length);
  });

  it("gives every room its own saved finishes, else the design's main finishes", () => {
    const app = (planId: string) => out.rows.find((r) => r.room_id === placementOf(planId).roomId)!.scene.appearance;
    expect(app("bath")).toEqual({ floorMaterial: "tile-hex", wallColor: "#f4f3ef", trimColor: "#ffffff" });
    expect(app("bedroom")).toEqual({ floorMaterial: "carpet-light", wallColor: "#c8d3dc", trimColor: "#ffffff" });
    expect(app("kitchen")?.floorMaterial).toBe("tile-light");
    expect(app("living")).toEqual({ floorMaterial: "honey", wallColor: "#eeeae3", trimColor: "#ffffff" });
  });

  it("is idempotent per room: same inputs leave a row alone, a changed room is rewritten at revision + 1", () => {
    const again = houseRoomDesigns({ houseId: HOUSE, layout, rooms: rooms(), existing: out.rows });
    expect(again.rows).toHaveLength(0);
    expect(again.unchanged).toBe(layout.rooms.length);
    const moved = [...built.shells.map(roomRow), designRoom([...objects, at("lamp", "bedroom", 0.8, -0.5)], 4)];
    const next = houseRoomDesigns({ houseId: HOUSE, layout, rooms: moved, existing: out.rows });
    // Only the room that changed is rewritten.
    expect(next.rows.map((r) => r.room_id)).toEqual([placementOf("bedroom").roomId]);
    expect(next.rows[0].scene.revision).toBe(1);
    expect(next.unchanged).toBe(layout.rooms.length - 1);
  });

  it("skips a house without design rooms", () => {
    expect(houseRoomDesigns({ houseId: HOUSE, layout, rooms: built.shells.map(roomRow), existing: [] }).rows).toHaveLength(0);
  });
});

describe("runHouseDesigns (memory store)", () => {
  it("upserts only what changed and never touches the rooms", async () => {
    const store = new MemoryHouseDesignStore([{ id: HOUSE, name: "Fountain · A1 (from floor plan)", layout }], rooms());
    const first = await runHouseDesigns(store, USER, { dryRun: false });
    expect(first.written).toBe(layout.rooms.length);
    const second = await runHouseDesigns(store, USER, { dryRun: false });
    expect(second.written).toBe(0);
    expect(second.unchanged).toBe(layout.rooms.length);
    expect(store.roomWrites).toBe(0);
    const dry = new MemoryHouseDesignStore([{ id: HOUSE, name: "x", layout }], rooms());
    expect((await runHouseDesigns(dry, USER, { dryRun: true })).written).toBe(0);
    expect(dry.all.length).toBe(0);
    const del = await runHouseDesigns(store, USER, { dryRun: false, delete: true });
    expect(del.deleted).toBe(layout.rooms.length);
    expect(store.all.length).toBe(0);
  });

  it("keeps other designs (planner designs) untouched", async () => {
    const planner: DesignRow = { ...houseRoomDesigns({ houseId: HOUSE, layout, rooms: rooms(), existing: [] }).rows[0], id: stableUuid("planner"), status: "accepted", brief: { style: "cozy" } };
    const store = new MemoryHouseDesignStore([{ id: HOUSE, name: "x", layout }], rooms(), [planner]);
    await runHouseDesigns(store, USER, { dryRun: false, delete: true });
    expect(store.all.map((d) => d.id)).toEqual([planner.id]);
  });
});
