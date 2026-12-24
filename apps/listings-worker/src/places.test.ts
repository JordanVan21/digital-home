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
    ["Near Small, CA", 37.55, -121.99, 4_000, 10_000],
    ["Near Big, CA", 37.4, -121.9, 100_000, 300_000],
    ["Far, CA", 38.5, -121.5, 200_000, 500_000],
  ];

  it("keeps places whose centre is inside the radius, most people first", () => {
    expect(citiesWithin(FREMONT, 25, places)).toEqual([
      { label: "Near Big, CA", distanceMiles: 11.4 },
      { label: "Near Small, CA", distanceMiles: 0.1 },
    ]);
  });

  it("ranks a big city at the edge of the radius above a smaller one at the centre", () => {
    const edge: Place[] = [
      ["Centre Mid, CA", 37.56, -121.99, 20_000, 50_000],
      ["Edge Big, CA", 37.9, -121.9886, 80_000, 200_000], // ~24 mi
    ];
    expect(citiesWithin(FREMONT, 25, edge).map((c) => c.label)).toEqual([
      "Edge Big, CA",
      "Centre Mid, CA",
    ]);
  });

  it("breaks a population tie by distance, then by name", () => {
    const tie: Place[] = [
      ["B Far, CA", 37.7, -121.9886, 1, 10_000],
      ["A Far, CA", 37.7, -121.9886, 1, 10_000],
      ["C Near, CA", 37.6, -121.9886, 1, 10_000],
    ];
    expect(citiesWithin(FREMONT, 25, tie).map((c) => c.label)).toEqual([
      "C Near, CA",
      "A Far, CA",
      "B Far, CA",
    ]);
  });

  it("is empty when no place is inside the radius", () => {
    expect(citiesWithin(FREMONT, 25, [places[2]!])).toEqual([]);
  });

  it("covers the Fremont 25 mi search from the Census list, San Jose first", () => {
    const labels = citiesWithin(FREMONT, 25).map((c) => c.label);
    expect(labels[0]).toBe("San Jose, CA");
    expect(labels.slice(0, 6)).toEqual(
      expect.arrayContaining(["Oakland, CA", "Fremont, CA", "Hayward, CA", "Sunnyvale, CA"]),
    );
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
  it("is the generated Census list with population, most people first", () => {
    expect(US_PLACES.length).toBeGreaterThan(1000);
    for (const [label, lat, lon, units, population] of US_PLACES) {
      expect(label).toMatch(/^.+, [A-Z]{2}$/);
      expect(Math.abs(lat)).toBeLessThanOrEqual(90);
      expect(Math.abs(lon)).toBeLessThanOrEqual(180);
      expect(units).toBeGreaterThanOrEqual(10_000);
      expect(population).toBeGreaterThan(0);
    }
    const pop = US_PLACES.map((p) => p[4]);
    expect(pop).toEqual([...pop].sort((a, b) => b - a));
  });
});
