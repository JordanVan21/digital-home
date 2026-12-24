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

const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };
const COUNT = String.raw`(\d+(?:\.5)?|one|two|three|four|five)`;
/** "2 BR", "2BR", "1BD", "2 bdrm", "1-Bedroom", "1Bed", "2/bd", "One Bedroom". */
const BEDS_RE = new RegExp(String.raw`(?<![\w.])${COUNT}\s*[-/]?\s*(?:br|brs|bd|bds|bdr|bdrm|bdrms|bed|beds|bedrooms?)\b`, "gi");
/** "1ba", "1 bath", "1.5 Bath", "1bth", "1/BA", "1 bathroom". */
const BATHS_RE = /(?<![\w.])(\d+(?:\.5)?)\s*[-/]?\s*(?:ba|bth|bath|baths|bathrooms?)\b/gi;
/** "2x1", "1x1": beds x baths. */
const BY_RE = /(?<![\w.$])([1-6])\s*x\s*([1-4](?:\.5)?)(?![\w.])/gi;
/** "1B/1B". */
const B_SLASH_B_RE = /(?<![\w.])([1-6])\s*b\s*\/\s*([1-4](?:\.5)?)\s*b\b/gi;
const STUDIO_RE = /\b(?:studio|estudio)s?\b/i;
/** Several plans in one ad: "1 & 2 BR", "1-2 bedroom", "Studio, 1 and 2 BR", "One Two and Three Bedrooms". */
const SEVERAL_RE =
  /(?:\b\d|\bone|\btwo|\bthree|\bfour|\bstudio)\s*(?:,|&|\band\b|\bor\b|-|–|\bto\b)\s*(?:\d|one|two|three|four)\b(?!\s*[-/]?\s*(?:ba|bth|bath))/i;

const one = (values: number[]): number | null => {
  const distinct = [...new Set(values)];
  return distinct.length === 1 && distinct[0]! <= 10 ? distinct[0]! : null;
};

/**
 * Bedrooms and bathrooms named in an ad's title, for ads whose structured data has none
 * (AGE-23): "2 BR", "1BD/1BA", "2 bed 1 bath", "2x1", "1B/1B", "Studio", "estudio".
 * A title naming several plans, or contradicting itself, tells nothing (null).
 */
export function bedsBathsFromTitle(title: string): { beds: number | null; baths: number | null } {
  const beds: number[] = [];
  const baths: number[] = [];
  const count = (s: string) => NUMBER_WORDS[s.toLowerCase()] ?? Number(s);
  for (const m of title.matchAll(BEDS_RE)) beds.push(count(m[1]!));
  for (const m of title.matchAll(BATHS_RE)) baths.push(Number(m[1]));
  for (const re of [BY_RE, B_SLASH_B_RE])
    for (const m of title.matchAll(re)) {
      beds.push(Number(m[1]));
      baths.push(Number(m[2]));
    }
  const studio = STUDIO_RE.test(title);
  if (SEVERAL_RE.test(title) && (beds.length > 0 || studio)) return { beds: null, baths: one(baths) };
  if (studio && beds.length === 0) return { beds: 0, baths: one(baths) };
  if (studio) return { beds: null, baths: one(baths) };
  return { beds: one(beds), baths: one(baths) };
}
