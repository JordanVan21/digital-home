import { describe, expect, it } from "vitest";
import {
  buildingNameFromTitle,
  judgePlaceCandidates,
  placesQuery,
  streetLineOfAddress,
  type PlaceCandidate,
  type PlaceMatchUnit,
} from "./places";

const P0 = { lat: 37.5492824, lon: -121.9806 };
/** Offset north by `m` metres. */
const north = (m: number) => ({ lat: P0.lat + m / 111195, lon: P0.lon });

const unit = (over: Partial<PlaceMatchUnit> = {}): PlaceMatchUnit => ({
  street: "3510 Beacon Ave",
  city: "Fremont",
  region: null,
  location: P0,
  titles: [],
  ...over,
});

const cand = (over: Partial<PlaceCandidate> = {}): PlaceCandidate => ({
  id: "ChIJbeacon",
  formattedAddress: "3510 Beacon Ave, Fremont, CA 94538, USA",
  location: north(15),
  types: ["apartment_complex", "apartment_building", "point_of_interest", "establishment"],
  ...over,
});

describe("buildingNameFromTitle", () => {
  it("drops a floor-plan suffix from a Zillow or Apartments.com title", () => {
    expect(buildingNameFromTitle("Beacon - Studio")).toBe("Beacon");
    expect(buildingNameFromTitle("Trinity Way Apartments - 1 Bed")).toBe("Trinity Way Apartments");
    expect(buildingNameFromTitle("Sundale - 2 Beds")).toBe("Sundale");
    expect(buildingNameFromTitle("Birchwood Apartments")).toBe("Birchwood Apartments");
  });

  it("is null for a title that is an address, a price or ad copy", () => {
    expect(buildingNameFromTitle("3510 Beacon Ave")).toBeNull();
    expect(buildingNameFromTitle("$2,940 / 1br - Furnished Studio")).toBeNull();
    expect(buildingNameFromTitle("Bright 1BR / 1BA in San Leandro (Ashland) – Near BART & I-580/880")).toBeNull();
    expect(buildingNameFromTitle("   ")).toBeNull();
    expect(buildingNameFromTitle("(undisclosed Address), Fremont, CA 94536")).toBeNull();
    expect(buildingNameFromTitle("46875 Shale Common, Fremont, CA")).toBeNull();
  });
});

describe("placesQuery", () => {
  it("is '<building>, <street>, <city>, CA' with only the parts we know", () => {
    expect(placesQuery(unit({ titles: ["Beacon - Studio"] }))).toBe("Beacon, 3510 Beacon Ave, Fremont, CA");
    expect(placesQuery(unit())).toBe("3510 Beacon Ave, Fremont, CA");
    expect(placesQuery(unit({ street: null, titles: ["Sundale - 2 Beds"] }))).toBe("Sundale, Fremont, CA");
    expect(placesQuery(unit({ region: "ca" }))).toBe("3510 Beacon Ave, Fremont, CA");
  });

  it("drops a unit number from the street and the building name when it repeats the street", () => {
    expect(placesQuery(unit({ street: "3510 Beacon Ave Apt 102" }))).toBe("3510 Beacon Ave, Fremont, CA");
    expect(placesQuery(unit({ street: "39665 Trinity Way", titles: ["Trinity Way"] }))).toBe(
      "39665 Trinity Way, Fremont, CA",
    );
  });

  it("drops a building name that is just the city", () => {
    expect(placesQuery(unit({ street: "46080 Fremont Blvd", titles: ["Fremont - Fremont Blvd. South"] }))).toBe(
      "46080 Fremont Blvd, Fremont, CA",
    );
  });

  it("cleans stray punctuation off the street", () => {
    expect(placesQuery(unit({ street: "1154 Holmes Ct," }))).toBe("1154 Holmes Ct, Fremont, CA");
  });

  it("needs a street name after the house number", () => {
    expect(placesQuery(unit({ street: "2380" }))).toBeNull();
  });

  it("is null when there is neither a street with a house number nor a building name", () => {
    expect(placesQuery(unit({ street: null }))).toBeNull();
    expect(placesQuery(unit({ street: "Mission Blvd" }))).toBeNull();
    expect(placesQuery(unit({ street: null, titles: ["Charming Hayward Home in Convenient Central Location"] }))).toBeNull();
  });

  it("keeps a building name with a bare street name (no house number)", () => {
    expect(placesQuery(unit({ street: "Mission Blvd", titles: ["Mission Gardens - 1 Bed"] }))).toBe(
      "Mission Gardens, Mission Blvd, Fremont, CA",
    );
  });
});

describe("streetLineOfAddress", () => {
  it("is the canonical street line before the first comma", () => {
    expect(streetLineOfAddress("3510 Beacon Ave, Fremont, CA 94538, USA")).toBe("3510 beacon ave");
    expect(streetLineOfAddress("3500 Pennsylvania Avenue #4, Fremont, CA 94536, USA")).toBe("3500 pennsylvania ave");
    expect(streetLineOfAddress("")).toBe("");
  });

  it("skips a leading building label to the numbered street line", () => {
    expect(streetLineOfAddress("Building 14, 3550 Pacific Ave, Livermore, CA 94550, USA")).toBe("3550 pacific ave");
  });
});

describe("judgePlaceCandidates", () => {
  it("accepts an apartment complex at the same house number and street", () => {
    const r = judgePlaceCandidates(unit({ street: "3510 Beacon Avenue" }), [cand()]);
    expect(r).toMatchObject({ status: "matched", placeId: "ChIJbeacon" });
    // Google's name and address are never part of the verdict (only the place id is kept).
    expect(Object.keys(r).sort()).toEqual(["confidence", "distanceM", "matchedBy", "placeId", "placeKind", "status"]);
    if (r.status !== "matched") throw new Error();
    expect(r.matchedBy).toBe("address");
    expect(r.placeKind).toBe("building");
    expect(r.distanceM).toBe(15);
    expect(r.confidence).toBeGreaterThanOrEqual(0.9);
  });

  it("accepts a missing street suffix on either side", () => {
    const r = judgePlaceCandidates(unit({ street: "3510 Beacon" }), [cand()]);
    expect(r.status).toBe("matched");
  });

  it("accepts a bare premise at the same address, as an address-only place", () => {
    const r = judgePlaceCandidates(unit(), [
      cand({ types: ["premise", "street_address"] }),
    ]);
    expect(r).toMatchObject({ status: "matched", matchedBy: "address", placeKind: "address" });
  });

  it("prefers a building to a bare premise at the same address, whatever Google's order", () => {
    const r = judgePlaceCandidates(unit(), [
      cand({ id: "ChIJpremise", types: ["premise"] }),
      cand({ id: "ChIJbuilding" }),
    ]);
    expect(r).toMatchObject({ status: "matched", placeId: "ChIJbuilding" });
  });

  it("accepts a building within 75 m whose house number differs (a complex spans numbers)", () => {
    const r = judgePlaceCandidates(unit({ street: "39655 Trinity Way" }), [
      cand({ formattedAddress: "39665 Trinity Way, Fremont, CA 94538, USA", location: north(60) }),
    ]);
    expect(r).toMatchObject({ status: "matched", matchedBy: "distance", placeKind: "building" });
    if (r.status !== "matched") throw new Error();
    expect(r.confidence).toBeLessThan(0.9);
  });

  it("picks the nearest building within 75 m, whatever Google's order", () => {
    const r = judgePlaceCandidates(unit({ street: null, titles: ["Sundale - 2 Beds"] }), [
      cand({ id: "ChIJfar", location: north(70) }),
      cand({ id: "ChIJnear", location: north(20) }),
    ]);
    expect(r).toMatchObject({ status: "matched", placeId: "ChIJnear", matchedBy: "distance" });
  });

  it("accepts a building within 75 m when our unit has no street", () => {
    const r = judgePlaceCandidates(unit({ street: null, titles: ["Sundale - 2 Beds"] }), [cand({ location: north(40) })]);
    expect(r).toMatchObject({ status: "matched", matchedBy: "distance" });
  });

  it("rejects a premise at another address however close: that is the house next door", () => {
    const r = judgePlaceCandidates(unit(), [
      cand({ formattedAddress: "3512 Beacon Ave, Fremont, CA 94538, USA", types: ["premise"], location: north(10) }),
    ]);
    expect(r).toEqual({ status: "no_match", reason: "address_mismatch" });
  });

  it("rejects a building at another address more than 75 m away", () => {
    const r = judgePlaceCandidates(unit(), [
      cand({ formattedAddress: "3600 Beacon Ave, Fremont, CA 94538, USA", location: north(120) }),
    ]);
    expect(r).toEqual({ status: "no_match", reason: "address_mismatch" });
  });

  it("rejects a non-residential place at the same address", () => {
    const r = judgePlaceCandidates(unit(), [
      cand({ types: ["real_estate_agency", "point_of_interest", "establishment"] }),
    ]);
    expect(r).toEqual({ status: "no_match", reason: "not_residential" });
  });

  it("accepts a residential place that is also a leasing office", () => {
    const r = judgePlaceCandidates(unit(), [
      cand({ types: ["apartment_complex", "real_estate_agency", "point_of_interest", "establishment"] }),
    ]);
    expect(r.status).toBe("matched");
  });

  it("needs an address match when our unit has no pin", () => {
    expect(
      judgePlaceCandidates(unit({ location: null }), [cand()]).status,
    ).toBe("matched");
    expect(
      judgePlaceCandidates(unit({ location: null, street: null, titles: ["Beacon - Studio"] }), [cand()]),
    ).toEqual({ status: "no_match", reason: "address_mismatch" });
  });

  it("rejects an address match more than 1 km from our pin: the same address in another town", () => {
    const r = judgePlaceCandidates(unit(), [cand({ types: ["premise"], location: north(7000) })]);
    expect(r).toEqual({ status: "no_match", reason: "too_far" });
    expect(judgePlaceCandidates(unit(), [cand({ types: ["premise"], location: north(900) })]).status).toBe("matched");
  });

  it("reports no results", () => {
    expect(judgePlaceCandidates(unit(), [])).toEqual({ status: "no_match", reason: "no_results" });
  });

  it("rejects a different street with the same house number", () => {
    const r = judgePlaceCandidates(unit(), [
      cand({ formattedAddress: "3510 Bacon St, Fremont, CA 94538, USA", types: ["premise"], location: north(10) }),
    ]);
    expect(r).toEqual({ status: "no_match", reason: "address_mismatch" });
  });
});
