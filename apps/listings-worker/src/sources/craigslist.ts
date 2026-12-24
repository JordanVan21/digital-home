import { parse, type HTMLElement } from "node-html-parser";
import {
  RawListingSchema,
  type RawListing,
  type SearchCriteria,
} from "@house/contracts";
import { cleanDescription } from "@house/listings";
import { politeFetch } from "../http.js";
import { DetailError, type SourceAdapter, type SourceGap } from "./types.js";

export { DetailError } from "./types.js";
export type { GapKind, SourceAdapter, SourceGap } from "./types.js";

/**
 * Craigslist serves ~360 results per search page and ignores offset parameters
 * (`s=`) on the static page, so we get past that cap by splitting the search into
 * price bands (`min_price`/`max_price`, inclusive, whole dollars) until every band fits.
 */
export interface PriceBand {
  min?: number;
  max?: number;
}

/** A band returning at least this many results may have been truncated, so it is split. */
const FULL_PAGE = 300;

const SEARCH_ORIGIN = "https://www.craigslist.org";

/** `Fremont, CA` -> `fremont-ca`; Craigslist redirects to the right city slug anyway. */
const citySlug = (label: string) =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "search";

export function searchUrl(c: SearchCriteria, band: PriceBand = {}): string {
  const q = new URLSearchParams({ cat: "apa" });
  q.set("lat", String(c.center.lat));
  q.set("lon", String(c.center.lon));
  q.set("radius", String(c.radiusMiles));
  const min = band.min ?? 0;
  if (min > 0) q.set("min_price", String(min));
  q.set("max_price", String(band.max ?? Math.floor(c.maxRentCents / 100)));
  if (c.minBeds) q.set("min_bedrooms", String(c.minBeds));
  if (c.minBaths) q.set("min_bathrooms", String(c.minBaths));
  return `${SEARCH_ORIGIN}/search/city/${citySlug(c.center.label)}?${q}`;
}

const text = (el: HTMLElement | null | undefined) =>
  el ? el.text.replace(/\s+/g, " ").trim() : "";

/** The post ID is the last path segment of the post URL (`/view/d/<slug>/<id>`). */
function postId(url: string): string {
  const path = new URL(url).pathname.replace(/\/+$/, "");
  return (path.split("/").pop() ?? "").replace(/\.html$/, "");
}

interface LdItem {
  name?: string;
  latitude?: unknown;
  longitude?: unknown;
  numberOfBedrooms?: unknown;
  numberOfBathroomsTotal?: unknown;
  address?: {
    addressLocality?: string;
    addressRegion?: string;
    streetAddress?: string;
    postalCode?: string;
  };
}

function readLdResults(root: HTMLElement): LdItem[] {
  const node = root.querySelector("script#ld_searchpage_results");
  if (!node) return [];
  try {
    const json = JSON.parse(node.text) as {
      itemListElement?: { item?: LdItem; position?: string | number }[];
    };
    const out: LdItem[] = [];
    for (const el of json.itemListElement ?? []) {
      out[Number(el.position ?? out.length)] = el.item ?? {};
    }
    return out;
  } catch {
    return [];
  }
}

const squash = (v: string) => v.replace(/\s+/g, " ").trim();

/**
 * Craigslist's JSON-LD `numberOfBathroomsTotal` is a whole number that rounds half baths
 * up: an ad saying "2BR / 1.5Ba" carries 2 (AGE-26). So only 0 and 1 are exact; 2 or more
 * may be N - 0.5, and is left for the detail page's "NBR / NBa" line to settle.
 */
function exactLdBaths(v: unknown): number | string | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) && n <= 1 ? (v as number | string) : null;
}

/**
 * The detail page's "2BR / 1.5Ba" (or "0BR / 1Ba" for a studio) line: the ad's exact counts.
 * An SRO's "0BR / sharedBa" (AGE-38) gives its beds; a shared bath is no count, so baths stay unknown.
 */
function housingCounts(root: HTMLElement): { beds: number | null; baths: number | null } {
  for (const span of root.querySelectorAll(".attrgroup span")) {
    const m = /^(\d+)\s*BR\s*\/\s*(\d+(?:\.\d+)?|shared)\s*Ba$/i.exec(text(span));
    if (m) return { beds: Number(m[1]), baths: /^shared$/i.test(m[2]!) ? null : Number(m[2]) };
  }
  return { beds: null, baths: null };
}

/** The detail page's housing-type attribute: a link whose query names `housing_type`. */
function housingTypeOf(root: HTMLElement): string | null {
  for (const a of root.querySelectorAll(".attrgroup a")) {
    if (/[?&]housing_type=/.test(a.getAttribute("href") ?? "")) {
      const t = text(a).toLowerCase();
      if (t) return t;
    }
  }
  return null;
}

const nonEmpty = (v: unknown) =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : null;

/** The static HTML page does not carry a result total; see `fetchSiteTotal`. */
export function parseSearchPage(html: string): {
  listings: RawListing[];
  total: number | null;
  /** Results that failed schema validation (dropped, but counted). */
  skipped: number;
} {
  const root = parse(html);
  const ld = readLdResults(root);
  const listings: RawListing[] = [];
  let skipped = 0;
  const items = root.querySelectorAll("li.cl-static-search-result");

  items.forEach((li, i) => {
    const rawHref = li.querySelector("a")?.getAttribute("href");
    if (!rawHref) {
      skipped++;
      return;
    }
    let href: string;
    try {
      href = new URL(rawHref, SEARCH_ORIGIN).href;
    } catch {
      skipped++;
      return;
    }
    const title =
      text(li.querySelector(".title")) || (li.getAttribute("title") ?? "");
    // JSON-LD aligns by position; trust it only when the names agree.
    const meta = ld[i];
    const aligned =
      meta !== undefined &&
      (meta.name === undefined || squash(meta.name) === squash(title));
    const m = aligned ? meta : undefined;
    const addr = m?.address;
    const candidate = {
      source: "craigslist" as const,
      sourceListingId: postId(href),
      url: href,
      title,
      priceText: text(li.querySelector(".price")) || null,
      beds: (m?.numberOfBedrooms as number | string | undefined) ?? null,
      baths: exactLdBaths(m?.numberOfBathroomsTotal),
      address: m
        ? {
            street: nonEmpty(addr?.streetAddress),
            city: nonEmpty(addr?.addressLocality),
            region: nonEmpty(addr?.addressRegion),
            postal: nonEmpty(addr?.postalCode),
          }
        : null,
      lat: m?.latitude ?? null,
      lon: m?.longitude ?? null,
      photos: [],
      raw: {
        location: text(li.querySelector(".location")) || null,
        // Kept for the record when it may be rounded (see exactLdBaths).
        ...(m?.numberOfBathroomsTotal != null &&
        exactLdBaths(m.numberOfBathroomsTotal) === null
          ? { ldBaths: m.numberOfBathroomsTotal }
          : {}),
      },
    };
    const parsed = RawListingSchema.safeParse(candidate);
    if (parsed.success) listings.push(parsed.data);
    else skipped++;
  });

  return { listings, total: null, skipped };
}

interface ApiResponse {
  data?: { items?: unknown[]; totalResultCount?: unknown };
}

function readApi(json: string): ApiResponse["data"] | null {
  try {
    return (JSON.parse(json) as ApiResponse).data ?? null;
  } catch {
    return null;
  }
}

/** `totalResultCount` from Craigslist's JSON search API response, or null. */
export function parseSiteTotal(json: string): number | null {
  const n = readApi(json)?.totalResultCount;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

/**
 * The JSON search API the website itself uses. It has no working offset, so like the
 * static page it is capped at 360 results per request, but it also returns the few
 * postings (about 3%) that the static HTML page leaves out.
 */
export function apiUrl(c: SearchCriteria, band: PriceBand = {}): string {
  const q = new URLSearchParams({
    batch: "1-0-360-0-0",
    cc: "US",
    lang: "en",
    searchPath: "apa",
    lat: String(c.center.lat),
    lon: String(c.center.lon),
    search_distance: String(c.radiusMiles),
  });
  if ((band.min ?? 0) > 0) q.set("min_price", String(band.min));
  q.set("max_price", String(band.max ?? Math.floor(c.maxRentCents / 100)));
  if (c.minBeds) q.set("min_bedrooms", String(c.minBeds));
  if (c.minBaths) q.set("min_bathrooms", String(c.minBaths));
  return `https://sapi.craigslist.org/web/v8/postings/search/full?${q}`;
}

/**
 * Items are positional arrays: [idDelta, dateDelta, _, price, "a:b:c~lat~lon", _, ...tagged, title]
 * where tagged entries are `[tag, ...values]`: 4 photos, 5 [beds, sqft], 6 slug, 13 post id.
 * Anything we cannot read is left null; an item without a post id is skipped.
 */
export function parseApiResults(json: string): {
  listings: RawListing[];
  total: number | null;
  /** Items that could not be turned into a listing (counted, not silent). */
  skipped: number;
} {
  const data = readApi(json);
  const listings: RawListing[] = [];
  let skipped = 0;
  for (const item of data?.items ?? []) {
    if (!Array.isArray(item)) {
      skipped++;
      continue;
    }
    const tagged = new Map<number, unknown[]>();
    for (const part of item.slice(5)) {
      if (Array.isArray(part) && typeof part[0] === "number")
        tagged.set(part[0], part.slice(1));
    }
    const id = tagged.get(13)?.[0];
    if (typeof id !== "string" || id === "") {
      skipped++;
      continue;
    }
    const slug = tagged.get(6)?.[0];
    const [, latText, lonText] =
      typeof item[4] === "string" ? item[4].split("~") : [];
    const [beds, sqft] = (tagged.get(5) ?? []) as (number | undefined)[];
    const price =
      tagged.get(10)?.[0] ??
      (typeof item[3] === "number" ? `$${item[3]}` : null);
    const title =
      [...item].reverse().find((x): x is string => typeof x === "string") ?? "";
    const parsed = RawListingSchema.safeParse({
      source: "craigslist",
      sourceListingId: id,
      url: `${SEARCH_ORIGIN}/view/d/${typeof slug === "string" && slug ? slug : "post"}/${id}`,
      title,
      priceText: typeof price === "string" ? price : null,
      beds: beds ?? null,
      sqft: sqft ? sqft : null,
      lat: latText ?? null,
      lon: lonText ?? null,
      photos: ((tagged.get(4) ?? []) as unknown[])
        .filter((p): p is string => typeof p === "string" && p.startsWith("3:"))
        .map((p) => `https://images.craigslist.org/${p.slice(2)}_1200x900.jpg`),
      raw: { source: "sapi" },
    });
    if (parsed.success) listings.push(parsed.data);
    else skipped++;
  }
  return { listings, total: parseSiteTotal(json), skipped };
}

/** Best-effort site-reported result count for the whole search (one request). */
export async function fetchSiteTotal(
  c: SearchCriteria,
): Promise<number | null> {
  try {
    const res = await politeFetch(apiUrl(c));
    return res.status === 200 ? parseSiteTotal(res.text) : null;
  } catch {
    return null;
  }
}

function postedAtIso(value: string | undefined): string | null {
  if (!value) return null;
  const d = new Date(value.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function readImages(html: string): string[] {
  const m = /var imgList = (\[[\s\S]*?\]);/.exec(html);
  if (!m) return [];
  try {
    const arr = JSON.parse(m[1]!) as { url?: unknown }[];
    return arr
      .map((i) =>
        typeof i.url === "string"
          ? i.url.replace(/_\d+x\d+c?\.jpg$/, "_1200x900.jpg")
          : "",
      )
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * The ad's body (`#postingbody`) as plain text (AGE-50): without the print-only "QR Code
 * Link to This Post" block and the "show contact info" link, block elements kept apart,
 * whitespace collapsed, at most 4,000 characters. Null when the page has no body.
 */
function postingBody(root: HTMLElement): string | null {
  const body = root.querySelector("#postingbody");
  if (!body) return null;
  for (const el of body.querySelectorAll(".print-information, .print-qrcode-container, a.show-contact")) el.remove();
  // structuredText breaks lines at block elements and <br>; `.text` would glue "94588Meet".
  return cleanDescription(body.structuredText);
}

export function parseDetailPage(html: string, base: RawListing): RawListing {
  const root = parse(html);
  const out: RawListing = { ...base };

  let ld: LdItem = {};
  try {
    ld = JSON.parse(
      root.querySelector("script#ld_posting_data")?.text ?? "{}",
    ) as LdItem;
  } catch {
    // keep going with what the page body offers
  }

  const photos = readImages(html);
  if (photos.length > 0) out.photos = photos;

  const description = postingBody(root);
  if (description !== null) out.description = description;

  const housing = text(root.querySelector("span.housing"));
  const sq =
    /(\d[\d,]*)\s*ft/.exec(housing) ??
    /(\d[\d,]*)\s*ft/.exec(text(root.querySelector(".attrgroup")));
  if (sq) out.sqft = Number(sq[1]!.replace(/,/g, ""));

  // Beds/baths (AGE-23, AGE-26): the ad's "2BR / 1.5Ba" line is exact and wins over the
  // search page and JSON-LD (which rounds half baths up and omits a studio's 0 bedrooms).
  // Without that line: the post's JSON-LD, else the "/ 1br" housing text.
  const count = (v: unknown) =>
    typeof v === "number" || (typeof v === "string" && v.trim() !== "") ? v : null;
  const exact = housingCounts(root);
  const beds = exact.beds ?? count(ld.numberOfBedrooms) ?? /(\d+)\s*br\b/i.exec(housing)?.[1] ?? null;
  const baths = exact.baths ?? exactLdBaths(ld.numberOfBathroomsTotal) ?? /(\d+(?:\.5)?)\s*ba\b/i.exec(housing)?.[1] ?? null;
  if (beds !== null && (out.beds == null || exact.beds !== null)) out.beds = beds;
  if (baths !== null && (out.baths == null || exact.baths !== null)) out.baths = baths;
  // What the page itself states exactly (AGE-26): its BR/Ba line, JSON-LD bedrooms, JSON-LD
  // baths of 0 or 1, or the housing text. Never a value kept from the search-page listing.
  const exactCounts = {
    ...(beds !== null ? { beds: Number(beds) } : {}),
    ...(baths !== null ? { baths: Number(baths) } : {}),
  };
  // The ad's housing type ("apartment", "house", "land"...), which says whether it is a home (AGE-27).
  const housingType = housingTypeOf(root);
  if (Object.keys(exactCounts).length > 0 || housingType)
    out.raw = {
      ...(base.raw && typeof base.raw === "object" && !Array.isArray(base.raw) ? base.raw : {}),
      ...(Object.keys(exactCounts).length > 0 ? { exactCounts } : {}),
      ...(housingType ? { housingType } : {}),
    };

  const street =
    nonEmpty(ld.address?.streetAddress) ??
    nonEmpty(text(root.querySelector("div.mapaddress")));
  const postal = nonEmpty(ld.address?.postalCode);
  // City and region only fill a gap: API gap-fill listings carry no address (AGE-26).
  const city = base.address?.city ? null : nonEmpty(ld.address?.addressLocality);
  const region = base.address?.region ? null : nonEmpty(ld.address?.addressRegion);
  if (street || postal || city) {
    out.address = {
      ...base.address,
      ...(street ? { street } : {}),
      ...(postal ? { postal } : {}),
      ...(city ? { city } : {}),
      ...(city && region ? { region } : {}),
    };
  }

  if (out.lat == null || out.lon == null) {
    const map = root.querySelector("#map");
    const num = (v: unknown) => (v == null || v === "" ? NaN : Number(v));
    const lat = num(map?.getAttribute("data-latitude") ?? ld.latitude);
    const lon = num(map?.getAttribute("data-longitude") ?? ld.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      out.lat = lat;
      out.lon = lon;
    }
  }

  const posted = root
    .querySelectorAll("p.postinginfo")
    .find((p) => /^posted/i.test(text(p)));
  const iso = postedAtIso(
    posted?.querySelector("time")?.getAttribute("datetime"),
  );
  if (iso) out.postedAt = iso;

  return out;
}

async function fetchBand(
  c: SearchCriteria,
  band: PriceBand,
  onGap: (g: SourceGap) => void,
): Promise<RawListing[]> {
  const url = searchUrl(c, band);
  const res = await politeFetch(url);
  if (res.status !== 200)
    throw new Error(`craigslist search failed: HTTP ${res.status} for ${url}`);
  const page = parseSearchPage(res.text);
  const listings = page.listings;
  if (page.skipped > 0)
    onGap({
      kind: "parse_failure",
      detail: `search page ${url}`,
      count: page.skipped,
    });

  // Gap-fill: postings the static page omits. Not fatal, but a failure is reported.
  // Only the fetch and parse are guarded: a throwing onGap is never mislabelled
  // supplement_failed (review minor 9).
  let parsed: ReturnType<typeof parseApiResults> | null = null;
  try {
    const api = await politeFetch(apiUrl(c, band));
    if (api.status !== 200) throw new Error(`HTTP ${api.status}`);
    parsed = parseApiResults(api.text);
  } catch (err) {
    onGap({
      kind: "supplement_failed",
      detail: `API gap-fill for ${url}: ${String(err)}`,
      count: 1,
    });
  }
  if (parsed) {
    const have = new Set(listings.map((l) => l.sourceListingId));
    for (const l of parsed.listings) {
      if (!have.has(l.sourceListingId)) listings.push(l);
    }
    if (parsed.skipped > 0)
      onGap({
        kind: "parse_failure",
        detail: `API items for ${url}`,
        count: parsed.skipped,
      });
  }
  return listings;
}

export const craigslistAdapter: SourceAdapter = {
  source: "craigslist",

  async *search(c, onGap = () => {}) {
    const seen = new Set<string>();
    const pending: PriceBand[] = [
      { min: 0, max: Math.floor(c.maxRentCents / 100) },
    ];
    while (pending.length > 0) {
      const band = pending.shift()!;
      const listings = await fetchBand(c, band, onGap);
      for (const l of listings) {
        if (seen.has(l.sourceListingId)) continue;
        seen.add(l.sourceListingId);
        yield l;
      }
      const lo = band.min ?? 0;
      const hi = band.max ?? 0;
      if (listings.length >= FULL_PAGE) {
        if (lo >= hi) {
          onGap({
            kind: "band_saturated",
            detail: `$${lo} band returned ${listings.length} results and cannot be split`,
            count: listings.length,
          });
          continue;
        }
        const mid = Math.floor((lo + hi) / 2);
        pending.unshift({ min: lo, max: mid }, { min: mid + 1, max: hi });
      }
    }
  },

  async detail(r) {
    // A failure rejects so the run counts it in skippedDetails (AGE-21); it used to
    // return the search-page listing as if the detail page had been read.
    let res;
    try {
      res = await politeFetch(r.url);
    } catch (err) {
      throw new DetailError(`craigslist detail failed: ${String(err)}`, null, {
        cause: err,
      });
    }
    if (res.status !== 200)
      throw new DetailError(
        `craigslist detail failed: HTTP ${res.status} for ${r.url}`,
        res.status,
      );
    return parseDetailPage(res.text, r);
  },
};
