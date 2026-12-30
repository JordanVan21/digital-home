import type { RoomShell, Vec3 } from "@house/contracts";

// House view camera (AGE-63): opens aligned with the floor plan (plan up, −Z,
// away from the viewer; plan right, +X, to the right) and framing the whole
// apartment, floor to ceiling.

export type Box = { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number };
/** Orbit view pitch below the horizon. */
export const HOUSE_PITCH_DEG = 52;

/**
 * Camera from +Z, pitched down `pitchDeg` (90 = straight down), that fits every
 * corner of `box` inside a vertical field of view `fovDeg` at `aspect`
 * (width / height), with `margin` (1.08 = 8% to spare), centred on screen.
 */
export function frameBox(
  box: Box,
  opts: { fovDeg: number; aspect: number; pitchDeg: number; margin?: number },
): { position: Vec3; target: Vec3 } {
  const margin = opts.margin ?? 1.08;
  const p = (opts.pitchDeg * Math.PI) / 180;
  // Forward d, right r, up u (screen axes).
  const d = [0, -Math.sin(p), -Math.cos(p)],
    r = [1, 0, 0],
    u = [0, Math.cos(p), -Math.sin(p)];
  const tanV = Math.tan(((opts.fovDeg / 2) * Math.PI) / 180) / margin,
    tanH = tanV * opts.aspect;
  const corners = [box.minX, box.maxX].flatMap((x) =>
    [box.minY, box.maxY].flatMap((y) => [box.minZ, box.maxZ].map((z) => [x, y, z])),
  );
  const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  let t = [(box.minX + box.maxX) / 2, (box.minY + box.maxY) / 2, (box.minZ + box.maxZ) / 2];
  const fit = (target: number[]) =>
    Math.max(
      ...corners.map((c) => {
        const v = c.map((n, i) => n - target[i]);
        return Math.max(Math.abs(dot(v, r)) / tanH, Math.abs(dot(v, u)) / tanV) - dot(v, d);
      }),
    );
  // Perspective makes the near side look bigger: re-centre on the projected extents.
  for (let k = 0; k < 6; k++) {
    const D = fit(t);
    const xs: number[] = [],
      ys: number[] = [];
    for (const c of corners) {
      const v = c.map((n, i) => n - t[i]);
      const depth = D + dot(v, d);
      xs.push(dot(v, r) / (depth * tanH));
      ys.push(dot(v, u) / (depth * tanV));
    }
    const mx = (Math.max(...xs) + Math.min(...xs)) / 2,
      my = (Math.max(...ys) + Math.min(...ys)) / 2;
    if (Math.abs(mx) < 1e-4 && Math.abs(my) < 1e-4) break;
    t = t.map((n, i) => n + r[i] * mx * D * tanH + u[i] * my * D * tanV);
  }
  const D = fit(t);
  return {
    position: [t[0] - d[0] * D, t[1] - d[1] * D, t[2] - d[2] * D],
    target: [t[0], t[1], t[2]],
  };
}

/** The house view's orbit ("iso") and plan ("top") poses for a viewport aspect. */
export function houseCameraPose(
  shell: Pick<RoomShell, "floor" | "ceilingHeightM">,
  view: "iso" | "top",
  aspect: number,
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
    // Room for the top bar and side panels drawn over the canvas.
    margin: view === "top" ? 1.22 : 1.2,
  });
  // Straight down needs a hair of +Z so the orbit controls keep plan up at the top.
  if (view === "top") pose.position[2] += 0.001;
  return pose;
}
