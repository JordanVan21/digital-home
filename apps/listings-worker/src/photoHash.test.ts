import { readFileSync } from "node:fs";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dHash, hamming, hashPhotoUrl } from "./photoHash";

const fixture = (n: string) =>
  readFileSync(new URL(`./__fixtures__/${n}`, import.meta.url));

describe("dHash", () => {
  it("is stable under a 50% resize (Hamming <= 4)", async () => {
    const a = fixture("photo-a.jpg");
    const meta = await sharp(a).metadata();
    const half = await sharp(a)
      .resize(Math.round(meta.width! / 2))
      .jpeg()
      .toBuffer();
    expect(hamming(await dHash(a), await dHash(half))).toBeLessThanOrEqual(4);
  });

  it("separates different photos (Hamming > 20)", async () => {
    const d = hamming(
      await dHash(fixture("photo-a.jpg")),
      await dHash(fixture("photo-b.jpg")),
    );
    expect(d).toBeGreaterThan(20);
  });

  it("is a 64-bit unsigned value", async () => {
    const h = await dHash(fixture("photo-a.jpg"));
    expect(h).toBeGreaterThanOrEqual(0n);
    expect(h).toBeLessThan(1n << 64n);
  });
});

describe("hashPhotoUrl", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("hashes a fetched image", async () => {
    const buf = fixture("photo-a.jpg");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array(buf), { status: 200 })),
    );
    expect(await hashPhotoUrl("https://x.test/a.jpg")).toBe(await dHash(buf));
  });

  it("returns null on HTTP errors, network errors and non-images", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 404 })));
    expect(await hashPhotoUrl("https://x.test/a.jpg")).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("boom"); }));
    expect(await hashPhotoUrl("https://x.test/a.jpg")).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { status: 200 })));
    expect(await hashPhotoUrl("https://x.test/a.jpg")).toBeNull();
  });
});
