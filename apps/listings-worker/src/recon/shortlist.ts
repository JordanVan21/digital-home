/**
 * Import the executive's Apartment List shortlist (Task 1): one locked-down Chrome run
 * over /shortlist and each /shortlist/p<id>, reading `__NEXT_DATA__` with fixed snippets.
 *
 * Page data layout (discovered 2026-12-27 with the al-probe-* snippets, see the report):
 * - /shortlist: `props.pageProps.component.interests` maps p<id> -> { rental_id, state,
 *   archived_at }. The 13 saved buildings are state strong_interest ("Love") + mild_interest
 *   ("Like"); no_interest entries are passes and are not imported.
 * - /shortlist/p<id>: `component.bundle.listing` has display_name, street_address, city,
 *   website_url, all_photos[{id}] (Cloudinary ids) and available_units[] (one per floor-plan
 *   type: name, bed, bath, sqft, sqft_max, price, price_max, units[]).
 * The Chrome tool cuts return values at about 1,000 characters, so every snippet returns
 * at most 950 and units are paged over al-building-units-<page>.js (16 rows each).
 */
import { z } from "zod";
import { rulesPreamble, runChrome, type ChromeRunResult, type SnippetCall } from "./chromeRun";

export type UnitType = {
  label: string;
  beds: number;
  baths: number;
  sqftMin: number | null;
  sqftMax: number | null;
  rentMin: number | null;
  planImages: string[];
  planSource: "site" | "manual" | null;
};

export type SavedBuilding = {
  alId: string;
  name: string;
  address: string;
  website: string | null;
  photos: string[];
  units: UnitType[];
  /** "Love" (strong_interest) or "Like" (mild_interest) on Apartment List. */
  interest?: string;
  lat?: number | null;
  lon?: number | null;
  /** Anything the import could not read cleanly (kept, never dropped silently). */
  problems?: string[];
};

export const SAVED_STATES = new Set(["strong_interest", "mild_interest"]);
export const UNITS_PAGE_SIZE = 16;
export const PHOTOS_PAGE_SIZE = 22;
export const AL_SNIPPETS = [
  "al-shortlist.js",
  "al-building-facts.js",
  ...[0, 1, 2, 3].map((p) => `al-building-photos-${p}.js`),
  ...[0, 1, 2].map((p) => `al-building-units-${p}.js`),
];

const Shortlist = z.object({ kind: z.literal("shortlist"), byState: z.record(z.array(z.string())) });
const Facts = z.object({
  kind: z.literal("facts"),
  id: z.string(),
  name: z.string().nullable(),
  street: z.string().nullable(),
  city: z.string().nullable(),
  state: z.string().nullable(),
  zip: z.string().nullable(),
  website: z.string().nullable(),
  lat: z.number().nullable().optional(),
  lon: z.number().nullable().optional(),
  nUnits: z.number(),
  nPhotos: z.number(),
  sampleImg: z.string().nullable(),
});
const Photos = z.object({ kind: z.literal("photos"), id: z.string(), page: z.number(), total: z.number(), ids: z.array(z.string()) });
const Row = z.tuple([z.string(), z.number().nullable(), z.number().nullable(), z.number().nullable(), z.number().nullable(), z.number().nullable(), z.number().nullable(), z.number()]);
const Units = z.object({ kind: z.literal("units"), id: z.string(), page: z.number(), total: z.number(), rows: z.array(Row), cut: z.boolean().optional() });

/** The ids to import from the shortlist snippet's result, in page order. */
export function savedIds(calls: SnippetCall[]): { ids: string[]; interest: Map<string, string> } {
  const interest = new Map<string, string>();
  for (const c of calls) {
    const p = Shortlist.safeParse(c.value);
    if (!p.success) continue;
    for (const [state, ids] of Object.entries(p.data.byState))
      if (SAVED_STATES.has(state)) for (const id of ids) if (/^p\d+$/.test(id)) interest.set(id, state === "strong_interest" ? "Love" : "Like");
  }
  return { ids: [...interest.keys()], interest };
}

/** Cloudinary URL for a photo id, from a sample <img> URL on the page holding a known id. */
export function photoUrl(id: string, sample: string | null, knownIds: string[]): string {
  if (sample) {
    const known = knownIds.find((k) => sample.includes(k));
    if (known) return sample.replace(known, id);
  }
  return `https://res.cloudinary.com/apartmentlist/image/upload/${id}`;
}

const cleanWebsite = (u: string | null): string | null => {
  if (!u) return null;
  try {
    const url = new URL(u);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
};

/** Buildings from one run's snippet calls. Units, photos and facts are joined by rental id. */
export function assembleBuildings(calls: SnippetCall[]): SavedBuilding[] {
  const { ids, interest } = savedIds(calls);
  const facts = new Map<string, z.infer<typeof Facts>>();
  const photos = new Map<string, Map<number, z.infer<typeof Photos>>>();
  const units = new Map<string, Map<number, z.infer<typeof Units>>>();
  for (const c of calls) {
    const f = Facts.safeParse(c.value);
    if (f.success) facts.set(f.data.id, f.data);
    const p = Photos.safeParse(c.value);
    if (p.success) {
      const pages = photos.get(p.data.id) ?? new Map();
      pages.set(p.data.page, p.data);
      photos.set(p.data.id, pages);
    }
    const u = Units.safeParse(c.value);
    if (u.success) {
      const pages = units.get(u.data.id) ?? new Map();
      pages.set(u.data.page, u.data);
      units.set(u.data.id, pages);
    }
  }
  return ids.map((alId) => {
    const problems: string[] = [];
    const f = facts.get(alId);
    if (!f) problems.push("building page not read");
    const phPages = [...(photos.get(alId) ?? new Map<number, z.infer<typeof Photos>>()).entries()].sort((a, b) => a[0] - b[0]);
    const photoIds = [...new Set(phPages.flatMap(([, p]) => p.ids))];
    const photoTotal = phPages[0]?.[1].total ?? 0;
    if (f && phPages.length === 0) problems.push("photos not read");
    if (photoIds.length < photoTotal) problems.push(`photos: ${photoIds.length} of ${photoTotal} read`);
    const pages = units.get(alId) ?? new Map<number, z.infer<typeof Units>>();
    const total = f?.nUnits ?? [...pages.values()][0]?.total ?? 0;
    const rows = [...pages.entries()].sort((a, b) => a[0] - b[0]).flatMap(([, u]) => u.rows);
    if (rows.length < total) problems.push(`units: ${rows.length} of ${total} read`);
    if ([...pages.values()].some((u) => u.cut)) problems.push("a units page was cut short");
    const types: UnitType[] = rows.map(([label, bed, bath, sqft, sqftMax, price, priceMax]) => {
      const rent = [price, priceMax].filter((v): v is number => v !== null && v > 0);
      return {
        label: label.trim() || "(unnamed)",
        beds: bed ?? -1,
        baths: bath ?? 0,
        sqftMin: sqft && sqft > 0 ? sqft : null,
        sqftMax: sqftMax && sqftMax > 0 ? sqftMax : sqft && sqft > 0 ? sqft : null,
        rentMin: rent.length ? Math.min(...rent) : null,
        planImages: [],
        planSource: null,
      };
    });
    if (types.some((t) => t.beds < 0)) problems.push("a unit type has no bed count");
    const address = f ? [f.street, f.city, [f.state, f.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ") : "";
    return {
      alId,
      name: f?.name ?? alId,
      address,
      website: cleanWebsite(f?.website ?? null),
      photos: photoIds.map((id) => photoUrl(id, f?.sampleImg ?? null, photoIds)),
      units: types,
      interest: interest.get(alId),
      lat: f?.lat ?? null,
      lon: f?.lon ?? null,
      problems,
    };
  });
}

export function shortlistPrompt(): string {
  return `${rulesPreamble(AL_SNIPPETS)}

Task (read-only import of the user's own Apartment List short list):
1. Navigate to https://www.apartmentlist.com/shortlist, wait for it to settle (read_page once), and run al-shortlist.js once.
2. Its result has "byState". For EVERY id listed under "strong_interest" and "mild_interest" (not "no_interest", not keys ending ":archived"), in order:
   navigate to https://www.apartmentlist.com/shortlist/<id> (for example https://www.apartmentlist.com/shortlist/p26221), wait for it to settle (read_page once), then run
   al-building-facts.js, al-building-photos-0.js and al-building-units-0.js once each.
   If the photos result's "total" is over ${PHOTOS_PAGE_SIZE}, also run al-building-photos-1.js; over ${2 * PHOTOS_PAGE_SIZE}, also -2.js; over ${3 * PHOTOS_PAGE_SIZE}, also -3.js.
   If the units result's "total" is over ${UNITS_PAGE_SIZE}, also run al-building-units-1.js; if over ${2 * UNITS_PAGE_SIZE}, also al-building-units-2.js.
3. Do not click anything (not "see more", not floor plans, not photos). Results are recorded automatically; you do not need to copy them.
4. Close your tab. Reply with one line per id: loaded or the problem you saw (CAPTCHA, sign-in wall, error page).`;
}

export async function importShortlist(): Promise<{ buildings: SavedBuilding[]; run: ChromeRunResult }> {
  const run = await runChrome({ prompt: shortlistPrompt(), snippets: AL_SNIPPETS, hosts: ["apartmentlist.com"], timeoutMs: 45 * 60_000, label: "shortlist" });
  return { buildings: assembleBuildings(run.calls), run };
}
