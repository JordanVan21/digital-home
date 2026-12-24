import { describe, expect, it } from "vitest";
import { CHUNK_WORDS, MAX_DESCRIPTION_CHARS, MAX_TEXT_CHUNKS, chunkUnitText, cleanDescription, selectUnitPhotos, unitText } from "./unitPhotos";

const day = (d: number) => `2026-12-${String(d).padStart(2, "0")}T12:00:00.000Z`;

describe("selectUnitPhotos", () => {
  it("a posting's hash belongs to its own first photo only", () => {
    // The lead was dropped (a dead photo): photo 2 must not inherit the lead's hash.
    expect(
      selectUnitPhotos([
        { photos: ["https://x/a.jpg"], photoHash: "255", lastSeenAt: day(3) },
        { photos: ["https://x/b2.jpg"], photoHash: "255", leadDropped: true, lastSeenAt: day(2) },
      ]),
    ).toEqual(["https://x/a.jpg", "https://x/b2.jpg"]);
  });

  it("dedupes by url and by hash", () => {
    const photos = selectUnitPhotos([
      // Oldest: its lead photo is the newest posting's, re-uploaded (same dHash).
      { photos: ["https://x/c1.jpg", "https://x/c2.jpg"], photoHash: "255", lastSeenAt: day(1) },
      { photos: ["https://x/a1.jpg", "https://x/a2.jpg"], photoHash: "255", lastSeenAt: day(3) },
      // Shares a1 by url.
      { photos: ["https://x/a1.jpg", "https://x/b2.jpg"], photoHash: null, lastSeenAt: day(2) },
    ]);
    expect(photos).toEqual(["https://x/a1.jpg", "https://x/a2.jpg", "https://x/b2.jpg", "https://x/c2.jpg"]);
  });

  it("treats a hash within Hamming distance 10 as the same photo, and 11 as different", () => {
    const near = (0b1111111111n).toString(); // 10 bits from 0
    const far = (0b11111111111n).toString(); // 11 bits from 0
    const base = { photos: ["https://x/a.jpg"], photoHash: "0", lastSeenAt: day(3) };
    expect(selectUnitPhotos([base, { photos: ["https://x/b.jpg"], photoHash: near, lastSeenAt: day(2) }])).toEqual([
      "https://x/a.jpg",
    ]);
    expect(selectUnitPhotos([base, { photos: ["https://x/b.jpg"], photoHash: far, lastSeenAt: day(2) }])).toEqual([
      "https://x/a.jpg",
      "https://x/b.jpg",
    ]);
  });

  it("returns at most 8, newest posting first", () => {
    const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `https://x/${prefix}${i}.jpg`);
    const photos = selectUnitPhotos([
      { photos: many("old", 5), lastSeenAt: day(1) },
      { photos: many("new", 5), lastSeenAt: day(9) },
    ]);
    expect(photos).toEqual([...many("new", 5), ...many("old", 3)]);
    expect(selectUnitPhotos([{ photos: many("p", 20), lastSeenAt: day(1) }], 3)).toHaveLength(3);
  });

  it("returns nothing for postings without photos", () => {
    expect(selectUnitPhotos([{ photos: [], lastSeenAt: day(1) }])).toEqual([]);
  });
});

describe("unitText", () => {
  it("puts the newest title first, then the description, then other distinct titles", () => {
    const text = unitText([
      { title: "Old title", description: null, lastSeenAt: day(1) },
      { title: "Newest title", description: "Bright corner unit.", lastSeenAt: day(5) },
      { title: "newest title ", description: null, lastSeenAt: day(4) },
      { title: "Middle title", description: "Older ad text.", lastSeenAt: day(3) },
    ]);
    expect(text).toBe("Newest title\nBright corner unit.\nMiddle title\nOld title");
  });

  it("uses the newest description when the newest posting has none", () => {
    expect(
      unitText([
        { title: "Card", lastSeenAt: day(5) },
        { title: "Ad", description: "Ad body.", lastSeenAt: day(2) },
      ]),
    ).toBe("Card\nAd body.\nAd");
  });

  it("is capped at 4,000 characters", () => {
    const text = unitText([
      { title: "T", description: "x".repeat(5000), lastSeenAt: day(1) },
      { title: "Other", lastSeenAt: day(0 + 1) },
    ]);
    expect([...text]).toHaveLength(MAX_DESCRIPTION_CHARS);
    expect(text.startsWith("T\nxxx")).toBe(true);
  });
});

describe("cleanDescription", () => {
  it("collapses whitespace, trims and caps at 4,000 characters", () => {
    expect(cleanDescription("  a \n\n b\t c ")).toBe("a b c");
    expect([...cleanDescription("é".repeat(4100))]).toHaveLength(4000);
    expect(cleanDescription(" \n ")).toBe("");
  });
});

describe("chunkUnitText", () => {
  const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

  it("gives one chunk for a title alone, and the title first otherwise", () => {
    expect(chunkUnitText("Sunny 2BR")).toEqual(["Sunny 2BR"]);
    expect(chunkUnitText("Sunny 2BR\nBig windows. Near BART.\nOther title")).toEqual([
      "Sunny 2BR",
      "Big windows. Near BART. Other title",
    ]);
    expect(chunkUnitText("")).toEqual([]);
  });

  it("keeps sentences whole when they fit, and no chunk exceeds the word limit", () => {
    const sentence = (n: number) => `${Array.from({ length: n }, (_, i) => `w${i}`).join(" ")}.`;
    const text = `Title\n${sentence(25)} ${sentence(25)} ${sentence(90)}`;
    const chunks = chunkUnitText(text);
    expect(chunks[0]).toBe("Title");
    expect(chunks[1]).toBe(sentence(25));
    expect(chunks[2]).toBe(sentence(25));
    expect(chunks.every((c) => words(c) <= CHUNK_WORDS)).toBe(true);
    // The 90-word sentence is cut on word boundaries.
    expect(chunks.slice(3).map(words)).toEqual([40, 40, 10]);
  });

  it("never splits inside a number or a URL (fix round 1)", () => {
    expect(chunkUnitText("T\nRent $2,650.00 or $2.5k for 1.5 baths. See www.tempofremont.com now!")).toEqual([
      "T",
      "Rent $2,650.00 or $2.5k for 1.5 baths. See www.tempofremont.com now!",
    ]);
  });

  it("keeps an empty title as an empty first line, so the ad text is never taken for it", () => {
    const text = unitText([{ title: "", description: "Ad body here.", lastSeenAt: day(1) }]);
    expect(text).toBe("\nAd body here.");
    expect(chunkUnitText(text)).toEqual(["Ad body here."]);
  });

  it("is capped at 8 chunks", () => {
    const long = Array.from({ length: 1000 }, (_, i) => `w${i}`).join(" ");
    const chunks = chunkUnitText(`A title\n${long}`);
    expect(chunks).toHaveLength(MAX_TEXT_CHUNKS);
    expect(chunks[0]).toBe("A title");
  });

  it("caps an over-long title at the word limit too", () => {
    const title = Array.from({ length: 50 }, (_, i) => `t${i}`).join(" ");
    expect(words(chunkUnitText(title)[0]!)).toBe(CHUNK_WORDS);
  });
});
