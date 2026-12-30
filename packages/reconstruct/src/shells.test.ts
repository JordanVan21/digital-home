import { describe, expect, it } from "vitest";
import { classifySides, insetPolygon, type Side } from "./shells";

const rect = (x0: number, y0: number, x1: number, y1: number): [number, number][] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];

describe("classifySides", () => {
  it("splits an edge where it meets two neighbours and classifies each part", () => {
    const sides = classifySides(
      [
        { id: "liv", type: "living", outdoor: false, polygon: rect(0, 0, 100, 100) },
        { id: "din", type: "dining", outdoor: false, polygon: rect(100, 0, 200, 50) },
        { id: "bed", type: "bedroom", outdoor: false, polygon: rect(100, 50, 200, 100) },
      ],
      new Set(),
    );
    const right = sides.get("liv")!.filter((s) => s.a[0] === 100 && s.b[0] === 100);
    expect(right.map((s) => [s.neighbour, s.kind])).toEqual([
      ["din", "open"],
      ["bed", "wall"],
    ]);
    expect(sides.get("liv")!.filter((s) => s.neighbour === null).every((s) => s.kind === "wall")).toBe(true);
  });

  it("walls an open-plan pair that has a door between them", () => {
    const sides = classifySides(
      [
        { id: "liv", type: "living", outdoor: false, polygon: rect(0, 0, 100, 100) },
        { id: "din", type: "dining", outdoor: false, polygon: rect(100, 0, 200, 100) },
      ],
      new Set(["din|liv"]),
    );
    expect(sides.get("liv")!.find((s) => s.neighbour === "din")!.kind).toBe("wall");
  });

  it("leaves an outdoor room open except where it meets the house", () => {
    const sides = classifySides(
      [
        { id: "liv", type: "living", outdoor: false, polygon: rect(0, 0, 100, 100) },
        { id: "pat", type: "patio", outdoor: true, polygon: rect(0, 100, 100, 150) },
      ],
      new Set(),
    );
    const pat = sides.get("pat")!;
    expect(pat.filter((s) => s.kind === "wall").map((s) => s.neighbour)).toEqual(["liv"]);
  });
});

describe("insetPolygon", () => {
  it("moves walled sides in by half a wall and leaves open sides on the line", () => {
    const sides: Side[] = rect(0, 0, 4, 3).map((a, i, p) => ({
      a,
      b: p[(i + 1) % 4],
      neighbour: i === 1 ? "x" : null,
      kind: i === 1 ? "open" : "wall",
    }));
    const { polygon } = insetPolygon(sides, 0.06);
    const xs = polygon.map((p) => p[0]), ys = polygon.map((p) => p[1]);
    expect(Math.min(...xs)).toBeCloseTo(0.06);
    expect(Math.max(...xs)).toBeCloseTo(4);
    expect(Math.min(...ys)).toBeCloseTo(0.06);
    expect(Math.max(...ys)).toBeCloseTo(2.94);
  });
});
