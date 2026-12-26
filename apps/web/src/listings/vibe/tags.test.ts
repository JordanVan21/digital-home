import { describe, expect, it } from "vitest";
import { TAG_VOCABULARY } from "@house/listings";
import { MAX_RELEVANT_TAGS, TAG_SYNONYMS, relevantTags, tagLabel } from "./tags";

describe("relevantTags", () => {
  it("finds high_rise and floor_to_ceiling_windows", () => {
    expect(relevantTags("high rise with floor to ceiling windows")).toEqual(
      expect.arrayContaining(["high_rise", "floor_to_ceiling_windows"]),
    );
  });
  it("reads the executive's phrase", () => {
    expect(relevantTags("high rise, large windows")).toEqual(["high_rise", "large_windows"]);
  });
  it("ignores case, hyphens, underscores and plurals", () => {
    expect(relevantTags("High-Rise towers; Floor-to-ceiling WINDOW")).toEqual(
      expect.arrayContaining(["high_rise", "floor_to_ceiling_windows"]),
    );
    expect(relevantTags("balconies and city views")).toEqual(["balcony", "city_view"]);
  });
  it("matches whole words only", () => {
    // "pool" inside "Liverpool", "gym" inside "gymnast", "tile" inside "versatile"
    expect(relevantTags("Liverpool gymnast, versatile")).toEqual([]);
  });
  it("a longer phrase wins over the shorter one inside it", () => {
    // "open floor plan" is open_plan, not the floor_plan picture type
    expect(relevantTags("open floor plan")).toEqual(["open_plan"]);
    expect(relevantTags("a floor plan")).toEqual(["floor_plan"]);
  });
  it("leaves ambiguous single words alone", () => {
    expect(relevantTags("dark wood floors")).toEqual(["hardwood"]);
  });
  it("does not read the city Mountain View as a hill view", () => {
    expect(relevantTags("near Mountain View")).not.toContain("hill_view");
  });
  it("orders tags by where they appear and lists each once", () => {
    expect(relevantTags("pool, gym, another pool")).toEqual(["pool", "gym"]);
  });
  it("blank text gives no tags", () => {
    expect(relevantTags("   ")).toEqual([]);
  });
  it("adds tags on at least 30% of a collection's photos, most common first", () => {
    const freq = new Map([
      ["balcony", 0.3],
      ["modern", 0.8],
      ["carpet", 0.29],
      ["high_rise", 0.9],
    ]);
    expect(relevantTags("high rise", freq)).toEqual(["high_rise", "modern", "balcony"]);
  });
  it("returns at most 12", () => {
    const all = TAG_VOCABULARY.map((t) => t.replace(/_/g, " ")).join(", ");
    const tags = relevantTags(all);
    expect(tags).toHaveLength(MAX_RELEVANT_TAGS);
    expect(MAX_RELEVANT_TAGS).toBe(12);
  });
  it("only ever returns vocabulary tags from text", () => {
    const vocab = new Set(TAG_VOCABULARY);
    for (const phrases of Object.values(TAG_SYNONYMS))
      for (const p of phrases) for (const t of relevantTags(p)) expect(vocab.has(t)).toBe(true);
  });
});

describe("TAG_SYNONYMS", () => {
  it("covers every vocabulary tag and nothing else", () => {
    expect(Object.keys(TAG_SYNONYMS).sort()).toEqual([...TAG_VOCABULARY].sort());
  });
  it("each tag's own words find it", () => {
    for (const t of TAG_VOCABULARY) expect(relevantTags(tagLabel(t))).toContain(t);
  });
});

describe("tagLabel", () => {
  it("writes tags in plain words", () => {
    expect(tagLabel("floor_to_ceiling_windows")).toBe("floor-to-ceiling windows");
    expect(tagLabel("high_rise")).toBe("high rise");
    expect(tagLabel("city_view")).toBe("city view");
    expect(tagLabel("in_unit_laundry")).toBe("in-unit laundry");
    expect(tagLabel("living")).toBe("living room");
  });
  it("free tags read as words too", () => {
    expect(tagLabel("exposed_brick")).toBe("exposed brick");
  });
});
