import type { LatLon } from "@house/contracts";
import type { PlaceCandidate } from "@house/listings";
import { PlacesApiError, type SearchText } from "./placesMatch";

// Google Places API (New) Text Search, for places-match only (AGE-47). The key comes from
// GOOGLE_MAPS_API_KEY in the repo-root .env and is sent only in the X-Goog-Api-Key header;
// it never appears in a log line or an error message.

export const TEXT_SEARCH_URL = "https://places.googleapis.com/v1/places:searchText";
/** Only what matching needs (Text Search Pro SKU); nothing here is stored but id and name. */
export const TEXT_SEARCH_FIELD_MASK = "places.id,places.displayName,places.formattedAddress,places.location,places.types";
/** Bias, not restrict: an address match may sit a little outside it. */
export const BIAS_RADIUS_M = 300;
const MAX_RESULTS = 5;
const RETRY_BACKOFF_MS = [1000, 2000, 4000];
const REQUEST_TIMEOUT_MS = 20_000;

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Untrusted JSON -> candidates; results without an id are dropped. */
export function parseTextSearch(json: unknown): PlaceCandidate[] {
  const places = (json as { places?: unknown })?.places;
  if (!Array.isArray(places)) return [];
  return places.flatMap((p: Record<string, unknown>): PlaceCandidate[] => {
    const id = str(p?.id);
    if (!id) return [];
    const loc = p.location as Record<string, unknown> | undefined;
    const lat = num(loc?.latitude);
    const lon = num(loc?.longitude);
    return [
      {
        id,
        displayName: str((p.displayName as Record<string, unknown> | undefined)?.text),
        formattedAddress: str(p.formattedAddress),
        location: lat !== null && lon !== null ? { lat, lon } : null,
        types: Array.isArray(p.types) ? p.types.filter((t): t is string => typeof t === "string") : [],
      },
    ];
  });
}

export type SearchTextClient = SearchText & { calls(): number };

/**
 * A rate-limited Text Search: at most one request per `minIntervalMs`, retrying 429/5xx and
 * network errors with backoff, then throwing PlacesApiError (as for any other non-2xx).
 * `calls()` counts HTTP requests made, retries included (each is billed).
 */
export function createSearchText(opts: {
  apiKey: string;
  fetch?: typeof fetch;
  minIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): SearchTextClient {
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const interval = opts.minIntervalMs ?? 200;
  let calls = 0;
  let nextAt = 0;
  const search = async (query: string, bias: LatLon | null): Promise<PlaceCandidate[]> => {
    const body = {
      textQuery: query,
      maxResultCount: MAX_RESULTS,
      ...(bias
        ? { locationBias: { circle: { center: { latitude: bias.lat, longitude: bias.lon }, radius: BIAS_RADIUS_M } } }
        : {}),
    };
    for (let attempt = 0; ; attempt++) {
      const wait = nextAt - Date.now();
      if (wait > 0) await sleep(wait);
      nextAt = Date.now() + interval;
      calls++;
      let status = 0;
      try {
        const res = await doFetch(TEXT_SEARCH_URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "X-Goog-Api-Key": opts.apiKey,
            "X-Goog-FieldMask": TEXT_SEARCH_FIELD_MASK,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        status = res.status;
        if (res.ok) return parseTextSearch(await res.json());
        if (status !== 429 && status < 500) {
          // Google's error status ("PERMISSION_DENIED"), never the request or headers.
          const err = (await res.json().catch(() => null)) as { error?: { status?: unknown } } | null;
          const why = typeof err?.error?.status === "string" ? ` ${err.error.status}` : "";
          throw new PlacesApiError(`HTTP ${status}${why}`);
        }
      } catch (e) {
        if (e instanceof PlacesApiError) throw e;
        status = 0; // network error or timeout: retry
      }
      const backoff = RETRY_BACKOFF_MS[attempt];
      if (backoff === undefined) throw new PlacesApiError(status ? `HTTP ${status} after retries` : "network error after retries");
      await sleep(backoff);
    }
  };
  return Object.assign(search, { calls: () => calls });
}
