import { describe, expect, it } from "vitest";
import type { CabinetRun } from "@house/contracts";
import { CABINET, cabinetParts, cabinetRunSize, type CabinetPart } from "./cabinetry";

const run = (over: Partial<CabinetRun> = {}): CabinetRun => ({
  kind: "cabinetRun",
  use: "kitchen",
  style: "slab",
  cabinetColor: "#f5f5f3",
  counter: { finish: "quartz", colorHex: "#eeeeec" },
  backsplash: { kind: "tile", colorHex: "#ffffff" },
  modules: [
    { type: "drawers", widthM: 0.45, upper: true },
    { type: "sink", widthM: 0.8, upper: true },
    { type: "dishwasher", widthM: 0.6, upper: true },
    { type: "doors", widthM: 0.6, upper: false },
  ],
  ...over,
});

const bounds = (parts: CabinetPart[]) => {
  const lo = [0, 1, 2].map((i) => Math.min(...parts.map((p) => p.center[i] - p.size[i] / 2)));
  const hi = [0, 1, 2].map((i) => Math.max(...parts.map((p) => p.center[i] + p.size[i] / 2)));
  return { lo, hi, size: hi.map((h, i) => h - lo[i]) };
};
const close = (a: number[], b: number[], eps = 1e-6) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 5 + (eps < 1e-6 ? 1 : 0)));

describe("cabinet run size", () => {
  it("is the module widths, the counter depth with its overhang, and the wall-cabinet top", () => {
    const k = CABINET.kitchen;
    const [w, h, d] = cabinetRunSize(run());
    expect(w).toBeCloseTo(2.45, 6);
    expect(h).toBeCloseTo(k.upperBottomM + k.upperHeightM, 6);
    expect(d).toBeCloseTo(k.carcassDepthM + k.frontM + k.overhangM, 6);
    // Standard kitchen: ~0.91 m counter top, ~0.63 m deep, wall cabinets topping out ~2.13 m.
    expect(k.baseHeightM + k.counterM).toBeGreaterThan(0.89);
    expect(k.baseHeightM + k.counterM).toBeLessThan(0.93);
    expect(d).toBeGreaterThan(0.6);
    expect(d).toBeLessThan(0.66);
    expect(h).toBeGreaterThan(2.05);
    expect(h).toBeLessThan(2.2);
  });
  it("without wall cabinets stops at the backsplash; islands have neither; vanities are lower and shallower", () => {
    const k = CABINET.kitchen;
    const noUppers = run({ modules: run().modules.map((m) => ({ ...m, upper: false })) });
    // The sink's faucet stands taller than the low backsplash.
    expect(cabinetRunSize(noUppers)[1]).toBeCloseTo(k.baseHeightM + k.counterM + Math.max(k.lowSplashM, k.faucetM), 6);
    const island = run({ use: "island", backsplash: { kind: "none" }, modules: [{ type: "doors", widthM: 1.2, upper: true }] });
    expect(cabinetRunSize(island)[1]).toBeCloseTo(k.baseHeightM + k.counterM, 6);
    expect(cabinetRunSize(island)[2]).toBeCloseTo(k.carcassDepthM + 2 * (k.frontM + k.overhangM), 6);
    const vanity = run({ use: "vanity", modules: [{ type: "sink", widthM: 0.76 }] });
    const [, vh, vd] = cabinetRunSize(vanity);
    expect(vh).toBeLessThan(1);
    expect(vd).toBeLessThan(0.58);
  });
});

describe("cabinet parts", () => {
  it("fill exactly the object's box: bottom on the floor, centred in x and z", () => {
    for (const r of [run(), run({ style: "shaker" }), run({ use: "vanity", modules: [{ type: "sink", widthM: 0.9 }] }), run({ use: "island", backsplash: { kind: "none" } })]) {
      const dims = cabinetRunSize(r);
      const b = bounds(cabinetParts(r, dims));
      close(b.size, dims);
      expect(b.lo[1]).toBeCloseTo(0, 6);
      expect(b.lo[0] + b.hi[0]).toBeCloseTo(0, 6);
      expect(b.lo[2] + b.hi[2]).toBeCloseTo(0, 6);
    }
  });
  it("stretch to a resized object (modules fitted to the width)", () => {
    const dims: [number, number, number] = [3.0, 2.0, 0.7];
    const b = bounds(cabinetParts(run(), dims));
    close(b.size, dims);
  });
  it("have a recessed toe kick, a countertop that overhangs the fronts, and a backsplash at the back", () => {
    const r = run();
    const dims = cabinetRunSize(r);
    const parts = cabinetParts(r, dims);
    const front = dims[2] / 2;
    const counter = parts.filter((p) => p.role === "counter");
    const fronts = parts.filter((p) => p.role === "front" && p.center[1] < 1);
    const toe = parts.find((p) => p.role === "toeKick")!;
    expect(Math.max(...counter.map((p) => p.center[2] + p.size[2] / 2))).toBeCloseTo(front, 6);
    expect(Math.max(...fronts.map((p) => p.center[2] + p.size[2] / 2))).toBeCloseTo(front - CABINET.kitchen.overhangM, 6);
    expect(toe.center[2] + toe.size[2] / 2).toBeLessThan(front - CABINET.kitchen.overhangM - 0.05);
    expect(toe.center[1] + toe.size[1] / 2).toBeCloseTo(CABINET.kitchen.toeKickM, 6);
    const splash = parts.filter((p) => p.role === "backsplash");
    expect(splash.length).toBeGreaterThan(0);
    for (const s of splash) expect(s.center[2] - s.size[2] / 2).toBeCloseTo(-dims[2] / 2, 6);
    expect(Math.min(...counter.map((p) => p.center[1] - p.size[1] / 2))).toBeCloseTo(CABINET.kitchen.baseHeightM, 6);
  });
  it("cut the counter for the sink basin, put a dishwasher panel in its module, and wall cabinets only where asked", () => {
    const r = run();
    const parts = cabinetParts(r, cabinetRunSize(r));
    // Modules left to right from x = -1.225: drawers [-1.225,-0.775], sink [-0.775,0.025], dishwasher [0.025,0.625], doors [0.625,1.225].
    const basin = parts.filter((p) => p.role === "basin");
    expect(basin.length).toBeGreaterThan(0);
    for (const p of basin) {
      expect(p.center[0]).toBeGreaterThan(-0.775);
      expect(p.center[0]).toBeLessThan(0.025);
    }
    expect(parts.some((p) => p.role === "faucet")).toBe(true);
    // No counter slab covers the basin's centre.
    const sinkX = -0.375;
    const over = parts.filter((p) => p.role === "counter" && Math.abs(p.center[0] - sinkX) < p.size[0] / 2 && Math.abs(p.center[2]) < p.size[2] / 2 - 0.2);
    expect(over).toHaveLength(0);
    const dw = parts.filter((p) => p.role === "appliance");
    expect(dw.length).toBeGreaterThan(0);
    for (const p of dw) {
      expect(p.center[0]).toBeGreaterThan(0.025);
      expect(p.center[0]).toBeLessThan(0.625);
    }
    const uppers = parts.filter((p) => p.role === "carcass" && p.center[1] > 1.2);
    expect(uppers.length).toBe(3);
    expect(uppers.every((p) => p.center[0] < 0.625)).toBe(true);
    // The tall backsplash fills the gap under the wall cabinets; a low one runs on under the open stretch.
    const splash = parts.filter((p) => p.role === "backsplash");
    expect(Math.max(...splash.map((p) => p.center[1] + p.size[1] / 2))).toBeCloseTo(CABINET.kitchen.upperBottomM, 6);
  });
  it("shaker fronts are framed (more pieces than slab) and every door or drawer has a handle", () => {
    const slab = cabinetParts(run(), cabinetRunSize(run()));
    const shaker = cabinetParts(run({ style: "shaker" }), cabinetRunSize(run()));
    expect(shaker.filter((p) => p.role === "front").length).toBeGreaterThan(slab.filter((p) => p.role === "front").length * 3);
    expect(slab.filter((p) => p.role === "handle").length).toBeGreaterThanOrEqual(7);
  });
  it("is small: a long run stays well under a few thousand triangles", () => {
    const long = run({ style: "shaker", modules: Array.from({ length: 10 }, (_, i) => ({ type: i % 3 ? "doors" : "drawers", widthM: 0.6, upper: true }) as const) });
    expect(cabinetParts(long, cabinetRunSize(long)).length * 12).toBeLessThan(4000);
  });
});
