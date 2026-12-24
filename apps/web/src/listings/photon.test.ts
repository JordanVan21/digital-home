import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearPhotonCache, parsePhoton, searchPhoton } from "./photon";

const feature = (properties: Record<string, unknown>, lon: number, lat: number) => ({
  properties,
  geometry: { coordinates: [lon, lat] },
});
const SAN_JOSE = feature({ name: "San Jose", type: "city", county: "Santa Clara", state: "California", countrycode: "US" }, -121.890591, 37.3361663);
const SAP = feature({ name: "SAP Center", type: "house", city: "San Jose", state: "California", countrycode: "US", street: "West Santa Clara Street" }, -121.9, 37.33);
const COSTA_RICA = feature({ name: "San José", type: "city", state: "San José", countrycode: "CR" }, -84.08, 9.93);

beforeEach(clearPhotonCache);

describe("parsePhoton", () => {
  it("keeps US results only and builds short labels and kinds", () => {
    expect(parsePhoton({ features: [SAN_JOSE, COSTA_RICA, SAP] })).toEqual([
      { label: "San Jose, Santa Clara County, CA", lat: 37.336166, lon: -121.890591, kind: "city" },
      { label: "SAP Center, San Jose, CA", lat: 33 + 0, lon: -121.9, kind: "address" },
    ].map((m) => (m.kind === "address" ? { ...m, lat: 37.33 } : m)));
  });
  it("drops duplicate labels and junk", () => {
    const stop = feature({ name: "Sunnyvale", type: "house", city: "Sunnyvale", state: "California", countrycode: "US" }, -122.03, 37.37);
    expect(parsePhoton({ features: [stop, stop] }).map((m) => m.label)).toEqual(["Sunnyvale, CA"]);
    expect(parsePhoton({ error: 1 })).toEqual([]);
  });
});

describe("searchPhoton", () => {
  const ok = () => vi.fn(async () => new Response(JSON.stringify({ features: [SAN_JOSE] }))) as unknown as typeof fetch;
  it("asks Photon biased to the centre and caches per session", async () => {
    const f = ok();
    const a = await searchPhoton("San Jose", { lat: 37.5, lon: -122 }, undefined, f);
    const b = await searchPhoton("  san   jose ", { lat: 37.5, lon: -122 }, undefined, f);
    expect(f).toHaveBeenCalledTimes(1);
    expect(b).toBe(a);
    const url = new URL((f as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string);
    expect(url.origin + url.pathname).toBe("https://photon.komoot.io/api/");
    expect(Object.fromEntries(url.searchParams)).toEqual({ q: "San Jose", limit: "5", lang: "en", lat: "37.5", lon: "-122" });
  });
  it("throws when Photon fails and does not cache the failure", async () => {
    const bad = vi.fn(async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    await expect(searchPhoton("x y", undefined, undefined, bad)).rejects.toThrow();
    const f = ok();
    await searchPhoton("x y", undefined, undefined, f);
    expect(f).toHaveBeenCalledTimes(1);
  });
});
