import { describe, expect, it } from "vitest";
import { FLOOR_FINISHES, WALL_PAINTS, isFloorFinish } from "./finishes";
import { SceneObjectSchema } from "./schemas";
import { fixtureScene } from "./fixtures";

describe("floor finishes and wall paints", () => {
  it("keeps the original wood finishes and adds tile, carpet, stone, concrete and more woods", () => {
    for (const id of ["oak", "honey", "walnut"]) expect(isFloorFinish(id)).toBe(true);
    for (const id of ["maple", "grey-oak", "dark-walnut", "tile-light", "tile-dark", "tile-hex", "carpet-light", "carpet-dark", "stone", "concrete"])
      expect(isFloorFinish(id)).toBe(true);
    expect(isFloorFinish("lava")).toBe(false);
    for (const f of Object.values(FLOOR_FINISHES)) {
      expect(f.label.length).toBeGreaterThan(2);
      expect(["wood", "tile", "carpet", "stone"]).toContain(f.family);
    }
  });
  it("has a handful of six-digit wall paint swatches with names", () => {
    expect(WALL_PAINTS.length).toBeGreaterThanOrEqual(6);
    for (const p of WALL_PAINTS) {
      expect(p.hex).toMatch(/^#[0-9a-f]{6}$/);
      expect(p.name.length).toBeGreaterThan(2);
    }
    expect(new Set(WALL_PAINTS.map((p) => p.hex)).size).toBe(WALL_PAINTS.length);
  });
});

describe("procedural cabinetry on scene objects (additive)", () => {
  const object = { ...fixtureScene.objects[0], assetId: null, category: "cabinets" };
  const run = {
    kind: "cabinetRun",
    use: "kitchen",
    style: "shaker",
    cabinetColor: "#f5f5f3",
    counter: { finish: "quartz", colorHex: "#eeeeec" },
    backsplash: { kind: "tile", colorHex: "#ffffff" },
    modules: [
      { type: "drawers", widthM: 0.45, upper: true },
      { type: "sink", widthM: 0.8, upper: false },
      { type: "dishwasher", widthM: 0.6, upper: true },
    ],
  };
  it("accepts a cabinet run and keeps it through a parse", () => {
    const parsed = SceneObjectSchema.parse({ ...object, procedural: run });
    expect(parsed.procedural).toEqual(run);
  });
  it("still parses objects without it (scanned rooms) and rejects bad runs", () => {
    expect(SceneObjectSchema.parse(object).procedural).toBeUndefined();
    expect(SceneObjectSchema.safeParse({ ...object, procedural: { ...run, style: "gothic" } }).success).toBe(false);
    expect(SceneObjectSchema.safeParse({ ...object, procedural: { ...run, modules: [] } }).success).toBe(false);
    expect(SceneObjectSchema.safeParse({ ...object, procedural: { ...run, counter: { finish: "marble", colorHex: "#ffffff" } } }).success).toBe(false);
    expect(SceneObjectSchema.safeParse({ ...object, procedural: { ...run, cabinetColor: "white" } }).success).toBe(false);
  });
});
