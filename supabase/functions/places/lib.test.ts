import { describe, expect, it } from "vitest";
import { createHandler, MAX_PHOTOS, parseDetails, RATE_LIMITS, RateLimiter } from "./lib";

const PLACE = "ChIJ49IOlfjBj4ARGd8IEHxSUs8";
const PHOTO = `places/${PLACE}/photos/AelY_CxPhotoReference0123`;
const env = { googleKey: "g-key", supabaseUrl: "https://ref.supabase.co", supabaseAnonKey: "anon", allowedOrigins: "https://home.example" };

type Call = { url: string; headers: Record<string, string> };

function fakeFetch(over: { user?: boolean; ours?: boolean; google?: (url: string) => Response } = {}) {
  const calls: Call[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, headers });
    if (url.endsWith("/auth/v1/user"))
      return headers.authorization === "Bearer user-jwt" && over.user !== false
        ? new Response(JSON.stringify({ id: "user-1" }))
        : new Response("{}", { status: 401 });
    if (url.includes("/rest/v1/listing_place_matches"))
      return new Response(JSON.stringify(over.ours === false ? [] : [{ unit_id: "u" }]));
    if (over.google) return over.google(url);
    if (url.includes("/media?"))
      return new Response(JSON.stringify({ name: PHOTO, photoUri: "https://lh3.googleusercontent.com/p/abc" }));
    return new Response(
      JSON.stringify({
        rating: 4,
        userRatingCount: 127,
        googleMapsUri: "https://maps.google.com/?cid=1",
        photos: Array.from({ length: 10 }, (_, i) => ({
          name: `${PHOTO}${i}`,
          widthPx: 800,
          heightPx: 600,
          authorAttributions: [{ displayName: "A. Person", uri: "https://maps.google.com/contrib/1", photoUri: "x" }],
        })),
      }),
    );
  }) as typeof fetch;
  return { f, calls };
}

const req = (path: string, auth: string | null = "user-jwt", origin?: string, method = "GET") =>
  new Request(`https://ref.supabase.co/functions/v1/places/${path}`, {
    method,
    headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(origin ? { origin } : {}) },
  });

describe("places function", () => {
  it("serves rating, count, maps link and the first 6 photos with their attributions", async () => {
    const { f, calls } = fakeFetch();
    const h = createHandler(env, { fetch: f, now: () => 0 });
    const res = await h(req(`details?place_id=${PLACE}`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ placeId: PLACE, rating: 4, userRatingCount: 127, googleMapsUri: "https://maps.google.com/?cid=1" });
    expect(body.photos).toHaveLength(MAX_PHOTOS);
    expect(body.photos[0].authorAttributions).toEqual([{ displayName: "A. Person", uri: "https://maps.google.com/contrib/1" }]);
    const g = calls.find((c) => c.url.startsWith("https://places.googleapis.com"))!;
    expect(g.url).toBe(`https://places.googleapis.com/v1/places/${PLACE}`);
    expect(g.headers["X-Goog-Api-Key"]).toBe("g-key");
    expect(g.headers["X-Goog-FieldMask"]).toBe("rating,userRatingCount,googleMapsUri,photos");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("caches details in memory: a second request makes no Google call", async () => {
    const { f, calls } = fakeFetch();
    let now = 0;
    const h = createHandler(env, { fetch: f, now: () => now });
    await h(req(`details?place_id=${PLACE}`));
    await h(req(`details?place_id=${PLACE}`));
    expect(calls.filter((c) => c.url.includes("googleapis")).length).toBe(1);
    now = 61 * 60_000; // past the 1 h ceiling
    await h(req(`details?place_id=${PLACE}`));
    expect(calls.filter((c) => c.url.includes("googleapis")).length).toBe(2);
  });

  it("refuses a request with no token, or with only the anon key, before any Google call", async () => {
    const { f, calls } = fakeFetch();
    const h = createHandler(env, { fetch: f, now: () => 0 });
    expect((await h(req(`details?place_id=${PLACE}`, null))).status).toBe(401);
    expect((await h(req(`details?place_id=${PLACE}`, "anon"))).status).toBe(401);
    expect(calls.some((c) => c.url.includes("googleapis"))).toBe(false);
  });

  it("serves only place ids we matched", async () => {
    const { f, calls } = fakeFetch({ ours: false });
    const h = createHandler(env, { fetch: f, now: () => 0 });
    expect((await h(req(`details?place_id=${PLACE}`))).status).toBe(404);
    expect((await h(req(`photo?name=${PHOTO}`))).status).toBe(404);
    expect(calls.some((c) => c.url.includes("googleapis"))).toBe(false);
    // the lookup runs as the user (RLS), not with a service key
    expect(calls.find((c) => c.url.includes("/rest/v1/"))!.headers.authorization).toBe("Bearer user-jwt");
  });

  it("rejects malformed parameters", async () => {
    const h = createHandler(env, { fetch: fakeFetch().f, now: () => 0 });
    expect((await h(req("details?place_id=../x"))).status).toBe(400);
    expect((await h(req("photo?name=https://evil.example/x"))).status).toBe(400);
    expect((await h(req(`photo?name=${PHOTO}&maxWidthPx=99999`))).status).toBe(400);
    expect((await h(req("other"))).status).toBe(404);
    expect((await h(req(`details?place_id=${PLACE}`, "user-jwt", undefined, "POST"))).status).toBe(405);
  });

  it("redirects a photo to Google's photoUri via skipHttpRedirect, or returns it as JSON", async () => {
    const { f, calls } = fakeFetch();
    const h = createHandler(env, { fetch: f, now: () => 0 });
    const res = await h(req(`photo?name=${PHOTO}&maxWidthPx=640`));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://lh3.googleusercontent.com/p/abc");
    expect(calls.find((c) => c.url.includes("/media?"))!.url).toBe(
      `https://places.googleapis.com/v1/${PHOTO}/media?maxWidthPx=640&skipHttpRedirect=true`,
    );
    const j = await h(req(`photo?name=${PHOTO}&maxWidthPx=640&format=json`));
    expect(await j.json()).toEqual({ photoUri: "https://lh3.googleusercontent.com/p/abc" });
    expect(calls.filter((c) => c.url.includes("/media?")).length).toBe(1); // cached
  });

  it("maps a Google failure to 502 and never echoes the key", async () => {
    const { f } = fakeFetch({ google: () => new Response(JSON.stringify({ error: { message: "key g-key bad" } }), { status: 403 }) });
    const h = createHandler(env, { fetch: f, now: () => 0 });
    const res = await h(req(`details?place_id=${PLACE}`));
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("g-key");
  });

  it("answers 503 when the Google key secret is not set, after auth", async () => {
    const h = createHandler({ ...env, googleKey: "" }, { fetch: fakeFetch().f, now: () => 0 });
    expect((await h(req(`details?place_id=${PLACE}`, null))).status).toBe(401);
    expect((await h(req(`details?place_id=${PLACE}`))).status).toBe(503);
  });

  it("rate-limits per user", async () => {
    const h = createHandler(env, { fetch: fakeFetch().f, now: () => 0 });
    for (let i = 0; i < RATE_LIMITS.details; i++) await h(req(`details?place_id=${PLACE}`));
    const res = await h(req(`details?place_id=${PLACE}`));
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
  });

  it("sends CORS headers only to allowed origins and answers preflight", async () => {
    const h = createHandler(env, { fetch: fakeFetch().f, now: () => 0 });
    const pre = await h(req("details", null, "http://localhost:5173", "OPTIONS"));
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(pre.headers.get("access-control-allow-headers")).toContain("authorization");
    const ok = await h(req(`details?place_id=${PLACE}`, "user-jwt", "https://home.example"));
    expect(ok.headers.get("access-control-allow-origin")).toBe("https://home.example");
    const bad = await h(req(`details?place_id=${PLACE}`, "user-jwt", "https://evil.example"));
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("parseDetails", () => {
  it("tolerates missing fields and drops malformed photos", () => {
    expect(parseDetails(PLACE, { photos: [{ name: "nope" }, null] })).toEqual({
      placeId: PLACE,
      rating: null,
      userRatingCount: null,
      googleMapsUri: null,
      photos: [],
    });
  });
});

describe("RateLimiter", () => {
  it("is a sliding one-minute window", () => {
    const r = new RateLimiter();
    expect(r.allow("k", 1, 0)).toBe(true);
    expect(r.allow("k", 1, 59_999)).toBe(false);
    expect(r.allow("k", 1, 60_000)).toBe(true);
  });
});
