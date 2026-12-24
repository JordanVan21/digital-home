import { z } from "zod";

/** Where a listing was scraped from. "fixture" is for recorded test data. */
export const LISTING_SOURCES = [
  "craigslist",
  "zillow",
  "apartments_com",
  "fixture",
] as const;
export const ListingSourceSchema = z.enum(LISTING_SOURCES);
export type ListingSource = z.infer<typeof ListingSourceSchema>;

/** Data-quality flags. A listing with a flag is kept, never dropped. */
export const LISTING_FLAGS = [
  "price_unknown",
  "price_from",
  "not_monthly",
  "location_unknown",
  "beds_unknown",
  "baths_unknown",
] as const;
export const ListingFlagSchema = z.enum(LISTING_FLAGS);
export type ListingFlag = z.infer<typeof ListingFlagSchema>;

export const LatLonSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lon: z.number().finite().min(-180).max(180),
});
export type LatLon = z.infer<typeof LatLonSchema>;

export const SearchCriteriaSchema = z.object({
  center: LatLonSchema.extend({ label: z.string().min(1) }),
  radiusMiles: z.number().finite().positive(),
  maxRentCents: z.number().int().positive(),
  minBeds: z.number().nonnegative().optional(),
  minBaths: z.number().nonnegative().optional(),
});
export type SearchCriteria = z.infer<typeof SearchCriteriaSchema>;

/** The search the app starts with: Fremont, CA, 25 miles, up to $3,000/month. */
export const DEFAULT_SEARCH: SearchCriteria = {
  center: { lat: 37.5485, lon: -121.9886, label: "Fremont, CA" },
  radiusMiles: 25,
  maxRentCents: 300000,
};

/** Scraped addresses sometimes carry numbers (a numeric postal code); coerce to string. */
const addressText = z.preprocess(
  (v) => (typeof v === "number" ? String(v) : v),
  z.string().nullable().optional(),
);

/** Scraped coordinates may be numeric strings; anything unusable becomes null, never a rejection. */
const looseCoordinate = z.preprocess((v) => {
  if (typeof v === "string") {
    const t = v.trim();
    const n = t === "" ? NaN : Number(t);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof v === "number" && !Number.isFinite(v)) return null;
  return v;
}, z.number().nullable().optional());

/** Untrusted scraped output, validated at the adapter boundary. */
export const RawListingSchema = z.object({
  source: ListingSourceSchema,
  sourceListingId: z.string().min(1),
  url: z.string().url(),
  title: z.string(),
  priceText: z.string().nullable().optional(),
  beds: z.union([z.number(), z.string()]).nullable().optional(),
  baths: z.union([z.number(), z.string()]).nullable().optional(),
  sqft: z.union([z.number(), z.string()]).nullable().optional(),
  address: z
    .object({
      street: addressText,
      unit: addressText,
      city: addressText,
      region: addressText,
      postal: addressText,
    })
    .nullable()
    .optional(),
  lat: looseCoordinate,
  lon: looseCoordinate,
  photos: z.array(z.string()).default([]),
  postedAt: z.string().nullable().optional(),
  /** The ad's own text, plain (vibe search, AGE-50). A Chrome card's null means none shown. */
  description: z.preprocess((v) => (v === null ? undefined : v), z.string().optional()),
  raw: z.unknown().optional(),
});
export type RawListing = z.infer<typeof RawListingSchema>;

/**
 * What a posting is (AGE-27). `room` is a room in a shared home (kept, hidden unless the
 * user includes rooms); `not_housing` (office, land, parking, services, wanted ads) is
 * never shown as an apartment.
 */
export const LISTING_KINDS = ["apartment", "room", "not_housing"] as const;
export type ListingKind = (typeof LISTING_KINDS)[number];

/** Cleaned listing after normalisation. Missing data is null plus a flag. */
export const NormalizedPostingSchema = z.object({
  source: ListingSourceSchema,
  sourceListingId: z.string().min(1),
  url: z.string().url(),
  title: z.string(),
  priceCents: z.number().int().nonnegative().nullable(),
  beds: z.number().nonnegative().nullable(),
  baths: z.number().nonnegative().nullable(),
  sqft: z.number().nonnegative().nullable(),
  street: z.string().nullable(),
  unit: z.string().nullable(),
  city: z.string().nullable(),
  region: z.string().nullable(),
  postal: z.string().nullable(),
  location: LatLonSchema.nullable(),
  photos: z.array(z.string()),
  postedAt: z.string().nullable(),
  flags: z.array(ListingFlagSchema),
  raw: z.unknown(),
  /** Which of beds/baths were read from the title, not from structured data (AGE-24: never stored as the posting's own facts). */
  titleDerived: z.array(z.enum(["beds", "baths"])).optional(),
  /** Craigslist's housing-type attribute ("apartment", "house", "land"...), when the detail page was read (AGE-27). */
  housingType: z.string().nullable().optional(),
  /** What the posting is; absent means apartment (AGE-27). */
  kind: z.enum(LISTING_KINDS).optional(),
  /** The ad's text, whitespace collapsed, at most 4,000 characters; absent when the sighting had none (AGE-50). */
  description: z.string().optional(),
});
export type NormalizedPosting = z.infer<typeof NormalizedPostingSchema>;

/** Why a scraped listing was filtered out of a search. */
export type FilterReason =
  | "over_budget"
  | "outside_radius"
  | "too_few_beds"
  | "too_few_baths"
  | "not_housing";

/** A kind of listing a source knew or suspected it missed. */
export type GapKind = "parse_failure" | "supplement_failed" | "band_saturated";

/** Tallies stored with each scrape run. */
export type RunCounts = {
  found: number;
  new: number;
  updated: number;
  merged: number;
  filtered: Partial<Record<FilterReason, number>>;
  parseFailures: number;
  skippedDetails: number;
  gaps: Partial<Record<GapKind, number>>;
};
