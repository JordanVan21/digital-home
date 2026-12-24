/**
 * Which photos and text of a unit get embedded (vibe search, AGE-50). A unit's photos are
 * the distinct photos across all its postings, newest posting first, at most 8; its text
 * is the newest title, the ad text, then the other titles. Pure: no network, no model.
 */
import { hammingDistance } from "./match";

/** Ad text is stored and embedded as plain text of at most this many characters. */
export const MAX_DESCRIPTION_CHARS = 4000;
/** Photos embedded (and tagged) per unit. */
export const MAX_UNIT_PHOTOS = 8;
/** dHashes this close are the same photo re-uploaded (the matcher's own threshold). */
const SAME_PHOTO_HAMMING = 10;

/** Cut to `max` characters (code points, as Postgres counts them). */
function cap(s: string, max: number): string {
  const chars = [...s];
  return chars.length <= max ? s : chars.slice(0, max).join("");
}

/** Ad text as stored: whitespace collapsed, trimmed, capped. "" when there is none. */
export function cleanDescription(text: string): string {
  return cap(text.replace(/\s+/g, " ").trim(), MAX_DESCRIPTION_CHARS).trim();
}

const newestFirst = <T extends { lastSeenAt: string }>(postings: T[]): T[] =>
  [...postings].sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));

const toHash = (h: bigint | string | null | undefined): bigint | null => {
  if (h === null || h === undefined || h === "") return null;
  try {
    return typeof h === "bigint" ? h : BigInt(h);
  } catch {
    return null;
  }
};

/**
 * The unit's photos to embed: newest posting first, each posting's photos in its own
 * order, deduped by URL and then by dHash (distance <= 10). Only a posting's first photo
 * has a stored hash (`photoHash`), so the hash test catches a re-uploaded lead photo.
 */
export function selectUnitPhotos(
  postings: {
    photos: string[];
    photoHash?: bigint | string | null;
    /** The posting's first photo was left out (e.g. dead): `photoHash` is not this list's first's. */
    leadDropped?: boolean;
    lastSeenAt: string;
  }[],
  max = MAX_UNIT_PHOTOS,
): string[] {
  const out: string[] = [];
  const urls = new Set<string>();
  const hashes: bigint[] = [];
  for (const p of newestFirst(postings)) {
    const hash = p.leadDropped ? null : toHash(p.photoHash);
    p.photos.forEach((url, i) => {
      if (out.length >= max || urls.has(url)) return;
      const h = i === 0 ? hash : null;
      if (h !== null && hashes.some((k) => hammingDistance(k, h) <= SAME_PHOTO_HAMMING)) return;
      urls.add(url);
      if (h !== null) hashes.push(h);
      out.push(url);
    });
    if (out.length >= max) break;
  }
  return out;
}

const titleKey = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The unit's text to embed: the newest posting's title, then the newest ad text (the
 * newest posting's, else the newest one any posting has: a Chrome card often has none),
 * then the other postings' distinct titles, newest first. Capped at 4,000 characters.
 */
export function unitText(
  postings: { title: string; description?: string | null; lastSeenAt: string }[],
): string {
  const sorted = newestFirst(postings);
  const parts: string[] = [];
  const seen = new Set<string>();
  const addTitle = (t: string) => {
    const k = titleKey(t);
    if (k === "" || seen.has(k)) return;
    seen.add(k);
    parts.push(t.replace(/\s+/g, " ").trim());
  };
  // Line 1 is always the newest title, even empty: chunkUnitText takes line 1 as the title.
  if (sorted[0]) {
    const t = sorted[0].title.replace(/\s+/g, " ").trim();
    parts.push(t);
    if (t) seen.add(titleKey(t));
  }
  const description = sorted.map((p) => p.description?.trim() ?? "").find((d) => d !== "");
  if (description) parts.push(description);
  for (const p of sorted.slice(1)) addTitle(p.title);
  return cap(parts.join("\n"), MAX_DESCRIPTION_CHARS);
}

/** Words per text chunk: SigLIP's text encoder reads 64 tokens, about 40 words. */
export const CHUNK_WORDS = 40;
/** Chunks embedded per unit, the title's included. */
export const MAX_TEXT_CHUNKS = 8;

const wordsOf = (s: string) => s.split(/\s+/).filter(Boolean);

/**
 * `unitText` split for the text encoder (AGE-50): the title (its first line) is chunk 1,
 * then the rest (ad text, other titles) in chunks of at most 40 words, whole sentences
 * where they fit, else cut on word boundaries. At most 8 chunks; later text is dropped.
 */
export function chunkUnitText(text: string): string[] {
  const [first = "", ...rest] = text.split("\n");
  const chunks: string[] = [];
  const title = wordsOf(first).slice(0, CHUNK_WORDS);
  if (title.length > 0) chunks.push(title.join(" "));
  const body = rest.join(" ");
  // Sentences end at . ! ? followed by whitespace, so "1.5", "$2.5k" and URLs stay whole.
  const sentences = body.split(/(?<=[.!?])\s+/);
  let cur: string[] = [];
  const flush = () => {
    if (cur.length > 0) chunks.push(cur.join(" "));
    cur = [];
  };
  for (const s of sentences) {
    const w = wordsOf(s);
    if (w.length === 0) continue;
    if (cur.length + w.length <= CHUNK_WORDS) {
      cur.push(...w);
      continue;
    }
    flush();
    // A sentence longer than a chunk is cut on word boundaries.
    for (let i = 0; i < w.length; i += CHUNK_WORDS) {
      const part = w.slice(i, i + CHUNK_WORDS);
      if (part.length === CHUNK_WORDS) chunks.push(part.join(" "));
      else cur = part;
    }
    if (chunks.length >= MAX_TEXT_CHUNKS) break;
  }
  flush();
  return chunks.slice(0, MAX_TEXT_CHUNKS);
}
