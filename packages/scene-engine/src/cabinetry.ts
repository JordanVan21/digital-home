// Parametric cabinetry (procedural kitchen runs, islands and vanities). Pure: the editor
// turns these boxes into merged meshes, the recon pass uses the sizes to place runs.
// Local frame like every catalog model: origin bottom-centre, fronts face +Z, back at -Z.
import type { CabinetModule, CabinetRun } from "@house/contracts";

type Use = CabinetRun["use"];
export type Dims = [number, number, number];

/** Nominal sizes, metres (US stock cabinetry). */
export const CABINET = {
  kitchen: {
    toeKickM: 0.1,
    toeInsetM: 0.075,
    /** Floor to the top of the carcass (under the countertop). */
    baseHeightM: 0.876,
    counterM: 0.03,
    carcassDepthM: 0.58,
    frontM: 0.019,
    overhangM: 0.025,
    upperBottomM: 1.37,
    upperHeightM: 0.76,
    upperDepthM: 0.33,
    lowSplashM: 0.1,
    basinDepthM: 0.2,
    basinFrontBackM: 0.42,
    faucetM: 0.3,
  },
  vanity: {
    toeKickM: 0.09,
    toeInsetM: 0.06,
    baseHeightM: 0.8,
    counterM: 0.03,
    carcassDepthM: 0.48,
    frontM: 0.019,
    overhangM: 0.02,
    upperBottomM: 0,
    upperHeightM: 0,
    upperDepthM: 0,
    lowSplashM: 0.1,
    basinDepthM: 0.15,
    basinFrontBackM: 0.32,
    faucetM: 0.15,
  },
} as const;
const spec = (use: Use) => (use === "vanity" ? CABINET.vanity : CABINET.kitchen);

export type CabinetPartRole =
  | "carcass"
  | "toeKick"
  | "front"
  | "handle"
  | "counter"
  | "basin"
  | "faucet"
  | "appliance"
  | "backsplash";
/** An axis-aligned box in the run's local frame. */
export type CabinetPart = { role: CabinetPartRole; center: Dims; size: Dims };

const REVEAL = 0.003;
const hasUpper = (r: CabinetRun, m: CabinetModule) => r.use === "kitchen" && !!m.upper;
const wallBacked = (r: CabinetRun) => r.use !== "island";

/** Nominal [width, height, depth] of a run (bounding box of its parts). */
export function cabinetRunSize(r: CabinetRun): Dims {
  const s = spec(r.use);
  const width = r.modules.reduce((n, m) => n + m.widthM, 0);
  const top = s.baseHeightM + s.counterM;
  const uppers = r.modules.some((m) => hasUpper(r, m));
  const splash = wallBacked(r) && r.backsplash.kind === "tile" ? s.lowSplashM : 0;
  const faucet = r.modules.some((m) => m.type === "sink") ? s.faucetM : 0;
  const height = uppers ? s.upperBottomM + s.upperHeightM : top + Math.max(splash, faucet);
  const depth = s.carcassDepthM + (r.use === "island" ? 2 : 1) * (s.frontM + s.overhangM);
  return [width, height, depth];
}

const box = (role: CabinetPartRole, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): CabinetPart => ({
  role,
  center: [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2],
  size: [x1 - x0, y1 - y0, z1 - z0],
});

/** One door or drawer front between x0..x1, y0..y1, its face at z (front) going back `t`. */
function front(style: CabinetRun["style"], x0: number, x1: number, y0: number, y1: number, z: number, t: number): CabinetPart[] {
  if (style === "slab") return [box("front", x0, x1, y0, y1, z - t, z)];
  // Shaker: a frame of two stiles and two rails around a recessed centre panel.
  const rail = Math.min(0.065, (x1 - x0) * 0.22, (y1 - y0) * 0.3);
  return [
    box("front", x0, x0 + rail, y0, y1, z - t, z),
    box("front", x1 - rail, x1, y0, y1, z - t, z),
    box("front", x0 + rail, x1 - rail, y0, y0 + rail, z - t, z),
    box("front", x0 + rail, x1 - rail, y1 - rail, y1, z - t, z),
    box("front", x0 + rail, x1 - rail, y0 + rail, y1 - rail, z - t, z - t * 0.55),
  ];
}
/** Bar pulls stand proud of the fronts by less than the counter overhang, so they stay inside the box. */
const PULL = 0.018;
const barH = (cx: number, cy: number, z: number, w = 0.16): CabinetPart => box("handle", cx - w / 2, cx + w / 2, cy - 0.006, cy + 0.006, z, z + PULL);
const barV = (cx: number, cy: number, z: number, h = 0.14): CabinetPart => box("handle", cx - 0.006, cx + 0.006, cy - h / 2, cy + h / 2, z, z + PULL);

/**
 * The boxes of a run fitted to `dims` (the object's box): module widths scale to the
 * width, heights and depths scale from the nominal size, so the parts' bounding box is
 * exactly `dims`, bottom-centred.
 */
export function cabinetParts(r: CabinetRun, dims: Dims): CabinetPart[] {
  const s = spec(r.use);
  const [W, D0] = [dims[0], cabinetRunSize(r)[2]];
  const H0 = cabinetRunSize(r)[1];
  const sum = r.modules.reduce((n, m) => n + m.widthM, 0);
  const kx = W / sum;
  const back = -D0 / 2;
  const island = r.use === "island";
  const carcass0 = island ? back + s.overhangM + s.frontM : back;
  const carcass1 = carcass0 + s.carcassDepthM;
  const face = carcass1 + s.frontM;
  const top = s.baseHeightM + s.counterM;
  const parts: CabinetPart[] = [];

  // Carcass and recessed toe kick, full length.
  parts.push(box("toeKick", -W / 2, W / 2, 0, s.toeKickM, carcass0 + (island ? s.toeInsetM : 0), carcass1 - s.toeInsetM));
  parts.push(box("carcass", -W / 2, W / 2, s.toeKickM, s.baseHeightM, carcass0, carcass1));

  // Modules, left to right.
  const sinks: { x0: number; x1: number; cx: number }[] = [];
  let x = -W / 2;
  const y0 = s.toeKickM + REVEAL,
    y1 = s.baseHeightM - REVEAL;
  for (const m of r.modules) {
    const w = m.widthM * kx,
      a = x + REVEAL,
      b = x + w - REVEAL,
      cx = x + w / 2;
    if (m.type === "dishwasher") {
      parts.push(box("appliance", a, b, y0, y1 - 0.11, face - s.frontM, face));
      parts.push(box("appliance", a, b, y1 - 0.105, y1, face - s.frontM, face - 0.004));
      parts.push(box("handle", a + 0.05, b - 0.05, y1 - 0.13, y1 - 0.118, face, face + PULL));
    } else if (m.type === "filler") {
      parts.push(box("front", a, b, y0, y1, face - s.frontM, face));
    } else if (m.type === "drawers") {
      const hs = [0.17, 0.27];
      let yy = y1;
      for (const [i, h] of [...hs, y1 - y0 - hs[0] - hs[1] - 2 * REVEAL].entries()) {
        const lo = yy - h;
        parts.push(...front(r.style, a, b, lo, yy, face, s.frontM), barH(cx, yy - Math.min(0.05, h / 2), face, Math.min(0.16, w * 0.5)));
        yy = lo - (i < 2 ? REVEAL : 0);
      }
    } else {
      // doors (with a top drawer) or a sink base (a false front above the doors).
      const drawer = r.use === "vanity" ? 0 : 0.15;
      const doorTop = drawer ? y1 - drawer - REVEAL : y1;
      if (drawer) {
        parts.push(...front(r.style, a, b, y1 - drawer, y1, face, s.frontM));
        if (m.type === "doors") parts.push(barH(cx, y1 - drawer / 2, face, Math.min(0.16, w * 0.5)));
      }
      const pair = w > 0.5;
      const doors: [number, number][] = pair ? [[a, cx - REVEAL / 2], [cx + REVEAL / 2, b]] : [[a, b]];
      for (const [i, [d0, d1]] of doors.entries()) {
        parts.push(...front(r.style, d0, d1, y0, doorTop, face, s.frontM));
        const edge = pair ? (i === 0 ? d1 - 0.04 : d0 + 0.04) : d1 - 0.04;
        parts.push(barV(edge, doorTop - 0.1, face));
      }
      if (m.type === "sink") sinks.push({ x0: x, x1: x + w, cx });
    }
    if (hasUpper(r, m)) {
      const u0 = s.upperBottomM,
        u1 = s.upperBottomM + s.upperHeightM,
        uz = back + s.upperDepthM;
      parts.push(box("carcass", x, x + w, u0, u1, back, uz - s.frontM));
      const pair = w > 0.5;
      const doors: [number, number][] = pair ? [[a, cx - REVEAL / 2], [cx + REVEAL / 2, b]] : [[a, b]];
      for (const [i, [d0, d1]] of doors.entries()) {
        parts.push(...front(r.style, d0, d1, u0 + REVEAL, u1 - REVEAL, uz, s.frontM));
        parts.push(barV(pair ? (i === 0 ? d1 - 0.04 : d0 + 0.04) : d1 - 0.04, u0 + 0.1, uz));
      }
    }
    x += w;
  }

  // Countertop: one slab, cut around each sink basin.
  const cz0 = back,
    cz1 = D0 / 2;
  const bd = Math.min(s.basinFrontBackM, s.carcassDepthM - 0.12);
  const bz1 = face - 0.06,
    bz0 = bz1 - bd;
  let from = -W / 2;
  for (const sk of sinks) {
    const bw = Math.min(sk.x1 - sk.x0 - 0.12, r.use === "vanity" ? 0.55 : 0.76);
    const bx0 = sk.cx - bw / 2,
      bx1 = sk.cx + bw / 2;
    if (bx0 > from) parts.push(box("counter", from, bx0, s.baseHeightM, top, cz0, cz1));
    parts.push(box("counter", bx0, bx1, s.baseHeightM, top, cz0, bz0));
    parts.push(box("counter", bx0, bx1, s.baseHeightM, top, bz1, cz1));
    from = bx1;
    // Basin: a floor and four walls hanging under the cut.
    const yb = s.baseHeightM - s.basinDepthM,
      t = 0.008;
    parts.push(box("basin", bx0, bx1, yb, yb + t, bz0, bz1));
    parts.push(box("basin", bx0, bx0 + t, yb, s.baseHeightM, bz0, bz1), box("basin", bx1 - t, bx1, yb, s.baseHeightM, bz0, bz1));
    parts.push(box("basin", bx0, bx1, yb, s.baseHeightM, bz0, bz0 + t), box("basin", bx0, bx1, yb, s.baseHeightM, bz1 - t, bz1));
    // Faucet behind the basin: a riser and a spout reaching over it.
    const fz = (bz0 + cz0) / 2,
      fh = s.faucetM;
    parts.push(box("faucet", sk.cx - 0.016, sk.cx + 0.016, top, top + fh, fz - 0.016, fz + 0.016));
    parts.push(box("faucet", sk.cx - 0.014, sk.cx + 0.014, top + fh - 0.03, top + fh, fz, Math.min(fz + bd * 0.45, bz1 - 0.02)));
  }
  if (from < W / 2) parts.push(box("counter", from, W / 2, s.baseHeightM, top, cz0, cz1));

  // Backsplash: tall under wall cabinets, low elsewhere (merged across equal neighbours).
  if (wallBacked(r) && r.backsplash.kind === "tile") {
    let sx = -W / 2,
      run0 = -W / 2,
      prev: number | null = null;
    const flush = (to: number) => {
      if (prev !== null && to > run0) parts.push(box("backsplash", run0, to, top, prev, back, back + 0.012));
    };
    for (const m of r.modules) {
      const h = hasUpper(r, m) ? s.upperBottomM : top + s.lowSplashM;
      if (h !== prev) {
        flush(sx);
        run0 = sx;
        prev = h;
      }
      sx += m.widthM * kx;
    }
    flush(W / 2);
  }

  // Fit heights and depths to the object's box.
  const ky = dims[1] / H0,
    kz = dims[2] / D0;
  return parts.map((p) => ({
    role: p.role,
    center: [p.center[0], p.center[1] * ky, p.center[2] * kz],
    size: [p.size[0], p.size[1] * ky, p.size[2] * kz],
  }));
}
