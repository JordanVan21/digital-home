import { describe, expect, it } from "vitest";
import {
  deriveFacts,
  emptyFacts,
  factsFromRaw,
  reconcileUnitFacts,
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

describe("deriveFacts", () => {
  const base = { have: emptyFacts(), raw: null, title: "Nice 2BR 1BA" };
  it("falls back to the title for beds and baths only", () => {
    expect(deriveFacts({ ...base, soleUnit: null })).toMatchObject({ beds: 2, baths: 1, sqft: null });
  });
  it("prefers raw, then the sole unit's values, over the title", () => {
    expect(deriveFacts({ ...base, raw: { beds: 3 }, soleUnit: f({ beds: 1, baths: 2, sqft: 700 }) })).toMatchObject({
      beds: 3,
      baths: 2,
      sqft: 700,
    });
  });
  it("keeps what the posting already has and takes a pin as a pair", () => {
    const out = deriveFacts({
      have: f({ beds: 4, lat: 1, lon: 2 }),
      raw: null,
      title: "1BR",
      soleUnit: f({ lat: 9, lon: 9 }),
    });
    expect(out).toMatchObject({ beds: 4, lat: 1, lon: 2 });
    expect(deriveFacts({ ...base, soleUnit: f({ lat: 9, lon: 8 }) })).toMatchObject({ lat: 9, lon: 8 });
  });
});
