import { RoomShellSchema, SceneSpecSchema, type PlanIR } from "@house/contracts";
import { describe, expect, it } from "vitest";
import { buildUnitHouse, chooseReading, fixtureObjects, houseName, listWholeViewsFirst, MemoryBuildStore, pickUnit, type BuildInput } from "./build";
import type { TruthPlan } from "./compare";

// Kitchen | Living side by side, bathroom along the bottom; a fridge in the kitchen.
const plan = (over: Partial<PlanIR> = {}): PlanIR => ({
  units: "plan_px",
  rooms: [
    { id: "k", type: "kitchen", label: "Kitchen", polygon: [[0, 0], [200, 0], [200, 200], [0, 200]] },
    { id: "l", type: "living", label: "Living", polygon: [[200, 0], [500, 0], [500, 200], [200, 200]] },
    { id: "b", type: "bathroom", label: "Bath", polygon: [[0, 200], [500, 200], [500, 320], [0, 320]] },
  ],
  openings: [
    { kind: "door", roomIds: ["l"], at: [350, 0], width_px: 40 },
    { kind: "door", roomIds: ["l", "b"], at: [350, 200], width_px: 35 },
  ],
  fixtures: [{ kind: "fridge", roomId: "k", at: [30, 30], size_px: [35, 35] }],
  confidence: 0.8,
  notes: [],
  ...over,
});
const input = (over: Partial<BuildInput> = {}): BuildInput => ({
  planId: "t1",
  unit: { id: "6d2240de-069d-4353-9c05-32c28e5a2325", label: "Plan A" },
  building: "The Pierce",
  reading: plan(),
  model: "claude",
  promptVersion: "s1",
  sqft: 450,
  ...over,
});
const EXEC = "aa5bc38a-8b82-4d2f-a082-f472dca06aff";
type Done = Extract<Awaited<ReturnType<typeof buildUnitHouse>>, { houseId: string }>;
const run = async (...args: Parameters<typeof buildUnitHouse>): Promise<Done> => {
  const r = await buildUnitHouse(...args);
  if (r.status === "failed") throw new Error(r.reason);
  return r;
};

describe("buildUnitHouse (memory store)", () => {
  it("writes one house with one room row per room plus the whole-apartment view, and links the unit", async () => {
    const store = new MemoryBuildStore();
    store.units.set(input().unit.id, { houseId: null, inputsHash: null });
    const r = await run(store, input(), { userId: EXEC, linkUnit: true });
    expect(r.status).toBe("created");
    expect(store.houses).toHaveLength(1);
    const house = store.houses[0];
    expect(house).toMatchObject({ id: r.houseId, user_id: EXEC, name: "The Pierce · Plan A (from floor plan)", status: "ready" });
    expect(house.layout.rooms).toHaveLength(3);
    expect(store.rooms).toHaveLength(4);
    for (const room of store.rooms) {
      expect(room).toMatchObject({ user_id: EXEC, house_id: house.id, status: "ready", revision: 0 });
      expect(RoomShellSchema.safeParse(room.shell).success).toBe(true);
      expect(SceneSpecSchema.safeParse(room.scene).success).toBe(true);
      expect(room.scene).toMatchObject({ roomId: room.id, shellId: room.shell.id, revision: 0 });
      expect(room.original_scene).toEqual(room.scene);
    }
    expect(store.rooms.map((x) => x.name).sort()).toEqual([
      "The Pierce · Plan A · Bath",
      "The Pierce · Plan A · Kitchen",
      "The Pierce · Plan A · Living",
      "The Pierce · Plan A · Whole apartment",
    ]);
    expect(store.units.get(input().unit.id)).toEqual({ houseId: house.id, inputsHash: r.inputsHash });
  });

  it("re-running with the same inputs leaves the same house alone; never duplicates", async () => {
    const store = new MemoryBuildStore();
    store.units.set(input().unit.id, { houseId: null, inputsHash: null });
    const first = await run(store, input(), { userId: EXEC, linkUnit: true });
    const again = await run(store, input(), { userId: EXEC, linkUnit: true });
    expect(again).toMatchObject({ status: "unchanged", houseId: first.houseId, inputsHash: first.inputsHash });
    expect(store.houses).toHaveLength(1);
    expect(store.rooms).toHaveLength(4);
  });

  it("re-running with new inputs updates the same house, keyed on inputs_hash, and drops rooms that are gone", async () => {
    const store = new MemoryBuildStore();
    store.units.set(input().unit.id, { houseId: null, inputsHash: null });
    const first = await run(store, input(), { userId: EXEC, linkUnit: true });
    const twoRooms = plan({
      rooms: [
        { id: "l", type: "living", label: "Living", polygon: [[0, 0], [500, 0], [500, 200], [0, 200]] },
        { id: "b", type: "bathroom", label: "Bath", polygon: [[0, 200], [500, 200], [500, 320], [0, 320]] },
      ],
      fixtures: [],
    });
    const second = await run(store, input({ reading: twoRooms, model: "codex" }), { userId: EXEC, linkUnit: true });
    expect(second.status).toBe("updated");
    expect(second.houseId).toBe(first.houseId);
    expect(second.inputsHash).not.toBe(first.inputsHash);
    expect(store.houses).toHaveLength(1);
    expect(store.rooms.map((x) => x.name).sort()).toEqual([
      "The Pierce · Plan A · Bath",
      "The Pierce · Plan A · Living",
      "The Pierce · Plan A · Whole apartment",
    ]);
    // Rooms kept across the rebuild move to a new revision, like a reprocessed scan.
    expect(store.rooms.find((x) => x.name.endsWith("Living"))!.revision).toBe(1);
    expect(store.units.get(input().unit.id)!.inputsHash).toBe(second.inputsHash);
  });

  it("a copy for another user gets its own ids and is found again by name", async () => {
    const store = new MemoryBuildStore();
    store.units.set(input().unit.id, { houseId: null, inputsHash: null });
    await buildUnitHouse(store, input(), { userId: EXEC, linkUnit: true });
    const test = "02752e9a-ab56-4be9-863c-00f02ce3141f";
    const copy = await run(store, input(), { userId: test, linkUnit: false });
    const again = await run(store, input(), { userId: test, linkUnit: false });
    expect(again.houseId).toBe(copy.houseId);
    expect(store.houses).toHaveLength(2);
    const ids = store.rooms.map((x) => x.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(store.units.get(input().unit.id)!.houseId).not.toBe(copy.houseId);
  });

  it("reports a reading that doesn't build without writing anything", async () => {
    const store = new MemoryBuildStore();
    const bad = plan({ rooms: [{ id: "l", type: "living", polygon: [[0, 0], [10, 0], [0, 10], [10, 10]] }], openings: [], fixtures: [] });
    const r = await buildUnitHouse(store, input({ reading: bad }), { userId: EXEC, linkUnit: false });
    expect(r.status).toBe("failed");
    expect(store.houses).toHaveLength(0);
  });
});

describe("fixtureObjects", () => {
  it("turns plan fixtures into placeholder scene objects standing on the floor", () => {
    const objs = fixtureObjects([{ kind: "fridge", roomId: "r", positionXZ: [1, 2], sizeM: [0.7, 0.7] }, { kind: "mystery", roomId: "r", positionXZ: [0, 0] }], "seed", "r");
    expect(objs).toHaveLength(2);
    expect(objs[0]).toMatchObject({ assetId: null, category: "refrigerator", locked: false, source: "roomplan_approximation", displayName: "Fridge (from plan)" });
    expect(objs[0].transform.position).toEqual([1, 0, 2]);
    expect(objs[0].dimensionsM).toEqual([0.7, 1.78, 0.7]);
    expect(objs[1].dimensionsM[1]).toBeGreaterThan(0);
  });
});

describe("houseName and chooseReading", () => {
  it("names the house after the building and unit", () => {
    expect(houseName("Terra House Apartments", "A1")).toBe("Terra House Apartments · A1 (from floor plan)");
  });

  const truth: TruthPlan = {
    id: "t1",
    file: "plans/p1/abcd.png",
    building: "B",
    label: "A",
    style: "2d",
    beds: 0,
    rooms: ["kitchen", "living", "bathroom"],
    adjacency: [["kitchen", "living"], ["living", "bathroom"]],
    doors: 2,
  };
  const broken = plan({ rooms: [{ id: "l", type: "living", polygon: [[0, 0], [10, 0], [0, 10], [10, 10]] }], openings: [], fixtures: [] });
  const extra = plan({
    rooms: [...plan().rooms, { id: "c", type: "closet", polygon: [[500, 0], [560, 0], [560, 100], [500, 100]] }, { id: "h", type: "hall", polygon: [[500, 100], [560, 100], [560, 320], [500, 320]] }],
  });

  it("prefers a passing Claude reading, then a passing Codex one", () => {
    expect(chooseReading(truth, 450, { claude: plan(), codex: plan() })).toMatchObject({ ok: true, model: "claude", passed: true });
    expect(chooseReading(truth, 450, { claude: broken, codex: plan() })).toMatchObject({ ok: true, model: "codex", passed: true });
  });

  it("falls back to the better non-passing reading that builds, else skips with the reasons", () => {
    expect(chooseReading(truth, 450, { claude: broken, codex: extra })).toMatchObject({ ok: true, model: "codex", passed: false });
    const none = chooseReading(truth, 450, { claude: broken, codex: null });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.reason).toMatch(/claude: .*; codex: no valid reading/);
  });
});

describe("pickUnit", () => {
  const u = (id: string, label: string, min: number | null, max: number | null) => ({ id, label, beds: 1, sqft_min: min, sqft_max: max, plan_images: [], saved_listings: { name: "B" } });
  it("prefers the unit whose sqft range holds the plan's sqft, then the listed label", () => {
    const sqft = { sqft: 792, units: ["D", "C", "B"], beds: 1, baths: 1, how: "closest sqft", siteSqft: null, flags: [] };
    expect(pickUnit([u("d", "D", 829, 829), u("c", "C", 792, 792), u("b", "B", 546, 546)], sqft)?.id).toBe("c");
    expect(pickUnit([u("x", "X", null, null), u("d", "D", 829, 829)], sqft)?.id).toBe("d");
  });
});

describe("listWholeViewsFirst", () => {
  it("re-stamps the whole-apartment rows after every room row, first plan on top", async () => {
    const store = new MemoryBuildStore();
    const a = input();
    const b = input({ planId: "t2", unit: { id: "26300457-7dfb-46e9-b893-9c0bbfa81449", label: "1x1" }, building: "Woodland Park" });
    const t0 = new Date("2026-12-29T10:00:00Z");
    const ra = await run(store, a, { userId: EXEC, linkUnit: false, now: t0 });
    const rb = await run(store, b, { userId: EXEC, linkUnit: false, now: new Date(t0.getTime() + 1000) });
    await listWholeViewsFirst(store, [ra, rb], new Date(t0.getTime() + 5000));
    const newestFirst = [...store.rooms].sort((x, y) => (y.created_at! < x.created_at! ? -1 : 1)).map((r) => r.name);
    expect(newestFirst.slice(0, 2)).toEqual(["The Pierce · Plan A · Whole apartment", "Woodland Park · 1x1 · Whole apartment"]);
  });
});
