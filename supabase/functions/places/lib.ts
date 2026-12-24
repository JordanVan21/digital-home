// The `places` Edge Function (AGE-47): Google ratings and photos for a matched apartment,
// fetched on demand so nothing Google returns is stored (Google Maps Platform terms allow
// keeping only the place id, which lives in public.listing_place_matches).
//
//   GET /functions/v1/places/details?place_id=<id>
//     -> { placeId, rating, userRatingCount, googleMapsUri, photos: [{ name, widthPx, heightPx,
//          authorAttributions: [{ displayName, uri }] }] }   (first 6 photos)
//   GET /functions/v1/places/photo?name=places/<id>/photos/<ref>&maxWidthPx=800
//     -> 302 to Google's short-lived photoUri; with &format=json -> { photoUri } instead
//        (for a client that fetches with an Authorization header, since an <img> cannot).
//
// Both need a signed-in Supabase user (the gateway verifies the JWT; this code also asks
// Supabase Auth, so the anon key alone is refused) and only serve place ids we matched.
// The Google key is the GOOGLE_MAPS_API_KEY function secret; it never leaves this function.
// Caches are in memory only and expire within an hour; per-user rate limits.
//
// Pure web-platform code (no Deno APIs) so vitest can run it; index.ts wires it to Deno.serve.

export type PlacesEnv = {
  /** Empty when the secret is not set: every authenticated request then gets a 503. */
  googleKey: string;
  supabaseUrl: string;
  supabaseAnonKey: string;
  /** Comma-separated web origins allowed by CORS. */
  allowedOrigins?: string;
};

export type Deps = { fetch: typeof fetch; now: () => number };

export const DEFAULT_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"];
export const MAX_PHOTOS = 6;
export const DETAILS_TTL_MS = 60 * 60_000; // 1 h, the ceiling the ruling allows
export const PHOTO_TTL_MS = 30 * 60_000; // photoUri is short-lived; keep well inside it
const USER_TTL_MS = 60_000;
const KNOWN_PLACE_TTL_MS = 60 * 60_000;
const MAX_CACHE_ENTRIES = 5000;
/** Per user per minute. A deck page shows ~10 cards x up to 6 photos. */
export const RATE_LIMITS = { details: 60, photo: 300 } as const;

const PLACE_ID = /^[A-Za-z0-9_-]{10,300}$/;
const PHOTO_NAME = /^places\/([A-Za-z0-9_-]{10,300})\/photos\/[A-Za-z0-9_-]{10,2000}$/;
const DETAILS_FIELD_MASK = "rating,userRatingCount,googleMapsUri,photos";

export type Details = {
  placeId: string;
  rating: number | null;
  userRatingCount: number | null;
  googleMapsUri: string | null;
  photos: { name: string; widthPx: number | null; heightPx: number | null; authorAttributions: { displayName: string; uri: string | null }[] }[];
};

class TtlCache<V> {
  private m = new Map<string, { v: V; at: number }>();
  constructor(private ttl: number) {}
  get(k: string, now: number): V | undefined {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (now - e.at > this.ttl) {
      this.m.delete(k);
      return undefined;
    }
    return e.v;
  }
  set(k: string, v: V, now: number) {
    if (this.m.size >= MAX_CACHE_ENTRIES) this.m.delete(this.m.keys().next().value as string);
    this.m.set(k, { v, at: now });
  }
}

/** Sliding one-minute window per (user, route). */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  allow(key: string, limit: number, now: number): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Untrusted Place Details JSON -> what we serve (first 6 photos, attributions kept: Google requires showing them). */
export function parseDetails(placeId: string, json: unknown): Details {
  const j = (json ?? {}) as Record<string, unknown>;
  const photos = Array.isArray(j.photos) ? j.photos : [];
  return {
    placeId,
    rating: num(j.rating),
    userRatingCount: num(j.userRatingCount),
    googleMapsUri: str(j.googleMapsUri),
    photos: photos
      .map((p: Record<string, unknown>) => ({
        name: str(p?.name) ?? "",
        widthPx: num(p?.widthPx),
        heightPx: num(p?.heightPx),
        authorAttributions: (Array.isArray(p?.authorAttributions) ? p.authorAttributions : [])
          .map((a: Record<string, unknown>) => ({ displayName: str(a?.displayName) ?? "", uri: str(a?.uri) }))
          .filter((a) => a.displayName),
      }))
      .filter((p) => PHOTO_NAME.test(p.name))
      .slice(0, MAX_PHOTOS),
  };
}

export function createHandler(env: PlacesEnv, deps: Deps = { fetch, now: Date.now }) {
  const origins = new Set([
    ...DEFAULT_ORIGINS,
    ...(env.allowedOrigins ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  ]);
  const users = new TtlCache<string>(USER_TTL_MS);
  const knownPlaces = new TtlCache<true>(KNOWN_PLACE_TTL_MS);
  const details = new TtlCache<Details>(DETAILS_TTL_MS);
  const photos = new TtlCache<string>(PHOTO_TTL_MS);
  const limiter = new RateLimiter();

  const cors = (req: Request): Record<string, string> => {
    const origin = req.headers.get("origin");
    return origin && origins.has(origin)
      ? {
          "access-control-allow-origin": origin,
          "access-control-allow-methods": "GET, OPTIONS",
          "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
          "access-control-max-age": "600",
          vary: "Origin",
        }
      : { vary: "Origin" };
  };
  const json = (req: Request, status: number, body: unknown, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", "cache-control": "no-store", ...cors(req), ...extra },
    });

  /** The signed-in user's id, or null (anon key, expired or forged token). */
  async function userId(req: Request): Promise<string | null> {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
    if (!m) return null;
    const token = m[1]!;
    const cached = users.get(token, deps.now());
    if (cached) return cached;
    const res = await deps.fetch(`${env.supabaseUrl}/auth/v1/user`, {
      headers: { authorization: `Bearer ${token}`, apikey: env.supabaseAnonKey },
    });
    if (!res.ok) return null;
    const id = str(((await res.json().catch(() => null)) as { id?: unknown } | null)?.id);
    if (id) users.set(token, id, deps.now());
    return id;
  }

  /** Only place ids we matched to a unit are served (this is not a general Places proxy). */
  async function isOurPlace(placeId: string, authorization: string): Promise<boolean> {
    if (knownPlaces.get(placeId, deps.now())) return true;
    const url = `${env.supabaseUrl}/rest/v1/listing_place_matches?select=unit_id&status=eq.matched&place_id=eq.${encodeURIComponent(placeId)}&limit=1`;
    const res = await deps.fetch(url, { headers: { authorization, apikey: env.supabaseAnonKey } });
    if (!res.ok) return false;
    const rows = (await res.json().catch(() => [])) as unknown[];
    if (!Array.isArray(rows) || rows.length === 0) return false;
    knownPlaces.set(placeId, true, deps.now());
    return true;
  }

  const google = (url: string, fieldMask?: string) =>
    deps.fetch(url, {
      headers: { "X-Goog-Api-Key": env.googleKey, ...(fieldMask ? { "X-Goog-FieldMask": fieldMask } : {}) },
    });

  return async function handle(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    if (req.method !== "GET") return json(req, 405, { error: "method not allowed" });
    const url = new URL(req.url);
    const route = url.pathname.split("/").filter(Boolean).pop();
    if (route !== "details" && route !== "photo") return json(req, 404, { error: "not found" });

    const uid = await userId(req);
    if (!uid) return json(req, 401, { error: "sign in required" });
    if (!limiter.allow(`${uid}:${route}`, RATE_LIMITS[route], deps.now()))
      return json(req, 429, { error: "rate limited" }, { "retry-after": "60" });
    const authorization = req.headers.get("authorization")!;
    // Deployed before the GOOGLE_MAPS_API_KEY secret was set: say so, after auth.
    if (!env.googleKey) return json(req, 503, { error: "places is not configured" });

    if (route === "details") {
      const placeId = url.searchParams.get("place_id") ?? "";
      if (!PLACE_ID.test(placeId)) return json(req, 400, { error: "bad place_id" });
      if (!(await isOurPlace(placeId, authorization))) return json(req, 404, { error: "unknown place" });
      const hit = details.get(placeId, deps.now());
      if (hit) return json(req, 200, hit);
      const res = await google(`https://places.googleapis.com/v1/places/${placeId}`, DETAILS_FIELD_MASK);
      if (res.status === 404) return json(req, 404, { error: "place not found" });
      if (!res.ok) return json(req, 502, { error: `google ${res.status}` });
      const d = parseDetails(placeId, await res.json());
      details.set(placeId, d, deps.now());
      return json(req, 200, d);
    }

    const name = url.searchParams.get("name") ?? "";
    const m = PHOTO_NAME.exec(name);
    if (!m) return json(req, 400, { error: "bad name" });
    const width = Number(url.searchParams.get("maxWidthPx") ?? "800");
    if (!Number.isInteger(width) || width < 1 || width > 4800) return json(req, 400, { error: "bad maxWidthPx" });
    if (!(await isOurPlace(m[1]!, authorization))) return json(req, 404, { error: "unknown place" });
    const key = `${name}@${width}`;
    let photoUri = photos.get(key, deps.now());
    if (!photoUri) {
      const res = await google(
        `https://places.googleapis.com/v1/${name}/media?maxWidthPx=${width}&skipHttpRedirect=true`,
      );
      if (res.status === 404) return json(req, 404, { error: "photo not found" });
      if (!res.ok) return json(req, 502, { error: `google ${res.status}` });
      const uri = str(((await res.json().catch(() => null)) as { photoUri?: unknown } | null)?.photoUri);
      if (!uri || !uri.startsWith("https://")) return json(req, 502, { error: "google sent no photoUri" });
      photoUri = uri;
      photos.set(key, uri, deps.now());
    }
    if (url.searchParams.get("format") === "json") return json(req, 200, { photoUri });
    return new Response(null, { status: 302, headers: { location: photoUri, "cache-control": "no-store", ...cors(req) } });
  };
}
