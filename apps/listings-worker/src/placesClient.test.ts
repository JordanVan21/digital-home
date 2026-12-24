import { describe, expect, it } from "vitest";
import { createSearchText, parseTextSearch, TEXT_SEARCH_FIELD_MASK, TEXT_SEARCH_URL } from "./placesClient";
import { PlacesApiError } from "./placesMatch";

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const status = (s: number, body: unknown = {}) => new Response(JSON.stringify(body), { status: s });

describe("parseTextSearch", () => {
  it("reduces results to the field mask and drops ones without an id", () => {
    expect(
      parseTextSearch({
        places: [
          {
            id: "ChIJ1",
            displayName: { text: "The Beacon", languageCode: "en" }, // not asked for; ignored
            formattedAddress: "3510 Beacon Ave, Fremont, CA 94538, USA",
            location: { latitude: 37.5, longitude: -121.9 },
            types: ["apartment_complex", 7],
            rating: 4.1,
          },
          { displayName: { text: "no id" } },
          { id: "ChIJ2" },
        ],
      }),
    ).toEqual([
      {
        id: "ChIJ1",
        formattedAddress: "3510 Beacon Ave, Fremont, CA 94538, USA",
        location: { lat: 37.5, lon: -121.9 },
        types: ["apartment_complex"],
      },
      { id: "ChIJ2", formattedAddress: null, location: null, types: [] },
    ]);
    expect(parseTextSearch({})).toEqual([]);
    expect(parseTextSearch(null)).toEqual([]);
  });
});

describe("createSearchText", () => {
  it("posts the query with the key header, the field mask and a location bias", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const search = createSearchText({
      apiKey: "test-key",
      minIntervalMs: 0,
      fetch: (async (url: string, init: RequestInit) => (seen.push({ url, init }), ok({ places: [{ id: "x" }] }))) as typeof fetch,
    });
    const r = await search("3510 Beacon Ave, Fremont, CA", { lat: 37.5, lon: -121.9 });
    expect(r.map((c) => c.id)).toEqual(["x"]);
    expect(search.calls()).toBe(1);
    expect(seen[0]!.url).toBe(TEXT_SEARCH_URL);
    const headers = seen[0]!.init.headers as Record<string, string>;
    expect(headers["X-Goog-Api-Key"]).toBe("test-key");
    expect(headers["X-Goog-FieldMask"]).toBe(TEXT_SEARCH_FIELD_MASK);
    // No displayName: nothing of Google's but the place id is kept, so it is not asked for.
    expect(TEXT_SEARCH_FIELD_MASK).toBe("places.id,places.formattedAddress,places.location,places.types");
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual({
      textQuery: "3510 Beacon Ave, Fremont, CA",
      maxResultCount: 5,
      locationBias: { circle: { center: { latitude: 37.5, longitude: -121.9 }, radius: 300 } },
    });
  });

  it("sends no bias for a unit without a pin", async () => {
    let body: unknown;
    const search = createSearchText({
      apiKey: "k",
      minIntervalMs: 0,
      fetch: (async (_u: string, init: RequestInit) => ((body = JSON.parse(init.body as string)), ok({}))) as typeof fetch,
    });
    await search("q", null);
    expect(body).toEqual({ textQuery: "q", maxResultCount: 5 });
  });

  it("retries 429 and 5xx with backoff, counting each request", async () => {
    const replies = [status(429), status(503), ok({ places: [] })];
    const slept: number[] = [];
    const search = createSearchText({
      apiKey: "k",
      minIntervalMs: 0,
      sleep: async (ms) => void slept.push(ms),
      fetch: (async () => replies.shift()!) as typeof fetch,
    });
    expect(await search("q", null)).toEqual([]);
    expect(search.calls()).toBe(3);
    expect(slept).toEqual([1000, 2000]);
  });

  it("throws on a 4xx with Google's error status but not the key", async () => {
    const search = createSearchText({
      apiKey: "secret-key-value",
      minIntervalMs: 0,
      fetch: (async () => status(403, { error: { status: "PERMISSION_DENIED", message: "key secret-key-value" } })) as typeof fetch,
    });
    const err = await search("q", null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlacesApiError);
    expect((err as Error).message).toBe("HTTP 403 PERMISSION_DENIED");
  });

  it("gives up after three retries", async () => {
    const search = createSearchText({
      apiKey: "k",
      minIntervalMs: 0,
      sleep: async () => {},
      fetch: (async () => status(500)) as typeof fetch,
    });
    await expect(search("q", null)).rejects.toThrow("HTTP 500 after retries");
    expect(search.calls()).toBe(4);
  });

  it("spaces requests at least minIntervalMs apart", async () => {
    const slept: number[] = [];
    const search = createSearchText({
      apiKey: "k",
      minIntervalMs: 60_000,
      sleep: async (ms) => void slept.push(ms),
      fetch: (async () => ok({})) as typeof fetch,
    });
    await search("a", null);
    await search("b", null);
    expect(slept).toHaveLength(1);
    expect(slept[0]).toBeGreaterThan(59_000);
  });
});
