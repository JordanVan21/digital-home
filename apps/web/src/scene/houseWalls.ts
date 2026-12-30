import type { Opening, Wall } from "@house/contracts";
import { BufferAttribute, BufferGeometry } from "three";
import { wallPanels } from "./wallGeometry";

// House view walls (AGE-63) as plain boxes in the wall's own frame: x along the
// wall (centred), y up from the floor, +z towards the wall's plus side (normal
// (−dz, dx)). Each face names a material: "paint+" / "paint-" (the room on that
// side), "trim±" (baseboards), "cap", "casing" (door frames), "leaf", "frame"
// (window frames), "sill", "slab", "threshold". Glass panes are flagged.

export const DOOR_OPEN_DEG = 75;
export const FOOTING_M = 0.16;
const BASEBOARD = { h: 0.09, d: 0.012 };
const CASING = { w: 0.07, lining: 0.02, proud: 0.015 };
const LEAF_T = 0.04;
const FRAME = 0.05;

/** Face order matches three's BoxGeometry: +x, −x, +y, −y, +z, −z. */
export type Face = string;
export type Box = {
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  d: number;
  faces: [Face, Face, Face, Face, Face, Face];
  /** Rotation about +Y (radians) around `pivot` (wall frame XZ). */
  yaw?: number;
  pivot?: [number, number];
  glass?: boolean;
};
export type DoorSwing = { into: string | null; side: 1 | -1; hinge: "start" | "end" };

const all = (f: Face): Box["faces"] => [f, f, f, f, f, f];
const box = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, faces: Box["faces"], extra: Partial<Box> = {}): Box => ({
  x: (x0 + x1) / 2,
  y: (y0 + y1) / 2,
  z: (z0 + z1) / 2,
  w: x1 - x0,
  h: y1 - y0,
  d: z1 - z0,
  faces,
  ...extra,
});

/**
 * Every box of one merged wall. `sides` names the room on each face (null:
 * outside the apartment), `doors` the swing of each swinging door. With `maxY`
 * (the cutaway band) only what lies below it, and no frames, leaves or glass.
 */
export function wallBoxes(args: {
  wall: Wall;
  openings: readonly Opening[];
  sides: { plus: string | null; minus: string | null };
  doors: Readonly<Record<string, DoorSwing>>;
  maxY?: number;
}): Box[] {
  const { wall, openings, sides } = args;
  const length = Math.hypot(wall.toXZ[0] - wall.fromXZ[0], wall.toXZ[1] - wall.fromXZ[1]);
  const height = Math.min(wall.heightM, args.maxY ?? Infinity);
  const low = args.maxY !== undefined;
  const t = wall.thicknessM,
    half = t / 2,
    L = -length / 2;
  const out: Box[] = [];
  const bodyFaces: Box["faces"] = ["paint+", "paint+", "cap", "cap", "paint+", "paint-"];

  // The wall itself, around its openings; a footing hides the slab edge below the floor.
  const panels = wallPanels(length, height, openings);
  for (const p of panels) out.push(box(L + p.s0, L + p.s1, p.y0, p.y1, -half, half, bodyFaces));
  out.push(box(L, -L, -FOOTING_M, 0, -half, half, all("slab")));

  // Baseboards on each room face, broken at doors and floor-level openings.
  for (const [sign, room] of [
    [1, sides.plus],
    [-1, sides.minus],
  ] as const) {
    if (!room) continue;
    const key = sign > 0 ? "trim+" : "trim-";
    const z0 = sign > 0 ? half : -half - BASEBOARD.d,
      z1 = sign > 0 ? half + BASEBOARD.d : -half;
    for (const p of panels.filter((q) => q.y0 === 0))
      out.push(box(L + p.s0, L + p.s1, 0, Math.min(BASEBOARD.h, height), z0, z1, all(key)));
  }

  for (const o of openings) {
    const x0 = L + o.offsetM,
      x1 = x0 + o.widthM;
    const floorLevel = o.bottomM <= 0.01;
    if (floorLevel) out.push(box(x0, x1, 0, Math.min(0.012, height), -half, half, all("threshold")));
    if (low) continue;
    const top = o.bottomM + o.heightM;
    const glazed = o.kind === "window" || !!o.glazing;
    if (o.kind === "opening") continue;
    if (!glazed) {
      // Door: lined jambs and a head with casings proud of both faces, then the leaf.
      const z0 = -half - CASING.proud,
        z1 = half + CASING.proud;
      out.push(box(x0 - CASING.w + CASING.lining, x0 + CASING.lining, 0, top + CASING.lining, z0, z1, all("casing")));
      out.push(box(x1 - CASING.lining, x1 + CASING.w - CASING.lining, 0, top + CASING.lining, z0, z1, all("casing")));
      out.push(box(x0 - CASING.w + CASING.lining, x1 + CASING.w - CASING.lining, top - CASING.lining, top + CASING.w - CASING.lining, z0, z1, all("casing")));
      const swing = args.doors[o.id];
      if (!swing) continue;
      const clear0 = x0 + CASING.lining,
        clear1 = x1 - CASING.lining;
      const leafW = clear1 - clear0 - 0.006;
      const dir = swing.hinge === "start" ? 1 : -1;
      const hingeX = swing.hinge === "start" ? clear0 + 0.003 : clear1 - 0.003;
      // The leaf rests on the room-side face of the frame, hinged there.
      const hz = swing.side * (half - LEAF_T / 2);
      const a = dir > 0 ? hingeX : hingeX - leafW,
        b = dir > 0 ? hingeX + leafW : hingeX;
      const theta = (DOOR_OPEN_DEG * Math.PI) / 180;
      // Ry(φ) takes the leaf's +x run to z = −dir·sinφ; open towards `side`.
      const yaw = -swing.side * dir * theta;
      const leafTop = top - CASING.lining - 0.008;
      out.push(box(a, b, 0.012, leafTop, hz - LEAF_T / 2, hz + LEAF_T / 2, all("leaf"), { yaw, pivot: [hingeX, hz] }));
      // Lever handles on both faces near the free edge.
      const hx = dir > 0 ? hingeX + leafW - 0.07 : hingeX - leafW + 0.07;
      out.push(box(hx - 0.06, hx + 0.06, 0.99, 1.01, hz - LEAF_T / 2 - 0.05, hz + LEAF_T / 2 + 0.05, all("metal"), { yaw, pivot: [hingeX, hz] }));
      continue;
    }
    // Window or slider: frame, mullions, glass; windows get an inside sill.
    const fz0 = -t * 0.35,
      fz1 = t * 0.35;
    out.push(box(x0, x0 + FRAME, o.bottomM, top, fz0, fz1, all("frame")));
    out.push(box(x1 - FRAME, x1, o.bottomM, top, fz0, fz1, all("frame")));
    out.push(box(x0, x1, top - FRAME, top, fz0, fz1, all("frame")));
    out.push(box(x0, x1, o.bottomM, o.bottomM + FRAME, fz0, fz1, all("frame")));
    const panes = o.glazing?.panels ?? (o.kind === "window" ? (o.widthM > 1.6 ? 2 : 1) : o.widthM > 2.4 ? 3 : 2);
    const inner = o.widthM - 2 * FRAME;
    for (let i = 1; i < panes; i++) {
      const mx = x0 + FRAME + (inner * i) / panes;
      out.push(box(mx - FRAME * 0.4, mx + FRAME * 0.4, o.bottomM, top, fz0 * 0.8, fz1 * 0.8, all("frame")));
    }
    for (let i = 0; i < panes; i++) {
      const p0 = x0 + FRAME + (inner * i) / panes,
        p1 = x0 + FRAME + (inner * (i + 1)) / panes;
      out.push(box(p0, p1, o.bottomM + FRAME, top - FRAME, -0.003, 0.003, all("glass"), { glass: true }));
    }
    if (o.kind === "window")
      for (const [sign, room] of [
        [1, sides.plus],
        [-1, sides.minus],
      ] as const)
        if (room) {
          const z0 = sign > 0 ? half - 0.01 : -half - 0.05,
            z1 = sign > 0 ? half + 0.05 : -half + 0.01;
          out.push(box(x0 - 0.04, x1 + 0.04, o.bottomM - 0.03, o.bottomM, z0, z1, all("sill")));
        }
  }
  return out;
}

/** The eight corners of a box in the wall frame, after its yaw about the pivot. */
export function boxCorners(b: Box): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (const sx of [-1, 1])
    for (const sy of [-1, 1])
      for (const sz of [-1, 1]) {
        let x = b.x + (sx * b.w) / 2,
          z = b.z + (sz * b.d) / 2;
        if (b.yaw && b.pivot) {
          const dx = x - b.pivot[0],
            dz = z - b.pivot[1],
            c = Math.cos(b.yaw),
            s = Math.sin(b.yaw);
          x = b.pivot[0] + dx * c + dz * s;
          z = b.pivot[1] - dx * s + dz * c;
        }
        out.push([x, b.y + (sy * b.h) / 2, z]);
      }
  return out;
}

// Face: [normal, the four corner sign triples (counter-clockwise from outside)].
const FACES: [[number, number, number], [number, number, number][]][] = [
  [[1, 0, 0], [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]]],
  [[-1, 0, 0], [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]]],
  [[0, 1, 0], [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]]],
  [[0, -1, 0], [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]]],
  [[0, 0, 1], [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]]],
  [[0, 0, -1], [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]]],
];

/**
 * One BufferGeometry for many boxes, with one draw group per material key
 * (`keys[i]` is group i's material). UVs are in metres, for tiling textures.
 */
export function boxesToGeometry(boxes: readonly Box[]): { geometry: BufferGeometry; keys: string[] } {
  const buckets = new Map<string, { box: Box; face: number }[]>();
  for (const b of boxes)
    b.faces.forEach((key, face) => {
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key)!.push({ box: b, face });
    });
  const keys = [...buckets.keys()];
  const quads = keys.reduce((n, k) => n + buckets.get(k)!.length, 0);
  const position = new Float32Array(quads * 12),
    normal = new Float32Array(quads * 12),
    uv = new Float32Array(quads * 8),
    index = new Uint32Array(quads * 6);
  const geometry = new BufferGeometry();
  let q = 0;
  keys.forEach((key, g) => {
    const start = q * 6;
    for (const { box: b, face } of buckets.get(key)!) {
      const [n, corners] = FACES[face];
      const c = Math.cos(b.yaw ?? 0),
        s = Math.sin(b.yaw ?? 0);
      const rot = (x: number, z: number): [number, number] => {
        if (!b.yaw || !b.pivot) return [x, z];
        const dx = x - b.pivot[0],
          dz = z - b.pivot[1];
        return [b.pivot[0] + dx * c + dz * s, b.pivot[1] - dx * s + dz * c];
      };
      const [nx, nz] = b.yaw ? [n[0] * c + n[2] * s, -n[0] * s + n[2] * c] : [n[0], n[2]];
      corners.forEach(([sx, sy, sz], k) => {
        const [x, z] = rot(b.x + (sx * b.w) / 2, b.z + (sz * b.d) / 2);
        const y = b.y + (sy * b.h) / 2;
        position.set([x, y, z], (q * 4 + k) * 3);
        normal.set([nx, n[1], nz], (q * 4 + k) * 3);
        // Planar UVs: along the wall and up for side faces, x/z for top and bottom.
        uv.set(n[1] !== 0 ? [x, z] : [n[0] !== 0 ? z : x, y], (q * 4 + k) * 2);
      });
      index.set([q * 4, q * 4 + 1, q * 4 + 2, q * 4, q * 4 + 2, q * 4 + 3], q * 6);
      q++;
    }
    geometry.addGroup(start, q * 6 - start, g);
  });
  geometry.setAttribute("position", new BufferAttribute(position, 3));
  geometry.setAttribute("normal", new BufferAttribute(normal, 3));
  geometry.setAttribute("uv", new BufferAttribute(uv, 2));
  geometry.setIndex(new BufferAttribute(index, 1));
  geometry.computeBoundingSphere();
  geometry.computeBoundingBox();
  return { geometry, keys };
}
