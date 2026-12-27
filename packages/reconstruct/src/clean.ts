import {
  convexHull,
  dedupe,
  dist,
  isRectilinear,
  median,
  orientPositive,
  pointInPolygon,
  polygonArea,
  projectOnSegment,
  removeCollinear,
  segmentsCross,
  selfIntersects,
  type P,
} from "./geom";

// Clean-up of model-traced room outlines, in plan pixels. Every change is
// reported in `warnings`; a room that can't be repaired fails the whole plan
// rather than producing a shell that isn't one.

/** Edges within this many degrees of an axis are snapped onto it. */
export const SNAP_DEG = 3;
/** Corners closer than this (per axis, across all rooms) are merged. */
export const MERGE_PX = 4;
/** Facing edges of neighbouring rooms this close are moved onto one line. */
export const GAP_PX = 6;
/** A self-intersecting outline is replaced by its hull only if that changes the area less than this. */
export const HULL_MAX_AREA_CHANGE = 0.1;

export type CleanRoom = { id: string; name?: string; polygon: P[] };
export type CleanResult =
  | { ok: true; polygons: Map<string, P[]>; warnings: string[] }
  | { ok: false; reason: string };

export function cleanRooms(rooms: CleanRoom[]): CleanResult {
  const warnings: string[] = [];
  const name = (r: CleanRoom) => r.name ?? r.id;
  const polys = new Map<string, P[]>();

  // 1. Per room: duplicates, near-duplicate corners, self-intersection, orientation, axis snap.
  for (const room of rooms) {
    let pts = dedupe(room.polygon.map((p) => [p[0], p[1]] as P));
    let merged = 0;
    for (let i = 0; pts.length > 3 && i < pts.length; ) {
      const j = (i + 1) % pts.length;
      if (dist(pts[i], pts[j]) <= MERGE_PX) {
        const mid: P = [(pts[i][0] + pts[j][0]) / 2, (pts[i][1] + pts[j][1]) / 2];
        pts = j === 0 ? [mid, ...pts.slice(1, -1)] : [...pts.slice(0, i), mid, ...pts.slice(j + 1)];
        merged++;
      } else i++;
    }
    if (merged) warnings.push(`${name(room)}: merged ${merged} near-duplicate corner(s).`);
    if (pts.length < 3) return { ok: false, reason: `${name(room)} has fewer than 3 distinct corners.` };
    if (selfIntersects(pts)) {
      const before = Math.abs(polygonArea(pts));
      const hull = convexHull(pts);
      const change = before > 0 ? Math.abs(polygonArea(hull) - before) / before : Infinity;
      if (!(change < HULL_MAX_AREA_CHANGE))
        return { ok: false, reason: `${name(room)}'s outline is self-intersecting and can't be repaired.` };
      warnings.push(
        `${name(room)}: self-intersecting outline replaced by its convex hull (area ${(change * 100).toFixed(1)}% different).`,
      );
      pts = hull;
    }
    pts = orientPositive(pts);
    const snapped = snapToAxes(pts);
    pts = snapped.polygon;
    if (snapped.count) warnings.push(`${name(room)}: snapped ${snapped.count} edge(s) within ${SNAP_DEG}° onto the axis.`);
    polys.set(room.id, pts);
  }

  // 2. Merge corners within MERGE_PX across rooms, one axis at a time so axis edges stay straight.
  const movedCorners = mergeCoordinates(polys);
  if (movedCorners) warnings.push(`Merged ${movedCorners} corner(s) within ${MERGE_PX} px of another room's.`);
  tidyAll(polys);

  // 3. Close gaps (and slivers of overlap) of up to GAP_PX between facing edges of neighbours.
  const gaps = closeGaps(polys);
  const nameOf = (id: string) => name(rooms.find((r) => r.id === id)!);
  for (const pair of gaps.closed) warnings.push(`Closed a gap of up to ${GAP_PX} px between ${nameOf(pair[0])} and ${nameOf(pair[1])}.`);
  for (const g of gaps.wide)
    warnings.push(
      `${nameOf(g.a)} and ${nameOf(g.b)} face each other across a ${Math.round(g.gap)} px gap (over ${GAP_PX} px, left open); their walls may clash.`,
    );
  tidyAll(polys);

  // 4. Overlaps: the larger room keeps the overlap.
  for (let i = 0; i < rooms.length; i++)
    for (let j = i + 1; j < rooms.length; j++) {
      const ra = rooms[i],
        rb = rooms[j];
      const a = polys.get(ra.id)!,
        b = polys.get(rb.id)!;
      const [big, small] = Math.abs(polygonArea(a)) >= Math.abs(polygonArea(b)) ? [ra, rb] : [rb, ra];
      const bigPoly = polys.get(big.id)!,
        smallPoly = polys.get(small.id)!;
      if (!isRectilinear(a) || !isRectilinear(b)) {
        if (polygonsOverlap(a, b))
          return { ok: false, reason: `${name(ra)} and ${name(rb)} overlap and aren't rectilinear, so they can't be split.` };
        continue;
      }
      const { overlap, loops } = rectilinearDifference(smallPoly, bigPoly);
      if (overlap < 0.5) continue;
      const outers = loops.filter((l) => polygonArea(l) > 0).sort((x, y) => polygonArea(y) - polygonArea(x));
      if (!outers.length) return { ok: false, reason: `${name(small)} lies entirely inside ${name(big)}.` };
      if (loops.some((l) => polygonArea(l) < 0))
        return { ok: false, reason: `${name(big)} sits inside ${name(small)}, leaving a hole.` };
      warnings.push(
        `${name(ra)} and ${name(rb)} overlapped by ${Math.round(overlap)} px²; gave the overlap to ${name(big)} (the larger room) and trimmed ${name(small)}.`,
      );
      if (outers.length > 1)
        warnings.push(`${name(small)} was split by the overlap; kept its largest piece and dropped ${outers.length - 1}.`);
      polys.set(small.id, outers[0]);
    }

  // 5. Final check.
  for (const room of rooms) {
    const p = removeCollinear(polys.get(room.id)!);
    if (p.length < 3 || selfIntersects(p) || polygonArea(p) < 1)
      return { ok: false, reason: `${name(room)}'s outline is degenerate after clean-up.` };
    polys.set(room.id, p);
  }
  return { ok: true, polygons: polys, warnings };
}

function tidyAll(polys: Map<string, P[]>) {
  for (const [id, p] of polys) polys.set(id, removeCollinear(p));
}

function snapToAxes(input: P[]) {
  const tan = Math.tan((SNAP_DEG * Math.PI) / 180);
  let pts = input.map((p) => [...p] as P);
  let count = 0;
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i],
        b = pts[(i + 1) % pts.length];
      const dx = Math.abs(b[0] - a[0]),
        dy = Math.abs(b[1] - a[1]);
      const axis = dy > 0 && dy <= tan * dx ? 1 : dx > 0 && dx <= tan * dy ? 0 : null;
      if (axis === null) continue;
      const v = (a[axis] + b[axis]) / 2;
      a[axis] = v;
      b[axis] = v;
      count++;
      changed = true;
    }
    pts = removeCollinear(pts);
    if (!changed) break;
  }
  return { polygon: pts, count };
}

/** Clusters each axis's corner coordinates (span ≤ MERGE_PX) onto their median. Returns corners moved. */
function mergeCoordinates(polys: Map<string, P[]>): number {
  let moved = 0;
  for (const axis of [0, 1] as const) {
    const values = [...polys.values()].flat().map((p) => p[axis]).sort((a, b) => a - b);
    const target = new Map<number, number>();
    for (let i = 0; i < values.length; ) {
      let j = i;
      while (j + 1 < values.length && values[j + 1] - values[i] <= MERGE_PX) j++;
      const m = median(values.slice(i, j + 1));
      for (let k = i; k <= j; k++) target.set(values[k], m);
      i = j + 1;
    }
    for (const p of polys.values())
      for (const q of p) {
        const t = target.get(q[axis])!;
        if (t !== q[axis]) {
          q[axis] = t;
          moved++;
        }
      }
  }
  return moved;
}

type AxisEdge = { room: string; i: number; coord: number; lo: number; hi: number; normal: number; len: number };

/** A gap wider than GAP_PX but under this, along a long shared run, gets a wall-clash warning. */
const WIDE_GAP_PX = 4 * GAP_PX;
const LONG_EDGE_PX = 30;

/**
 * Moves linked facing edges onto their length-weighted median line. Returns the
 * room pairs touched, and facing pairs left with a gap just over GAP_PX.
 */
function closeGaps(polys: Map<string, P[]>) {
  const touched = new Map<string, [string, string]>();
  const wide = new Map<string, { a: string; b: string; gap: number }>();
  for (const axis of [0, 1] as const) {
    // axis 1: horizontal edges (constant y); axis 0: vertical edges (constant x).
    const other = axis === 1 ? 0 : 1;
    const edges: AxisEdge[] = [];
    for (const [room, p] of polys)
      p.forEach((a, i) => {
        const b = p[(i + 1) % p.length];
        if (a[axis] !== b[axis] || a[other] === b[other]) return;
        const d = b[other] - a[other];
        // Inward normal of (dx, dy) is (-dy, dx): horizontal → sign(dx), vertical → -sign(dy).
        const normal = axis === 1 ? Math.sign(d) : -Math.sign(d);
        edges.push({ room, i, coord: a[axis], lo: Math.min(a[other], b[other]), hi: Math.max(a[other], b[other]), normal, len: Math.abs(d) });
      });
    const parent = edges.map((_, k) => k);
    const find = (k: number): number => (parent[k] === k ? k : (parent[k] = find(parent[k])));
    for (let x = 0; x < edges.length; x++)
      for (let y = x + 1; y < edges.length; y++) {
        const e = edges[x],
          f = edges[y];
        if (e.room === f.room || e.normal !== -f.normal) continue;
        const shared = Math.min(e.hi, f.hi) - Math.max(e.lo, f.lo);
        // f lies on e's outward side (−normal) by `gap`; negative means overlap.
        const gap = (e.coord - f.coord) * e.normal;
        if (gap > GAP_PX && gap <= WIDE_GAP_PX && shared >= LONG_EDGE_PX) {
          const [a, b] = [e.room, f.room].sort();
          wide.set(`${a}|${b}`, { a, b, gap });
        }
        if (Math.abs(e.coord - f.coord) > GAP_PX) continue;
        if (shared <= 1) continue;
        parent[find(x)] = find(y);
      }
    const groups = new Map<number, AxisEdge[]>();
    edges.forEach((e, k) => groups.set(find(k), [...(groups.get(find(k)) ?? []), e]));
    for (const group of groups.values()) {
      if (group.length < 2 || group.every((e) => e.coord === group[0].coord)) continue;
      const sorted = [...group].sort((a, b) => a.coord - b.coord);
      const total = sorted.reduce((s, e) => s + e.len, 0);
      let acc = 0,
        target = sorted[0].coord;
      for (const e of sorted) {
        acc += e.len;
        target = e.coord;
        if (acc >= total / 2) break;
      }
      for (const e of group) {
        if (e.coord === target) continue;
        const p = polys.get(e.room)!;
        p[e.i][axis] = target;
        p[(e.i + 1) % p.length][axis] = target;
      }
      const rooms = [...new Set(group.map((e) => e.room))].sort();
      for (let a = 0; a < rooms.length; a++)
        for (let b = a + 1; b < rooms.length; b++) touched.set(`${rooms[a]}|${rooms[b]}`, [rooms[a], rooms[b]]);
    }
  }
  return { closed: [...touched.values()], wide: [...wide.values()] };
}

/** Interiors overlap: edges cross, or a corner lies strictly inside the other room. */
function polygonsOverlap(a: P[], b: P[]): boolean {
  for (let i = 0; i < a.length; i++)
    for (let j = 0; j < b.length; j++)
      if (segmentsCross(a[i], a[(i + 1) % a.length], b[j], b[(j + 1) % b.length])) return true;
  const strictlyInside = (q: P, p: P[]) =>
    pointInPolygon(q, p) && p.every((v, k) => projectOnSegment(q, v, p[(k + 1) % p.length]).distance > 1e-6);
  return a.some((q) => strictlyInside(q, b)) || b.some((q) => strictlyInside(q, a));
}

/**
 * a \ b for rectilinear polygons, exactly, on the grid of both polygons' coordinates.
 * Returns the overlap area and the difference's boundary loops (holes negative).
 */
export function rectilinearDifference(a: P[], b: P[]): { overlap: number; loops: P[][] } {
  const uniq = (v: number[]) => [...new Set(v)].sort((x, y) => x - y);
  const xs = uniq([...a, ...b].map((p) => p[0])),
    ys = uniq([...a, ...b].map((p) => p[1]));
  let overlap = 0;
  const edges = new Map<string, [P, P]>();
  const key = (p: P, q: P) => `${p[0]},${p[1]}>${q[0]},${q[1]}`;
  const addEdge = (p: P, q: P) => {
    const rev = key(q, p);
    if (edges.has(rev)) edges.delete(rev);
    else edges.set(key(p, q), [p, q]);
  };
  for (let i = 0; i + 1 < xs.length; i++)
    for (let j = 0; j + 1 < ys.length; j++) {
      const c: P = [(xs[i] + xs[i + 1]) / 2, (ys[j] + ys[j + 1]) / 2];
      const inA = pointInPolygon(c, a),
        inB = pointInPolygon(c, b);
      if (inA && inB) overlap += (xs[i + 1] - xs[i]) * (ys[j + 1] - ys[j]);
      if (!inA || inB) continue;
      const p00: P = [xs[i], ys[j]],
        p10: P = [xs[i + 1], ys[j]],
        p11: P = [xs[i + 1], ys[j + 1]],
        p01: P = [xs[i], ys[j + 1]];
      addEdge(p00, p10);
      addEdge(p10, p11);
      addEdge(p11, p01);
      addEdge(p01, p00);
    }
  const from = new Map<string, [P, P][]>();
  for (const e of edges.values()) {
    const k = `${e[0][0]},${e[0][1]}`;
    from.set(k, [...(from.get(k) ?? []), e]);
  }
  const used = new Set<[P, P]>();
  const loops: P[][] = [];
  for (const start of edges.values()) {
    if (used.has(start)) continue;
    const loop: P[] = [];
    let e: [P, P] | undefined = start;
    while (e && !used.has(e)) {
      used.add(e);
      loop.push(e[0]);
      e = (from.get(`${e[1][0]},${e[1][1]}`) ?? []).find((n) => !used.has(n));
    }
    loops.push(removeCollinear(loop));
  }
  return { overlap, loops };
}
