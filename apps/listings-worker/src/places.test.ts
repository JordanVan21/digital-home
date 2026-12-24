import { haversineMiles } from "@house/listings";
import { describe, expect, it } from "vitest";
import { citiesWithin, placeLabel, searchBounds, US_PLACES, type Place } from "./places";

const FREMONT = { lat: 37.5485, lon: -121.9886 };

describe("placeLabel", () => {
  it.each([
    ["San Jose city", "CA", "San Jose, CA"],
    ["Castro Valley CDP", "CA", "Castro Valley, CA"],
    ["Danville town", "CA", "Danville, CA"],
    ["Winston-Salem city", "NC", "Winston-Salem, NC"],
    ["Carson City", "NV", "Carson City, NV"],
    ["Indianapolis city (balance)", "IN", "Indianapolis, IN"],
    ["Nashville-Davidson metropolitan government (balance)", "TN", "Nashville, TN"],
    ["Louisville/Jefferson County metro government (balance)", "KY", "Louisville, KY"],
    ["Lexington-Fayette urban county", "KY", "Lexington, KY"],
    ["Butte-Silver Bow (balance)", "MT", "Butte, MT"],
  ])("%s, %s -> %s", (name, usps, label) => {
    expect(placeLabel(name, usps)).toBe(label);
  });
});

describe("searchBounds", () => {
  it("is the box that just contains the circle", () => {
    const b = searchBounds(FREMONT, 25);
    expect(haversineMiles(FREMONT, { lat: b.north, lon: FREMONT.lon })).toBeCloseTo(25, 1);
    expect(haversineMiles(FREMONT, { lat: b.south, lon: FREMONT.lon })).toBeCloseTo(25, 1);
    expect(haversineMiles(FREMONT, { lat: FREMONT.lat, lon: b.east })).toBeCloseTo(25, 1);
    expect(haversineMiles(FREMONT, { lat: FREMONT.lat, lon: b.west })).toBeCloseTo(25, 1);
  });

  it("rounds to 6 decimals so the plan is stable", () => {
    const b = searchBounds(FREMONT, 25);
    for (const v of Object.values(b)) expect(v).toBe(Number(v.toFixed(6)));
  });
});

describe("citiesWithin", () => {
  const places: Place[] = [
    ["Near Small, CA", 37.55, -121.99, 10_000],
    ["Near Big, CA", 37.4, -121.9, 300_000],
    ["Far, CA", 38.5, -121.5, 500_000],
  ];

  it("keeps places whose centre is inside the radius, nearest first", () => {
    expect(citiesWithin(FREMONT, 25, places)).toEqual([
      { label: "Near Small, CA", distanceMiles: 0.1 },
      { label: "Near Big, CA", distanceMiles: 11.4 },
    ]);
  });

  it("breaks a distance tie by more housing units, then by name", () => {
    const tie: Place[] = [
      ["B Small, CA", 37.6, -121.9886, 10_000],
      ["A Small, CA", 37.6, -121.9886, 10_000],
      ["C Big, CA", 37.6, -121.9886, 90_000],
    ];
    expect(citiesWithin(FREMONT, 25, tie).map((c) => c.label)).toEqual([
      "C Big, CA",
      "A Small, CA",
      "B Small, CA",
    ]);
  });

  it("is empty when no place is inside the radius", () => {
    expect(citiesWithin(FREMONT, 25, [places[2]!])).toEqual([]);
  });

  it("covers the Fremont 25 mi search from the Census list, nearest first", () => {
    const cities = citiesWithin(FREMONT, 25);
    const labels = cities.map((c) => c.label);
    expect(labels.slice(0, 3)).toEqual(["Newark, CA", "Union City, CA", "Fremont, CA"]);
    const d = cities.map((c) => c.distanceMiles);
    expect(d).toEqual([...d].sort((a, b) => a - b));
    expect(labels).toEqual(
      expect.arrayContaining(
        [
          "Fremont", "San Jose", "Santa Clara", "Sunnyvale", "Milpitas", "Newark",
          "Union City", "Hayward", "Pleasanton", "Dublin", "Mountain View", "Cupertino",
          "Campbell", "Castro Valley", "San Leandro",
        ].map((c) => `${c}, CA`),
      ),
    );
    expect(labels).not.toContain("San Francisco, CA"); // ~30 mi
    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe("US_PLACES", () => {
  it("is the generated Census list, sorted by housing units", () => {
    expect(US_PLACES.length).toBeGreaterThan(1000);
    for (const [label, lat, lon, units] of US_PLACES) {
      expect(label).toMatch(/^.+, [A-Z]{2}$/);
      expect(Math.abs(lat)).toBeLessThanOrEqual(90);
      expect(Math.abs(lon)).toBeLessThanOrEqual(180);
      expect(units).toBeGreaterThanOrEqual(10_000);
    }
    const units = US_PLACES.map((p) => p[3]);
    expect(units).toEqual([...units].sort((a, b) => b - a));
  });
});
