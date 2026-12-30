// Small 2D helpers. Points are [x, y] in plan pixels or [x, z] in metres; a
// polygon is closed implicitly. "Positive" orientation means a positive
// shoelace area (the RoomShell contract), with the interior to the left of
// each edge: inward normal of direction (dx, dy) is (-dy, dx).

export type P = [number, number];

export const sub = (a: P, b: P): P => [a[0] - b[0], a[1] - b[1]];
export const add = (a: P, b: P): P => [a[0] + b[0], a[1] + b[1]];
export const mul = (a: P, k: number): P => [a[0] * k, a[1] * k];
export const dot = (a: P, b: P) => a[0] * b[0] + a[1] * b[1];
export const cross = (a: P, b: P) => a[0] * b[1] - a[1] * b[0];
export const dist = (a: P, b: P) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const unit = (a: P): P => {
  const l = Math.hypot(a[0], a[1]);
  return [a[0] / l, a[1] / l];
};
export const inward = (dir: P): P => unit([-dir[1], dir[0]]);

/** Signed shoelace area. */
export function polygonArea(p: P[]): number {
  let s = 0;
  for (let i = 0; i < p.length; i++) {
    const a = p[i],
      b = p[(i + 1) % p.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

export function bbox(p: P[]) {
  const xs = p.map((q) => q[0]),
    ys = p.map((q) => q[1]);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

export const orientPositive = (p: P[]): P[] => (polygonArea(p) < 0 ? [...p].reverse() : p);

/** Drops consecutive points closer than eps (including last→first). */
export function dedupe(p: P[], eps = 1e-9): P[] {
  const out: P[] = [];
  for (const q of p) if (!out.length || dist(out[out.length - 1], q) > eps) out.push(q);
  while (out.length > 1 && dist(out[0], out[out.length - 1]) <= eps) out.pop();
  return out;
}

/** Removes vertices whose neighbours are collinear with them (or that double back). */
export function removeCollinear(p: P[], eps = 1e-6): P[] {
  let pts = dedupe(p);
  let changed = true;
  while (changed && pts.length > 3) {
    changed = false;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[(i - 1 + pts.length) % pts.length],
        b = pts[i],
        c = pts[(i + 1) % pts.length];
      const ab = sub(b, a),
        bc = sub(c, b);
      const l = Math.hypot(...ab) * Math.hypot(...bc);
      if (l === 0 || Math.abs(cross(ab, bc)) / l < eps) {
        pts = pts.filter((_, j) => j !== i);
        changed = true;
        break;
      }
    }
  }
  return pts;
}

const orient = (a: P, b: P, c: P) => cross(sub(b, a), sub(c, a));
const onSeg = (a: P, b: P, c: P) =>
  Math.min(a[0], b[0]) - 1e-12 <= c[0] &&
  c[0] <= Math.max(a[0], b[0]) + 1e-12 &&
  Math.min(a[1], b[1]) - 1e-12 <= c[1] &&
  c[1] <= Math.max(a[1], b[1]) + 1e-12;

/** Closed-segment intersection (touching counts). */
export function segmentsIntersect(a: P, b: P, c: P, d: P): boolean {
  const d1 = orient(c, d, a),
    d2 = orient(c, d, b),
    d3 = orient(a, b, c),
    d4 = orient(a, b, d);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0)))
    return true;
  return (
    (d1 === 0 && onSeg(c, d, a)) ||
    (d2 === 0 && onSeg(c, d, b)) ||
    (d3 === 0 && onSeg(a, b, c)) ||
    (d4 === 0 && onSeg(a, b, d))
  );
}

/** Strict crossing: the segments pass through each other's interiors. */
export function segmentsCross(a: P, b: P, c: P, d: P, eps = 1e-9): boolean {
  const d1 = orient(c, d, a),
    d2 = orient(c, d, b),
    d3 = orient(a, b, c),
    d4 = orient(a, b, d);
  return d1 * d2 < -eps && d3 * d4 < -eps;
}

/** True when any two non-adjacent edges touch, or the polygon is degenerate. */
export function selfIntersects(p: P[]): boolean {
  const n = p.length;
  if (n < 3 || Math.abs(polygonArea(p)) < 1e-9) return true;
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      if (j === i + 1 || (i === 0 && j === n - 1)) continue;
      if (segmentsIntersect(p[i], p[(i + 1) % n], p[j], p[(j + 1) % n])) return true;
    }
  return false;
}

/** Monotone-chain convex hull, positively oriented. */
export function convexHull(points: P[]): P[] {
  const pts = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 3) return pts;
  const half = (list: P[]) => {
    const h: P[] = [];
    for (const q of list) {
      while (h.length >= 2 && orient(h[h.length - 2], h[h.length - 1], q) <= 0) h.pop();
      h.push(q);
    }
    h.pop();
    return h;
  };
  return [...half(pts), ...half([...pts].reverse())];
}

/** Even-odd point-in-polygon (boundary points are unspecified). */
export function pointInPolygon(q: P, p: P[]): boolean {
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [xi, yi] = p[i],
      [xj, yj] = p[j];
    if (yi > q[1] !== yj > q[1] && q[0] < ((xj - xi) * (q[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export const isRectilinear = (p: P[]) =>
  p.every((a, i) => {
    const b = p[(i + 1) % p.length];
    return a[0] === b[0] || a[1] === b[1];
  });

/** Distance from q to segment ab, and q's position along it (metres from a). */
export function projectOnSegment(q: P, a: P, b: P) {
  const len = dist(a, b);
  const u = mul(sub(b, a), 1 / len);
  const along = dot(sub(q, a), u);
  const t = Math.max(0, Math.min(len, along));
  return { along, len, distance: dist(q, add(a, mul(u, t))) };
}

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export const round = (v: number, step = 1e-4) => {
  const r = Math.round(v / step) * step;
  return Object.is(r, -0) ? 0 : Number(r.toFixed(6));
};
