import { describe, expect, it } from "vitest";
import { createHandler, MIN_GAP_MS, parseNominatim, RATE_LIMIT_PER_MIN, USER_AGENT } from "./lib";

const env = { supabaseUrl: "https://ref.supabase.co", supabaseAnonKey: "anon", serviceRoleKey: "svc", allowedOrigins: "https://home.example" };
const SAN_JOSE = {
  lat: "37.3361663", lon: "-121.890591", name: "San Jose", addresstype: "city",
  address: { city: "San Jose", county: "Santa Clara County", state: "California", "ISO3166-2-lvl4": "US-CA" },
};
const STREET = {
  lat: "37.35", lon: "-121.9", name: "", addresstype: "road",
  address: { house_number: "10", road: "N 1st St", city: "San Jose", "ISO3166-2-lvl4": "US-CA" },
};

function setup(upstream: unknown = [SAN_JOSE]) {
  const cache = new Map<string, unknown>();
  const upstreamCalls: { url: string; at: number; ua: string }[] = [];
  let t = 1_000_000;
  const sleeps: number[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    const h = (init?.headers ?? {}) as Record<string, string>;
    if (url.endsWith("/auth/v1/user"))
      return h.authorization === "Bearer user-jwt" ? new Response(JSON.stringify({ id: "u1" })) : new Response("{}", { status: 401 });
    if (url.includes("/rest/v1/geocode_cache")) {
      if (init?.method === "POST") {
        const b = JSON.parse(init.body as string);
        cache.set(b.query, b.results);
        return new Response(null, { status: 201 });
      }
      const key = decodeURIComponent(/query=eq\.([^&]+)/.exec(url)![1]!);
      return new Response(JSON.stringify(cache.has(key) ? [{ results: cache.get(key) }] : []));
    }
    upstreamCalls.push({ url, at: t, ua: h["user-agent"]! });
    return new Response(JSON.stringify(upstream));
  }) as typeof fetch;
  const handle = createHandler(env, {
    fetch: f, now: () => t,
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
  });
  const get = (q: string, auth = "Bearer user-jwt", origin?: string) =>
    handle(new Request(`https://ref.supabase.co/functions/v1/geocode?q=${encodeURIComponent(q)}`, { headers: { authorization: auth, ...(origin ? { origin } : {}) } }));
  return { get, upstreamCalls, sleeps, cache, advance: (ms: number) => (t += ms) };
}

describe("parseNominatim", () => {
  it("builds short labels and kinds", () => {
    const m = parseNominatim([SAN_JOSE, STREET, { ...SAN_JOSE, lat: "x" }]);
    expect(m).toEqual([
      { label: "San Jose, Santa Clara County, CA", lat: 37.336166, lon: -121.890591, kind: "city" },
      { label: "10 N 1st St, San Jose, CA", lat: 37.35, lon: -121.9, kind: "address" },
    ]);
  });
  it("is empty for junk", () => expect(parseNominatim({ error: 1 })).toEqual([]));
});

describe("geocode handler", () => {
  it("requires a signed-in user", async () => {
    expect((await setup().get("san jose", "Bearer anon")).status).toBe(401);
  });
  it("calls Nominatim with the required parameters and User-Agent", async () => {
    const s = setup();
    const res = await s.get("San  Jose, CA");
    expect(res.status).toBe(200);
    expect((await res.json())[0].label).toBe("San Jose, Santa Clara County, CA");
    const u = new URL(s.upstreamCalls[0]!.url);
    expect(Object.fromEntries(u.searchParams)).toEqual({ q: "San Jose, CA", format: "jsonv2", countrycodes: "us", limit: "5", addressdetails: "1" });
    expect(s.upstreamCalls[0]!.ua).toBe(USER_AGENT);
  });
  it("serves repeats from geocode_cache without calling upstream, ignoring case and spacing", async () => {
    const s = setup();
    await s.get("San Jose");
    await s.get("  san   JOSE ");
    expect(s.upstreamCalls).toHaveLength(1);
    expect(s.cache.has("nominatim:san jose")).toBe(true);
  });
  it("waits at least a second between upstream calls", async () => {
    const s = setup();
    await s.get("a place");
    await s.get("another place");
    expect(s.upstreamCalls[1]!.at - s.upstreamCalls[0]!.at).toBeGreaterThanOrEqual(MIN_GAP_MS);
  });
  it("answers [] for no match and caches it", async () => {
    const s = setup([]);
    expect(await (await s.get("zzzzq")).json()).toEqual([]);
    await s.get("zzzzq");
    expect(s.upstreamCalls).toHaveLength(1);
  });
  it("rejects short queries and rate limits per user", async () => {
    const s = setup();
    expect((await s.get("a")).status).toBe(400);
    let last = 200;
    for (let i = 0; i < RATE_LIMIT_PER_MIN + 1; i++) last = (await s.get("san jose")).status;
    expect(last).toBe(429);
  });
  it("only allows listed origins in CORS", async () => {
    const s = setup();
    expect((await s.get("san jose", undefined, "https://home.example")).headers.get("access-control-allow-origin")).toBe("https://home.example");
    expect((await s.get("san jose", undefined, "https://evil.example")).headers.get("access-control-allow-origin")).toBeNull();
  });
});
