import type { ListingFlag } from "@house/contracts";

const MIN_RENT_DOLLARS = 100;
const MAX_RENT_DOLLARS = 50_000;

const NOT_MONTHLY =
  /\/\s*(?:wk|week|day|night)\b|\bper\s+(?:wk|week|day|night)\b|\b(?:weekly|nightly|daily)\b/i;
const BARE_NUMBER = /^\s*\d[\d,]*(?:\.\d+)?\s*(?:\/\s*(?:mo|month)|per\s+month|monthly)?\s*\+?\s*$/i;

/**
 * Parse a listing's price text into monthly rent in cents.
 * Ranges and a trailing "+" yield the lowest figure plus `price_from`.
 * Non-monthly periods and implausible amounts yield null plus a flag.
 */
export function parsePrice(text: string | null | undefined): { cents: number | null; flags: ListingFlag[] } {
  const unknown = { cents: null, flags: ["price_unknown" as const] };
  if (!text || !text.trim()) return unknown;
  if (NOT_MONTHLY.test(text)) return { cents: null, flags: ["not_monthly"] };

  let figures = [...text.matchAll(/\$\s*(\d[\d,]*(?:\.\d+)?)/g)].map((m) => Number(m[1]!.replace(/,/g, "")));
  if (figures.length === 0 && BARE_NUMBER.test(text)) {
    figures = [Number(/\d[\d,]*(?:\.\d+)?/.exec(text)![0].replace(/,/g, ""))];
  }
  figures = figures.filter(Number.isFinite);
  if (figures.length === 0) return unknown;

  const lowest = Math.min(...figures);
  if (lowest < MIN_RENT_DOLLARS || lowest > MAX_RENT_DOLLARS) return unknown;

  const open = figures.length > 1 || /\+\s*(?:\/\s*\w+)?\s*$/.test(text.trim());
  return { cents: Math.round(lowest * 100), flags: open ? ["price_from"] : [] };
}

/** Parse a bed/bath count. "Studio" is 0 bedrooms. Anything unparseable is null. */
export function parseCount(v: number | string | null | undefined, kind: "beds" | "baths"): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (kind === "beds" && /^studio$/i.test(t)) return 0;
  const m = /^(\d+(?:\.\d+)?)\s*\+?\s*[a-z]*\.?$/i.exec(t);
  return m ? Number(m[1]) : null;
}
