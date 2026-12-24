import { describe, expect, it } from "vitest";
import type { PlaceCandidate } from "@house/listings";
import {
  formatPlacesMatch,
  parsePlacesMatchArgs,
  PlacesApiError,
  placesMatch,
  unitsDue,
  type PlaceMatchRow,
  type PlacesMatchStore,
  type PlacesUnit,
} from "./placesMatch";

const NOW = Date.parse("2026-12-23T12:00:00Z");
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString();

const unit = (id: string, over: Partial<PlacesUnit> = {}): PlacesUnit => ({
  id,
  street: "3510 Beacon Ave",
  city: "Fremont",
  region: "CA",
  location: { lat: 37.5493, lon: -121.9806 },
  titles: [],
  ...over,
});

const beacon: PlaceCandidate = {
  id: "ChIJbeacon",
  formattedAddress: "3510 Beacon Ave, Fremont, CA 94538, USA",
  location: { lat: 37.5494, lon: -121.9806 },
  types: ["apartment_complex"],
};

function memoryStore(units: PlacesUnit[], matched: Record<string, string> = {}) {
  const saved: PlaceMatchRow[] = [];
  const store: PlacesMatchStore = {
    apartmentUnits: async () => units,
    matchedAt: async () => new Map(Object.entries(matched)),
    save: async (row) => void saved.push(row),
  };
  return { store, saved };
}

describe("unitsDue", () => {
  it("puts never-matched units first, then rows older than refreshDays oldest first, skipping fresh ones", () => {
    const units = [unit("a"), unit("b"), unit("c"), unit("d")];
    const due = unitsDue(units, new Map([["a", daysAgo(40)], ["b", daysAgo(5)], ["d", daysAgo(90)]]), 30, NOW);
    expect(due.map((u) => u.id)).toEqual(["c", "d", "a"]);
  });
});

describe("placesMatch", () => {
  it("matches, records a no_match with its reason, and counts every Text Search call", async () => {
    const { store, saved } = memoryStore([
      unit("hit"),
      unit("miss", { street: "100 Elsewhere St" }),
      unit("nothing", { street: null }),
    ]);
    const queries: string[] = [];
    const r = await placesMatch(
      { store, searchText: async (q) => (queries.push(q), q.startsWith("3510") ? [beacon] : []) },
      { dryRun: false, refreshDays: 30, clock: () => NOW },
    );
    expect(queries).toEqual(["3510 Beacon Ave, Fremont, CA", "100 Elsewhere St, Fremont, CA"]);
    expect(r).toMatchObject({ due: 3, selected: 3, calls: 2, matched: 1, noMatch: { no_results: 1, no_address: 1 } });
    expect(saved).toHaveLength(3);
    expect(saved[0]).toMatchObject({
      unitId: "hit",
      status: "matched",
      placeId: "ChIJbeacon",
      matchedBy: "address",
      placeKind: "building",
      query: "3510 Beacon Ave, Fremont, CA",
      matchedAt: new Date(NOW).toISOString(),
    });
    // No Google content but the place id reaches the store (Maps Platform terms).
    for (const row of saved) expect(row).not.toHaveProperty("displayName");
    expect(saved[2]).toMatchObject({ unitId: "nothing", status: "no_match", reason: "no_address", placeId: null, query: null });
  });

  it("is idempotent: a fresh row means no call", async () => {
    const { store, saved } = memoryStore([unit("a")], { a: daysAgo(1) });
    const r = await placesMatch(
      { store, searchText: async () => { throw new Error("no call expected"); } },
      { dryRun: false, refreshDays: 30, clock: () => NOW },
    );
    expect(r).toMatchObject({ due: 0, selected: 0, calls: 0 });
    expect(saved).toEqual([]);
  });

  it("honours --limit and writes nothing in a dry run", async () => {
    const { store, saved } = memoryStore([unit("a"), unit("b"), unit("c")]);
    const r = await placesMatch({ store, searchText: async () => [beacon] }, { dryRun: true, limit: 2, refreshDays: 30, clock: () => NOW });
    expect(r).toMatchObject({ due: 3, selected: 2, calls: 2, matched: 2 });
    expect(r.rows).toHaveLength(2);
    expect(saved).toEqual([]);
  });

  it("stops on an API error without recording the unit", async () => {
    const { store, saved } = memoryStore([unit("a"), unit("b")]);
    const r = await placesMatch(
      { store, searchText: async () => { throw new PlacesApiError("HTTP 403"); } },
      { dryRun: false, refreshDays: 30, clock: () => NOW },
    );
    expect(r.stopped).toBe("Places API: HTTP 403");
    expect(r.calls).toBe(1);
    expect(saved).toEqual([]);
  });

  it("stops at the deadline", async () => {
    const { store } = memoryStore([unit("a")]);
    const r = await placesMatch({ store, searchText: async () => [] }, { dryRun: false, refreshDays: 30, deadlineAt: NOW, clock: () => NOW });
    expect(r).toMatchObject({ selected: 0, stopped: "deadline exceeded" });
  });

  it("formats the counts with the call count", async () => {
    const { store } = memoryStore([unit("a"), unit("b", { street: null })]);
    const r = await placesMatch({ store, searchText: async () => [beacon] }, { dryRun: true, refreshDays: 30, clock: () => NOW });
    const out = formatPlacesMatch(r);
    expect(out).toContain("(dry run: nothing written)");
    expect(out).toMatch(/text_search_calls\s+1/);
    expect(out).toMatch(/no_match:no_address\s+1/);
  });
});

describe("parsePlacesMatchArgs", () => {
  it("defaults to a 30-day refresh, no limit, a real run", () => {
    expect(parsePlacesMatchArgs([])).toEqual({ dryRun: false, refreshDays: 30 });
  });
  it("reads --limit, --dry-run and --refresh-days", () => {
    expect(parsePlacesMatchArgs(["--limit", "200", "--dry-run", "--refresh-days", "7"])).toEqual({
      dryRun: true,
      limit: 200,
      refreshDays: 7,
    });
  });
  it("reads --audit", () => {
    expect(parsePlacesMatchArgs(["--audit"])).toEqual({ dryRun: false, refreshDays: 30, audit: true });
  });
  it("rejects unknown or malformed arguments", () => {
    expect(() => parsePlacesMatchArgs(["--force"])).toThrow(/unknown argument/);
    expect(() => parsePlacesMatchArgs(["--limit"])).toThrow(/integer/);
    expect(() => parsePlacesMatchArgs(["--limit", "-1"])).toThrow(/integer/);
  });
});
