// AGE-64 spike: turn a rectified photo patch into a seamlessly tileable texture.
// Images are linear-ish float RGB in [0, 1] (we work on sRGB values directly; it's a spike).
// Steps: flattenLighting (divide out the low-frequency lighting gradient), normaliseColour
// (mild grey-world white balance + exposure toward mid-grey, gains clamped), then one of
// two seam blends:
//   offsetBlend     - roll by half, crossfade the rolled copy in toward the edges (ghosting
//                     in a wide band, but no symmetry);
//   mirrorCrossfade - blend each edge band with its mirror across the tile (edges become
//                     equal; a narrow V-shaped symmetry at the seam).
import { sampleBilinear } from "./homography";

export type Img = { w: number; h: number; data: Float32Array };

export const makeImg = (w: number, h: number, fill = 0): Img => ({ w, h, data: new Float32Array(w * h * 3).fill(fill) });
const clone = (img: Img): Img => ({ w: img.w, h: img.h, data: new Float32Array(img.data) });
const smooth = (t: number) => {
  const c = Math.min(Math.max(t, 0), 1);
  return c * c * (3 - 2 * c);
};

/** Separable box blur, radius r, edge-clamped; three passes approximate a Gaussian. */
export function boxBlur(img: Img, r: number, passes = 3): Img {
  let cur = clone(img);
  const { w, h } = img;
  const tmp = new Float32Array(cur.data.length);
  const pass = (src: Float32Array, dst: Float32Array, horiz: boolean) => {
    const len = horiz ? w : h,
      lines = horiz ? h : w;
    for (let l = 0; l < lines; l++)
      for (let c = 0; c < 3; c++) {
        const at = (i: number) => {
          const k = Math.min(Math.max(i, 0), len - 1);
          return src[((horiz ? l * w + k : k * w + l) * 3) + c];
        };
        let acc = 0;
        for (let i = -r; i <= r; i++) acc += at(i);
        for (let i = 0; i < len; i++) {
          dst[((horiz ? l * w + i : i * w + l) * 3) + c] = acc / (2 * r + 1);
          acc += at(i + r + 1) - at(i - r);
        }
      }
  };
  for (let p = 0; p < passes; p++) {
    pass(cur.data, tmp, true);
    const next = new Float32Array(tmp.length);
    pass(tmp, next, false);
    cur = { w, h, data: next };
  }
  return cur;
}

/**
 * Divide out the low-frequency lighting (a blur at ~1/4 of the tile) so the tile has no
 * bright-to-dark ramp that would show as banding when repeated. strength 0..1.
 */
export function flattenLighting(img: Img, strength = 0.8): Img {
  const r = Math.max(2, Math.round(Math.min(img.w, img.h) / 8));
  const low = boxBlur(img, r);
  const out = clone(img);
  for (let c = 0; c < 3; c++) {
    let mean = 0;
    for (let i = c; i < low.data.length; i += 3) mean += low.data[i];
    mean /= img.w * img.h;
    for (let i = c; i < out.data.length; i += 3) {
      const gain = Math.pow(mean / Math.max(low.data[i], 1e-3), strength);
      out.data[i] = Math.min(1, img.data[i] * gain);
    }
  }
  return out;
}

/**
 * Mild colour normalisation: grey-world white balance (over the whole photo when photoMeans
 * is given, else the patch) at half strength, gains clamped to
 * [0.85, 1.18]; exposure moved a third of the way toward a mean of 0.5, gain clamped to
 * [0.8, 1.25] (dark cabinets stay dark).
 */
export function normaliseColour(img: Img, photoMeans?: readonly number[]): Img {
  const n = img.w * img.h;
  const m = [0, 0, 0];
  for (let i = 0; i < img.data.length; i++) m[i % 3] += img.data[i];
  for (let c = 0; c < 3; c++) m[c] /= n;
  const grey = (m[0] + m[1] + m[2]) / 3;
  // White balance from the whole photo when given (a warm floor is not a colour cast); exposure from the patch.
  const ref = photoMeans ?? m;
  const refGrey = (ref[0] + ref[1] + ref[2]) / 3;
  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
  const wb = ref.map((mc) => clamp(Math.pow(refGrey / Math.max(mc, 1e-3), 0.5), 0.85, 1.18));
  const exp = clamp(Math.pow(0.5 / Math.max(grey, 1e-3), 1 / 3), 0.8, 1.25);
  const out = clone(img);
  for (let i = 0; i < out.data.length; i++) out.data[i] = Math.min(1, img.data[i] * wb[i % 3] * exp);
  return out;
}

/** Classic offset-and-blend: the half-rolled copy is continuous at the tile edges; fade it in over the outer `band` fraction. */
export function offsetBlend(img: Img, band = 0.25): Img {
  const { w, h } = img;
  const out = makeImg(w, h);
  const bw = Math.max(1, band * w),
    bh = Math.max(1, band * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const ex = Math.min(x, w - 1 - x),
        ey = Math.min(y, h - 1 - y);
      const m = Math.max(1 - smooth(ex / bw), 1 - smooth(ey / bh));
      const rx = (x + Math.floor(w / 2)) % w,
        ry = (y + Math.floor(h / 2)) % h;
      const o = (y * w + x) * 3,
        ro = (ry * w + rx) * 3;
      for (let c = 0; c < 3; c++) out.data[o + c] = img.data[o + c] * (1 - m) + img.data[ro + c] * m;
    }
  return out;
}

/**
 * Mirror-and-crossfade: in the outer `band` of each axis, mix in the pixel mirrored across
 * the tile (x -> w-1-x), weight 0.5 at the edge falling to 0 inside. Opposite edges become
 * identical, so the wrap is continuous. Horizontal pass, then vertical.
 */
export function mirrorCrossfade(img: Img, band = 0.15): Img {
  const { w, h } = img;
  const pass = (src: Img, horiz: boolean): Img => {
    const out = makeImg(w, h);
    const len = horiz ? w : h;
    const b = Math.max(1, band * len);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const t = horiz ? x : y;
        const e = Math.min(t, len - 1 - t);
        const a = 0.5 * (1 - smooth(e / b));
        const mo = horiz ? (y * w + (w - 1 - x)) * 3 : ((h - 1 - y) * w + x) * 3;
        const o = (y * w + x) * 3;
        for (let c = 0; c < 3; c++) out.data[o + c] = src.data[o + c] * (1 - a) + src.data[mo + c] * a;
      }
    return out;
  };
  return pass(pass(img, true), false);
}

/**
 * Wrap-around seam size: for each channel, the mean absolute step across the vertical seam
 * (last column -> first) and the horizontal one, minus the mean interior step; the max over
 * channels and seams. 0 = the seam is no harsher than the texture itself.
 */
export function seamError(img: Img): number {
  const { w, h, data } = img;
  const px = (x: number, y: number, c: number) => data[(y * w + x) * 3 + c];
  let worst = 0;
  for (let c = 0; c < 3; c++) {
    let seamX = 0,
      inX = 0,
      seamY = 0,
      inY = 0;
    for (let y = 0; y < h; y++) {
      seamX += Math.abs(px(w - 1, y, c) - px(0, y, c));
      for (let x = 0; x < w - 1; x++) inX += Math.abs(px(x + 1, y, c) - px(x, y, c));
    }
    for (let x = 0; x < w; x++) {
      seamY += Math.abs(px(x, h - 1, c) - px(x, 0, c));
      for (let y = 0; y < h - 1; y++) inY += Math.abs(px(x, y + 1, c) - px(x, y, c));
    }
    worst = Math.max(worst, seamX / h - inX / (h * (w - 1)), seamY / w - inY / (w * (h - 1)));
  }
  return worst;
}

/**
 * Dominant grain direction (planks, wood grain, grout) from the gradient structure tensor:
 * degrees in image coordinates (y down), in (-90, 90]; coherence 0 (none) .. 1 (pure stripes).
 */
export function grainAngle(img: Img): { deg: number; coherence: number } {
  const { w, h, data } = img;
  const lum = (x: number, y: number) => {
    const o = (y * w + x) * 3;
    return 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
  };
  let jxx = 0,
    jyy = 0,
    jxy = 0;
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const gx = (lum(x + 1, y) - lum(x - 1, y)) / 2,
        gy = (lum(x, y + 1) - lum(x, y - 1)) / 2;
      jxx += gx * gx;
      jyy += gy * gy;
      jxy += gx * gy;
    }
  const tr = jxx + jyy;
  if (tr < 1e-9) return { deg: 0, coherence: 0 };
  const coherence = Math.sqrt((jxx - jyy) ** 2 + 4 * jxy * jxy) / tr;
  // Gradient direction; the grain runs perpendicular to it.
  const grad = 0.5 * Math.atan2(2 * jxy, jxx - jyy);
  let deg = ((grad + Math.PI / 2) * 180) / Math.PI;
  while (deg > 90) deg -= 180;
  while (deg <= -90) deg += 180;
  return { deg, coherence };
}

/** Rotate the image by `deg` (positive = content turns clockwise on screen, y down) about its centre and crop a centred side x side square. */
export function rotateCrop(img: Img, deg: number, side: number): Img {
  const out = makeImg(side, side);
  const t = (-deg * Math.PI) / 180;
  const c = Math.cos(t),
    s = Math.sin(t);
  const cx = img.w / 2,
    cy = img.h / 2;
  for (let v = 0; v < side; v++)
    for (let u = 0; u < side; u++) {
      const du = u + 0.5 - side / 2,
        dv = v + 0.5 - side / 2;
      sampleBilinear(img, cx + c * du - s * dv - 0.5, cy + s * du + c * dv - 0.5, out.data, (v * side + u) * 3);
    }
  return out;
}

/** Largest square that fits inside a w x h rectangle after rotating it by deg. */
export const rotatedSquareSide = (w: number, h: number, deg: number) => {
  const t = (Math.abs(deg) * Math.PI) / 180;
  return Math.floor(Math.min(w, h) / (Math.abs(Math.cos(t)) + Math.abs(Math.sin(t))));
};
