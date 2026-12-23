import { describe, expect, it } from "vitest";
import {
  emptyFacts,
  factRank,
  factsFromRaw,
  reconcileUnitFacts,
  structuredFacts,
  unitFactsFromPostings,
  type PostingFacts,
} from "./facts";

const f = (over: Partial<PostingFacts> = {}): PostingFacts => ({ ...emptyFacts(), ...over });

describe("unitFactsFromPostings", () => {
  it("is all null for no postings or postings that say nothing", () => {
    expect(unitFactsFromPostings([])).toEqual(emptyFacts());
    expect(unitFactsFromPostings([f(), f()])).toEqual(emptyFacts());
  });

  it("takes the majority of beds, baths and size, ignoring unknowns", () => {
    const out = unitFactsFromPostings([
      f({ beds: 2, baths: 1, sqft: 900 }),
      f({ beds: 2, baths: 1.5, sqft: 900 }),
      f({ beds: 1, baths: 1 }),
      f(),
    ]);
    expect(out).toMatchObject({ beds: 2, baths: 1, sqft: 900 });
  });

  it("leaves a field null when the top two values tie", () => {
    expect(unitFactsFromPostings([f({ beds: 1 }), f({ beds: 2 })]).beds).toBeNull();
  });

  it("picks the most common street with a house number, in the first posting's spelling", () => {
    const out = unitFactsFromPostings([
      f({ street: "Branham Ln" }),
      f({ street: "1520 Branham Lane", unit: "Apt 4" }),
      f({ street: "1520 branham ln", unit: "#4" }),
      f({ street: "99 Other St" }),
    ]);
    expect(out.street).toBe("1520 Branham Lane");
    expect(out.unit).toBe("Apt 4");
  });

  it("ignores streets without a house number", () => {
    expect(unitFactsFromPostings([f({ street: "68th Ave" }), f({ street: "Buena Vista" })]).street).toBeNull();
  });

  it("puts the pin at the centroid of the postings' pins", () => {
    const out = unitFactsFromPostings([f({ lat: 37, lon: -122 }), f({ lat: 38, lon: -121 }), f()]);
    expect(out.lat).toBeCloseTo(37.5);
    expect(out.lon).toBeCloseTo(-121.5);
  });
});

describe("reconcileUnitFacts", () => {
  it("fills what the unit lacks and never overwrites", () => {
    const { fill, conflicts } = reconcileUnitFacts(
      f({ beds: 2 }),
      [f({ beds: 2, baths: 1, street: "5 Elm St", lat: 37, lon: -122 }), f({ beds: 2, baths: 1 })],
    );
    expect(fill).toEqual({ baths: 1, street: "5 Elm St", lat: 37, lon: -122 });
    expect(conflicts).toEqual([]);
  });

  it("reports, without filling, a known value every posting contradicts", () => {
    const { fill, conflicts } = reconcileUnitFacts(
      f({ beds: 3, street: "1 Oak St" }),
      [f({ beds: 1, street: "2 Elm St" }), f({ beds: 1, street: "2 elm street" })],
    );
    expect(fill).toEqual({});
    expect(conflicts.map((c) => c.field)).toEqual(["beds", "street"]);
  });

  it("is not a conflict when postings disagree among themselves or one agrees", () => {
    expect(reconcileUnitFacts(f({ beds: 3 }), [f({ beds: 1 }), f({ beds: 2 })]).conflicts).toEqual([]);
    expect(reconcileUnitFacts(f({ beds: 3 }), [f({ beds: 1 }), f({ beds: 3 })]).conflicts).toEqual([]);
    expect(reconcileUnitFacts(f({ street: "1 Oak St" }), [f({ street: "1 Oak" })]).conflicts).toEqual([]);
  });

  // AGE-25: a recheck corrects postings' counts (facts_source "exact"); the unit follows.
  const sourced = (over: Partial<PostingFacts>, src: Record<string, string>) => ({ ...f(over), factsSource: src });

  it("corrects a known beds/baths/size to the sourced value every posting gives (AGE-25)", () => {
    const { fill, correct, conflicts } = reconcileUnitFacts(f({ beds: 1, baths: 3, sqft: 700 }), [
      sourced({ beds: 1, baths: 2.5, sqft: 650 }, { beds: "detail", baths: "exact", sqft: "detail" }),
      sourced({ beds: 1, baths: 2.5 }, { beds: "detail", baths: "exact" }),
    ]);
    expect(correct).toEqual({ baths: 2.5, sqft: 650 });
    expect(fill).toEqual({});
    expect(conflicts).toEqual([]);
  });

  it("the highest-ranked source decides: an exact count outranks a structured one (AGE-25)", () => {
    const r = reconcileUnitFacts(f({ baths: 2 }), [
      sourced({ baths: 1.5 }, { baths: "exact" }),
      sourced({ baths: 2 }, { baths: "structured" }),
    ]);
    expect(r.correct).toEqual({ baths: 1.5 });
    expect(r.conflicts).toEqual([]);
    // Top-ranked postings that disagree among themselves decide nothing.
    const split = reconcileUnitFacts(f({ baths: 2 }), [
      sourced({ baths: 1.5 }, { baths: "exact" }),
      sourced({ baths: 2.5 }, { baths: "exact" }),
    ]);
    expect(split).toMatchObject({ correct: {}, conflicts: [] });
  });

  it("unsourced values every posting gives are only reported, as before (AGE-25)", () => {
    const r = reconcileUnitFacts(f({ beds: 3 }), [f({ beds: 1 }), f({ beds: 1 })]);
    expect(r.correct).toEqual({});
    expect(r.conflicts.map((c) => c.field)).toEqual(["beds"]);
  });
});

describe("factRank", () => {
  it("orders exact > detail > structured = raw > other > unknown", () => {
    expect(["exact", "detail", "structured", "raw", "manual", undefined].map(factRank)).toEqual([4, 3, 2, 2, 1, 0]);
  });
});

describe("factsFromRaw", () => {
  it("reads a JSON-LD block", () => {
    expect(
      factsFromRaw({
        ld: {
          numberOfBedrooms: 2,
          numberOfBathroomsTotal: "1.5",
          floorSize: { value: 850 },
          address: { streetAddress: " 12 Elm St " },
          latitude: "37.5",
          longitude: -122,
        },
      }),
    ).toMatchObject({ beds: 2, baths: 1.5, sqft: 850, street: "12 Elm St", lat: 37.5, lon: -122 });
  });

  it("reads plain keys and ignores a location label, a null or a 0,0 pin", () => {
    expect(factsFromRaw({ beds: 1, sqft: 600 })).toMatchObject({ beds: 1, sqft: 600 });
    expect(factsFromRaw({ location: "fremont" })).toEqual(emptyFacts());
    expect(factsFromRaw(null)).toEqual(emptyFacts());
    expect(factsFromRaw({ lat: 0, lon: 0 }).lat).toBeNull();
  });
});

describe("structuredFacts", () => {
  const p = { beds: 2, baths: 1, sqft: 900, street: "1 A St", unit: "3", location: { lat: 1, lon: 2 } };
  it("keeps everything but title-derived beds and baths", () => {
    expect(structuredFacts(p)).toEqual({ beds: 2, baths: 1, sqft: 900, street: "1 A St", unit: "3", lat: 1, lon: 2 });
    expect(structuredFacts({ ...p, titleDerived: ["beds"] })).toMatchObject({ beds: null, baths: 1 });
    expect(structuredFacts({ ...p, titleDerived: ["beds", "baths"], location: null })).toMatchObject({
      beds: null,
      baths: null,
      lat: null,
      lon: null,
    });
  });
});
