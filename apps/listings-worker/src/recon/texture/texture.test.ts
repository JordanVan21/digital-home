import { describe, expect, it } from "vitest";
import { applyH, homography, invert3, rectSize, warpQuad, type Pt } from "./homography";
import { boxBlur, flattenLighting, grainAngle, makeImg, mirrorCrossfade, normaliseColour, offsetBlend, rotateCrop, seamError, type Img } from "./tile";
import { parseSurfaceReply } from "./extract";

const close = (a: Pt, b: Pt, eps = 1e-6) => {
  expect(a[0]).toBeCloseTo(b[0], -Math.log10(eps));
  expect(a[1]).toBeCloseTo(b[1], -Math.log10(eps));
};

describe("homography", () => {
  it("maps the 4 source corners onto the 4 destination corners exactly", () => {
    const src: Pt[] = [
      [120, 80],
      [610, 140],
      [580, 470],
      [90, 400],
    ];
    const dst: Pt[] = [
      [0, 0],
      [511, 0],
      [511, 511],
      [0, 511],
    ];
    const H = homography(src, dst);
    src.forEach((p, i) => close(applyH(H, p), dst[i]));
  });

  it("is the identity for identical quads and an affine scale for a scaled square", () => {
    const sq: Pt[] = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ];
    close(applyH(homography(sq, sq), [0.3, 0.7]), [0.3, 0.7]);
    const big = sq.map(([x, y]) => [x * 4 + 2, y * 3 - 1] as Pt);
    close(applyH(homography(sq, big), [0.5, 0.5]), [4, 0.5]);
  });

  it("is projective: the centre of a trapezoid's diagonals maps to the rectangle centre", () => {
    // A floor seen in perspective: far edge short, near edge long.
    const src: Pt[] = [
      [40, 10],
      [60, 10],
      [100, 90],
      [0, 90],
    ];
    const dst: Pt[] = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ];
    const H = homography(src, dst);
    // Diagonal intersection of the source quad: (40,10)-(100,90) and (60,10)-(0,90).
    // Line 1: x = 40 + 60t, y = 10 + 80t; line 2: x = 60 - 60s, y = 10 + 80s -> t = s, 40 + 60t = 60 - 60t -> t = 1/6.
    close(applyH(H, [50, 10 + 80 / 6]), [0.5, 0.5]);
    // ...and it is NOT the bilinear midpoint (50, 50).
    expect(applyH(H, [50, 50])[1]).toBeGreaterThan(0.6);
  });

  it("inverts", () => {
    const H = homography(
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
      [
        [3, 1],
        [9, 2],
        [8, 7],
        [2, 6],
      ],
    );
    const Hi = invert3(H);
    close(applyH(Hi, applyH(H, [0.25, 0.8])), [0.25, 0.8]);
  });

  it("rejects a degenerate quad", () => {
    expect(() =>
      homography(
        [
          [0, 0],
          [1, 1],
          [2, 2],
          [3, 3],
        ],
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
        ],
      ),
    ).toThrow();
  });

  it("sizes the rectangle from the quad's mean edge lengths", () => {
    expect(
      rectSize([
        [0, 0],
        [200, 0],
        [200, 100],
        [0, 100],
      ]),
    ).toEqual({ w: 200, h: 100 });
  });

  it("warps a quad of a synthetic image back to its rectangle", () => {
    // Source: 64x64, left half red, right half blue; quad = the whole image.
    const src = makeImg(64, 64);
    for (let y = 0; y < 64; y++)
      for (let x = 0; x < 64; x++) {
        const i = (y * 64 + x) * 3;
        src.data[i] = x < 32 ? 1 : 0;
        src.data[i + 2] = x < 32 ? 0 : 1;
      }
    const out = warpQuad(
      src,
      [
        [0, 0],
        [64, 0],
        [64, 64],
        [0, 64],
      ],
      16,
      8,
    );
    expect(out.w).toBe(16);
    expect(out.data[0]).toBeCloseTo(1); // top-left red
    expect(out.data[(8 * 16 - 1) * 3 + 2]).toBeCloseTo(1); // bottom-right blue
  });
});

/** A horizontal + vertical ramp: maximal wrap-around discontinuity. */
function ramp(n: number): Img {
  const img = makeImg(n, n);
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const i = (y * n + x) * 3;
      img.data[i] = x / (n - 1);
      img.data[i + 1] = y / (n - 1);
      img.data[i + 2] = 0.5;
    }
  return img;
}

describe("seam blend", () => {
  it("a raw ramp has a large wrap-around seam", () => {
    expect(seamError(ramp(64))).toBeGreaterThan(0.4);
  });

  it("offset-and-blend makes opposite edges continuous", () => {
    const t = offsetBlend(ramp(64));
    // Wrap-around step no bigger than an interior step.
    expect(seamError(t)).toBeLessThan(0.05);
  });

  it("mirror-and-crossfade makes opposite edges continuous", () => {
    const t = mirrorCrossfade(ramp(64));
    expect(seamError(t)).toBeLessThan(0.05);
  });

  it("leaves a constant image constant", () => {
    const flat = makeImg(32, 32, 0.4);
    for (const t of [offsetBlend(flat), mirrorCrossfade(flat)]) expect(Math.max(...t.data) - Math.min(...t.data)).toBeLessThan(1e-6);
  });
});

describe("tone", () => {
  it("box blur preserves the mean", () => {
    const r = ramp(32);
    const b = boxBlur(r, 4);
    const mean = (img: Img) => img.data.reduce((s, v) => s + v, 0) / img.data.length;
    expect(mean(b)).toBeCloseTo(mean(r), 2);
  });

  it("flattening removes most of a lighting gradient", () => {
    const img = makeImg(64, 64);
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) for (let c = 0; c < 3; c++) img.data[(y * 64 + x) * 3 + c] = 0.3 + 0.4 * (x / 63);
    const f = flattenLighting(img, 1);
    const col = (x: number) => f.data[(32 * 64 + x) * 3];
    expect(Math.abs(col(60) - col(4))).toBeLessThan(0.1);
  });

  it("white balance pulls a colour cast part way to grey, within the gain limits", () => {
    const img = makeImg(8, 8);
    for (let i = 0; i < img.data.length; i += 3) {
      img.data[i] = 0.6;
      img.data[i + 1] = 0.5;
      img.data[i + 2] = 0.4;
    }
    const n = normaliseColour(img);
    expect(n.data[0] - n.data[2]).toBeLessThan(0.2);
    expect(n.data[0] - n.data[2]).toBeGreaterThan(0); // mild: not fully neutral
  });
});

describe("reply", () => {
  it("accepts a valid reply and drops out-of-image quads", () => {
    const r = parseSurfaceReply(
      JSON.stringify({
        room: "kitchen",
        surfaces: [
          { type: "floor", quad: [[10, 500], [600, 500], [700, 700], [0, 700]], confidence: 0.8, material: "oak vinyl plank" },
          { type: "wall", quad: [[0, 0], [5000, 0], [5000, 10], [0, 10]], confidence: 0.5, material: "white paint" },
        ],
      }),
      { w: 1568, h: 1044 },
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.plan.surfaces.map((s) => s.type)).toEqual(["floor"]);
      expect(r.plan.rejected).toHaveLength(1);
    }
  });

  it("rejects an unknown surface type", () => {
    const r = parseSurfaceReply(JSON.stringify({ room: "x", surfaces: [{ type: "ceiling", quad: [[0, 0], [1, 0], [1, 1], [0, 1]], confidence: 1, material: "" }] }), { w: 10, h: 10 });
    expect(r.ok).toBe(false);
  });
});

describe("grain alignment", () => {
  const stripes = (deg: number, n = 128): Img => {
    const img = makeImg(n, n);
    const t = (deg * Math.PI) / 180;
    // Stripes running along direction t: intensity varies across it.
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const v = 0.5 + 0.4 * Math.sin((-x * Math.sin(t) + y * Math.cos(t)) * 0.6);
        for (let c = 0; c < 3; c++) img.data[(y * n + x) * 3 + c] = v;
      }
    return img;
  };

  it("finds the direction stripes run in", () => {
    for (const deg of [0, 30, -20, 90]) {
      const g = grainAngle(stripes(deg));
      const diff = (((g.deg - deg) % 180) + 270) % 180 - 90;
      expect(Math.abs(diff)).toBeLessThan(3);
      expect(g.coherence).toBeGreaterThan(0.5);
    }
  });

  it("rotateCrop brings 30-degree stripes to horizontal", () => {
    const out = rotateCrop(stripes(30, 200), -30, 100);
    expect(out.w).toBe(100);
    const g = grainAngle(out);
    expect(Math.abs(g.deg)).toBeLessThan(3);
  });

  it("a flat image has no grain", () => {
    expect(grainAngle(makeImg(32, 32, 0.5)).coherence).toBe(0);
  });
});

describe("photo-level white balance", () => {
  it("keeps a warm material warm when the photo as a whole is neutral", () => {
    const wood = makeImg(8, 8);
    for (let i = 0; i < wood.data.length; i += 3) {
      wood.data[i] = 0.7;
      wood.data[i + 1] = 0.55;
      wood.data[i + 2] = 0.4;
    }
    const n = normaliseColour(wood, [0.5, 0.5, 0.5]);
    expect(n.data[0] - n.data[2]).toBeGreaterThan(0.25);
  });
});
