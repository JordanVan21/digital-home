import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type GeocodeCache,
  type GeocodeHit,
  geocode,
  normalizeGeocodeQuery,
  resetGeocodeThrottle,
  reverseGeocodeCity,
  reverseGeocodeKey,
} from "./geocode.js";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const censusMatch = {
  result: {
    addressMatches: [
      {
        coordinates: { x: -122.3321, y: 47.6062 },
        addressComponents: { city: "SEATTLE" },
      },
    ],
  },
};
const censusMiss = { result: { addressMatches: [] } };
const nominatimMatch = [
  { lat: "47.61", lon: "-122.33", address: { town: "Bellevue" } },
];

function memoryCache() {
  const store = new Map<string, GeocodeHit | null>();
  const cache: GeocodeCache = {
    get: vi.fn(async (q: string) => store.get(q)),
    set: vi.fn(async (q: string, hit: GeocodeHit | null) => {
      store.set(q, hit);
    }),
  };
  return { cache, store };
}

describe("normalizeGeocodeQuery", () => {
  it("trims, lowercases and collapses whitespace", () => {
    expect(normalizeGeocodeQuery("  123  Main St,\n Seattle   WA ")).toBe(
      "123 main st, seattle wa",
    );
  });
});

describe("geocode", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetGeocodeThrottle();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("returns a cache hit without any request", async () => {
    const { cache, store } = memoryCache();
    const hit: GeocodeHit = {
      lat: 1,
      lon: 2,
      city: "X",
      provider: "census",
    };
    store.set("1 a st", hit);
    expect(await geocode("  1 A St ", cache)).toEqual(hit);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns a cached negative without any request", async () => {
    const { cache, store } = memoryCache();
    store.set("nowhere", null);
    expect(await geocode("Nowhere", cache)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses Census first, title-cases the city, and caches under the normalised query", async () => {
    const { cache, store } = memoryCache();
    fetchMock.mockResolvedValueOnce(json(censusMatch));
    const hit = await geocode("  100  Pine St, Seattle ", cache);
    expect(hit).toEqual({
      lat: 47.6062,
      lon: -122.3321,
      city: "Seattle",
      provider: "census",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(fetchMock.mock.calls[0]![0] as string);
    expect(url.host).toBe("geocoding.geo.census.gov");
    expect(url.searchParams.get("address")).toBe("100 pine st, seattle");
    expect(url.searchParams.get("benchmark")).toBe("Public_AR_Current");
    expect(url.searchParams.get("format")).toBe("json");
    expect(store.get("100 pine st, seattle")).toEqual(hit);
  });

  it("falls back to Nominatim when Census has no match", async () => {
    const { cache, store } = memoryCache();
    fetchMock
      .mockResolvedValueOnce(json(censusMiss))
      .mockResolvedValueOnce(json(nominatimMatch));
    const hit = await geocode("5 Elm Ave", cache);
    expect(hit).toEqual({
      lat: 47.61,
      lon: -122.33,
      city: "Bellevue",
      provider: "nominatim",
    });
    const [nUrl, nInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    const u = new URL(nUrl);
    expect(u.host).toBe("nominatim.openstreetmap.org");
    expect(u.searchParams.get("q")).toBe("5 elm ave");
    expect(u.searchParams.get("countrycodes")).toBe("us");
    expect((nInit.headers as Record<string, string>)["User-Agent"]).toMatch(
      /^DigitalHomeBot\/0\.1/,
    );
    expect(store.get("5 elm ave")).toEqual(hit);
  });

  it("caches null when both providers answer with no match", async () => {
    const { cache, store } = memoryCache();
    fetchMock
      .mockResolvedValueOnce(json(censusMiss))
      .mockResolvedValueOnce(json([]));
    expect(await geocode("Zzz", cache)).toBeNull();
    expect(store.has("zzz")).toBe(true);
    expect(store.get("zzz")).toBeNull();
  });

  it("does not negatively cache when a provider fails on the network", async () => {
    const { cache, store } = memoryCache();
    fetchMock
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(json([]));
    expect(await geocode("Zzz", cache)).toBeNull();
    expect(cache.set).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it("does not negatively cache on a server error status", async () => {
    const { cache } = memoryCache();
    fetchMock
      .mockResolvedValueOnce(json(censusMiss))
      .mockResolvedValueOnce(new Response("busy", { status: 503 }));
    expect(await geocode("Zzz", cache)).toBeNull();
    expect(cache.set).not.toHaveBeenCalled();
  });

  describe("cache errors", () => {
    beforeEach(() => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("treats a rejecting get as not cached", async () => {
      const { cache } = memoryCache();
      cache.get = vi.fn().mockRejectedValue(new Error("db down"));
      fetchMock.mockResolvedValueOnce(json(censusMatch));
      const hit = await geocode("100 Pine St", cache);
      expect(hit?.provider).toBe("census");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("treats a synchronously throwing get as not cached", async () => {
      const { cache } = memoryCache();
      cache.get = vi.fn(() => {
        throw new Error("boom");
      });
      fetchMock.mockResolvedValueOnce(json(censusMatch));
      expect((await geocode("100 Pine St", cache))?.provider).toBe("census");
    });

    it("still returns the hit when set rejects", async () => {
      const { cache } = memoryCache();
      cache.set = vi.fn().mockRejectedValue(new Error("db down"));
      fetchMock.mockResolvedValueOnce(json(censusMatch));
      expect((await geocode("100 Pine St", cache))?.city).toBe("Seattle");
    });

    it("returns null when set rejects after both providers miss", async () => {
      const { cache } = memoryCache();
      cache.set = vi.fn().mockRejectedValue(new Error("db down"));
      fetchMock
        .mockResolvedValueOnce(json(censusMiss))
        .mockResolvedValueOnce(json([]));
      expect(await geocode("Zzz", cache)).toBeNull();
      expect(cache.set).toHaveBeenCalledTimes(1);
    });
  });

  it("spaces Nominatim requests at least 1 s apart", async () => {
    vi.useFakeTimers();
    const { cache } = memoryCache();
    fetchMock.mockImplementation(async (u: string) =>
      u.includes("census") ? json(censusMiss) : json(nominatimMatch),
    );
    await geocode("a", cache);
    const nominatimCalls = () =>
      fetchMock.mock.calls.filter((c) => String(c[0]).includes("nominatim"));
    expect(nominatimCalls()).toHaveLength(1);
    const second = geocode("b", cache);
    await vi.advanceTimersByTimeAsync(500);
    expect(nominatimCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(600);
    await second;
    expect(nominatimCalls()).toHaveLength(2);
  });
});

describe("reverseGeocodeCity (AGE-26)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    resetGeocodeThrottle();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const place = (layer: string, basename: string) => ({
    result: { geographies: { [layer]: [{ BASENAME: basename, NAME: `${basename} city` }] } },
  });

  it("keys the cache by the pin rounded to 4 decimals (about 11 m)", () => {
    expect(reverseGeocodeKey(37.4260004, -121.97361)).toBe("reverse:37.4260,-121.9736");
  });

  it("asks Census for the incorporated place and caches the city", async () => {
    const { cache, store } = memoryCache();
    fetchMock.mockResolvedValueOnce(json(place("Incorporated Places", "San José")));
    expect(await reverseGeocodeCity(37.426, -121.9736, cache)).toBe("San Jose");
    const u = new URL(fetchMock.mock.calls[0]![0] as string);
    expect(u.host).toBe("geocoding.geo.census.gov");
    expect(u.pathname).toBe("/geocoder/geographies/coordinates");
    expect(u.searchParams.get("x")).toBe("-121.9736");
    expect(u.searchParams.get("y")).toBe("37.426");
    expect(store.get("reverse:37.4260,-121.9736")).toEqual({
      lat: 37.426,
      lon: -121.9736,
      city: "San Jose",
      provider: "census",
    });
    // Second call: cached, no request.
    expect(await reverseGeocodeCity(37.42601, -121.97359, cache)).toBe("San Jose");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses a census-designated place for unincorporated towns", async () => {
    const { cache } = memoryCache();
    fetchMock.mockResolvedValueOnce(json(place("Census Designated Places", "Castro Valley")));
    expect(await reverseGeocodeCity(37.6954, -122.0772, cache)).toBe("Castro Valley");
  });

  it("falls back to Nominatim reverse when Census has no place", async () => {
    const { cache } = memoryCache();
    fetchMock
      .mockResolvedValueOnce(json({ result: { geographies: {} } }))
      .mockResolvedValueOnce(json({ address: { town: "SUNOL" } }));
    expect(await reverseGeocodeCity(37.59, -121.88, cache)).toBe("Sunol");
    const [nUrl, nInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    const u = new URL(nUrl);
    expect(u.host + u.pathname).toBe("nominatim.openstreetmap.org/reverse");
    expect(u.searchParams.get("lat")).toBe("37.59");
    expect((nInit.headers as Record<string, string>)["User-Agent"]).toMatch(/^DigitalHomeBot/);
  });

  it("caches a definitive miss, but not a network failure", async () => {
    const { cache, store } = memoryCache();
    fetchMock
      .mockResolvedValueOnce(json({ result: { geographies: {} } }))
      .mockResolvedValueOnce(json({ error: "Unable to geocode" }));
    expect(await reverseGeocodeCity(1, 2, cache)).toBeNull();
    expect(store.get("reverse:1.0000,2.0000")).toBeNull();
    fetchMock.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(json({}));
    expect(await reverseGeocodeCity(3, 4, cache)).toBeNull();
    expect(store.has("reverse:3.0000,4.0000")).toBe(false);
  });
});
