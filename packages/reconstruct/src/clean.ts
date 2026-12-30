import {
  bbox,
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

// Clean-up of model-traced room outlines, in plan pixels. The structure prompt
// (Task 3) should ask for wall centrelines; interior tracing (rooms stopping at
// the wall's inner face) is tolerated: partitions up to `partitionPx` collapse
// onto their centre line. Every change is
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
/** A room at least this share inside a bigger one is a zone or closet traced within it: carve it out. */
export const NEST_FRACTION = 0.9;

export type CleanRoom = { id: string; name?: string; polygon: P[] };
/**
 * A nested room carved out of its container. `pieces` are extra room ids,
 * present only when the carve cut the container into several parts (the
 * largest part keeps the container's id); `names` holds their names.
 */
export type Carve = { outer: string; inner: string; pieces: string[] };
export type CleanResult =
  | { ok: true; polygons: Map<string, P[]>; warnings: string[]; carves: Carve[]; names?: Map<string, string> }
  | { ok: false; reason: string };

export type CleanOptions = {
  /**
   * Largest real gap between facing rooms that is treated as one wall drawn as
   * a band (interior-traced rooms) and collapsed onto its centre line. assemble
   * passes max(GAP_PX, 0.35 m in px at a provisional scale). Default GAP_PX.
   */
  partitionPx?: number;
  /** Carve nested rooms out of their containers (default true); false rejects them as before. */
  carveNested?: boolean;
};

export function cleanRooms(rooms: CleanRoom[], opts: CleanOptions = {}): CleanResult {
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

  // 3. Close gaps, overlap slivers and wall-thickness partitions between facing edges of neighbours.
  const partitionPx = Math.max(GAP_PX, opts.partitionPx ?? GAP_PX);
  const gaps = closeGaps(polys, partitionPx);
  const nameOf = (id: string) => name(rooms.find((r) => r.id === id)!);
  for (const g of gaps.closed)
    warnings.push(
      g.gap <= GAP_PX
        ? `Closed a gap of ${Math.round(g.gap)} px between ${nameOf(g.a)} and ${nameOf(g.b)}.`
        : `Collapsed a ${Math.round(g.gap)} px wall-thickness gap between ${nameOf(g.a)} and ${nameOf(g.b)} onto one shared wall.`,
    );
  for (const g of gaps.wide)
    warnings.push(
      `${nameOf(g.a)} and ${nameOf(g.b)} face each other across a ${Math.round(g.gap)} px gap, wider than a wall (missing room or bad trace?); left as is, so their walls may clash.`,
    );
  tidyAll(polys);

  // 4. Overlaps. A room (≥ NEST_FRACTION) inside a bigger one is carved out
  // of it, keeping both; otherwise the larger room keeps the overlap.
  const carves: Carve[] = [];
  const pieceNames = new Map<string, string>();
  const takenIds = new Set(rooms.map((r) => r.id));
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
      const share = overlap / Math.abs(polygonArea(smallPoly));
      if (opts.carveNested !== false && share >= NEST_FRACTION) {
        const cut = carveOut(bigPoly, smallPoly, partitionPx);
        if (!cut.ok) return { ok: false, reason: `${name(small)} lies inside ${name(big)}, and ${cut.reason}` };
        const [keep, ...rest] = cut.outer;
        polys.set(big.id, keep);
        polys.set(small.id, cut.inner);
        const pieces = rest.map((poly, k) => {
          let id = `${big.id}~${k + 2}`;
          while (takenIds.has(id)) id += "'";
          takenIds.add(id);
          polys.set(id, poly);
          pieceNames.set(id, `${name(big)} (part ${k + 2})`);
          return id;
        });
        carves.push({ outer: big.id, inner: small.id, pieces });
        const shape = keep.length === 4 ? "is now a rectangle" : `now has ${keep.length} corners`;
        warnings.push(
          `${name(small)} lay inside ${name(big)} (${Math.round(share * 100)}%); carved it out of ${name(big)}, which ${shape}.`,
          ...cut.notes.map((n) => `${name(small)} in ${name(big)}: ${n}`),
        );
        if (pieces.length)
          warnings.push(
            `The carve split ${name(big)} into ${pieces.length + 1} parts; kept each as its own room (${pieces.map((p) => pieceNames.get(p)).join(", ")}).`,
          );
        continue;
      }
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
  for (const room of [...rooms, ...[...pieceNames].map(([id, n]) => ({ id, name: n }))]) {
    const p = removeCollinear(polys.get(room.id)!);
    if (p.length < 3 || selfIntersects(p) || polygonArea(p) < 1)
      return { ok: false, reason: `${room.name ?? room.id}'s outline is degenerate after clean-up (too thin, or collapsed by gap closing).` };
    polys.set(room.id, p);
  }
  return { ok: true, polygons: polys, warnings, carves, ...(pieceNames.size ? { names: pieceNames } : {}) };
}

type CarveResult = { ok: true; outer: P[][]; inner: P[]; notes: string[] } | { ok: false; reason: string };

/**
 * outer \ inner for a rectilinear room nested in another. The inner room's
 * edges within `tolPx` of a parallel container wall snap onto it first (no
 * slivers); an inner room touching no container wall is stretched to the
 * nearest one, since a polygon can't hold a hole. Returns the container's
 * parts, largest first, and the (possibly adjusted) inner room.
 */
function carveOut(outer: P[], innerIn: P[], tolPx: number): CarveResult {
  const notes: string[] = [];
  let inner = snapOnto(innerIn, outer, tolPx);
  if (inner !== innerIn) notes.push(`snapped its edges onto the walls within ${Math.round(tolPx)} px.`);
  let diff = rectilinearDifference(outer, inner);
  if (diff.loops.some((l) => polygonArea(l) < 0)) {
    const grown = growToNearestWall(inner, outer);
    if (!grown) return { ok: false, reason: "touches none of its walls." };
    inner = rectilinearBoolean(inner, grown.rect, (a, b) => a || b).loops.find((l) => polygonArea(l) > 0)!;
    notes.push(`it touched none of the walls, so it was stretched ${Math.round(grown.gap)} px to the nearest wall.`);
    diff = rectilinearDifference(outer, inner);
    if (diff.loops.some((l) => polygonArea(l) < 0)) return { ok: false, reason: "carving it out would leave a hole." };
  }
  const parts = diff.loops.filter((l) => polygonArea(l) > 0).sort((x, y) => polygonArea(y) - polygonArea(x));
  const kept = parts.filter((l, k) => {
    const b = bbox(l);
    const sliver = k > 0 && Math.min(b.x1 - b.x0, b.y1 - b.y0) <= tolPx;
    if (sliver) notes.push(`dropped a ${Math.round(Math.min(b.x1 - b.x0, b.y1 - b.y0))} px sliver of the container left by the carve.`);
    return !sliver;
  });
  if (!kept.length) return { ok: false, reason: "nothing of the container would be left." };
  return { ok: true, outer: kept, inner, notes };
}

/** Moves inner's axis lines onto a parallel container edge within tol that runs alongside them. */
function snapOnto(inner: P[], outer: P[], tol: number): P[] {
  let out = inner;
  for (const axis of [0, 1] as const) {
    const other = axis === 0 ? 1 : 0;
    const b = bbox(out);
    const [lo, hi] = axis === 0 ? [b.y0, b.y1] : [b.x0, b.x1];
    const lines = outer
      .map((a, i) => [a, outer[(i + 1) % outer.length]] as const)
      .filter(([a, c]) => a[axis] === c[axis] && Math.min(hi, Math.max(a[other], c[other])) - Math.max(lo, Math.min(a[other], c[other])) > 1)
      .map(([a]) => a[axis]);
    const target = new Map<number, number>();
    for (const v of new Set(out.map((p) => p[axis]))) {
      const near = lines.filter((c) => c !== v && Math.abs(c - v) <= tol).sort((x, y) => Math.abs(x - v) - Math.abs(y - v))[0];
      if (near !== undefined) target.set(v, near);
    }
    if (!target.size) continue;
    const moved = removeCollinear(out.map((p) => {
      const q: P = [p[0], p[1]];
      q[axis] = target.get(p[axis]) ?? p[axis];
      return q;
    }));
    if (moved.length >= 3 && !selfIntersects(moved) && polygonArea(moved) > 0) out = moved;
  }
  return out;
}

/** The strip from inner's bounding box to the closest container wall it faces. */
function growToNearestWall(inner: P[], outer: P[]): { rect: P[]; gap: number } | null {
  const b = bbox(inner);
  let best: { rect: P[]; gap: number } | null = null;
  const consider = (gap: number, rect: P[]) => {
    if (gap > 0 && (!best || gap < best.gap)) best = { rect, gap };
  };
  outer.forEach((a, i) => {
    const c = outer[(i + 1) % outer.length];
    if (a[0] === c[0] && Math.min(b.y1, Math.max(a[1], c[1])) - Math.max(b.y0, Math.min(a[1], c[1])) > 0) {
      const x = a[0];
      if (x >= b.x1) consider(x - b.x1, [[b.x1, b.y0], [x, b.y0], [x, b.y1], [b.x1, b.y1]]);
      if (x <= b.x0) consider(b.x0 - x, [[x, b.y0], [b.x0, b.y0], [b.x0, b.y1], [x, b.y1]]);
    }
    if (a[1] === c[1] && Math.min(b.x1, Math.max(a[0], c[0])) - Math.max(b.x0, Math.min(a[0], c[0])) > 0) {
      const y = a[1];
      if (y >= b.y1) consider(y - b.y1, [[b.x0, b.y1], [b.x1, b.y1], [b.x1, y], [b.x0, y]]);
      if (y <= b.y0) consider(b.y0 - y, [[b.x0, y], [b.x1, y], [b.x1, b.y0], [b.x0, b.y0]]);
    }
  });
  return best;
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

/** Facing rooms this far apart along at least this much edge get a wall-clash warning. */
const LONG_EDGE_PX = 30;

type Gap = { a: string; b: string; gap: number };

/**
 * Links facing edges of different rooms: any pair within GAP_PX (gap or
 * overlap sliver), and any real gap up to `partitionPx` (a wall drawn as a
 * band, i.e. interior-traced rooms). Each linked group moves onto the centre
 * line between its two sides. Returns the pairs closed, and pairs left facing
 * across a wider empty gap (no room in between).
 */
function closeGaps(polys: Map<string, P[]>, partitionPx: number) {
  const closed = new Map<string, Gap>();
  const wide = new Map<string, Gap>();
  const record = (m: Map<string, Gap>, x: string, y: string, gap: number) => {
    const [a, b] = [x, y].sort();
    const k = `${a}|${b}`;
    if (!m.has(k) || m.get(k)!.gap < gap) m.set(k, { a, b, gap });
  };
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
        const lo = Math.max(e.lo, f.lo),
          hi = Math.min(e.hi, f.hi);
        if (hi - lo <= 1) continue;
        // f lies on e's outward side (−normal) by `gap`; negative means overlap.
        const gap = (e.coord - f.coord) * e.normal;
        if (Math.abs(gap) <= GAP_PX || (gap > 0 && gap <= partitionPx)) {
          parent[find(x)] = find(y);
          if (gap !== 0) record(closed, e.room, f.room, Math.abs(gap));
        } else if (gap > partitionPx && hi - lo >= LONG_EDGE_PX) {
          const probe: P = [0, 0];
          probe[axis] = (e.coord + f.coord) / 2;
          probe[other] = (lo + hi) / 2;
          if (![...polys.values()].some((p) => pointInPolygon(probe, p))) record(wide, e.room, f.room, gap);
        }
      }
    const groups = new Map<number, AxisEdge[]>();
    edges.forEach((e, k) => groups.set(find(k), [...(groups.get(find(k)) ?? []), e]));
    for (const group of groups.values()) {
      if (group.length < 2 || group.every((e) => e.coord === group[0].coord)) continue;
      const side = (n: number) => weightedMedian(group.filter((e) => e.normal === n));
      const target = (side(1) + side(-1)) / 2;
      for (const e of group) {
        const p = polys.get(e.room)!;
        p[e.i][axis] = target;
        p[(e.i + 1) % p.length][axis] = target;
      }
    }
  }
  // A pair closed on one axis isn't "wide" on the other in any useful sense.
  for (const k of closed.keys()) wide.delete(k);
  return { closed: [...closed.values()], wide: [...wide.values()] };
}

function weightedMedian(edges: AxisEdge[]): number {
  const sorted = [...edges].sort((a, b) => a.coord - b.coord);
  const total = sorted.reduce((s, e) => s + e.len, 0);
  let acc = 0;
  for (const e of sorted) {
    acc += e.len;
    if (acc >= total / 2) return e.coord;
  }
  return sorted[sorted.length - 1].coord;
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
  return rectilinearBoolean(a, b, (inA, inB) => inA && !inB);
}

/** Any boolean of two rectilinear polygons (`keep` picks grid cells by membership); loops as above. */
export function rectilinearBoolean(a: P[], b: P[], keep: (inA: boolean, inB: boolean) => boolean): { overlap: number; loops: P[][] } {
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
      if (!keep(inA, inB)) continue;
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
