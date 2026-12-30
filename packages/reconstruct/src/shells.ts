import type { Opening, PlanRoomType, RoomShell, Wall } from "@house/contracts";
import {
  add,
  bbox,
  cross,
  dedupe,
  dist,
  dot,
  inward,
  mul,
  projectOnSegment,
  removeCollinear,
  round,
  sub,
  unit,
  type P,
} from "./geom";

// Room outlines → RoomShells (CONTRACTS.md: metres, X right / Z forward, the
// floor is the interior polygon, walls sit outside it under the "inner"
// convention, each shell centred on its own bounding box).
//
// Plans are traced on wall centrelines. Each room edge is split into sides by
// neighbour; a walled side moves in by half a wall, so two rooms sharing a
// wall end up exactly one wall thickness apart with both walls on the shared
// centreline. Open sides (open-plan pairs, outdoor edges) stay on the line and
// get no wall.

export const WALL_M = 0.12;
export const CEILING_M = 2.44;
export const DOOR_HEIGHT_M = 2.03;
export const WINDOW_SILL_M = 0.9;
export const WINDOW_HEIGHT_M = 1.2;
/** Room types that open into each other with no wall unless a door says otherwise. */
export const OPEN_PLAN_TYPES: readonly PlanRoomType[] = ["living", "dining", "kitchen", "entry", "hall"];

export type Side = { a: P; b: P; neighbour: string | null; kind: "wall" | "open" };
export type SideRoom = { id: string; type: PlanRoomType; outdoor: boolean; polygon: P[] };

export const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** Explicit PlanIR edges by pairKey; they win over every default below. */
export type EdgeOverrides = Map<string, Side["kind"]>;

function sideKind(room: SideRoom, other: SideRoom | null, doorPairs: Set<string>, overrides: EdgeOverrides): Side["kind"] {
  if (!other) return room.outdoor ? "open" : "wall";
  const explicit = overrides.get(pairKey(room.id, other.id));
  if (explicit) return explicit;
  if (room.outdoor && other.outdoor) return "open";
  if (room.outdoor || other.outdoor) return "wall";
  const openPlan = OPEN_PLAN_TYPES.includes(room.type) && OPEN_PLAN_TYPES.includes(other.type);
  return openPlan && !doorPairs.has(pairKey(room.id, other.id)) ? "open" : "wall";
}

/** Splits every room edge into sides by neighbour (positively oriented polygons, pixels). */
export function classifySides(
  rooms: SideRoom[],
  doorPairs: Set<string>,
  overrides: EdgeOverrides = new Map(),
  epsPx = 0.5,
): Map<string, Side[]> {
  const out = new Map<string, Side[]>();
  for (const room of rooms) {
    const sides: Side[] = [];
    const p = room.polygon;
    p.forEach((a, i) => {
      const b = p[(i + 1) % p.length];
      const len = dist(a, b);
      const u = unit(sub(b, a));
      const spans: { t0: number; t1: number; id: string }[] = [];
      for (const other of rooms) {
        if (other.id === room.id) continue;
        const q = other.polygon;
        q.forEach((c, j) => {
          const d = q[(j + 1) % q.length];
          const v = sub(d, c);
          const lv = Math.hypot(...v);
          // Shared edges of two positive polygons run in opposite directions on one line.
          if (Math.abs(cross(u, v)) / lv > 1e-6 || dot(u, v) >= 0) return;
          if (Math.abs(cross(u, sub(c, a))) > epsPx) return;
          const tc = dot(sub(c, a), u),
            td = dot(sub(d, a), u);
          const t0 = Math.max(0, Math.min(tc, td)),
            t1 = Math.min(len, Math.max(tc, td));
          if (t1 - t0 > 1) spans.push({ t0, t1, id: other.id });
        });
      }
      spans.sort((x, y) => x.t0 - y.t0);
      const at = (t: number): P => add(a, mul(u, t));
      let t = 0;
      const push = (t0: number, t1: number, id: string | null) => {
        if (t1 - t0 <= 1e-6) return;
        const other = id ? rooms.find((r) => r.id === id)! : null;
        sides.push({ a: t0 === 0 ? a : at(t0), b: t1 === len ? b : at(t1), neighbour: id, kind: sideKind(room, other, doorPairs, overrides) });
      };
      for (const s of spans) {
        if (s.t1 <= t) continue;
        push(t, Math.max(t, s.t0), null);
        push(Math.max(t, s.t0), s.t1, s.id);
        t = s.t1;
      }
      push(t, len, null);
    });
    out.set(room.id, sides);
  }
  return out;
}

/** Traced-box minus interior along x and y (metres), from how much of each extreme side is walled. */
export function axisInsets(sides: Side[], half = WALL_M / 2): { x: number; y: number } {
  const box = bbox(sides.map((s) => s.a));
  const walledFraction = (axis: 0 | 1, value: number) => {
    let walled = 0,
      total = 0;
    for (const s of sides)
      if (Math.abs(s.a[axis] - value) < 1e-6 && Math.abs(s.b[axis] - value) < 1e-6) {
        total += dist(s.a, s.b);
        if (s.kind === "wall") walled += dist(s.a, s.b);
      }
    return total ? walled / total : 0;
  };
  return {
    x: half * (walledFraction(0, box.x0) + walledFraction(0, box.x1)),
    y: half * (walledFraction(1, box.y0) + walledFraction(1, box.y1)),
  };
}

/** Moves walled sides in by `half`; returns the interior polygon and each side's interior segment. */
export function insetPolygon(sides: Side[], half = WALL_M / 2) {
  const n = sides.length;
  const u = sides.map((s) => unit(sub(s.b, s.a)));
  const nrm = sides.map((s) => inward(sub(s.b, s.a)));
  const d = sides.map((s) => (s.kind === "wall" ? half : 0));
  const o = sides.map((s, i) => add(s.a, mul(nrm[i], d[i])));
  // Junction k joins side k-1's end to side k's start.
  const junction = (k: number): [P, P] => {
    const i = (k - 1 + n) % n;
    const c = cross(u[i], u[k]);
    if (Math.abs(c) < 1e-9) return [add(sides[k].a, mul(nrm[i], d[i])), add(sides[k].a, mul(nrm[k], d[k]))];
    const t = cross(sub(o[k], o[i]), u[k]) / c;
    const p = add(o[i], mul(u[i], t));
    return [p, p];
  };
  const js = sides.map((_, k) => junction(k));
  const segments = sides.map((_, k) => ({ s: js[k][1], e: js[(k + 1) % n][0] }));
  const polygon = removeCollinear(dedupe(js.flatMap(([p1, p2]) => (dist(p1, p2) > 1e-9 ? [p1, p2] : [p1]))));
  return { polygon, segments, inward: nrm, dirs: u };
}

export type ShellOpening = {
  kind: "door" | "window" | "slider";
  /** Same frame as the sides (metres). */
  at: P;
  widthM: number;
  id: string;
};

export type BuiltShell = {
  shell: RoomShell;
  /** Bounding-box centre of the interior, in the sides' frame; the room's placement. */
  centre: P;
  /** Wall id per side index (walled sides only). */
  wallBySide: Map<number, string>;
  /** Opening id → placed, or null when no wall of this room was near it. */
  placed: Map<string, boolean>;
  /** Openings that had to be narrowed or slid along their wall to fit it. */
  adjusted: Map<string, "narrowed" | "shifted">;
  areaM2: number;
};

/** Snap distance for an opening to a wall centreline. */
export const OPENING_SNAP_M = 0.3;

export function buildShell(args: {
  id: string;
  sourceId: string;
  sides: Side[];
  wallId: (sideIndex: number) => string;
  openings: ShellOpening[];
}): BuiltShell {
  const half = WALL_M / 2;
  const { sides } = args;
  const { polygon, segments, inward: nrm, dirs } = insetPolygon(sides, half);
  const box = bbox(polygon);
  const centre: P = [(box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2];
  const local = (p: P): [number, number] => [round(p[0] - centre[0]), round(p[1] - centre[1])];

  const walls: Wall[] = [];
  const wallBySide = new Map<number, string>();
  const centreLines: { id: string; a: P; b: P }[] = [];
  sides.forEach((side, i) => {
    if (side.kind !== "wall") return;
    const prev = (i - 1 + sides.length) % sides.length,
      next = (i + 1) % sides.length;
    let a = sub(segments[i].s, mul(nrm[i], half));
    let b = sub(segments[i].e, mul(nrm[i], half));
    // Convex corner between two walls: extend to the traced corner so centrelines meet.
    if (sides[prev].kind === "wall" && cross(dirs[prev], dirs[i]) > 1e-9) a = sub(a, mul(dirs[i], half));
    if (sides[next].kind === "wall" && cross(dirs[i], dirs[next]) > 1e-9) b = add(b, mul(dirs[i], half));
    if (dist(a, b) < 1e-6) return;
    const id = args.wallId(i);
    wallBySide.set(i, id);
    centreLines.push({ id, a, b });
    walls.push({ id, fromXZ: local(a), toXZ: local(b), heightM: CEILING_M, thicknessM: WALL_M });
  });

  const openings: Opening[] = [];
  const placed = new Map<string, boolean>();
  const adjusted = new Map<string, "narrowed" | "shifted">();
  for (const o of args.openings) {
    let best: { id: string; along: number; len: number; distance: number } | null = null;
    for (const w of centreLines) {
      const pr = projectOnSegment(o.at, w.a, w.b);
      if (pr.along < -OPENING_SNAP_M || pr.along > pr.len + OPENING_SNAP_M) continue;
      if (!best || pr.distance < best.distance) best = { id: w.id, ...pr };
    }
    if (!best || best.distance > OPENING_SNAP_M) {
      placed.set(o.id, false);
      continue;
    }
    const wall = walls.find((w) => w.id === best!.id)!;
    const len = Math.hypot(wall.toXZ[0] - wall.fromXZ[0], wall.toXZ[1] - wall.fromXZ[1]);
    const width = round(Math.min(o.widthM, len));
    const offset = round(Math.max(0, Math.min(best.along - width / 2, len - width)));
    if (width < o.widthM - 0.005) adjusted.set(o.id, "narrowed");
    else if (Math.abs(offset - (best.along - width / 2)) > 0.01) adjusted.set(o.id, "shifted");
    const isWindow = o.kind === "window";
    openings.push({
      id: o.id,
      wallId: wall.id,
      kind: isWindow ? "window" : "door",
      offsetM: offset,
      widthM: width,
      bottomM: isWindow ? WINDOW_SILL_M : 0,
      heightM: isWindow ? WINDOW_HEIGHT_M : DOOR_HEIGHT_M,
      ...(o.kind === "slider" ? { glazing: { panels: 2 } } : {}),
    });
    placed.set(o.id, true);
  }

  const localPolygon = polygon.map(local);
  let area = 0;
  localPolygon.forEach((p, i) => {
    const q = localPolygon[(i + 1) % localPolygon.length];
    area += (p[0] * q[1] - q[0] * p[1]) / 2;
  });
  const shell: RoomShell = {
    id: args.id,
    sourceScanId: args.sourceId,
    coordinateVersion: 1,
    floor: { polygonXZ: localPolygon, elevationY: 0 },
    walls,
    openings,
    ceilingHeightM: CEILING_M,
  };
  return { shell, centre, wallBySide, placed, adjusted, areaM2: area };
}
