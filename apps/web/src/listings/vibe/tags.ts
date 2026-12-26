/**
 * Relevant tags for a vibe (AGE-54, spec §4.6 item 5). vibe_rank boosts apartments whose photos
 * carry these tags, so a typed "high rise, large windows" also counts Codex's photo tags.
 */
import { TAG_VOCABULARY } from "@house/listings";

/** vibe_rank takes at most this many relevant tags. */
export const MAX_RELEVANT_TAGS = 12;
/** A collection's tag counts when at least this share of its photos has it. */
export const COLLECTION_TAG_SHARE = 0.3;

/**
 * The words people type for each vocabulary tag (TAG_VOCABULARY in @house/listings; a test keeps
 * the two in step). Matched as whole words, case-insensitive, with hyphens and underscores read as
 * spaces and an optional plural "s". Ambiguous words are left out on purpose: "mountain view" is
 * also a Bay Area city, "light" alone could be a colour, "deck" a card.
 */
export const TAG_SYNONYMS: Record<string, readonly string[]> = {
  high_rise: ["high rise", "highrise", "tower", "skyscraper", "tall building", "upper floor", "top floor", "penthouse"],
  low_rise: ["low rise", "lowrise", "walk up", "walkup", "garden apartment", "small building"],
  townhouse: ["townhouse", "townhome", "town house", "town home", "row house", "rowhouse"],
  floor_to_ceiling_windows: ["floor to ceiling", "floor to ceiling window", "window wall", "glass wall", "wall of window"],
  large_windows: ["large window", "big window", "huge window", "tall window", "oversized window", "lots of window", "many window"],
  city_view: ["city view", "skyline", "downtown view", "city light"],
  hill_view: ["hill view", "view of the hill", "hillside view", "hills"],
  water_view: ["water view", "ocean view", "bay view", "lake view", "sea view", "waterfront"],
  balcony: ["balcony", "balconies", "patio", "terrace", "veranda"],
  courtyard: ["courtyard", "inner yard", "garden courtyard"],
  natural_light: ["natural light", "sunny", "sunlit", "sun filled", "light filled", "bright", "lots of light", "plenty of light", "daylight"],
  dark: ["dark room", "dark apartment", "dim", "not much light", "little light", "dark and cozy"],
  modern: ["modern", "contemporary", "sleek", "minimalist", "minimal"],
  updated: ["updated", "renovated", "remodeled", "remodelled", "newly renovated", "upgraded", "new kitchen"],
  dated: ["dated", "outdated", "old fashioned", "old school", "needs updating", "retro"],
  hardwood: ["hardwood", "wood floor", "wooden floor", "wood flooring", "parquet"],
  wood_look_flooring: ["wood look", "vinyl plank", "laminate", "lvp", "luxury vinyl"],
  carpet: ["carpet", "carpeted", "carpeting"],
  tile: ["tile", "tiled", "tiling"],
  high_ceilings: ["high ceiling", "tall ceiling", "vaulted ceiling", "vaulted", "lofty", "loft"],
  open_plan: ["open plan", "open floor plan", "open concept", "open layout", "open kitchen", "open living"],
  in_unit_laundry: ["in unit laundry", "laundry in unit", "in unit washer", "washer", "dryer", "w d", "washer dryer"],
  stainless_steel_appliances: ["stainless", "stainless steel", "steel appliance"],
  pool: ["pool", "swimming"],
  gym: ["gym", "fitness", "fitness center", "workout room"],
  doorman_lobby: ["doorman", "lobby", "concierge", "front desk"],
  exterior: ["exterior", "facade", "outside of the building", "building outside"],
  kitchen: ["kitchen"],
  bathroom: ["bathroom", "bath tub", "bathtub", "shower"],
  bedroom: ["bedroom"],
  living: ["living room", "lounge", "family room", "living area", "living space"],
  floor_plan: ["floor plan", "floorplan", "layout drawing"],
};

/** How a tag reads on a card ("Matched: floor-to-ceiling windows, city view"). */
const LABELS: Record<string, string> = {
  floor_to_ceiling_windows: "floor-to-ceiling windows",
  in_unit_laundry: "in-unit laundry",
  wood_look_flooring: "wood-look flooring",
  dark: "dark rooms",
  hardwood: "hardwood floors",
  tile: "tile floors",
  living: "living room",
  doorman_lobby: "doorman or lobby",
  exterior: "building exterior",
};

/** A tag in plain words: `floor_to_ceiling_windows` → "floor-to-ceiling windows". */
export const tagLabel = (tag: string): string => LABELS[tag] ?? tag.replace(/_/g, " ");

/** Lowercase words separated by single spaces, padded so every word has a space on each side. */
const words = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Every vocabulary tag's own words and synonyms, longest first, so "open floor plan" claims its
 * words before "floor plan" can.
 */
const PATTERNS: { tag: string; re: RegExp }[] = TAG_VOCABULARY.flatMap((tag) =>
  [tagLabel(tag), ...(TAG_SYNONYMS[tag] ?? [])].map((p) => ({ tag, phrase: words(p).trim() })),
)
  .sort((a, b) => b.phrase.length - a.phrase.length)
  .map(({ tag, phrase }) => ({ tag, re: new RegExp(`(?<= )${escape(phrase)}(?:s|es)?(?= )`, "g") }));

/**
 * The vocabulary tags a vibe asks for: those whose words appear in `text` (in the order they
 * appear), then tags on at least 30% of a collection's photos (`collectionTagFreq`: tag → share of
 * its photos, 0–1; most common first). Each tag once, at most 12.
 */
export function relevantTags(text: string, collectionTagFreq?: Map<string, number>): string[] {
  const t = words(text);
  const taken: [number, number][] = [];
  const found: { tag: string; at: number }[] = [];
  for (const { tag, re } of PATTERNS) {
    re.lastIndex = 0;
    for (let m = re.exec(t); m; m = re.exec(t)) {
      const start = m.index;
      const end = start + m[0].length;
      if (taken.some(([a, b]) => start < b && a < end)) continue;
      taken.push([start, end]);
      found.push({ tag, at: start });
    }
  }
  const out: string[] = [];
  for (const { tag } of found.sort((a, b) => a.at - b.at)) if (!out.includes(tag)) out.push(tag);
  if (collectionTagFreq)
    for (const [tag] of [...collectionTagFreq]
      .filter(([, share]) => share >= COLLECTION_TAG_SHARE)
      .sort((a, b) => b[1] - a[1]))
      if (!out.includes(tag)) out.push(tag);
  return out.slice(0, MAX_RELEVANT_TAGS);
}
