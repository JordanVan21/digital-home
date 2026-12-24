import type { NormalizedPosting } from "@house/contracts";
import { describe, expect, it, vi } from "vitest";
import { fillCities, formatFillCities } from "./fillCities";
import { createMemoryRepository } from "./repository";

let seq = 0;
const posting = (over: Partial<NormalizedPosting> = {}): NormalizedPosting => {
  seq += 1;
  return {
    source: "craigslist",
    sourceListingId: `c-${seq}`,
    url: `https://sfbay.craigslist.org/${seq}.html`,
    title: "Place",
    priceCents: 250000,
    beds: 1,
    baths: 1,
    sqft: null,
    street: null,
    unit: null,
    city: null,
    region: "CA",
    postal: null,
    location: { lat: 37.426, lon: -121.9736 },
    photos: [],
    postedAt: null,
    flags: [],
    raw: null,
    ...over,
  };
};

describe("fillCities (AGE-26)", () => {
  async function seeded() {
    const repo = createMemoryRepository();
    const a = await repo.createUnit(posting(), null, null);
    const b = await repo.createUnit(posting({ location: { lat: 37.69, lon: -122.07 } }), null, null);
    const c = await repo.createUnit(posting({ location: { lat: 1, lon: 2 } }), null, null);
    const named = await repo.createUnit(posting({ city: "Fremont" }), null, null);
    const pinless = await repo.createUnit(posting({ location: null }), null, null);
    const fixture = await repo.createUnit(posting({ source: "fixture" }), null, null);
    const reverse = vi.fn(async (lat: number) =>
      lat === 37.426 ? "San Jose" : lat === 37.69 ? "Castro Valley" : null,
    );
    return { repo, reverse, ids: { a, b, c, named, pinless, fixture } };
  }

  it("fills the city of real units with a pin and no city; never touches a named city", async () => {
    const { repo, reverse, ids } = await seeded();
    const r = await fillCities({ repo, reverseGeocodeCity: reverse }, { dryRun: false });
    expect(r.counts).toEqual({ selected: 3, filled: 2, noCity: 1 });
    expect(r.cities).toEqual({ "San Jose": 1, "Castro Valley": 1 });
    const city = (id: string) => repo.inspect().units.find((u) => u.id === id)!.city;
    expect(city(ids.a)).toBe("San Jose");
    expect(city(ids.b)).toBe("Castro Valley");
    expect(city(ids.c)).toBeNull();
    expect(city(ids.named)).toBe("Fremont");
    expect(city(ids.fixture)).toBeNull();
    expect(reverse).toHaveBeenCalledTimes(3);
    expect(reverse).toHaveBeenCalledWith(37.426, -121.9736, repo.geocodeCache);
  });

  it("a dry run looks up but writes nothing; --limit caps the units", async () => {
    const { repo, reverse, ids } = await seeded();
    const dry = await fillCities({ repo, reverseGeocodeCity: reverse }, { dryRun: true });
    expect(dry.counts).toEqual({ selected: 3, filled: 2, noCity: 1 });
    expect(repo.inspect().units.find((u) => u.id === ids.a)!.city).toBeNull();
    const one = await fillCities({ repo, reverseGeocodeCity: reverse }, { dryRun: false, limit: 1 });
    expect(one.counts.selected).toBe(1);
  });

  it("stops at the deadline", async () => {
    const { repo, reverse } = await seeded();
    let t = 0;
    const r = await fillCities(
      { repo, reverseGeocodeCity: reverse },
      { dryRun: true, deadlineAt: 2, clock: () => t++ },
    );
    expect(r.counts.selected).toBe(2);
    expect(r.stopped).toMatch(/deadline/);
  });

  it("formats counts and cities", () => {
    expect(
      formatFillCities({ dryRun: true, counts: { selected: 3, filled: 2, noCity: 1 }, cities: { "San Jose": 2 } }),
    ).toBe(["(dry run: nothing written)", "selected  3", "filled    2", "no_city   1", "", "San Jose  2"].join("\n"));
  });
});
