import { describe, expect, it } from "vitest";
import { frameBox, framingWindow, houseCameraPose, type Box } from "./houseCamera";

/** Projects a world point through a camera at `position` looking at `target` (up +Y; top-down up −Z). */
function ndc(point: number[], position: number[], target: number[], fovDeg: number, aspect: number) {
  const f = target.map((v, i) => v - position[i]);
  const fl = Math.hypot(...f);
  const d = f.map((v) => v / fl);
  const worldUp = Math.abs(d[1]) > 0.999 ? [0, 0, -1] : [0, 1, 0];
  let r = [d[1] * worldUp[2] - d[2] * worldUp[1], d[2] * worldUp[0] - d[0] * worldUp[2], d[0] * worldUp[1] - d[1] * worldUp[0]];
  const rl = Math.hypot(...r);
  r = r.map((v) => v / rl);
  const u = [r[1] * d[2] - r[2] * d[1], r[2] * d[0] - r[0] * d[2], r[0] * d[1] - r[1] * d[0]];
  const v = point.map((p, i) => p - position[i]);
  const depth = v[0] * d[0] + v[1] * d[1] + v[2] * d[2];
  const t = Math.tan(((fovDeg / 2) * Math.PI) / 180);
  return {
    x: (v[0] * r[0] + v[1] * r[1] + v[2] * r[2]) / (depth * t * aspect),
    y: (v[0] * u[0] + v[1] * u[1] + v[2] * u[2]) / (depth * t),
    depth,
  };
}
const corners = (b: Box) =>
  [b.minX, b.maxX].flatMap((x) => [b.minY, b.maxY].flatMap((y) => [b.minZ, b.maxZ].map((z) => [x, y, z])));

const apartment: Box = { minX: -6.2, maxX: 5.8, minY: 0, maxY: 2.7, minZ: -4.1, maxZ: 4.4 };

describe("frameBox", () => {
  for (const aspect of [1440 / 1000, 390 / 844])
    for (const pitchDeg of [52, 90])
      it(`fits the whole apartment, tightly, at aspect ${aspect.toFixed(2)} and ${pitchDeg}°`, () => {
        const margin = 1.08;
        const { position, target } = frameBox(apartment, { fovDeg: 39, aspect, pitchDeg, margin });
        const pts = corners(apartment).map((c) => ndc(c, position, target, 39, aspect));
        for (const p of pts) {
          expect(p.depth).toBeGreaterThan(0);
          expect(Math.abs(p.x)).toBeLessThanOrEqual(1 / margin + 1e-6);
          expect(Math.abs(p.y)).toBeLessThanOrEqual(1 / margin + 1e-6);
        }
        // Tight: some corner touches the margin in x or y, and the framing is centred.
        const ext = Math.max(...pts.map((p) => Math.max(Math.abs(p.x), Math.abs(p.y))));
        expect(ext).toBeGreaterThan(1 / margin - 0.01);
        const xs = pts.map((p) => p.x),
          ys = pts.map((p) => p.y);
        expect(Math.abs(Math.max(...xs) + Math.min(...xs))).toBeLessThan(0.02);
        expect(Math.abs(Math.max(...ys) + Math.min(...ys))).toBeLessThan(0.02);
      });

  it("looks the way the plan is drawn: plan up (−Z) away from the viewer, plan right (+X) to the right", () => {
    const { position, target } = frameBox(apartment, { fovDeg: 39, aspect: 1.44, pitchDeg: 52 });
    expect(position[0]).toBeCloseTo(target[0], 9);
    expect(position[2]).toBeGreaterThan(target[2]);
    expect(position[1]).toBeGreaterThan(target[1]);
    const north = ndc([0, 0, apartment.minZ], position, target, 39, 1.44),
      south = ndc([0, 0, apartment.maxZ], position, target, 39, 1.44);
    expect(north.y).toBeGreaterThan(south.y);
    const east = ndc([apartment.maxX, 0, 0], position, target, 39, 1.44),
      west = ndc([apartment.minX, 0, 0], position, target, 39, 1.44);
    expect(east.x).toBeGreaterThan(west.x);
  });

  it("frames a tall narrow phone further away than a wide desktop", () => {
    const wide = frameBox(apartment, { fovDeg: 39, aspect: 1.44, pitchDeg: 52 });
    const phone = frameBox(apartment, { fovDeg: 39, aspect: 0.46, pitchDeg: 52 });
    const dist = (p: { position: number[]; target: number[] }) => Math.hypot(...p.position.map((v, i) => v - p.target[i]));
    expect(dist(phone)).toBeGreaterThan(dist(wide) * 1.5);
  });
});

describe("houseCameraPose", () => {
  const shell = {
    floor: { polygonXZ: [[apartment.minX, apartment.minZ], [apartment.maxX, apartment.minZ], [apartment.maxX, apartment.maxZ], [apartment.minX, apartment.maxZ]] as [number, number][], elevationY: 0 },
    ceilingHeightM: 2.7,
  };
  it("orbit and top views both frame the floor plan, top straight down with plan up at the top", () => {
    const iso = houseCameraPose(shell, "iso", 1.44);
    const top = houseCameraPose(shell, "top", 1.44);
    expect(iso.position[2]).toBeGreaterThan(iso.target[2]);
    expect(top.position[0]).toBeCloseTo(top.target[0], 9);
    expect(top.position[2] - top.target[2]).toBeGreaterThan(0);
    expect(top.position[2] - top.target[2]).toBeLessThan(0.01);
    expect(top.position[1]).toBeGreaterThan(5);
  });
});

describe("framing window (room left by the panels)", () => {
  const win = { left: -1 + (2 * 24) / 1440, right: 1 - (2 * 100) / 1440, top: 1 - (2 * 180) / 900, bottom: -1 + (2 * 84) / 900 };
  for (const pitchDeg of [52, 90])
    it(`fits every corner inside an off-centre window and centres the house in it (${pitchDeg}°)`, () => {
      const margin = 1.06,
        aspect = 1440 / 900;
      const { position, target } = frameBox(apartment, { fovDeg: 39, aspect, pitchDeg, margin, window: win });
      const pts = corners(apartment).map((c) => ndc(c, position, target, 39, aspect));
      const cx = (win.left + win.right) / 2,
        cy = (win.top + win.bottom) / 2,
        hw = (win.right - win.left) / 2 / margin,
        hh = (win.top - win.bottom) / 2 / margin;
      for (const p of pts) {
        expect(p.depth).toBeGreaterThan(0);
        expect(p.x).toBeGreaterThanOrEqual(cx - hw - 1e-6);
        expect(p.x).toBeLessThanOrEqual(cx + hw + 1e-6);
        expect(p.y).toBeGreaterThanOrEqual(cy - hh - 1e-6);
        expect(p.y).toBeLessThanOrEqual(cy + hh + 1e-6);
      }
      const xs = pts.map((p) => p.x),
        ys = pts.map((p) => p.y);
      expect((Math.max(...xs) + Math.min(...xs)) / 2).toBeCloseTo(cx, 2);
      expect((Math.max(...ys) + Math.min(...ys)) / 2).toBeCloseTo(cy, 2);
      // Tight: it touches the window on one axis.
      const fill = Math.max((Math.max(...xs) - Math.min(...xs)) / (2 * hw), (Math.max(...ys) - Math.min(...ys)) / (2 * hh));
      expect(fill).toBeGreaterThan(0.99);
    });

  it("leaves the top bar and panel bands free at 1440 × 900 and at phone width", () => {
    const desk = framingWindow(1440, 900);
    expect(desk.top).toBeLessThan(1 - (2 * 140) / 900); // under the top bar and the design switch
    expect(desk.right).toBeLessThan(1 - (2 * 70) / 1440); // clear of the view buttons
    expect(desk.bottom).toBeGreaterThan(-1 + (2 * 60) / 900); // above the bottom controls
    const phone = framingWindow(390, 844);
    expect(phone.top).toBeLessThan(1 - (2 * 130) / 844);
    expect(phone.bottom).toBeGreaterThan(-1 + (2 * 100) / 844);
    for (const w of [desk, phone]) {
      expect(w.left).toBeLessThan(0);
      expect(w.right).toBeGreaterThan(0);
      expect(w.bottom).toBeLessThan(0);
      expect(w.top).toBeGreaterThan(0);
    }
  });

  it("houseCameraPose frames inside the window it is given", () => {
    const shell = {
      floor: { polygonXZ: [[apartment.minX, apartment.minZ], [apartment.maxX, apartment.minZ], [apartment.maxX, apartment.maxZ], [apartment.minX, apartment.maxZ]] as [number, number][], elevationY: 0 },
      ceilingHeightM: 2.7,
    };
    const aspect = 1440 / 900;
    const w = framingWindow(1440, 900);
    const pose = houseCameraPose(shell, "iso", aspect, w);
    const pts = corners(apartment).map((c) => ndc(c, pose.position, pose.target, 39, aspect));
    for (const p of pts) {
      expect(p.x).toBeGreaterThanOrEqual(w.left);
      expect(p.x).toBeLessThanOrEqual(w.right);
      expect(p.y).toBeGreaterThanOrEqual(w.bottom);
      expect(p.y).toBeLessThanOrEqual(w.top);
    }
  });
});
