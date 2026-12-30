import { describe, expect, it } from "vitest";
import type { Opening, Wall } from "@house/contracts";
import { boxCorners, boxesToGeometry, wallBoxes, DOOR_OPEN_DEG } from "./houseWalls";

const wall: Wall = { id: "11111111-1111-4111-8111-111111111111", fromXZ: [0, 0], toXZ: [4, 0], heightM: 2.7, thicknessM: 0.12 };
const door: Opening = { id: "22222222-2222-4222-8222-222222222222", wallId: wall.id, kind: "door", offsetM: 0.3, widthM: 0.8, bottomM: 0, heightM: 2.03 };
const window_: Opening = { id: "33333333-3333-4333-8333-333333333333", wallId: wall.id, kind: "window", offsetM: 2, widthM: 1.2, bottomM: 0.9, heightM: 1.2 };
const slider: Opening = { ...door, id: "44444444-4444-4444-8444-444444444444", offsetM: 1.5, widthM: 1.8, glazing: { panels: 2 } };

const interior = { plus: "bed", minus: "hall" };
const leafOf = (boxes: ReturnType<typeof wallBoxes>) => boxes.filter((b) => b.faces.every((f) => f === "leaf"));

describe("wallBoxes", () => {
  it("paints each face for the room it looks into and caps the top", () => {
    const boxes = wallBoxes({ wall, openings: [], sides: interior, doors: {} });
    const panels = boxes.filter((b) => b.faces[4] === "paint+");
    expect(panels).toHaveLength(1);
    // Box faces: +x, −x, +y, −y, +z (plus side), −z (minus side).
    expect(panels[0].faces).toEqual(["paint+", "paint+", "cap", "cap", "paint+", "paint-"]);
    expect(panels[0].w).toBeCloseTo(4, 9);
    expect(panels[0].h).toBeCloseTo(2.7, 9);
  });

  it("runs a baseboard along each room face, none on the outside", () => {
    const both = wallBoxes({ wall, openings: [], sides: interior, doors: {} }).filter((b) => b.faces[0].startsWith("trim"));
    expect(both.map((b) => b.faces[0]).sort()).toEqual(["trim+", "trim-"]);
    expect(both.find((b) => b.faces[0] === "trim+")!.z).toBeGreaterThan(0.06);
    expect(both.find((b) => b.faces[0] === "trim-")!.z).toBeLessThan(-0.06);
    const outside = wallBoxes({ wall, openings: [], sides: { plus: "bed", minus: null }, doors: {} }).filter((b) => b.faces[0].startsWith("trim"));
    expect(outside.map((b) => b.faces[0])).toEqual(["trim+"]);
  });

  it("cuts the door through once, frames it, and swings one leaf about 75° into its room", () => {
    for (const side of [1, -1] as const)
      for (const hinge of ["start", "end"] as const) {
        const boxes = wallBoxes({ wall, openings: [door], sides: interior, doors: { [door.id]: { into: side > 0 ? "bed" : "hall", side, hinge } } });
        // No wall below the door head inside the door's span.
        const inDoor = boxes.filter((b) => b.faces[4] === "paint+" && b.x - b.w / 2 < -2 + 1.1 - 1e-6 && b.x + b.w / 2 > -2 + 0.3 + 1e-6);
        expect(inDoor.every((b) => b.y - b.h / 2 >= 2.03 - 1e-6)).toBe(true);
        // No baseboard across the doorway.
        const trims = boxes.filter((b) => b.faces[0].startsWith("trim") && b.h < 0.2 && b.y < 0.2);
        expect(trims.every((b) => b.x + b.w / 2 <= -2 + 0.3 + 1e-6 || b.x - b.w / 2 >= -2 + 1.1 - 1e-6)).toBe(true);
        const leaves = leafOf(boxes);
        expect(leaves).toHaveLength(1);
        const leaf = leaves[0];
        expect(Math.abs(leaf.yaw!)).toBeCloseTo((DOOR_OPEN_DEG * Math.PI) / 180, 6);
        // The free edge swings out to the room's side of the wall.
        const zs = boxCorners(leaf).map((c) => c[2]);
        const far = side > 0 ? Math.max(...zs) : Math.min(...zs);
        expect(far * side).toBeGreaterThan(0.5);
        // Hinged at the chosen end of the opening.
        const hingeX = hinge === "start" ? -2 + 0.3 : -2 + 1.1;
        expect(Math.abs(leaf.pivot![0] - hingeX)).toBeLessThan(0.08);
        // Frame: two jambs and a head.
        expect(boxes.filter((b) => b.faces.every((f) => f === "casing")).length).toBe(3);
      }
  });

  it("frames windows and sliders with glass and a sill, no leaf", () => {
    const boxes = wallBoxes({ wall, openings: [window_], sides: { plus: "bed", minus: null }, doors: {} });
    expect(leafOf(boxes)).toHaveLength(0);
    expect(boxes.filter((b) => b.glass)).toHaveLength(1);
    expect(boxes.some((b) => b.faces.every((f) => f === "sill"))).toBe(true);
    // Wall stays below the sill and above the head.
    const under = boxes.filter((b) => b.faces[4] === "paint+" && Math.abs(b.x - (-2 + 2.6)) < 0.01);
    expect(under.map((b) => [b.y - b.h / 2, b.y + b.h / 2].map((v) => +v.toFixed(3)))).toEqual([
      [0, 0.9],
      [2.1, 2.7],
    ]);
    const s = wallBoxes({ wall, openings: [slider], sides: interior, doors: {} });
    expect(s.filter((b) => b.glass)).toHaveLength(2);
    expect(leafOf(s)).toHaveLength(0);
  });

  it("cutaway: only the low band, no frames, leaves or glass", () => {
    const boxes = wallBoxes({ wall, openings: [door, window_], sides: interior, doors: { [door.id]: { into: "bed", side: 1, hinge: "start" } }, maxY: 0.17 });
    expect(boxes.every((b) => b.y + b.h / 2 <= 0.17 + 1e-9)).toBe(true);
    expect(boxes.some((b) => b.glass || b.faces.includes("leaf") || b.faces.includes("casing"))).toBe(false);
    expect(boxes.some((b) => b.faces[0].startsWith("trim"))).toBe(true);
  });
});

describe("boxesToGeometry", () => {
  it("builds one geometry with one draw group per material, 12 triangles per box", () => {
    const boxes = wallBoxes({ wall, openings: [door], sides: interior, doors: { [door.id]: { into: "bed", side: 1, hinge: "start" } } }).filter((b) => !b.glass);
    const { geometry, keys } = boxesToGeometry(boxes);
    expect(new Set(keys).size).toBe(keys.length);
    expect(geometry.groups).toHaveLength(keys.length);
    expect(geometry.index!.count / 3).toBe(boxes.length * 12);
    expect(geometry.groups.reduce((n, g) => n + g.count, 0)).toBe(geometry.index!.count);
    expect(geometry.getAttribute("normal").count).toBe(boxes.length * 24);
  });
});
