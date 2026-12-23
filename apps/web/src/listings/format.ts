import type { ListingFlag, ListingSource } from "@house/contracts";
import type { SavedSearch, UnitCard } from "./data";

/** All dates the user sees are Pacific time (the scraper runs at 8 AM there). */
export const ZONE = "America/Los_Angeles";

const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});
const whole = new Intl.NumberFormat("en-US");

export const money = (cents: number) => dollars.format(cents / 100);
export const count = (n: number) => whole.format(n);
export const plural = (n: number, one: string, many: string) =>
  `${count(n)} ${n === 1 ? one : many}`;

/** "YYYY-MM-DD" for the Pacific calendar day of `d`. */
export function pacificDay(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}
/** Hour of day (0–23) in Pacific time. */
export function pacificHour(d: Date): number {
  const h = new Intl.DateTimeFormat("en-US", {
    timeZone: ZONE,
    hour: "numeric",
    hourCycle: "h23",
  }).format(d);
  return Number(h) % 24;
}
/** The Pacific day before a "YYYY-MM-DD" day. */
export function dayBefore(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) - 86400000);
  return t.toISOString().slice(0, 10);
}
const dayDate = (day: string) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12));
};

export type PriceText = { text: string; known: boolean; monthly: boolean };

/** "$2,450", "$2,320–$2,590", "From $2,320", or "Price not listed". */
export function formatPrice(card: UnitCard): PriceText {
  const monthly = !card.flags.includes("not_monthly");
  const min = card.priceMinCents ?? card.priceCents;
  if (min === null || card.flags.includes("price_unknown"))
    return { text: "Price not listed", known: false, monthly: false };
  const max = card.priceMaxCents ?? min;
  if (max !== min)
    return { text: `${money(min)}–${money(max)}`, known: true, monthly };
  const single = card.priceCents ?? min;
  return {
    text: card.flags.includes("price_from")
      ? `From ${money(single)}`
      : money(single),
    known: true,
    monthly,
  };
}

/** "2 bd · 1 ba · 850 sq ft", with missing parts left out. */
export function formatFacts(card: UnitCard): string {
  const parts: string[] = [];
  if (card.beds !== null) parts.push(card.beds === 0 ? "Studio" : `${card.beds} bd`);
  if (card.baths !== null) parts.push(`${card.baths} ba`);
  if (card.sqft !== null) parts.push(`${count(card.sqft)} sq ft`);
  return parts.length ? parts.join(" · ") : "Size not listed";
}

/** The part of a place label before the first comma: "Fremont, CA" → "Fremont". */
export const centerName = (label: string) => label.split(",")[0].trim();

/** "8.4 mi from Fremont", "About 8.4 mi from Fremont" or "Distance unknown". */
export function formatDistance(card: UnitCard, centerLabel: string): string {
  if (card.distanceMiles === null) return "Distance unknown";
  const text = `${card.distanceMiles.toFixed(1)} mi from ${centerName(centerLabel)}`;
  return card.flags.includes("location_unknown") ? `About ${text}` : text;
}

const FLAG_LABELS: Partial<Record<ListingFlag, string>> = {
  price_from: "Price is a starting price",
  not_monthly: "Price may not be monthly",
  location_unknown: "Location approximate",
  beds_unknown: "Bedrooms not listed",
  baths_unknown: "Bathrooms not listed",
};
const FLAG_ORDER: ListingFlag[] = [
  "price_from",
  "not_monthly",
  "location_unknown",
  "beds_unknown",
  "baths_unknown",
];
/** Plain-words chip for a flag; null for flags shown elsewhere or unknown ones. */
export const flagLabel = (flag: string): string | null =>
  FLAG_LABELS[flag as ListingFlag] ?? null;
/** Chips to show, in the fixed order, with no raw keys. */
export function flagChips(card: UnitCard): string[] {
  return FLAG_ORDER.filter((f) => card.flags.includes(f)).map(
    (f) => FLAG_LABELS[f]!,
  );
}

const SOURCE_LABELS: Record<ListingSource, string> = {
  craigslist: "Craigslist",
  zillow: "Zillow",
  apartments_com: "Apartments.com",
  fixture: "Test data",
};
export const SOURCE_ORDER: ListingSource[] = [
  "craigslist",
  "zillow",
  "apartments_com",
  "fixture",
];
export const sourceLabel = (source: string): string =>
  SOURCE_LABELS[source as ListingSource] ?? "Another site";

/** Ads ordered by price ascending, unknown prices last. */
export function sortedAds(card: UnitCard): UnitCard["postings"] {
  return [...card.postings].sort(
    (a, b) =>
      (a.priceCents ?? Number.POSITIVE_INFINITY) -
      (b.priceCents ?? Number.POSITIVE_INFINITY),
  );
}

/**
 * "New today", "Found today", "Found yesterday", "Found Dec 20" (or "Found Dec 20, 2025").
 * "New today" only when it first appeared at or after `newSince` (when the latest
 * successful check began), so the count matches the run summary's "new" number.
 */
export function formatFound(iso: string, now: Date, newSince: string | null = null): string {
  const found = new Date(iso);
  const day = pacificDay(found);
  const today = pacificDay(now);
  if (day === today)
    return newSince !== null && found.getTime() >= new Date(newSince).getTime()
      ? "New today"
      : "Found today";
  if (day === dayBefore(today)) return "Found yesterday";
  const sameYear = day.slice(0, 4) === today.slice(0, 4);
  return `Found ${new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(dayDate(day))}`;
}

/** "on Mon, Dec 21" for an older Pacific day. */
export function onDay(day: string): string {
  return `on ${new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(dayDate(day))}`;
}

/** The heading of an apartment: street, else the first ad title, else "Apartment". */
export function heading(card: UnitCard): string {
  return (
    card.street?.trim() ||
    card.postings.find((p) => p.title.trim())?.title.trim() ||
    "Apartment"
  );
}

/** "Fremont · 25 mi · under $3,000" for the header pill. */
export function searchPillLabel(s: SavedSearch): string {
  return `${centerName(s.center.label)} · ${s.radiusMiles} mi · under ${money(s.maxRentCents)}`;
}
/** "Fremont 25 mi under $3,000", the stored label format. */
export function searchLabel(s: {
  center: { label: string };
  radiusMiles: number;
  maxRentCents: number;
}): string {
  return `${centerName(s.center.label)} ${s.radiusMiles} mi under ${money(s.maxRentCents)}`;
}

/** "today at 8 AM" before 8 AM Pacific, else "tomorrow at 8 AM". */
export const nextCheck = (now: Date) =>
  pacificHour(now) < 8 ? "today at 8 AM" : "tomorrow at 8 AM";
