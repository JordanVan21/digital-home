import { describe, expect, it } from "vitest";
import { deriveScale, SQFT_TO_M2 } from "./scale";

const room = (w: number, h: number, dims?: { w_ft: number; h_ft: number }) => ({
  id: `r${w}x${h}`,
  bboxPx: { w, h },
  insetM: { x: 0, y: 0 },
  dims,
});

describe("deriveScale", () => {
  it("takes the median metres-per-pixel over labelled rooms", () => {
    const out = deriveScale({
      rooms: [room(100, 100, { w_ft: 10, h_ft: 10 }), room(100, 100, { w_ft: 10, h_ft: 10 }), room(100, 50, { w_ft: 20, h_ft: 10 })],
      indoorAreaPx: 1e4,
    });
    expect(out.ok && out.source).toBe("dimension_labels");
    expect(out.ok && out.metersPerPx).toBeCloseTo(0.03048, 6);
  });

  it("pairs labels with the sides they fit when w and h look swapped", () => {
    const out = deriveScale({ rooms: [room(100, 200, { w_ft: 20, h_ft: 10 })], indoorAreaPx: 2e4 });
    expect(out.ok && out.metersPerPx).toBeCloseTo(0.03048, 6);
    expect(out.ok && out.warnings.some((w) => /swapped/i.test(w))).toBe(true);
  });

  it("fits the indoor area to the sqft hint when no room is labelled", () => {
    const out = deriveScale({ rooms: [room(100, 100)], indoorAreaPx: 1e4, sqft: 100 });
    expect(out.ok && out.source).toBe("sqft");
    expect(out.ok && out.metersPerPx ** 2 * 1e4).toBeCloseTo(100 * SQFT_TO_M2, 6);
  });

  it("uses the plan's own scale before the sqft hint", () => {
    const out = deriveScale({ rooms: [room(100, 100)], indoorAreaPx: 1e4, sqft: 100, planScale: { metersPerPx: 0.02, source: "sqft" } });
    expect(out.ok && out.source).toBe("plan");
    expect(out.ok && out.metersPerPx).toBe(0.02);
  });

  it("fails with nothing to scale by", () => {
    expect(deriveScale({ rooms: [room(100, 100)], indoorAreaPx: 1e4 }).ok).toBe(false);
  });
});
