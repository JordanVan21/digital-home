import { describe, expect, it } from "vitest";
import { cleanRooms } from "./clean";
import { polygonArea } from "./geom";

const rect = (x0: number, y0: number, x1: number, y1: number): [number, number][] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];
const ok = (out: ReturnType<typeof cleanRooms>) => {
  if (!out.ok) throw new Error(out.reason);
  return out;
};

describe("cleanRooms", () => {
  it("leaves a clean plan alone, with no warnings", () => {
    const out = ok(cleanRooms([{ id: "a", polygon: rect(0, 0, 100, 100) }, { id: "b", polygon: rect(100, 0, 200, 100) }]));
    expect(out.warnings).toEqual([]);
    expect(out.polygons.get("a")).toEqual(rect(0, 0, 100, 100));
  });

  it("drops a repeated closing vertex and orients every room positively", () => {
    const out = ok(cleanRooms([{ id: "a", polygon: [...rect(0, 0, 100, 100)].reverse().concat([[0, 100]]) }]));
    expect(out.polygons.get("a")).toHaveLength(4);
    expect(polygonArea(out.polygons.get("a")!)).toBeGreaterThan(0);
  });

  it("snaps edges within 3° to the axis but leaves a real diagonal", () => {
    const out = ok(cleanRooms([
      { id: "a", polygon: [[0, 0], [100, 4], [100, 100], [0, 100]] }, // 2.3°
      { id: "b", polygon: [[200, 0], [300, 0], [300, 100], [200, 60]] }, // 31°
    ]));
    const a = out.polygons.get("a")!;
    expect(new Set(a.map((p) => p[1])).size).toBe(2);
    expect(out.polygons.get("b")).toHaveLength(4);
    expect(out.warnings.some((w) => /snapped/i.test(w))).toBe(true);
  });

  it("splits an overlap in favour of the larger room", () => {
    const out = ok(cleanRooms([{ id: "big", polygon: rect(0, 0, 200, 200) }, { id: "small", polygon: rect(180, 0, 260, 80) }]));
    expect(out.polygons.get("big")).toEqual(rect(0, 0, 200, 200));
    expect(polygonArea(out.polygons.get("small")!)).toBeCloseTo(60 * 80);
    expect(out.warnings.some((w) => /overlap/i.test(w) && /small/.test(w))).toBe(true);
  });

  it("closes a 6 px gap but not a 10 px one", () => {
    const six = ok(cleanRooms([{ id: "a", polygon: rect(0, 0, 100, 100) }, { id: "b", polygon: rect(106, 0, 200, 100) }]));
    expect(six.polygons.get("a")![1][0]).toBe(six.polygons.get("b")![0][0]);
    const ten = ok(cleanRooms([{ id: "a", polygon: rect(0, 0, 100, 100) }, { id: "b", polygon: rect(110, 0, 200, 100) }]));
    expect(ten.polygons.get("b")![0][0]).toBe(110);
    expect(ten.warnings.some((w) => /10 px gap/.test(w) && /wall/i.test(w))).toBe(true);
    expect(six.warnings.some((w) => /px gap between/.test(w))).toBe(false);
  });

  it("carves a room swallowed by its neighbour out of it (see nested.test.ts), keeping both", () => {
    const out = ok(cleanRooms([{ id: "big", polygon: rect(0, 0, 200, 200) }, { id: "inner", polygon: rect(50, 50, 100, 100) }]));
    expect(out.carves).toEqual([{ outer: "big", inner: "inner", pieces: [] }]);
    expect(polygonArea(out.polygons.get("big")!) + polygonArea(out.polygons.get("inner")!)).toBeCloseTo(200 * 200);
  });
});
