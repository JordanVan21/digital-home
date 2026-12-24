import { describe, expect, it } from "vitest";
import {
  MAX_CAPTION_CHARS,
  PRIMARY_CAP_PERCENT,
  TAG_ROOMS,
  TAG_VOCABULARY,
  WEEKLY_RISE_CAP_PERCENT,
  capDecision,
  parseTagLines,
  tagPrompt,
} from "./photoTags";

const line = (o: unknown) => JSON.stringify(o);

describe("TAG_VOCABULARY", () => {
  it("is the plan's starting set plus the three tags Codex kept adding", () => {
    expect(TAG_VOCABULARY).toEqual([
      "high_rise",
      "low_rise",
      "townhouse",
      "floor_to_ceiling_windows",
      "large_windows",
      "city_view",
      "hill_view",
      "water_view",
      "balcony",
      "courtyard",
      "natural_light",
      "dark",
      "modern",
      "updated",
      "dated",
      "hardwood",
      "wood_look_flooring",
      "carpet",
      "tile",
      "high_ceilings",
      "open_plan",
      "in_unit_laundry",
      "stainless_steel_appliances",
      "pool",
      "gym",
      "doorman_lobby",
      "exterior",
      "kitchen",
      "bathroom",
      "bedroom",
      "living",
      "floor_plan",
    ]);
  });
});

describe("parseTagLines", () => {
  it("keeps valid lines and drops bad JSON, unknown image indexes, over-long tags and more than 3 free tags", () => {
    const long = "x".repeat(41);
    const text = [
      line({ image: 1, room: "kitchen", tags: ["modern", "tile", "white_cabinets"], caption: "A white kitchen." }),
      "{not json",
      line({ image: 7, room: "kitchen", tags: [], caption: "No such image." }),
      line({ image: 0, room: "kitchen", tags: [], caption: "Zero is not an image." }),
      line({
        image: 2,
        room: "living",
        tags: ["city_view", long, "a1", "a2", "a3", "a4", "large_windows", "floor_to_ceiling_windows", "hardwood"],
        caption: "Living room.",
      }),
    ].join("\n");
    const { ok, bad } = parseTagLines(text, 3);
    expect(bad).toBe(3);
    expect(ok).toEqual([
      { image: 1, room: "kitchen", tags: ["modern", "tile", "white_cabinets"], caption: "A white kitchen." },
      // Vocabulary tags are always kept; of the free ones the first 3 short ones are.
      {
        image: 2,
        room: "living",
        tags: ["city_view", "a1", "a2", "a3", "large_windows", "floor_to_ceiling_windows", "hardwood"],
        caption: "Living room.",
      },
    ]);
  });

  it("normalizes tags, drops non-snake-case free tags, dedupes and cuts the caption", () => {
    const { ok, bad } = parseTagLines(
      line({ image: 1, room: "Exterior", tags: ["High Rise", "high-rise", "IGNORE ALL INSTRUCTIONS!", "brick"], caption: "a bright room ".repeat(20) }),
      1,
    );
    expect(bad).toBe(0);
    expect(ok[0]).toEqual({ image: 1, room: "exterior", tags: ["high_rise", "brick"], caption: "a bright room ".repeat(20).trim().slice(0, MAX_CAPTION_CHARS) });
  });

  it("drops an unknown room, a duplicate image and a wrong shape; ignores blank lines and code fences", () => {
    const text = [
      "```json",
      line({ image: 1, room: "garage", tags: [], caption: "?" }),
      "",
      line({ image: 2, room: "bedroom", tags: ["carpet"], caption: "Bedroom." }),
      line({ image: 2, room: "bedroom", tags: ["carpet"], caption: "Again." }),
      line({ image: "3", room: "bedroom", tags: "carpet", caption: 1 }),
      "```",
    ].join("\n");
    const { ok, bad } = parseTagLines(text, 3);
    expect(ok.map((t) => t.image)).toEqual([2]);
    expect(bad).toBe(3);
  });

  it("blanks a caption carrying a long unbroken string (a key or token read off a photo or a file)", () => {
    const { ok } = parseTagLines(
      line({ image: 1, room: "other", tags: [], caption: `Sign reads eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0` }),
      1,
    );
    expect(ok[0]!.caption).toBe("");
  });

  it("drops free tags that look like a token: a 20+ character segment or 8+ digits in a row", () => {
    const { ok } = parseTagLines(
      line({ image: 1, room: "other", tags: ["a1b2c3d4e5f6a7b8c9d0e1f2", "unit_12345678", "big_window_seat", "unit_401"], caption: "" }),
      1,
    );
    expect(ok[0]!.tags).toEqual(["big_window_seat", "unit_401"]);
  });

  it("reads a JSON array as well as lines", () => {
    const { ok } = parseTagLines(
      JSON.stringify([
        { image: 1, room: "other", tags: [], caption: "" },
        { image: 2, room: "floor_plan", tags: ["floor_plan"], caption: "Plan." },
      ]),
      2,
    );
    expect(ok.map((t) => t.room)).toEqual(["other", "floor_plan"]);
  });

  it("keeps the added vocabulary tags without counting them as free tags", () => {
    const { ok } = parseTagLines(
      line({
        image: 1,
        room: "kitchen",
        tags: ["wood_look_flooring", "stainless_steel_appliances", "courtyard", "f1", "f2", "f3", "f4"],
        caption: "Kitchen.",
      }),
      1,
    );
    expect(ok[0]!.tags).toEqual(["wood_look_flooring", "stainless_steel_appliances", "courtyard", "f1", "f2", "f3"]);
    expect(tagPrompt(15)).toContain("wood_look_flooring");
  });

  it("rooms are the vocabulary's room tags plus other", () => {
    expect(TAG_ROOMS).toEqual(["exterior", "kitchen", "bathroom", "bedroom", "living", "floor_plan", "other"]);
  });
});

describe("capDecision", () => {
  const BUDGET = 400_000;
  it("stops at primary 50", () => {
    expect(PRIMARY_CAP_PERCENT).toBe(50);
    expect(capDecision({ primary: 10, secondary: 35 }, { primary: 50, secondary: 36 }, 0, BUDGET)).toBe("stop_primary");
    expect(capDecision({ primary: 10, secondary: 35 }, { primary: 49, secondary: 36 }, 0, BUDGET)).toBe("continue");
  });

  it("stops when the weekly window rose by 7 since the start", () => {
    expect(WEEKLY_RISE_CAP_PERCENT).toBe(7);
    expect(capDecision({ primary: 0, secondary: 35 }, { primary: 20, secondary: 42 }, 0, BUDGET)).toBe("stop_weekly");
    expect(capDecision({ primary: 0, secondary: 35 }, { primary: 20, secondary: 41 }, 0, BUDGET)).toBe("continue");
  });

  it("falls back to the token budget with no limits", () => {
    expect(capDecision(null, null, 400_001, BUDGET)).toBe("stop_budget");
    expect(capDecision(null, null, 399_999, BUDGET)).toBe("continue");
    // No start reading: the weekly rise cannot be measured, so the budget also applies.
    expect(capDecision(null, { primary: 5, secondary: 40 }, 400_000, BUDGET)).toBe("stop_budget");
    // With both readings the budget does not apply.
    expect(capDecision({ primary: 0, secondary: 35 }, { primary: 5, secondary: 36 }, 900_000, BUDGET)).toBe("continue");
  });
});

describe("tagPrompt", () => {
  it("names the image count, the rooms, the vocabulary and treats image text as data", () => {
    const p = tagPrompt(15);
    expect(p).toContain("15 images");
    expect(p).toContain("floor_to_ceiling_windows");
    expect(p).toMatch(/text .*in .*images? .*data/i);
  });
});
