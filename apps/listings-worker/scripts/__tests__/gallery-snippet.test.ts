// @vitest-environment jsdom
// The fixed, read-only gallery snippet (AGE-58) that the Chrome run may execute, run here
// in jsdom against synthetic detail pages (see the fixtures' header comments).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const SNIPPET = readFileSync(join(HERE, "../chrome-snippets/gallery-photos.js"), "utf8");
const fixture = (name: string) => readFileSync(join(HERE, "fixtures", name), "utf8");

/** Run the snippet against a page as the Chrome tool would (its value is the last expression's). */
function run(html: string): { photos: string[]; before: string; after: string } {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const before = doc.documentElement.outerHTML;
  const out = new Function("document", `return ${SNIPPET}`)(doc) as unknown;
  expect(typeof out).toBe("string");
  return { photos: JSON.parse(out as string), before, after: doc.documentElement.outerHTML };
}

describe("chrome-snippets/gallery-photos.js", () => {
  it("returns a Zillow page's listing photos once each, at their largest size, in page order", () => {
    const { photos } = run(fixture("zillow-detail.html"));
    expect(photos).toEqual([
      "https://photos.zillowstatic.com/fp/aaa111-cc_ft_1536.webp",
      "https://photos.zillowstatic.com/fp/ddd444-cc_ft_960.jpg",
      "https://photos.zillowstatic.com/fp/eee555-cc_ft_768.jpg",
      "https://photos.zillowstatic.com/fp/bbb222-uncropped_scaled_within_1536_1152.jpg",
      "https://photos.zillowstatic.com/fp/ccc333-cc_ft_1152.jpg",
    ]);
  });

  it("returns an Apartments.com page's photos from every imagesN host, deduped, &amp; decoded", () => {
    const { photos } = run(fixture("apartments-detail.html"));
    expect(photos).toEqual([
      "https://images1.apartments.com/i2/AbC-dEf_123/117/the-verve-fremont-ca-primary-photo.jpg",
      "https://images1.apartments.com/i2/GhI_jkl-456/111/the-verve-fremont-ca-pool.jpg?p=1&w=1200",
      "https://images2.apartments.com/i2/MnO-pqr789/111/the-verve-fremont-ca-kitchen.jpg",
      "https://images.apartments.com/i2/StU_vwx/111/the-verve-fremont-ca-gym.webp",
    ]);
  });

  it("reads srcset, data-src and src of img and source elements", () => {
    const { photos } = run(`<body>
      <img src="https://images1.apartments.com/i2/a/1/src.jpg">
      <img data-src="https://images1.apartments.com/i2/b/1/data-src.jpg">
      <picture><source srcset="https://images1.apartments.com/i2/c/1/s-small.jpg 1x, https://images1.apartments.com/i2/c/1/s-big.jpg 2x"></picture>
    </body>`);
    expect(photos).toEqual([
      "https://images1.apartments.com/i2/a/1/src.jpg",
      "https://images1.apartments.com/i2/b/1/data-src.jpg",
      "https://images1.apartments.com/i2/c/1/s-small.jpg",
      "https://images1.apartments.com/i2/c/1/s-big.jpg",
    ]);
  });

  it("ignores other hosts, http:, look-alike hosts and Zillow images outside /fp/", () => {
    const { photos } = run(`<body>
      <img src="http://photos.zillowstatic.com/fp/x1-cc_ft_960.jpg">
      <img src="https://photos.zillowstatic.com.evil.io/fp/x2-cc_ft_960.jpg">
      <img src="https://evilphotos.zillowstatic.com/fp/x3-cc_ft_960.jpg">
      <img src="https://imagesx.apartments.com/i2/x4.jpg">
      <img src="https://photos.zillowstatic.com/h_g/x5.jpg">
      <img src="https://www.apartments.com/x6.jpg">
      <img src="https://photos.zillowstatic.com/fp/ok-cc_ft_960.jpg">
    </body>`);
    expect(photos).toEqual(["https://photos.zillowstatic.com/fp/ok-cc_ft_960.jpg"]);
  });

  it("returns at most 40 photos, an empty array on a page with none", () => {
    const imgs = Array.from({ length: 55 }, (_, i) => `<img src="https://images1.apartments.com/i2/p${i}/1/x.jpg">`);
    const { photos } = run(`<body>${imgs.join("")}</body>`);
    expect(photos).toHaveLength(40);
    expect(photos[0]).toBe("https://images1.apartments.com/i2/p0/1/x.jpg");
    expect(run("<body><p>Press and hold</p></body>").photos).toEqual([]);
  });

  it("changes nothing on the page", () => {
    for (const name of ["zillow-detail.html", "apartments-detail.html"]) {
      const { before, after } = run(fixture(name));
      expect(after).toBe(before);
    }
  });

  it("is short, plainly read-only, and copies cleanly through JSON (no backslashes or double quotes)", () => {
    expect(SNIPPET.length).toBeLessThan(1600);
    expect(SNIPPET).not.toMatch(/\\/);
    expect(SNIPPET).not.toMatch(/"/);
    for (const banned of [
      /fetch/, /XMLHttpRequest/, /sendBeacon/, /WebSocket/, /EventSource/, /import\s*\(/,
      /setTimeout/, /setInterval/, /requestAnimationFrame/, /queueMicrotask/, /await/,
      /\.click/, /dispatchEvent/, /submit/, /focus/, /\.open\(/, /postMessage/,
      /location/, /history/, /cookie/, /Storage/, /indexedDB/,
      /innerHTML\s*=/, /outerHTML\s*=/, /textContent\s*=/, /setAttribute/, /removeAttribute/,
      /append/, /insert/, /remove/, /replaceWith/, /\.write/, /\.src\s*=/, /style\./,
      /\beval\b/, /Function\(/, /new Image/, /createElement/,
    ])
      expect(SNIPPET, String(banned)).not.toMatch(banned);
  });
});
