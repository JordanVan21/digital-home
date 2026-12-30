import { describe, expect, it } from "vitest";
import { assetById, CabinetRunSchema, type PlanIR, type SceneObject, type SceneSpec } from "@house/contracts";
import { buildHouse, wholeApartmentShell } from "@house/reconstruct";
import { cabinetRunSize, footprint, overlaps } from "@house/scene-engine";
import { fixtureObjects } from "./build";
import { cabinetFinish, FIXTURE_ASSETS, fitFixtures, fixtureKind, fixtureSize, SANE, WALL_GAP_M } from "./fixtures";
import { designRooms } from "./place";
import type { Realism } from "./realism";

// Living (r1) with an island and a W/D in the corner, kitchen (r2) open below it with one
// run on its south wall (fridge, stove, sink under a window, dishwasher), bath (r3) east of
// the living room (toilet and vanity on the north wall, tub on the east wall). 1 px = 1 cm.
const PLAN: PlanIR = {
  units: "plan_px",
  rooms: [
    { id: "r1", type: "living", label: "Living", polygon: [[0, 0], [400, 0], [400, 400], [0, 400]] },
    { id: "r2", type: "kitchen", label: "Kitchen", polygon: [[0, 400], [400, 400], [400, 650], [0, 650]] },
    { id: "r3", type: "bathroom", label: "Bath", polygon: [[400, 0], [650, 0], [650, 250], [400, 250]] },
  ],
  openings: [
    { kind: "door", roomIds: ["r1"], at: [200, 0], width_px: 90 },
    { kind: "door", roomIds: ["r1", "r3"], at: [400, 180], width_px: 70 },
    { kind: "window", roomIds: ["r2"], at: [250, 650], width_px: 100 },
  ],
  edges: [{ roomIds: ["r1", "r2"], kind: "open" }],
  fixtures: [
    { kind: "refrigerator", roomId: "r2", at: [40, 615], size_px: [70, 70] },
    { kind: "counter", roomId: "r2", at: [215, 620], size_px: [270, 60] },
    { kind: "stove", roomId: "r2", at: [150, 620], size_px: [76, 64] },
    { kind: "sink", roomId: "r2", at: [250, 622], size_px: [60, 50] },
    { kind: "dishwasher", roomId: "r2", at: [315, 620], size_px: [60, 60] },
    { kind: "island", roomId: "r1", at: [220, 260], size_px: [180, 90] },
    { kind: "washer_dryer", roomId: "r1", at: [40, 40], size_px: [70, 70] },
    { kind: "toilet", roomId: "r3", at: [460, 34], size_px: [45, 66] },
    { kind: "vanity", roomId: "r3", at: [540, 26], size_px: [80, 50] },
    { kind: "tub", roomId: "r3", at: [614, 150], size_px: [72, 152] },
  ],
  confidence: 0.9,
  notes: [],
};

function setup(plan: PlanIR = PLAN) {
  const area = plan.rooms.reduce((s, r) => {
    const p = r.polygon;
    return s + Math.abs(p.reduce((a, q, i) => a + q[0] * p[(i + 1) % p.length][1] - p[(i + 1) % p.length][0] * q[1], 0)) / 2;
  }, 0);
  const built = buildHouse(plan, { sqft: (area * 1e-4) / 0.09290304, idSeed: "fx" });
  if (!built.ok) throw new Error(built.reason);
  const { shell } = wholeApartmentShell(built, { id: "00000000-0000-4000-8000-0000000000aa" });
  const objects = built.layout.rooms.flatMap((r) => fixtureObjects(built.layout.fixtures, "fx", r.roomId, [r.placement.position[0], r.placement.position[2]]));
  const scene: SceneSpec = { schemaVersion: 1, id: "00000000-0000-4000-8000-0000000000ab", roomId: shell.id, shellId: shell.id, revision: 0, objects, lightingPreset: "daylight", updatedAt: new Date(0).toISOString() };
  return { built, shell, scene, rooms: designRooms(built.layout, built.shells) };
}

const REPLY: Realism = {
  rooms: [
    { room: "r1", finishes: { floor: "vinyl_plank", floorTone: "medium", wallColor: "#eeeae3" }, furniture: [] },
    {
      room: "r2",
      finishes: { floor: "tile", floorTone: "light", wallColor: "#ffffff", cabinet: { style: "Shaker", colorHex: "#f5f5f3" }, counter: { material: "lightly speckled quartz", colorHex: "#eeeeec" } },
      furniture: [],
    },
    { room: "r3", finishes: { floor: "tile", floorTone: "light", wallColor: "#ffffff", cabinet: { style: "flat_panel", colorHex: "#4a4543" }, counter: { material: "cultured marble", colorHex: "#f4f2ee" } }, furniture: [] },
  ],
  photos: [],
  notes: [],
};

const yawOf = (o: SceneObject) => 2 * Math.atan2(o.transform.rotation[1], o.transform.rotation[3]);
const facing = (o: SceneObject) => {
  const y = yawOf(o);
  const dirs: [string, number][] = [["S", 0], ["E", Math.PI / 2], ["N", Math.PI], ["W", -Math.PI / 2]];
  return dirs.find(([, a]) => Math.abs(Math.atan2(Math.sin(y - a), Math.cos(y - a))) < 1e-3)![0];
};
const byKind = (objs: SceneObject[], category: string) => objs.filter((o) => o.category === category);
const boxOf = (o: SceneObject) => {
  const f = footprint(o);
  return { x0: Math.min(...f.map((p) => p[0])), x1: Math.max(...f.map((p) => p[0])), z0: Math.min(...f.map((p) => p[1])), z1: Math.max(...f.map((p) => p[1])) };
};

describe("fixture kinds and sizes", () => {
  it("reads each plan placeholder's kind from its category and name", () => {
    const { scene } = setup();
    const kinds = scene.objects.map(fixtureKind).sort();
    expect(kinds).toEqual(["counter", "dishwasher", "fridge", "island", "sink", "stove", "toilet", "tub", "vanity", "washer_dryer"]);
    expect(fixtureKind({ ...scene.objects[0], assetId: "00000000-0000-4000-8000-000000003101" })).toBeNull();
  });

  it("maps fixtures to shipped, licensed models", () => {
    for (const [kind, id] of Object.entries(FIXTURE_ASSETS)) {
      const a = assetById[id];
      expect(a, kind).toBeDefined();
      expect(a.licenseStatus).toBe("verified");
    }
    expect(Object.keys(FIXTURE_ASSETS).sort()).toEqual(["fridge", "shower", "stove", "toilet", "tub", "vanity", "washer_dryer"]);
  });

  it("scales a model to the plan's size, within real-world bounds and without stretching it out of shape", () => {
    const fridge = assetById[FIXTURE_ASSETS.fridge];
    // A 1.15 m fridge on the plan is a drawing error: capped at the widest real one.
    const [w, h, d] = fixtureSize("fridge", [1.15, 0.69]);
    expect(w).toBeCloseTo(SANE.fridge.w[1], 6);
    expect(d).toBeCloseTo(0.69, 6);
    expect(h).toBeCloseTo(fridge.dimensionsM[1], 6);
    // Too small a toilet grows to the smallest real one.
    const [tw, , td] = fixtureSize("toilet", [0.34, 0.37]);
    expect(tw).toBeCloseTo(SANE.toilet.w[0], 6);
    expect(td).toBeCloseTo(SANE.toilet.d[0], 6);
    // The stove model is 0.50 m wide: stretched at most 1.4x, whatever the plan says.
    const stove = assetById[FIXTURE_ASSETS.stove];
    expect(fixtureSize("stove", [1.02, 0.82])[0]).toBeLessThanOrEqual(stove.dimensionsM[0] * 1.4 + 1e-9);
    // A size that fits is kept exactly.
    expect(fixtureSize("tub", [1.6, 0.76]).filter((_, i) => i !== 1)).toEqual([1.6, 0.76]);
    for (const kind of Object.keys(FIXTURE_ASSETS) as (keyof typeof FIXTURE_ASSETS)[]) {
      const native = assetById[FIXTURE_ASSETS[kind]].dimensionsM;
      const [sw, , sd] = fixtureSize(kind, [5, 5]);
      expect(sw / native[0]).toBeLessThanOrEqual(1.4 + 1e-9);
      expect(sd / native[2]).toBeLessThanOrEqual(1.4 + 1e-9);
    }
  });

  it("reads cabinet style and counter finish from the realism pass", () => {
    expect(cabinetFinish(REPLY.rooms[1].finishes, "kitchen")).toEqual({ style: "shaker", cabinetColor: "#f5f5f3", counter: { finish: "quartz", colorHex: "#eeeeec" }, backsplash: { kind: "tile", colorHex: "#f6f5f1" } });
    expect(cabinetFinish({ ...REPLY.rooms[1].finishes, cabinet: { style: "raised-panel", colorHex: "#ffffff" } }, "kitchen").style).toBe("shaker");
    expect(cabinetFinish({ ...REPLY.rooms[1].finishes, cabinet: { style: "flat-panel charcoal woodgrain", colorHex: "#413e3c" } }, "kitchen").style).toBe("slab");
    expect(cabinetFinish({ ...REPLY.rooms[1].finishes, counter: { material: "Granite", colorHex: "#2a2a2a" } }, "kitchen").counter.finish).toBe("granite");
    expect(cabinetFinish({ ...REPLY.rooms[1].finishes, counter: { material: "butcher block", colorHex: "#a0703f" } }, "kitchen").counter.finish).toBe("butcherBlock");
    // Laminate goes by its colour: dark reads as granite, light as quartz.
    expect(cabinetFinish({ ...REPLY.rooms[1].finishes, counter: { material: "laminate", colorHex: "#5a4f50" } }, "kitchen").counter.finish).toBe("granite");
    expect(cabinetFinish({ ...REPLY.rooms[1].finishes, counter: { material: "laminate", colorHex: "#e4e0d8" } }, "kitchen").counter.finish).toBe("quartz");
    // No finishes: white slab cabinets, white quartz.
    const none = cabinetFinish(undefined, "kitchen");
    expect(none.style).toBe("slab");
    expect(none.counter.finish).toBe("quartz");
  });
});

describe("fitFixtures", () => {
  const run = () => {
    const s = setup();
    return { ...s, out: fitFixtures(s.scene, s.shell, s.rooms, REPLY) };
  };

  it("leaves no plan placeholder as a bare box: models or generated cabinets", () => {
    const { out } = run();
    for (const o of out.scene.objects) expect(o.assetId !== null || !!o.procedural, o.displayName).toBe(true);
    for (const o of out.scene.objects.filter((x) => x.procedural)) expect(CabinetRunSchema.parse(o.procedural)).toBeTruthy();
  });

  it("turns each fixture to face into its room, back to the nearest wall", () => {
    const { out, rooms } = run();
    const objs = out.scene.objects;
    const toilet = byKind(objs, "toilet")[0];
    expect(toilet.assetId).toBe(FIXTURE_ASSETS.toilet);
    expect(facing(toilet)).toBe("S"); // back to the bath's north wall
    const bath = rooms.find((r) => r.key === "r3")!;
    expect(boxOf(toilet).z0).toBeCloseTo(bath.origin[1] + WALL_GAP_M, 3);
    const tub = byKind(objs, "bathtub")[0];
    expect(facing(tub)).toBe("W"); // against the east wall, long side along it
    expect(tub.dimensionsM[0]).toBeGreaterThan(tub.dimensionsM[2]);
    expect(boxOf(tub).x1).toBeCloseTo(bath.origin[0] + bath.widthM - WALL_GAP_M, 3);
    const fridge = byKind(objs, "refrigerator")[0];
    expect(facing(fridge)).toBe("N"); // the kitchen run is on the south wall
  });

  it("keeps the placeholder's id for the fixtures it maps one to one", () => {
    const { scene, out } = run();
    const id = (cat: string) => scene.objects.find((o) => o.category === cat)!.id;
    expect(byKind(out.scene.objects, "refrigerator")[0].id).toBe(id("refrigerator"));
    expect(byKind(out.scene.objects, "toilet")[0].id).toBe(id("toilet"));
  });

  it("builds the kitchen as cabinet runs around the fridge and stove, with the sink and dishwasher in them", () => {
    const { out, rooms } = run();
    const objs = out.scene.objects;
    const runs = objs.filter((o) => o.procedural && o.procedural.use === "kitchen");
    expect(runs.length).toBeGreaterThanOrEqual(1);
    const modules = runs.flatMap((r) => r.procedural!.modules);
    expect(modules.filter((m) => m.type === "sink")).toHaveLength(1);
    expect(modules.filter((m) => m.type === "dishwasher")).toHaveLength(1);
    // Appliances are models, and nothing overlaps (touching is fine).
    const stove = byKind(objs, "stove")[0];
    expect(stove.assetId).toBe(FIXTURE_ASSETS.stove);
    const solid = [...runs, stove, byKind(objs, "refrigerator")[0]];
    for (let i = 0; i < solid.length; i++)
      for (let j = i + 1; j < solid.length; j++) expect(overlaps(footprint(solid[i]), footprint(solid[j])), `${solid[i].displayName} / ${solid[j].displayName}`).toBe(false);
    // Runs stand against the south wall, facing north, at the standard counter depth and height.
    const kitchen = rooms.find((r) => r.key === "r2")!;
    for (const r of runs) {
      expect(facing(r)).toBe("N");
      expect(r.dimensionsM).toEqual(cabinetRunSize(r.procedural!).map((v, i) => (i === 0 ? r.dimensionsM[0] : v)));
      expect(boxOf(r).z1).toBeCloseTo(kitchen.origin[1] + kitchen.depthM - WALL_GAP_M, 3);
      expect(r.procedural!.style).toBe("shaker");
      expect(r.procedural!.counter).toEqual({ finish: "quartz", colorHex: "#eeeeec" });
      expect(r.procedural!.backsplash.kind).toBe("tile");
      // Module widths add up to the run's width.
      expect(r.procedural!.modules.reduce((s, m) => s + m.widthM, 0)).toBeCloseTo(r.dimensionsM[0], 6);
    }
  });

  it("puts wall cabinets along the run except under the window", () => {
    const { out, shell } = run();
    const runs = out.scene.objects.filter((o) => o.procedural?.use === "kitchen");
    const all = runs.flatMap((r) => {
      // Module centres along the run in house x (the run faces north, so local +X is world -X).
      const x0 = r.transform.position[0] + r.dimensionsM[0] / 2;
      let at = 0;
      return r.procedural!.modules.map((m) => {
        const c = x0 - (at + m.widthM / 2);
        at += m.widthM;
        return { c, m };
      });
    });
    const win = shell.openings.find((o) => o.kind === "window")!;
    const wall = shell.walls.find((w) => w.id === win.wallId)!;
    const dir = Math.sign(wall.toXZ[0] - wall.fromXZ[0]);
    const wx = [wall.fromXZ[0] + dir * win.offsetM, wall.fromXZ[0] + dir * (win.offsetM + win.widthM)].sort((a, b) => a - b);
    const under = all.filter(({ c }) => c > wx[0] && c < wx[1]);
    expect(under.length).toBeGreaterThan(0);
    expect(under.every(({ m }) => !m.upper)).toBe(true);
    expect(all.some(({ m }) => m.upper)).toBe(true);
  });

  it("makes a free-standing counter an island (no backsplash, no wall cabinets)", () => {
    const { out } = run();
    const island = out.scene.objects.find((o) => o.procedural?.use === "island")!;
    expect(island).toBeDefined();
    expect(island.procedural!.backsplash.kind).toBe("none");
    expect(island.procedural!.modules.some((m) => m.upper)).toBe(false);
  });

  it("reads a long counter that only touches a wall at its end as a peninsula along its length, its sink built in", () => {
    const pen = {
      ...PLAN,
      fixtures: [
        { kind: "counter", roomId: "r2", at: [180, 532] as [number, number], size_px: [64, 240] as [number, number] },
        { kind: "sink", roomId: "r2", at: [182, 540] as [number, number], size_px: [50, 60] as [number, number] },
        { kind: "stove", roomId: "r2", at: [370, 520] as [number, number], size_px: [60, 76] as [number, number] },
      ],
    };
    const s = setup(pen);
    const o = fitFixtures(s.scene, s.shell, s.rooms, REPLY).scene.objects;
    const runs = o.filter((x) => x.procedural);
    expect(runs).toHaveLength(1);
    expect(runs[0].procedural!.use).toBe("island");
    expect(runs[0].dimensionsM[0]).toBeGreaterThan(2.2);
    expect(runs[0].procedural!.modules.map((m) => m.type)).toContain("sink");
    // Its fronts face the working side of the kitchen (the range is to the east).
    expect(facing(runs[0])).toBe("E");
  });

  it("uses the vanity model when its size fits, generated vanity cabinets when it doesn't", () => {
    const { out } = run();
    // The plan's vanity is 0.8 m: narrower than the model stretches to, so it's generated.
    const v = out.scene.objects.find((o) => o.procedural?.use === "vanity")!;
    expect(v.procedural!.modules.map((m) => m.type)).toContain("sink");
    expect(v.procedural!.cabinetColor).toBe("#4a4543");
    const wide = { ...PLAN, fixtures: PLAN.fixtures.map((f) => (f.kind === "vanity" ? { ...f, at: [560, 26] as [number, number], size_px: [110, 52] as [number, number] } : f)) };
    const s = setup(wide);
    const o = fitFixtures(s.scene, s.shell, s.rooms, REPLY).scene.objects;
    expect(o.find((x) => x.category === "vanity")?.assetId).toBe(FIXTURE_ASSETS.vanity);
  });

  it("is deterministic and leaves non-fixture objects alone", () => {
    const s = setup();
    const extra: SceneObject = { ...s.scene.objects[0], id: "00000000-0000-4000-8000-0000000000f1", assetId: "00000000-0000-4000-8000-000000003101", source: "agent", displayName: "Sofa" };
    const scene = { ...s.scene, objects: [...s.scene.objects, extra] };
    const a = fitFixtures(scene, s.shell, s.rooms, REPLY);
    const b = fitFixtures(scene, s.shell, s.rooms, REPLY);
    expect(a.scene.objects).toEqual(b.scene.objects);
    expect(a.scene.objects.find((o) => o.id === extra.id)).toEqual(extra);
    expect(new Set(a.scene.objects.map((o) => o.id)).size).toBe(a.scene.objects.length);
  });
});
