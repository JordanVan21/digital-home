// AGE-64 spike: perspective rectification of a quad cut from a listing photo.
// A 3x3 homography from 4 point pairs (DLT with h33 = 1, solved by Gaussian elimination),
// and an inverse-mapped bilinear warp of a quad onto a w x h rectangle. Pure; no sharp.
import type { Img } from "./tile";

export type Pt = [number, number];
/** Row-major 3x3. */
export type Mat3 = [number, number, number, number, number, number, number, number, number];

/** Solve A x = b (n x n) by Gaussian elimination with partial pivoting; throws when singular. */
function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-10) throw new Error("degenerate quad (singular homography)");
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

/** H such that H * src[i] ~ dst[i] (homogeneous), for 4 non-degenerate point pairs. */
export function homography(src: Pt[], dst: Pt[]): Mat3 {
  if (src.length !== 4 || dst.length !== 4) throw new Error("homography needs 4 point pairs");
  const A: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i];
    const [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  const h = solve(A, b);
  const H = [...h, 1] as Mat3;
  // Collinear corners can still slip through elimination with a tiny pivot: check the result.
  if (Math.abs(det3(H)) < 1e-12) throw new Error("degenerate quad (singular homography)");
  return H;
}

export function applyH(H: Mat3, [x, y]: Pt): Pt {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

const det3 = (m: Mat3) => m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);

export function invert3(m: Mat3): Mat3 {
  const d = det3(m);
  if (Math.abs(d) < 1e-15) throw new Error("singular matrix");
  const [a, b, c, e, f, g, h, i, j] = m;
  return [(f * j - g * i) / d, (c * i - b * j) / d, (b * g - c * f) / d, (g * h - e * j) / d, (a * j - c * h) / d, (c * e - a * g) / d, (e * i - f * h) / d, (b * h - a * i) / d, (a * f - b * e) / d];
}

const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** The rectangle a quad (TL, TR, BR, BL) rectifies to at its native resolution: mean of opposite edges. */
export function rectSize(q: Pt[]): { w: number; h: number } {
  return { w: Math.round((dist(q[0], q[1]) + dist(q[3], q[2])) / 2), h: Math.round((dist(q[0], q[3]) + dist(q[1], q[2])) / 2) };
}

/** Ratio of the longer to the shorter of each pair of opposite edges (1 = no foreshortening). */
export function foreshortening(q: Pt[]): number {
  const a = dist(q[0], q[1]),
    b = dist(q[3], q[2]),
    c = dist(q[0], q[3]),
    d = dist(q[1], q[2]);
  return Math.max(Math.max(a, b) / Math.min(a, b), Math.max(c, d) / Math.min(c, d));
}

/** Warp the quad (TL, TR, BR, BL, in source pixel coordinates) onto a w x h image. Bilinear, edge-clamped. */
export function warpQuad(src: Img, quad: Pt[], w: number, h: number): Img {
  const dst: Pt[] = [
    [0, 0],
    [w, 0],
    [w, h],
    [0, h],
  ];
  const Hinv = homography(dst, quad);
  const out: Img = { w, h, data: new Float32Array(w * h * 3) };
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      // Pixel centres.
      const [sx, sy] = applyH(Hinv, [x + 0.5, y + 0.5]);
      sampleBilinear(src, sx - 0.5, sy - 0.5, out.data, (y * w + x) * 3);
    }
  return out;
}

export function sampleBilinear(img: Img, x: number, y: number, out: Float32Array, o: number) {
  const cx = Math.min(Math.max(x, 0), img.w - 1),
    cy = Math.min(Math.max(y, 0), img.h - 1);
  const x0 = Math.floor(cx),
    y0 = Math.floor(cy);
  const x1 = Math.min(x0 + 1, img.w - 1),
    y1 = Math.min(y0 + 1, img.h - 1);
  const fx = cx - x0,
    fy = cy - y0;
  for (let c = 0; c < 3; c++) {
    const p00 = img.data[(y0 * img.w + x0) * 3 + c],
      p10 = img.data[(y0 * img.w + x1) * 3 + c],
      p01 = img.data[(y1 * img.w + x0) * 3 + c],
      p11 = img.data[(y1 * img.w + x1) * 3 + c];
    out[o + c] = (p00 * (1 - fx) + p10 * fx) * (1 - fy) + (p01 * (1 - fx) + p11 * fx) * fy;
  }
}
