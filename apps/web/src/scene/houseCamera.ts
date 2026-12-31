import type { RoomShell, Vec3 } from "@house/contracts";

// House view camera (AGE-63): opens aligned with the floor plan (plan up, −Z,
// away from the viewer; plan right, +X, to the right) and framing the whole
// apartment, floor to ceiling.

export type Box = { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number };
/** Orbit view pitch below the horizon. */
export const HOUSE_PITCH_DEG = 52;

/** A screen rectangle in normalised device coordinates (−1 … 1, y up). */
export type ScreenWindow = { left: number; right: number; bottom: number; top: number };
const FULL: ScreenWindow = { left: -1, right: 1, bottom: -1, top: 1 };

/**
 * Camera from +Z, pitched down `pitchDeg` (90 = straight down), that fits every
 * corner of `box` inside a vertical field of view `fovDeg` at `aspect`
 * (width / height), with `margin` (1.08 = 8% to spare). The box is centred in
 * `window` (default: the whole screen), so panels drawn over the canvas can be
 * kept clear; the window must contain the screen centre.
 */
export function frameBox(
  box: Box,
  opts: { fovDeg: number; aspect: number; pitchDeg: number; margin?: number; window?: ScreenWindow },
): { position: Vec3; target: Vec3 } {
  const margin = opts.margin ?? 1.08;
  const w = opts.window ?? FULL;
  const p = (opts.pitchDeg * Math.PI) / 180;
  // Forward d, right r, up u (screen axes).
  const d = [0, -Math.sin(p), -Math.cos(p)],
    r = [1, 0, 0],
    u = [0, Math.cos(p), -Math.sin(p)];
  const tanV = Math.tan(((opts.fovDeg / 2) * Math.PI) / 180),
    tanH = tanV * opts.aspect;
  // The window, shrunk about its centre by the margin; room on each side of the screen centre.
  const cx = (w.left + w.right) / 2,
    cy = (w.bottom + w.top) / 2,
    hw = (w.right - w.left) / 2 / margin,
    hh = (w.top - w.bottom) / 2 / margin;
  const toRight = Math.max(0.05, cx + hw),
    toLeft = Math.max(0.05, hw - cx),
    toTop = Math.max(0.05, cy + hh),
    toBottom = Math.max(0.05, hh - cy);
  const corners = [box.minX, box.maxX].flatMap((x) =>
    [box.minY, box.maxY].flatMap((y) => [box.minZ, box.maxZ].map((z) => [x, y, z])),
  );
  const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  let t = [(box.minX + box.maxX) / 2, (box.minY + box.maxY) / 2, (box.minZ + box.maxZ) / 2];
  // Distance from `target` that keeps every corner inside the window.
  const fit = (target: number[]) =>
    Math.max(
      ...corners.map((c) => {
        const v = c.map((n, i) => n - target[i]);
        const x = dot(v, r),
          y = dot(v, u);
        const needX = x >= 0 ? x / (toRight * tanH) : -x / (toLeft * tanH),
          needY = y >= 0 ? y / (toTop * tanV) : -y / (toBottom * tanV);
        return Math.max(needX, needY) - dot(v, d);
      }),
    );
  // Perspective makes the near side look bigger: re-centre on the projected extents.
  for (let k = 0; k < 12; k++) {
    const D = fit(t);
    const xs: number[] = [],
      ys: number[] = [];
    for (const c of corners) {
      const v = c.map((n, i) => n - t[i]);
      const depth = D + dot(v, d);
      xs.push(dot(v, r) / (depth * tanH));
      ys.push(dot(v, u) / (depth * tanV));
    }
    const mx = (Math.max(...xs) + Math.min(...xs)) / 2 - cx,
      my = (Math.max(...ys) + Math.min(...ys)) / 2 - cy;
    if (Math.abs(mx) < 1e-5 && Math.abs(my) < 1e-5) break;
    t = t.map((n, i) => n + r[i] * mx * D * tanH + u[i] * my * D * tanV);
  }
  const D = fit(t);
  return {
    position: [t[0] - d[0] * D, t[1] - d[1] * D, t[2] - d[2] * D],
    target: [t[0], t[1], t[2]],
  };
}

/**
 * The part of a `width` × `height` canvas the house view frames the apartment in. It is
 * clear of the panels' default places in styles.css (moved panels are the viewer's choice):
 * - desktop: the top bar, the Objects button and Listing chip, the Design switch and
 *   Finishes chip (top); the view buttons (bottom right); the mouse and wall controls
 *   (bottom left);
 * - phone: the top bar, Objects, Design and Finishes (top); the view buttons (right);
 *   the Listing chip and the controls row (bottom).
 */
export function framingWindow(width: number, height: number): ScreenWindow {
  const phone = width <= 760;
  const inset = phone
    ? { top: 180, right: 62, bottom: 104, left: 12 }
    : { top: 186, right: 72, bottom: 76, left: 24 };
  const w = Math.max(1, width),
    h = Math.max(1, height);
  return {
    left: -1 + (2 * inset.left) / w,
    right: 1 - (2 * inset.right) / w,
    top: 1 - (2 * inset.top) / h,
    bottom: -1 + (2 * inset.bottom) / h,
  };
}

/** The house view's orbit ("iso") and plan ("top") poses for a viewport aspect. */
export function houseCameraPose(
  shell: Pick<RoomShell, "floor" | "ceilingHeightM">,
  view: "iso" | "top",
  aspect: number,
  window?: ScreenWindow,
): { position: Vec3; target: Vec3 } {
  const xs = shell.floor.polygonXZ.map((q) => q[0]),
    zs = shell.floor.polygonXZ.map((q) => q[1]);
  const y0 = shell.floor.elevationY;
  const box: Box = {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minY: y0,
    maxY: y0 + (shell.ceilingHeightM ?? 2.7),
    minZ: Math.min(...zs),
    maxZ: Math.max(...zs),
  };
  const pose = frameBox(box, {
    fovDeg: 39,
    aspect,
    pitchDeg: view === "top" ? 90 : HOUSE_PITCH_DEG,
    // Without a window, leave room for the top bar and panels drawn over the canvas.
    margin: window ? 1.05 : view === "top" ? 1.22 : 1.2,
    window,
  });
  // Straight down needs a hair of +Z so the orbit controls keep plan up at the top.
  if (view === "top") pose.position[2] += 0.001;
  return pose;
}
