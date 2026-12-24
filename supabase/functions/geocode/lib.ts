// The `geocode` Edge Function: turns the text in the Search editor's Center field into places.
//
//   GET /functions/v1/geocode?q=<text> -> [{ label, lat, lon, kind }]   (kind: city | neighborhood | address)
//
// Uses OpenStreetMap Nominatim (not Google: Google's terms forbid keeping its coordinates). Nominatim's
// policy: descriptive User-Agent, at most one request per second, cache results. Answers are cached in
// public.geocode_cache (service role only; `results` jsonb, key "nominatim:<normalised query>").
// Needs a signed-in user (gateway verifies the JWT; this code also asks Supabase Auth).
//
// Pure web-platform code so vitest can run it; index.ts wires it to Deno.serve.

export type GeocodeEnv = {
  supabaseUrl: string;
  supabaseAnonKey: string;
  serviceRoleKey: string;
  allowedOrigins?: string;
};
export type Deps = { fetch: typeof fetch; now: () => number; sleep: (ms: number) => Promise<void> };
export type Match = { label: string; lat: number; lon: number; kind: "city" | "neighborhood" | "address" };

export const DEFAULT_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"];
export const USER_AGENT = "digital-home/1.0 (+https://github.com/JordanVan21/digital-home)";
export const NOMINATIM = "https://nominatim.openstreetmap.org/search";
export const MIN_GAP_MS = 1100; // Nominatim: >= 1 s between requests
export const RATE_LIMIT_PER_MIN = 30;
const MAX_Q = 200;

/** Sliding one-minute window per user. */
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
const NEIGHBORHOOD = new Set(["suburb", "neighbourhood", "neighborhood", "quarter", "borough", "city_district", "district"]);
const CITY = new Set(["city", "town", "village", "hamlet", "municipality", "county", "state", "administrative"]);

export const normaliseQuery = (q: string) => q.trim().toLowerCase().replace(/\s+/g, " ");

/** Untrusted Nominatim jsonv2 -> up to 5 matches with short labels ("San Jose, Santa Clara County, CA"). */
export function parseNominatim(json: unknown): Match[] {
  if (!Array.isArray(json)) return [];
  const out: Match[] = [];
  const seen = new Set<string>();
  for (const r of json as Record<string, unknown>[]) {
    const lat = Number(r?.lat);
    const lon = Number(r?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const a = (r.address ?? {}) as Record<string, unknown>;
    const iso = str(a["ISO3166-2-lvl4"]);
    const state = iso?.startsWith("US-") ? iso.slice(3) : str(a.state);
    const place = str(a.city) ?? str(a.town) ?? str(a.village) ?? str(a.hamlet) ?? str(a.municipality);
    const type = str(r.addresstype) ?? str(r.type) ?? "";
    const street = str(a.road);
    const house = str(a.house_number);
    let kind: Match["kind"];
    let parts: (string | null)[];
    if (NEIGHBORHOOD.has(type)) {
      kind = "neighborhood";
      parts = [str(r.name) ?? str(a[type]), place, state];
    } else if (CITY.has(type)) {
      kind = "city";
      parts = [str(r.name) ?? place, type === "city" || type === "town" || type === "village" ? str(a.county) : null, state];
    } else {
      kind = "address";
      parts = [street ? `${house ? `${house} ` : ""}${street}` : str(r.name), place, state];
    }
    const clean = parts.filter((p): p is string => Boolean(p));
    const label = (clean.length > 1 ? clean.join(", ") : (str(r.display_name) ?? "").split(",").slice(0, 3).join(",").trim()) || clean[0];
    if (!label || seen.has(label)) continue;
    seen.add(label);
    out.push({ label, lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6, kind });
  }
  return out;
}

export function createHandler(env: GeocodeEnv, deps: Deps) {
  const origins = new Set([
    ...DEFAULT_ORIGINS,
    ...(env.allowedOrigins ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  ]);
  const limiter = new RateLimiter();
  const users = new Map<string, { id: string; at: number }>();
  let lastUpstream = -Infinity;
  /** Serialises upstream calls so two requests can never go out within MIN_GAP_MS. */
  let queue: Promise<unknown> = Promise.resolve();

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

  async function userId(req: Request): Promise<string | null> {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
    if (!m) return null;
    const token = m[1]!;
    const hit = users.get(token);
    if (hit && deps.now() - hit.at < 60_000) return hit.id;
    const res = await deps.fetch(`${env.supabaseUrl}/auth/v1/user`, {
      headers: { authorization: `Bearer ${token}`, apikey: env.supabaseAnonKey },
    });
    if (!res.ok) return null;
    const id = str(((await res.json().catch(() => null)) as { id?: unknown } | null)?.id);
    if (id) {
      if (users.size > 500) users.clear();
      users.set(token, { id, at: deps.now() });
    }
    return id;
  }

  const db = (path: string, init: RequestInit = {}) =>
    deps.fetch(`${env.supabaseUrl}/rest/v1/geocode_cache${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${env.serviceRoleKey}`,
        apikey: env.serviceRoleKey,
        "content-type": "application/json",
        ...((init.headers as Record<string, string>) ?? {}),
      },
    });

  async function cached(key: string): Promise<Match[] | null> {
    const res = await db(`?select=results&query=eq.${encodeURIComponent(key)}&limit=1`).catch(() => null);
    if (!res?.ok) return null;
    const rows = (await res.json().catch(() => [])) as { results?: unknown }[];
    const r = rows[0]?.results;
    return Array.isArray(r) ? (r as Match[]) : null;
  }
  async function store(key: string, results: Match[]) {
    const top = results[0];
    await db("?on_conflict=query", {
      method: "POST",
      headers: { prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ query: key, lat: top?.lat ?? null, lon: top?.lon ?? null, provider: "nominatim", results }),
    }).catch(() => undefined);
  }

  function upstream(q: string): Promise<Response> {
    const run = async () => {
      const wait = lastUpstream + MIN_GAP_MS - deps.now();
      if (wait > 0) await deps.sleep(wait);
      lastUpstream = deps.now();
      const url = `${NOMINATIM}?${new URLSearchParams({ q, format: "jsonv2", countrycodes: "us", limit: "5", addressdetails: "1" })}`;
      return deps.fetch(url, { headers: { "user-agent": USER_AGENT, accept: "application/json" } });
    };
    const p = queue.then(run, run);
    queue = p.catch(() => undefined);
    return p;
  }

  return async function handle(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    if (req.method !== "GET") return json(req, 405, { error: "method not allowed" });
    const uid = await userId(req);
    if (!uid) return json(req, 401, { error: "sign in required" });
    if (!limiter.allow(uid, RATE_LIMIT_PER_MIN, deps.now()))
      return json(req, 429, { error: "rate limited" }, { "retry-after": "60" });

    const q = (new URL(req.url).searchParams.get("q") ?? "").trim().replace(/\s+/g, " ");
    if (q.length < 2 || q.length > MAX_Q) return json(req, 400, { error: "bad q" });
    const key = `nominatim:${normaliseQuery(q)}`;
    const hit = await cached(key);
    if (hit) return json(req, 200, hit);

    const res = await upstream(q).catch(() => null);
    if (!res || !res.ok) {
      const body = res ? (await res.text().catch(() => "")).slice(0, 300) : "";
      console.error("geocode upstream", res?.status, body);
      return json(req, 502, { error: `geocoder ${res?.status ?? "unreachable"}`, detail: body });
    }
    const matches = parseNominatim(await res.json().catch(() => null));
    await store(key, matches); // empty answers are cached too (typos stay cheap)
    return json(req, 200, matches);
  };
}
