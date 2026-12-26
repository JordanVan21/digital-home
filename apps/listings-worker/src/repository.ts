import type {
  ListingKind,
  ListingSource,
  RunCounts,
  NormalizedPosting,
  SearchCriteria,
} from "@house/contracts";
import {
  factRank,
  fingerprint,
  haversineMiles,
  selectUnitPhotos,
  structuredFacts,
  type PostingFacts,
  type UnitCandidate,
} from "@house/listings";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { GeocodeCache, GeocodeHit } from "./geocode";

export type { RunCounts };

export const emptyRunCounts = (): RunCounts => ({
  found: 0,
  new: 0,
  updated: 0,
  merged: 0,
  filtered: {},
  parseFailures: 0,
  skippedDetails: 0,
  gaps: {},
});

/** Per posting source, the time since which a posting of that source counts as recent. */
export type StaleCutoffs = Partial<Record<ListingSource, Date>>;

export type SearchWithId = SearchCriteria & { id: string };
/** An active saved search with who owns it and when it was made, for the scrape policy (AGE-32). */
export type ActiveSearch = SearchWithId & { ownerId?: string; createdAt?: string };

export type PostingWithoutPhotos = {
  id: string;
  unitId: string;
  source: ListingSource;
  sourceListingId: string;
  url: string;
  title: string;
  raw: unknown;
  /** The unit has no primary photo yet (so its photo hash should be computed). */
  unitNeedsPhoto: boolean;
};

export type DetailsCheckOutcome = "no_photos" | "gone";

/** A posting at a gallery page's URL (AGE-58), with the photos it already has. */
export type GalleryPosting = PostingWithoutPhotos & { photos: string[] };

/**
 * When a backfill last checked a posting's page, in dedicated columns (AGE-26 fix round 1:
 * kept in `raw`, they were wiped by every sighting and by each other). Ingest never sets them.
 */
export type PostingChecks = {
  /** `backfill-details` read the page and it had no photos. */
  detailsCheckedAt: Date | null;
  /** `--missing-facts` read the page. */
  factsCheckedAt: Date | null;
  /** `--recheck-counts` re-read the exact beds/baths. */
  countsCheckedAt: Date | null;
  /** The source said the post is gone; it is never fetched again. */
  goneAt: Date | null;
};
export const noChecks = (): PostingChecks => ({
  detailsCheckedAt: null,
  factsCheckedAt: null,
  countsCheckedAt: null,
  goneAt: null,
});

/**
 * Whether a posting's stored beds/baths may be wrong under the pre-AGE-26 parser: unknown
 * beds (a studio's "0BR" was missed) or baths, or 2+ whole baths (JSON-LD rounds 1.5 up to 2).
 */
export function countsMayBeWrong(beds: number | null, baths: number | null): boolean {
  return beds === null || baths === null || (baths >= 2 && Number.isInteger(baths));
}


/** Unit fields a detail page can supply; null/undefined means "nothing to fill". */
export type UnitFill = {
  city?: string | null;
  beds?: number | null;
  baths?: number | null;
  sqft?: number | null;
  street?: string | null;
  unit?: string | null;
  postal?: string | null;
  lat?: number | null;
  lon?: number | null;
  primaryPhoto?: string | null;
  photoHash?: bigint | null;
};

/** The posting's flags, without `price_unknown` when a stored price was kept. */
function keptPriceFlags(p: NormalizedPosting, price: number | null): string[] {
  return price !== null && p.priceCents === null
    ? p.flags.filter((f) => f !== "price_unknown")
    : [...p.flags];
}

/** The check column each mark method sets. */
const CHECK_COLUMN = {
  no_photos: "details_checked_at",
  gone: "gone_at",
  facts: "facts_checked_at",
  counts: "counts_checked_at",
} as const;

/** A unit as the dedupe pass sees it: what matchScore needs, plus what a person needs to judge a pair. */
export type DedupeUnit = UnitCandidate & {
  city: string | null;
  postal: string | null;
  firstSeenAt: Date;
  /** The unit's kind: only apartments are deduplicated (AGE-27). */
  kind: ListingKind;
};

/** What an ad itself says about its apartment (AGE-24), with the hash of its first photo. */
export type StoredFacts = PostingFacts & { photoHash: bigint | null };

/** A posting as stored, with the facts it keeps of its own (null where the ad did not say). */
export type StoredPosting = StoredFacts & {
  /** Where each stored fact came from (beds, baths, sqft, street, unit, pin, photo_hash); a missing key means unknown. */
  factsSource: Record<string, string>;
  id: string;
  unitId: string;
  source: ListingSource;
  sourceListingId: string;
  url: string;
  title: string;
  priceCents: number | null;
  photos: string[];
  flags: string[];
  raw: unknown;
  /** The ad's text (AGE-50); null until a detail page or card supplied it. */
  description: string | null;
  firstSeenAt: Date;
  checks: PostingChecks;
  /** What the posting was classified as (AGE-27). */
  kind: ListingKind;
};

/** A posting as the classify pass sees it (AGE-27). */
export type PostingToClassify = {
  id: string;
  unitId: string;
  title: string;
  housingType: string | null;
  kind: ListingKind;
  /** The posting's own beds and size: a size too small for its bedrooms marks a room (AGE-37). */
  beds: number | null;
  sqft: number | null;
};

/** A unit the split pass re-checks, with its postings oldest first. */
export type UnitToSplit = {
  unit: DedupeUnit & { region: string | null; primaryPhoto: string | null };
  postings: StoredPosting[];
};

/** A unit as the embedding job sees it (vibe search, AGE-50). */
export type EmbedUnit = {
  unitId: string;
  postings: {
    id: string;
    title: string;
    description: string | null;
    photos: string[];
    /** The dHash of the posting's first photo, as decimal text. */
    photoHash: string | null;
    lastSeenAt: string;
  }[];
  /**
   * Photo URLs of this unit's postings already embedded with the given model, by this or
   * another unit: a row is keyed by photo URL, so a photo two units share is stored once.
   */
  embeddedPhotos: string[];
  /** Photo URLs whose row (with the given model) belongs to this unit. */
  ownPhotos: string[];
  /** `source_hash` of the unit's text embedding with the given text model; null when it has none. */
  textHash: string | null;
};

/** One photo vector to store (L2-normalized, EMBED_DIM long). */
export type PhotoEmbeddingRow = {
  photoUrl: string;
  postingId: string;
  unitId: string;
  embedding: Float32Array;
  model: string;
};

/** A unit's text vector, with the hash of the text it was made from. */
export type TextEmbeddingRow = {
  unitId: string;
  embedding: Float32Array;
  model: string;
  sourceHash: string;
};

/**
 * A photo the Codex tag job should tag (AGE-51): its row key, where to download it, and
 * who may read its tags (a collection image's owner; null for a public listing photo).
 */
export type TagPhoto = { photoUrl: string; fetchUrl: string; ownerUserId: string | null };

/**
 * One photo's Codex tags, keyed like the embeddings by photo URL. `ownerUserId` set: only
 * that user can read the row (RLS); null: every signed-in user can.
 */
export type PhotoTagRow = {
  photoUrl: string;
  room: string;
  tags: string[];
  caption: string;
  model: string;
  ownerUserId: string | null;
};

/** Private bucket of uploaded style references (collection items with `image_path`). */
export const STYLE_REFERENCES_BUCKET = "style-references";

/**
 * The tag row key of an uploaded collection image: its Storage path, never the signed URL
 * it is downloaded from (that changes every run).
 */
export const storagePhotoKey = (imagePath: string): string => `storage://${STYLE_REFERENCES_BUCKET}/${imagePath}`;

/**
 * The tag row key of a pasted-link collection image: its item, never the URL itself, so a
 * pasted listing photo URL cannot take (and hide) that photo's public row.
 */
export const collectionItemKey = (itemId: string): string => `collection-item://${itemId}`;

/**
 * Whether an upload's Storage path lies in its collection's own folder,
 * `<owner id>/<collection id>/…` (with no `..` segment). The worker signs paths with the
 * service role, so an item pointing at another user's upload must never be signed.
 */
export function uploadPathOwned(imagePath: string, userId: string, collectionId: string): boolean {
  const prefix = `${userId}/${collectionId}/`;
  return imagePath.startsWith(prefix) && imagePath.length > prefix.length && !imagePath.split("/").includes("..");
}

/** Why an upload item was marked failed by the tag job. */
export const PATH_NOT_OWNED = "path not owned";

/** Where a tag job photo is downloaded from: a Storage path (signed later) or a URL. */
export type TagSource = { imagePath: string } | { url: string };

/** A collection image: its tag row key, where it comes from, and its collection's owner. */
export type TagImage = { key: string; source: TagSource; ownerUserId: string };

/** `orderTagPhotos`' answer: one photo to tag. */
export type TagPick = { photoUrl: string; source: TagSource; ownerUserId: string | null };

/** A search unit as the tag job orders it. */
export type TagUnit = {
  unitId: string;
  /** The search owner's decision on it, if any. */
  review: "like" | "pass" | null;
  postings: { photos: string[]; photoHash: string | null; lastSeenAt: string }[];
};

/**
 * What the tag job works on, in order (AGE-51), at most `limit`, none already tagged:
 *   1. ready collection images (uploads, pasted links), oldest first, owned by their
 *      collection's owner;
 *   2. the photos (`selectUnitPhotos`: at most 8 per unit) of units in a collection, then
 *      of the active searches' units: unreviewed, then liked, then passed. Only embedded
 *      photos: ranking uses those, so tags on any other would never count.
 * `images` and `units` come in their own order (oldest item, newest match first).
 */
export function orderTagPhotos(input: {
  images: TagImage[];
  collectionUnits: TagUnit[];
  searchUnits: TagUnit[];
  embedded: ReadonlySet<string>;
  tagged: ReadonlySet<string>;
  limit: number;
}): TagPick[] {
  const out: TagPick[] = [];
  const seen = new Set<string>();
  const add = (pick: TagPick) => {
    if (out.length >= input.limit || seen.has(pick.photoUrl) || input.tagged.has(pick.photoUrl)) return;
    seen.add(pick.photoUrl);
    out.push(pick);
  };
  for (const i of input.images) add({ photoUrl: i.key, source: i.source, ownerUserId: i.ownerUserId });
  const rank = (u: TagUnit) => (u.review === null ? 0 : u.review === "like" ? 1 : 2);
  const units = [
    ...input.collectionUnits,
    ...input.searchUnits.map((u, i) => ({ u, i })).sort((a, b) => rank(a.u) - rank(b.u) || a.i - b.i).map((x) => x.u),
  ];
  const done = new Set<string>();
  for (const u of units) {
    if (out.length >= input.limit) break;
    if (done.has(u.unitId)) continue;
    done.add(u.unitId);
    for (const url of selectUnitPhotos(u.postings))
      if (input.embedded.has(url)) add({ photoUrl: url, source: { url }, ownerUserId: null });
  }
  return out;
}

/** pgvector's text form, as PostgREST takes it: "[0.1,0.2,...]". */
export const toVectorText = (v: Float32Array): string => `[${Array.from(v).join(",")}]`;

/** Rows `mergeUnits` moved from the dropped unit onto the kept one. */
export type MergeCounts = { postings: number; matches: number; reviews: number };

export interface ListingRepository {
  /** Every account's active searches, oldest first (created_at, then id). */
  activeSearches(): Promise<ActiveSearch[]>;
  postingBySourceId(
    source: ListingSource,
    id: string,
  ): Promise<{
    id: string;
    unitId: string;
    priceCents: number | null;
    /** What the posting was classified as, and the housing type its detail page named (AGE-27). */
    kind: ListingKind;
    housingType: string | null;
  } | null>;
  /** Test-fixture units are only visible to fixture postings (`source === "fixture"`). */
  unitByFingerprint(
    fp: string,
    source: ListingSource,
  ): Promise<UnitCandidate | null>;
  /**
   * Existing units within 100 m with compatible beds/baths (equal, or unknown on either
   * side) and a compatible price (within 10%, or unknown on either side).
   */
  unitCandidates(p: NormalizedPosting): Promise<UnitCandidate[]>;
  createUnit(
    p: NormalizedPosting,
    fp: string | null,
    photoHash: bigint | null,
  ): Promise<string>;
  /**
   * Insert or refresh a posting. An empty `photos` never replaces stored photos, and a
   * null price never replaces a stored one (nor flags it unknown). The ad's own facts
   * (beds, baths, size, street, unit, pin, and the first photo's hash when given) are
   * stored as well, and a null never replaces a known value (AGE-24). Only structured
   * facts are kept: beds/baths read from the title (`p.titleDerived`) are not. The ad's
   * text is stored when the sighting has one; a sighting without keeps the stored text.
   */
  upsertPosting(
    unitId: string,
    p: NormalizedPosting,
    photoHash?: bigint | null,
  ): Promise<{ postingId: string; priceChanged: boolean }>;
  /**
   * Real (non-fixture) postings with no photos whose detail page has not yet been
   * checked by a backfill (`details_checked_at`), oldest first. Gone posts never.
   */
  postingsWithoutPhotos(opts: {
    limit: number;
    /**
     * Instead: real postings (with or without photos) with no sourced beds and not yet
     * read for facts (`facts_checked_at`), ignoring the details-checked marker.
     */
    missingFacts?: boolean;
    /**
     * Instead (AGE-26): real postings whose beds/baths may be wrong (`countsMayBeWrong`),
     * not yet re-read (`counts_checked_at`), photos or not.
     */
    recheckCounts?: boolean;
    source?: ListingSource;
    /** Only postings on units first seen at or after this time. */
    unitsSince?: Date;
    /**
     * Instead (AGE-50): real postings whose ad text was never read (`description` null),
     * photos or not.
     */
    descriptions?: boolean;
  }): Promise<PostingWithoutPhotos[]>;
  /** Store the ad text a detail page showed; "" records a page without any (AGE-50). */
  setPostingDescription(postingId: string, description: string): Promise<void>;
  /** Store the photos a detail page showed (a non-empty list). */
  setPostingPhotos(postingId: string, photos: string[]): Promise<void>;
  /**
   * Detail pages for the gallery phase (AGE-58): URLs of real `source` postings with no
   * photos, not gone, not marked checked (`details_checked_at`), not `not_housing`, on
   * active units; newest posting first, each URL once, only those `allow` accepts, at
   * most `limit`.
   */
  galleryTargets(opts: {
    source: ListingSource;
    limit: number;
    allow?: (url: string) => boolean;
  }): Promise<string[]>;
  /** The real postings of `source` whose URL is exactly `url`, with their photos. */
  postingsAtUrl(source: ListingSource, url: string): Promise<GalleryPosting[]>;
  /**
   * Record that the posting's detail page was checked and had no photos
   * (`details_checked_at`), or that the post is gone (`gone_at`: never fetched again).
   * One column per call: markers never overwrite each other, and ingest never clears them.
   */
  markDetailsChecked(
    posting: PostingWithoutPhotos,
    outcome: DetailsCheckOutcome,
  ): Promise<void>;
  /** Record that `--missing-facts` read its page (`facts_checked_at`), so a rerun skips it. */
  markFactsChecked(posting: PostingWithoutPhotos): Promise<void>;
  /** Record that `--recheck-counts` re-read its page (`counts_checked_at`), so a rerun skips it. */
  markCountsChecked(posting: PostingWithoutPhotos): Promise<void>;
  /**
   * Overwrite a posting's beds and/or baths with what its own page says exactly (AGE-26),
   * labelling each given one `source` even when its value was already right; a null
   * leaves that one (and its label) as it is. Returns the columns whose value changed.
   */
  correctPostingCounts(
    postingId: string,
    counts: { beds: number | null; baths: number | null },
    source: string,
  ): Promise<string[]>;
  /** Fill (never overwrite) a unit's missing fields from a detail page; returns the columns filled. */
  fillUnit(unitId: string, fields: UnitFill): Promise<string[]>;
  /** Mark seen now, reactivate, refresh price, and fill (never overwrite) missing fields. */
  touchUnit(unitId: string, p: NormalizedPosting): Promise<void>;
  recordMatch(
    searchId: string,
    unitId: string,
    distanceMiles: number | null,
  ): Promise<void>;
  /** A new run row per attempt: a failed retry never overwrites an earlier ok run. */
  startRun(searchId: string, source: ListingSource): Promise<string>;
  finishRun(
    runId: string,
    status: "ok" | "skipped" | "failed",
    counts: RunCounts,
    error?: string,
  ): Promise<void>;
  /** Counts of the most recently started run that finished ok for this search and source, if any. */
  lastOkRun(searchId: string, source: ListingSource): Promise<RunCounts | null>;
  /**
   * Close `running` attempts of `source` that began before `olderThan` as failed
   * ("interrupted (no finish recorded)"), so a killed run never stays running. Returns the count.
   */
  failStaleRuns(source: ListingSource, olderThan: Date): Promise<number>;
  /** Whether an attempt with today's local run date (America/Los_Angeles) finished ok. */
  ranOkToday(searchId: string, source: ListingSource): Promise<boolean>;
  /**
   * Units of `source` that no source has shown recently become possibly_gone. A posting is
   * recent if seen since `bySource[its source]`, else since `notSeenSince` (a source
   * scraped twice a week stays current for longer; AGE-42).
   */
  markStale(
    source: ListingSource,
    notSeenSince: Date,
    bySource?: StaleCutoffs,
  ): Promise<number>;
  /** Every non-fixture unit, newest (first seen) first. */
  realUnitsNewestFirst(): Promise<DedupeUnit[]>;
  unitById(id: string): Promise<DedupeUnit | null>;
  /**
   * Merge `dropId` into `keepId` in one transaction: move its postings (with their price
   * history), search matches (nearer distance wins) and reviews (a user's more recent
   * decision wins), fill the kept unit's missing fields, then delete the dropped unit.
   * Rejects, changing nothing, for the same unit twice, a missing unit, or a test
   * fixture paired with a real unit.
   */
  mergeUnits(keepId: string, dropId: string): Promise<MergeCounts>;
  /**
   * Units holding 2+ postings (or `minPostings`), with those postings: the ones a wrong
   * merge may have filled with unrelated ads (AGE-23, AGE-24). Real units only, or with
   * `fixtures` only test fixtures (for contract tests).
   */
  unitsToSplit(opts?: { fixtures?: boolean; minPostings?: number }): Promise<UnitToSplit[]>;
  /** Every posting of a unit, oldest first. */
  postingsOfUnit(unitId: string): Promise<StoredPosting[]>;
  /**
   * Real postings still missing one of their own facts (beds, baths, size, street, pin),
   * in id order; `limit` caps how many.
   */
  postingsMissingFacts(opts?: { limit?: number }): Promise<StoredPosting[]>;
  /**
   * Store structured facts a backfill found, atomically: a fact is set when the posting
   * has none or only one of unknown source, and recorded as coming from `source`. A
   * known, sourced value stays. Returns the columns written ('lat' and 'lon' together).
   */
  fillPostingFacts(postingId: string, facts: Partial<StoredFacts>, source: string): Promise<string[]>;
  /**
   * Every real posting with what classification reads (AGE-27), in id order. A unit's kind
   * follows its postings' (a trigger in Postgres), so classifying postings classifies units.
   */
  postingsToClassify(): Promise<PostingToClassify[]>;
  /** Set a posting's kind (its unit's kind follows); returns whether it changed. */
  setPostingKind(postingId: string, kind: ListingKind): Promise<boolean>;
  /** A unit's kind: not_housing if all its postings are, room if all are rooms or not housing, else apartment. */
  unitKind(unitId: string): Promise<ListingKind | null>;
  /** Non-fixture units that hold postings but have no search match (e.g. an interrupted split). Not-housing units are left out: they are never matched. */
  unitsWithoutMatches(): Promise<DedupeUnit[]>;
  /**
   * Units whose fingerprint could not follow a change of their beds/baths/street/unit
   * (AGE-26) because another unit holds the new one: they kept the old fingerprint and
   * are dedupe candidates. Collected since this repository was created.
   */
  fingerprintConflicts(): string[];
  /**
   * Overwrite the unit's beds and/or baths (and size, when given); a null leaves that one
   * as it is. Like every write that changes a unit's beds, baths, street or unit, it
   * recomputes the fingerprint.
   */
  setUnitCounts(
    unitId: string,
    counts: { beds: number | null; baths: number | null; sqft?: number | null },
  ): Promise<void>;
  /** Move those of `postingIds` still on `fromUnitId` to `toUnitId`; returns how many moved. */
  movePostings(
    fromUnitId: string,
    toUnitId: string,
    postingIds: string[],
  ): Promise<number>;
  /** Overwrite the unit's lead photo (with its hash) and price, e.g. after a split. */
  setUnitLead(
    unitId: string,
    lead: { primaryPhoto: string | null; photoHash: bigint | null; priceCents: number | null },
  ): Promise<void>;
  /**
   * Every unit that can be ranked (not `not_housing`), real ones only or with `fixtures`
   * only test fixtures, with its postings and what is already embedded with `model`. The
   * embedding job decides what is missing (AGE-50).
   */
  unitsNeedingEmbeddings(opts: {
    model: string;
    /** The `model` text rows must carry to count (default `model`). */
    textModel?: string;
    fixtures?: boolean;
  }): Promise<EmbedUnit[]>;
  /** Insert or replace photo vectors, keyed by photo URL. */
  upsertPhotoEmbeddings(rows: PhotoEmbeddingRow[]): Promise<void>;
  /** Insert or replace the unit's text vector. */
  upsertTextEmbedding(row: TextEmbeddingRow): Promise<void>;
  /** Delete the unit's photo vectors whose URL is not in `keep` (photos no longer among its 8); returns how many. */
  prunePhotoEmbeddings(unitId: string, keep: string[]): Promise<number>;
  /**
   * Photos the Codex tag job should tag next, at most `limit`, in `orderTagPhotos` order
   * for these searches (their owners' reviews decide unreviewed first). An uploaded
   * collection image comes with a short-lived signed URL to download it from (AGE-51).
   */
  untaggedPhotos(opts: { limit: number; searches: { id: string; ownerId?: string }[] }): Promise<TagPhoto[]>;
  /** Insert or replace photo tags, keyed by photo URL. */
  upsertPhotoTags(rows: PhotoTagRow[]): Promise<void>;
  geocodeCache: GeocodeCache;
}

/** Error recorded on an attempt that never recorded a finish. */
export const INTERRUPTED_RUN_ERROR = "interrupted (no finish recorded)";

/** Today's date in the user's timezone: one scrape run per search/source per local day. */
export function localRunDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * Photo hashes are unsigned 64-bit in code but a signed bigint column in Postgres.
 * PostgREST speaks JSON numbers, which lose precision past 2^53, so hashes cross
 * the wire as decimal strings.
 */
const hashToWire = (h: bigint | null): string | null =>
  h === null ? null : BigInt.asIntN(64, h).toString();
const hashFromWire = (s: string | null): bigint | null =>
  s === null || s === undefined ? null : BigInt.asUintN(64, BigInt(s));

const CANDIDATE_COLS =
  "id, lat, lon, beds, baths, price_cents, sqft, photo_hash::text, street, unit";

type CandidateRow = {
  id: string;
  lat: number | null;
  lon: number | null;
  beds: number | string | null;
  baths: number | string | null;
  price_cents: number | null;
  sqft: number | null;
  photo_hash: string | null;
  street: string | null;
  unit: string | null;
};
const num = (v: number | string | null): number | null =>
  v === null ? null : Number(v);
const toCandidate = (r: CandidateRow): UnitCandidate => ({
  id: r.id,
  lat: r.lat,
  lon: r.lon,
  beds: num(r.beds),
  baths: num(r.baths),
  priceCents: r.price_cents,
  sqft: r.sqft,
  photoHash: hashFromWire(r.photo_hash),
  street: r.street,
  unit: r.unit,
});

const DEDUPE_COLS = `${CANDIDATE_COLS}, city, postal, first_seen_at, kind`;
type DedupeRow = CandidateRow & {
  city: string | null;
  postal: string | null;
  first_seen_at: string;
  kind: ListingKind;
};
const toDedupeUnit = (r: DedupeRow): DedupeUnit => ({
  ...toCandidate(r),
  city: r.city,
  postal: r.postal,
  firstSeenAt: new Date(r.first_seen_at),
  kind: r.kind,
});

const POSTING_FACT_COLS = "beds, baths, sqft, street, unit, lat, lon, photo_hash::text, facts_source";
type PostingFactRow = {
  beds: number | string | null;
  baths: number | string | null;
  sqft: number | null;
  street: string | null;
  unit: string | null;
  lat: number | null;
  lon: number | null;
  photo_hash: string | null;
  facts_source: Record<string, string> | null;
};
const toFacts = (r: PostingFactRow): StoredFacts => ({
  beds: num(r.beds),
  baths: num(r.baths),
  sqft: r.sqft,
  street: r.street,
  unit: r.unit,
  lat: r.lat,
  lon: r.lon,
  photoHash: hashFromWire(r.photo_hash),
});

const STORED_POSTING_COLS = `id, unit_id, source, source_listing_id, url, title, price_cents, photos, flags, raw, description, first_seen_at, details_checked_at, facts_checked_at, counts_checked_at, gone_at, kind, ${POSTING_FACT_COLS}`;
type StoredPostingRow = PostingFactRow & {
  id: string;
  unit_id: string;
  source: ListingSource;
  source_listing_id: string;
  url: string | null;
  title: string | null;
  price_cents: number | null;
  photos: string[] | null;
  flags: string[] | null;
  raw: unknown;
  description: string | null;
  first_seen_at: string;
  details_checked_at: string | null;
  facts_checked_at: string | null;
  counts_checked_at: string | null;
  gone_at: string | null;
  kind: ListingKind | null;
};
const at = (v: string | null) => (v === null ? null : new Date(v));
const toStoredPosting = (r: StoredPostingRow): StoredPosting => ({
  id: r.id,
  unitId: r.unit_id,
  source: r.source,
  sourceListingId: r.source_listing_id,
  url: r.url ?? "",
  title: r.title ?? "",
  priceCents: r.price_cents,
  photos: r.photos ?? [],
  flags: r.flags ?? [],
  raw: r.raw,
  description: r.description,
  firstSeenAt: new Date(r.first_seen_at),
  factsSource: r.facts_source ?? {},
  kind: r.kind ?? "apartment",
  checks: {
    detailsCheckedAt: at(r.details_checked_at),
    factsCheckedAt: at(r.facts_checked_at),
    countsCheckedAt: at(r.counts_checked_at),
    goneAt: at(r.gone_at),
  },
  ...toFacts(r),
});

/** The fact columns a sighting sets: only known, structured facts, so a null never erases a stored value. */
function factColumns(p: NormalizedPosting, photoHash: bigint | null | undefined) {
  const f = structuredFacts(p);
  const cols: Record<string, unknown> = {
    beds: f.beds,
    baths: f.baths,
    sqft: f.sqft,
    street: f.street,
    unit: f.unit,
    lat: f.lat,
    lon: f.lon,
    photo_hash: photoHash == null ? null : hashToWire(photoHash),
  };
  const known = Object.fromEntries(Object.entries(cols).filter(([, v]) => v !== null));
  // Source keys: a pin's lat and lon are one fact.
  const keys = Object.keys(known).map((k) => (k === "lat" || k === "lon" ? "pin" : k));
  return { columns: known, sourceKeys: [...new Set(keys)] };
}
function ok<T>(res: {
  data: T;
  error: { message: string; code?: string } | null;
}): T {
  if (res.error) throw new Error(`supabase: ${res.error.message}`);
  return res.data;
}

/** A unique violation on a primary key: only a retried insert of our own client-made id can cause it. */
function isPkeyConflict(
  err: { message: string; code?: string; details?: string } | null,
): boolean {
  return (
    err?.code === "23505" &&
    /_pkey\b/.test(`${err.message} ${err.details ?? ""}`)
  );
}

/** PostgREST could not find the RPC (a migration that is not pushed yet). */
function isMissingFunction(err: { message: string; code?: string } | null): boolean {
  return err?.code === "PGRST202";
}

/** Like `ok`, for queries that must return a row (insert/upsert ... single). */
function must<T>(res: {
  data: T;
  error: { message: string } | null;
}): NonNullable<T> {
  const data = ok(res);
  if (data === null) throw new Error("supabase: expected a row, got none");
  return data as NonNullable<T>;
}

export type RetryOptions = {
  /** Waits between attempts; tests inject an instant one. */
  sleep?: (ms: number) => Promise<void>;
  /** One line per retry; defaults to stderr. */
  log?: (line: string) => void;
  /** Delay before each retry; its length is the number of retries. */
  backoffMs?: number[];
};

type SupabaseResult = {
  error: { message: string; code?: string } | null;
  status?: number;
};

const DEFAULT_BACKOFF_MS = [1_000, 4_000, 15_000];
const NETWORK_RE =
  /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_|socket hang up|network/i;

/** Whether a Supabase failure is worth retrying: network trouble, 5xx, 429, PostgREST connection errors. */
export function isTransient(
  err: { message?: string; code?: string } | null | undefined,
  status?: number,
): boolean {
  if (!err) return false;
  const code = err.code ?? "";
  // Constraint violations, permission/RLS errors and other 4xx are deterministic.
  if (/^(23|42)/.test(code)) return false;
  if (status !== undefined && status >= 400 && status < 500 && status !== 429)
    return false;
  if (status === 429 || (status !== undefined && status >= 500)) return true;
  if (/^PGRST00[0-3]$/.test(code)) return true;
  if (code.startsWith("PGRST")) return false;
  return NETWORK_RE.test(`${code} ${err.message ?? ""}`);
}

/**
 * Run one Supabase call, retrying transient failures (supabase-js usually returns
 * them as `{ error }`, but a thrown fetch error counts too). After the last retry the
 * final result is returned (or the error rethrown) so callers fail exactly as before.
 */
export async function withRetry<R extends SupabaseResult>(
  label: string,
  op: () => PromiseLike<R>,
  opts: RetryOptions = {},
): Promise<R> {
  const backoff = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = opts.log ?? ((line: string) => console.error(line));
  for (let attempt = 0; ; attempt++) {
    let res: R | undefined;
    let thrown: unknown;
    try {
      res = await op();
    } catch (e) {
      thrown = e;
    }
    const err =
      res !== undefined
        ? res.error
        : {
            message: thrown instanceof Error ? thrown.message : String(thrown),
            code: (thrown as { code?: string } | null)?.code,
          };
    const retryable =
      res !== undefined ? isTransient(res.error, res.status) : isTransient(err);
    if (!retryable || attempt >= backoff.length) {
      if (res !== undefined) return res;
      throw thrown instanceof Error
        ? thrown
        : new Error(`supabase: ${String(thrown)}`);
    }
    log(
      `supabase: ${label} failed (${err?.message}); retry ${attempt + 1}/${backoff.length} in ${backoff[attempt]! / 1000}s`,
    );
    await sleep(backoff[attempt]!);
  }
}

export function createSupabaseRepository(
  db: SupabaseClient,
  opts: RetryOptions = {},
): ListingRepository {
  const retry = <R extends SupabaseResult>(
    label: string,
    op: () => PromiseLike<R>,
  ) => withRetry(label, op, opts);

  const geocodeCache: GeocodeCache = {
    async get(q) {
      const row = ok(
        await retry("geocodeCache.get", () =>
          db
            .from("geocode_cache")
            .select("lat, lon, city, provider")
            .eq("query", q)
            .maybeSingle(),
        ),
      );
      if (!row) return undefined;
      if (row.lat === null || row.lon === null) return null;
      return {
        lat: row.lat,
        lon: row.lon,
        city: row.city,
        provider: row.provider,
      } as GeocodeHit;
    },
    async set(q, hit) {
      ok(
        await retry("geocodeCache.set", () =>
          db.from("geocode_cache").upsert(
            {
              query: q,
              lat: hit?.lat ?? null,
              lon: hit?.lon ?? null,
              city: hit?.city ?? null,
              provider: hit?.provider ?? null,
            },
            { onConflict: "query" },
          ),
        ),
      );
    },
  };

  const conflicts: string[] = [];
  /**
   * Recompute a unit's address fingerprint after its beds/baths/street/unit changed
   * (AGE-26): the stored one came from its first ad (e.g. `|ba2` before a half bath was
   * corrected) and would merge the wrong ads. A computed null keeps the old one; one
   * another unit holds (unique index) keeps the old one and records a dedupe candidate.
   * Only an apartment unit holds one (AGE-27, review minor 1): a room or not-housing unit
   * whose counts get filled must not take the address key an apartment ad would merge on.
   */
  async function refreshFingerprint(unitId: string): Promise<void> {
    const u = ok(
      await retry("refreshFingerprint", () =>
        db
          .from("listing_units")
          .select("fingerprint, street, unit, city, postal, beds, baths, kind")
          .eq("id", unitId)
          .single(),
      ),
    ) as {
      kind: ListingKind;
      fingerprint: string | null;
      street: string | null;
      unit: string | null;
      city: string | null;
      postal: string | null;
      beds: number | string | null;
      baths: number | string | null;
    };
    if (u.kind !== "apartment") return;
    const fp = fingerprint({ ...u, beds: num(u.beds), baths: num(u.baths) });
    if (fp === null || fp === u.fingerprint) return;
    const res = await retry("refreshFingerprint", () =>
      db.from("listing_units").update({ fingerprint: fp }).eq("id", unitId),
    );
    if (res.error?.code === "23505") {
      if (!conflicts.includes(unitId)) conflicts.push(unitId);
      return;
    }
    ok(res);
  }
  /** Whether a patch of unit columns touches what the fingerprint is made of. */
  const touchesFingerprint = (cols: string[]) =>
    cols.some((c) => c === "beds" || c === "baths" || c === "street" || c === "unit");

  /**
   * `postingsWithoutPhotos({ recheckCounts })`: postings whose counts may be wrong, read in
   * pages and narrowed here (whole baths and the gone marker are awkward in PostgREST).
   */
  async function recheckCandidates(o: {
    limit: number;
    source?: ListingSource;
    unitsSince?: Date;
  }): Promise<PostingWithoutPhotos[]> {
    const PAGE = 1000;
    type Row = {
      id: string;
      unit_id: string;
      source: ListingSource;
      source_listing_id: string;
      url: string | null;
      title: string | null;
      raw: unknown;
      beds: number | string | null;
      baths: number | string | null;
      listing_units: { primary_photo: string | null } | { primary_photo: string | null }[];
    };
    const out: PostingWithoutPhotos[] = [];
    for (let from = 0; out.length < o.limit; from += PAGE) {
      const batch = ok(
        await retry("postingsWithoutPhotos", () => {
          let q = db
            .from("listing_postings")
            .select(
              "id, unit_id, source, source_listing_id, url, title, raw, beds, baths, listing_units!inner(primary_photo, is_fixture, first_seen_at)",
            )
            .neq("source", "fixture")
            .eq("listing_units.is_fixture", false)
            .or("beds.is.null,baths.is.null,baths.gte.2")
            .is("counts_checked_at", null)
            .is("gone_at", null);
          if (o.source) q = q.eq("source", o.source);
          if (o.unitsSince) q = q.gte("listing_units.first_seen_at", o.unitsSince.toISOString());
          return q
            .order("first_seen_at", { ascending: true })
            .order("id", { ascending: true })
            .range(from, from + PAGE - 1);
        }),
      ) as unknown as Row[];
      for (const r of batch) {
        if (out.length >= o.limit) break;
        if (!r.url || !countsMayBeWrong(num(r.beds), num(r.baths))) continue;
        const u = Array.isArray(r.listing_units) ? r.listing_units[0] : r.listing_units;
        out.push({
          id: r.id,
          unitId: r.unit_id,
          source: r.source,
          sourceListingId: r.source_listing_id,
          url: r.url,
          title: r.title ?? "",
          raw: r.raw,
          unitNeedsPhoto: (u?.primary_photo ?? null) === null,
        });
      }
      if (batch.length < PAGE) break;
    }
    return out;
  }

  /** Every row of a query, read in PostgREST's 1,000-row pages (the query must be ordered). */
  async function allPages<T>(
    label: string,
    page: (from: number, to: number) => PromiseLike<SupabaseResult & { data: unknown }>,
  ): Promise<T[]> {
    const PAGE = 1000;
    const out: T[] = [];
    for (;;) {
      const from = out.length;
      const batch = ok(await retry(label, () => page(from, from + PAGE - 1))) as unknown as T[];
      out.push(...batch);
      if (batch.length < PAGE) return out;
    }
  }

  return {
    geocodeCache,

    fingerprintConflicts: () => [...conflicts],

    async unitsNeedingEmbeddings({ model, textModel = model, fixtures = false }) {
      type UnitRow = { id: string };
      type PostingRow = {
        id: string;
        unit_id: string;
        title: string | null;
        description: string | null;
        photos: string[] | null;
        photo_hash: string | null;
        last_seen_at: string;
      };
      const units = await allPages<UnitRow>("unitsNeedingEmbeddings", (from, to) =>
        db
          .from("listing_units")
          .select("id")
          .eq("is_fixture", fixtures)
          .neq("kind", "not_housing")
          .order("id", { ascending: true })
          .range(from, to),
      );
      const postings = await allPages<PostingRow>("unitsNeedingEmbeddings", (from, to) =>
        db
          .from("listing_postings")
          .select(
            "id, unit_id, title, description, photos, photo_hash::text, last_seen_at, listing_units!inner(is_fixture, kind)",
          )
          .eq("listing_units.is_fixture", fixtures)
          .neq("listing_units.kind", "not_housing")
          .order("id", { ascending: true })
          .range(from, to),
      );
      const photos = await allPages<{ photo_url: string; unit_id: string; model: string }>(
        "unitsNeedingEmbeddings",
        (from, to) =>
          db
            .from("listing_photo_embeddings")
            .select("photo_url, unit_id, model")
            .order("photo_url", { ascending: true })
            .range(from, to),
      );
      const texts = await allPages<{ unit_id: string; model: string; source_hash: string }>(
        "unitsNeedingEmbeddings",
        (from, to) =>
          db
            .from("listing_text_embeddings")
            .select("unit_id, model, source_hash")
            .order("unit_id", { ascending: true })
            .range(from, to),
      );
      const out = new Map<string, EmbedUnit>(
        units.map((u) => [u.id, { unitId: u.id, postings: [], embeddedPhotos: [], ownPhotos: [], textHash: null }]),
      );
      const byUrl = new Map(photos.filter((r) => r.model === model).map((r) => [r.photo_url, r.unit_id]));
      for (const p of postings)
        out.get(p.unit_id)?.postings.push({
          id: p.id,
          title: p.title ?? "",
          description: p.description,
          photos: p.photos ?? [],
          photoHash: p.photo_hash,
          lastSeenAt: p.last_seen_at,
        });
      for (const u of out.values())
        u.embeddedPhotos = [...new Set(u.postings.flatMap((p) => p.photos))].filter((url) => byUrl.has(url));
      for (const [url, unitId] of byUrl) out.get(unitId)?.ownPhotos.push(url);
      for (const r of texts) {
        const u = out.get(r.unit_id);
        if (u && r.model === textModel) u.textHash = r.source_hash;
      }
      return [...out.values()];
    },

    async upsertPhotoEmbeddings(rows) {
      if (rows.length === 0) return;
      const createdAt = new Date().toISOString();
      ok(
        await retry("upsertPhotoEmbeddings", () =>
          db.from("listing_photo_embeddings").upsert(
            rows.map((r) => ({
              photo_url: r.photoUrl,
              posting_id: r.postingId,
              unit_id: r.unitId,
              embedding: toVectorText(r.embedding),
              model: r.model,
              created_at: createdAt,
            })),
            { onConflict: "photo_url" },
          ),
        ),
      );
    },

    async upsertTextEmbedding(row) {
      ok(
        await retry("upsertTextEmbedding", () =>
          db.from("listing_text_embeddings").upsert(
            {
              unit_id: row.unitId,
              embedding: toVectorText(row.embedding),
              model: row.model,
              source_hash: row.sourceHash,
              created_at: new Date().toISOString(),
            },
            { onConflict: "unit_id" },
          ),
        ),
      );
    },

    async prunePhotoEmbeddings(unitId, keep) {
      const have = ok(
        await retry("prunePhotoEmbeddings", () =>
          db.from("listing_photo_embeddings").select("photo_url").eq("unit_id", unitId),
        ),
      ) as { photo_url: string }[];
      const kept = new Set(keep);
      const drop = have.map((r) => r.photo_url).filter((u) => !kept.has(u));
      if (drop.length === 0) return 0;
      ok(
        await retry("prunePhotoEmbeddings", () =>
          db.from("listing_photo_embeddings").delete().eq("unit_id", unitId).in("photo_url", drop),
        ),
      );
      return drop.length;
    },

    async untaggedPhotos({ limit, searches }) {
      if (limit <= 0) return [];
      type PostingRow = { unit_id: string; photos: string[] | null; photo_hash: string | null; last_seen_at: string };
      type ItemRow = {
        id: string;
        collection_id: string;
        unit_id: string | null;
        image_path: string | null;
        image_url: string | null;
        listing_collections: { user_id: string } | { user_id: string }[] | null;
      };
      const items = await allPages<ItemRow>(
        "untaggedPhotos",
        (from, to) =>
          db
            .from("listing_collection_items")
            .select("id, collection_id, unit_id, image_path, image_url, listing_collections!inner(user_id)")
            .eq("status", "ready")
            .order("added_at", { ascending: true })
            .order("id", { ascending: true })
            .range(from, to),
      );
      const searchIds = searches.map((x) => x.id);
      const owners = [...new Set(searches.map((x) => x.ownerId).filter((o): o is string => !!o))];
      const matches =
        searchIds.length === 0
          ? []
          : await allPages<{ unit_id: string }>("untaggedPhotos", (from, to) =>
              db
                .from("search_matches")
                .select("unit_id")
                .in("search_id", searchIds)
                .order("last_matched_at", { ascending: false })
                .order("unit_id", { ascending: true })
                .range(from, to),
            );
      const reviews =
        owners.length === 0
          ? []
          : await allPages<{ unit_id: string; decision: "like" | "pass"; decided_at: string }>("untaggedPhotos", (from, to) =>
              db
                .from("listing_reviews")
                .select("unit_id, decision, decided_at")
                .in("user_id", owners)
                .order("decided_at", { ascending: true })
                .order("unit_id", { ascending: true })
                .range(from, to),
            );
      const urlsOf = (table: string) =>
        allPages<{ photo_url: string }>("untaggedPhotos", (from, to) =>
          db.from(table).select("photo_url").order("photo_url", { ascending: true }).range(from, to),
        ).then((rows) => new Set(rows.map((r) => r.photo_url)));
      const [embedded, tagged] = await Promise.all([urlsOf("listing_photo_embeddings"), urlsOf("listing_photo_tags")]);
      // A unit's photos need its postings; read them all (as the embed job does) and keep ours.
      const wanted = new Set([...items.flatMap((i) => (i.unit_id ? [i.unit_id] : [])), ...matches.map((m) => m.unit_id)]);
      const byUnit = new Map<string, TagUnit["postings"]>();
      if (wanted.size > 0)
        for (const p of await allPages<PostingRow>("untaggedPhotos", (from, to) =>
          db
            .from("listing_postings")
            .select("unit_id, photos, photo_hash::text, last_seen_at")
            .order("id", { ascending: true })
            .range(from, to),
        ))
          if (wanted.has(p.unit_id))
            byUnit.set(p.unit_id, [
              ...(byUnit.get(p.unit_id) ?? []),
              { photos: p.photos ?? [], photoHash: p.photo_hash, lastSeenAt: p.last_seen_at },
            ]);
      // The latest decision wins when several owners reviewed a unit.
      const review = new Map(reviews.map((r) => [r.unit_id, r.decision]));
      const unit = (unitId: string): TagUnit => ({ unitId, review: review.get(unitId) ?? null, postings: byUnit.get(unitId) ?? [] });
      // Upload items whose path is not in their collection's own folder: never signed.
      const notOwned: string[] = [];
      const picked = orderTagPhotos({
        images: items.flatMap<TagImage>((i) => {
          const c = Array.isArray(i.listing_collections) ? i.listing_collections[0] : i.listing_collections;
          if (!c) return [];
          if (i.image_path && !uploadPathOwned(i.image_path, c.user_id, i.collection_id)) {
            notOwned.push(i.id);
            return [];
          }
          if (i.image_path)
            return [{ key: storagePhotoKey(i.image_path), source: { imagePath: i.image_path }, ownerUserId: c.user_id }];
          if (i.image_url) return [{ key: collectionItemKey(i.id), source: { url: i.image_url }, ownerUserId: c.user_id }];
          return [];
        }),
        collectionUnits: items.flatMap((i) => (i.unit_id ? [unit(i.unit_id)] : [])),
        searchUnits: matches.map((m) => unit(m.unit_id)),
        embedded,
        tagged,
        limit,
      });
      if (notOwned.length > 0) {
        console.error(`untaggedPhotos: ${notOwned.length} upload item(s) marked failed: ${PATH_NOT_OWNED}`);
        ok(
          await retry("untaggedPhotos", () =>
            db.from("listing_collection_items").update({ status: "failed", error: PATH_NOT_OWNED }).in("id", notOwned),
          ),
        );
      }
      const out: TagPhoto[] = [];
      for (const p of picked) {
        if ("url" in p.source) {
          out.push({ photoUrl: p.photoUrl, fetchUrl: p.source.url, ownerUserId: p.ownerUserId });
          continue;
        }
        // Short-lived: collection images are first, downloaded within minutes.
        const path = p.source.imagePath;
        const { data, error } = await db.storage.from(STYLE_REFERENCES_BUCKET).createSignedUrl(path, 3600);
        if (error || !data?.signedUrl) {
          console.error(`untaggedPhotos: no signed URL for ${path}: ${error?.message ?? "none returned"}`);
          continue;
        }
        out.push({ photoUrl: p.photoUrl, fetchUrl: data.signedUrl, ownerUserId: p.ownerUserId });
      }
      return out;
    },

    async upsertPhotoTags(rows) {
      if (rows.length === 0) return;
      const taggedAt = new Date().toISOString();
      ok(
        await retry("upsertPhotoTags", () =>
          db.from("listing_photo_tags").upsert(
            rows.map((r) => ({
              photo_url: r.photoUrl,
              room: r.room,
              tags: r.tags,
              caption: r.caption,
              model: r.model,
              owner_user_id: r.ownerUserId,
              tagged_at: taggedAt,
            })),
            { onConflict: "photo_url" },
          ),
        ),
      );
    },

    async activeSearches() {
      const rows = ok(
        await retry("activeSearches", () =>
          db
            .from("listing_searches")
            .select("*")
            .eq("active", true)
            .order("created_at", { ascending: true })
            .order("id", { ascending: true }),
        ),
      ) as Record<string, unknown>[];
      return rows.map((r) => ({
        id: r.id as string,
        ownerId: r.user_id as string,
        createdAt: new Date(r.created_at as string).toISOString(),
        center: {
          lat: Number(r.center_lat),
          lon: Number(r.center_lon),
          label: (r.center_label as string | null) ?? (r.label as string),
        },
        radiusMiles: Number(r.radius_miles),
        maxRentCents: Number(r.max_rent_cents),
        ...(r.min_beds === null ? {} : { minBeds: Number(r.min_beds) }),
        ...(r.min_baths === null ? {} : { minBaths: Number(r.min_baths) }),
      }));
    },

    async postingBySourceId(source, id) {
      const row = ok(
        await retry("postingBySourceId", () =>
          db
            .from("listing_postings")
            .select("id, unit_id, price_cents, kind, housing_type")
            .eq("source", source)
            .eq("source_listing_id", id)
            .maybeSingle(),
        ),
      );
      return row
        ? {
            id: row.id,
            unitId: row.unit_id,
            priceCents: row.price_cents,
            kind: row.kind as ListingKind,
            housingType: row.housing_type ?? null,
          }
        : null;
    },

    async unitByFingerprint(fp, source) {
      const row = ok(
        await retry("unitByFingerprint", () => {
          const q = db
            .from("listing_units")
            .select(CANDIDATE_COLS)
            .eq("fingerprint", fp)
            // Only apartments merge: a room or not-housing unit never absorbs an apartment ad (AGE-27).
            .eq("kind", "apartment");
          // Real ads never merge into test fixtures (wiping them would delete the ad).
          return (
            source === "fixture" ? q : q.eq("is_fixture", false)
          ).maybeSingle();
        }),
      ) as CandidateRow | null;
      return row ? toCandidate(row) : null;
    },

    async unitCandidates(p) {
      const loc = p.location;
      if (!loc) return [];
      const rows = ok(
        await retry("unitCandidates", () =>
          db
            .rpc("listing_unit_candidates", {
              p_lat: loc.lat,
              p_lon: loc.lon,
              p_beds: p.beds,
              p_baths: p.baths,
              p_price_cents: p.priceCents,
              p_include_fixtures: p.source === "fixture",
            })
            .select(CANDIDATE_COLS),
        ),
      ) as CandidateRow[];
      return rows.map(toCandidate);
    },

    async createUnit(p, fp, photoHash) {
      // Client-generated id, fixed across retries: if a response is lost after the
      // insert landed, the retry hits the primary key and we know it already succeeded.
      const id = crypto.randomUUID();
      const res = await retry("createUnit", () =>
        db
          .from("listing_units")
          .insert({
            id,
            fingerprint: fp,
            street: p.street,
            unit: p.unit,
            city: p.city,
            region: p.region,
            postal: p.postal,
            lat: p.location?.lat ?? null,
            lon: p.location?.lon ?? null,
            beds: p.beds,
            baths: p.baths,
            sqft: p.sqft,
            price_cents: p.priceCents,
            photo_hash: hashToWire(photoHash),
            primary_photo: p.photos[0] ?? null,
            is_fixture: p.source === "fixture",
          })
          .select("id")
          .single(),
      );
      if (isPkeyConflict(res.error)) return id;
      if (res.error?.code === "23505" && fp !== null) {
        // Lost a race with another writer of the same fingerprint: use theirs, if it is an
        // apartment. A room or not-housing unit is never attached to (AGE-27): the new unit
        // is made without a fingerprint instead.
        const existing = must(
          await retry("createUnit", () =>
            db
              .from("listing_units")
              .select("id, kind")
              .eq("fingerprint", fp)
              .single(),
          ),
        );
        if (existing.kind === "apartment") return existing.id as string;
        return this.createUnit(p, null, photoHash);
      }
      return must(res).id as string;
    },

    async upsertPosting(unitId, p, photoHash) {
      const prev = ok(
        await retry("upsertPosting", () =>
          db
            .from("listing_postings")
            .select("price_cents")
            .eq("source", p.source)
            .eq("source_listing_id", p.sourceListingId)
            .maybeSingle(),
        ),
      );
      const price: number | null = p.priceCents ?? prev?.price_cents ?? null;
      const facts = factColumns(p, photoHash);
      const row = must(
        await retry("upsertPosting", () =>
          db
            .from("listing_postings")
            .upsert(
              {
                unit_id: unitId,
                source: p.source,
                source_listing_id: p.sourceListingId,
                url: p.url,
                title: p.title,
                // An unparsed price never erases a known one (AGE-21).
                price_cents: price,
                // A search-page sighting has no photos: omitting the column keeps the
                // stored ones on update (AGE-21); a new row gets the '[]' default.
                ...(p.photos.length > 0 ? { photos: p.photos } : {}),
                flags: keptPriceFlags(p, price),
                raw: p.raw ?? null,
                // The kind is always written; a housing type only when this sighting read one
                // (a search-page sighting has none and must not erase the detail page's).
                kind: p.kind ?? "apartment",
                ...(p.housingType ? { housing_type: p.housingType } : {}),
                // Only a sighting that read the ad's text writes it (a search page has none).
                ...(p.description !== undefined ? { description: p.description } : {}),
                last_seen_at: new Date().toISOString(),
                // facts_source is left to a trigger that marks the changed columns in the
                // same statement, so a concurrent fill cannot lose its keys (AGE-24).
                ...facts.columns,
              },
              { onConflict: "source,source_listing_id" },
            )
            .select("id")
            .single(),
        ),
      );
      const priceChanged = !prev || prev.price_cents !== price;
      if (priceChanged && p.priceCents !== null) {
        const historyId = crypto.randomUUID(); // see createUnit: a pkey hit means an earlier attempt landed
        const res = await retry("upsertPosting", () =>
          db.from("listing_price_history").insert({
            id: historyId,
            posting_id: row.id,
            price_cents: p.priceCents,
          }),
        );
        if (!isPkeyConflict(res.error)) ok(res);
      }
      return { postingId: row.id as string, priceChanged };
    },

    async postingsWithoutPhotos({ limit, source, unitsSince, missingFacts, recheckCounts, descriptions }) {
      // PostgREST caps a response at 1,000 rows, so larger passes are read in pages.
      const PAGE = 1000;
      if (recheckCounts) return recheckCandidates({ limit, source, unitsSince });
      const page = async (from: number, to: number) =>
        ok(
          await retry("postingsWithoutPhotos", () => {
            let q = db
              .from("listing_postings")
              .select(
                "id, unit_id, source, source_listing_id, url, title, raw, listing_units!inner(primary_photo, is_fixture)",
              )
              .neq("source", "fixture")
              .eq("listing_units.is_fixture", false);
            q = q.is("gone_at", null);
            q = descriptions
              ? q.is("description", null)
              : missingFacts
                ? q.is("facts_source->beds", null).is("facts_checked_at", null)
                : q.eq("photos", "[]").is("details_checked_at", null);
            if (source) q = q.eq("source", source);
            if (unitsSince)
              q = q.gte("listing_units.first_seen_at", unitsSince.toISOString());
            return q
              .order("first_seen_at", { ascending: true })
              .order("id", { ascending: true })
              .range(from, to);
          }),
        ) as unknown as PostingRow[];
      const rows: PostingRow[] = [];
      while (rows.length < limit) {
        const from = rows.length;
        const batch = await page(from, Math.min(limit, from + PAGE) - 1);
        rows.push(...batch);
        if (batch.length < Math.min(PAGE, limit - from)) break;
      }
      type PostingRow = {
        id: string;
        unit_id: string;
        source: ListingSource;
        source_listing_id: string;
        url: string | null;
        title: string | null;
        raw: unknown;
        listing_units:
          | { primary_photo: string | null }
          | { primary_photo: string | null }[];
      };
      return rows
        .filter((r) => r.url)
        .map((r) => {
          const u = Array.isArray(r.listing_units)
            ? r.listing_units[0]
            : r.listing_units;
          return {
            id: r.id,
            unitId: r.unit_id,
            source: r.source,
            sourceListingId: r.source_listing_id,
            url: r.url!,
            title: r.title ?? "",
            raw: r.raw,
            unitNeedsPhoto: (u?.primary_photo ?? null) === null,
          };
        });
    },

    async setPostingDescription(postingId, description) {
      ok(
        await retry("setPostingDescription", () =>
          db.from("listing_postings").update({ description }).eq("id", postingId),
        ),
      );
    },

    async setPostingPhotos(postingId, photos) {
      if (photos.length === 0) return;
      ok(
        await retry("setPostingPhotos", () =>
          db.from("listing_postings").update({ photos }).eq("id", postingId),
        ),
      );
    },

    async galleryTargets({ source, limit, allow = () => true }) {
      const PAGE = 1000;
      const urls: string[] = [];
      const seen = new Set<string>();
      for (let from = 0; urls.length < limit; from += PAGE) {
        const batch = ok(
          await retry("galleryTargets", () =>
            db
              .from("listing_postings")
              .select("url, listing_units!inner(is_fixture, status)")
              .eq("source", source)
              .eq("photos", "[]")
              .is("gone_at", null)
              .is("details_checked_at", null)
              .neq("kind", "not_housing")
              .not("url", "is", null)
              .eq("listing_units.is_fixture", false)
              .eq("listing_units.status", "active")
              .order("first_seen_at", { ascending: false })
              .order("id", { ascending: true })
              .range(from, from + PAGE - 1),
          ),
        ) as unknown as { url: string }[];
        for (const { url } of batch) {
          if (seen.has(url)) continue;
          seen.add(url);
          if (allow(url)) urls.push(url);
          if (urls.length >= limit) break;
        }
        if (batch.length < PAGE) break;
      }
      return urls;
    },

    async postingsAtUrl(source, url) {
      type Row = {
        id: string;
        unit_id: string;
        source: ListingSource;
        source_listing_id: string;
        url: string;
        title: string | null;
        raw: unknown;
        photos: string[] | null;
        listing_units: { primary_photo: string | null } | { primary_photo: string | null }[];
      };
      const rows = ok(
        await retry("postingsAtUrl", () =>
          db
            .from("listing_postings")
            .select(
              "id, unit_id, source, source_listing_id, url, title, raw, photos, listing_units!inner(primary_photo, is_fixture)",
            )
            .eq("source", source)
            .eq("url", url)
            .eq("listing_units.is_fixture", false)
            .order("id", { ascending: true }),
        ),
      ) as unknown as Row[];
      return rows.map((r) => {
        const u = Array.isArray(r.listing_units) ? r.listing_units[0] : r.listing_units;
        return {
          id: r.id,
          unitId: r.unit_id,
          source: r.source,
          sourceListingId: r.source_listing_id,
          url: r.url,
          title: r.title ?? "",
          raw: r.raw,
          photos: r.photos ?? [],
          unitNeedsPhoto: (u?.primary_photo ?? null) === null,
        };
      });
    },

    async markCountsChecked(posting) {
      ok(
        await retry("markCountsChecked", () =>
          db
            .from("listing_postings")
            .update({ [CHECK_COLUMN.counts]: new Date().toISOString() })
            .eq("id", posting.id),
        ),
      );
    },

    async correctPostingCounts(postingId, counts, source) {
      // One SQL function: row lock, labels and fact precedence in one statement (AGE-26).
      return ok(
        await retry("correctPostingCounts", () =>
          db.rpc("correct_posting_counts", {
            p_id: postingId,
            p_beds: counts.beds,
            p_baths: counts.baths,
            p_source: source,
          }),
        ),
      ) as string[];
    },

    async markFactsChecked(posting) {
      ok(
        await retry("markFactsChecked", () =>
          db
            .from("listing_postings")
            .update({ [CHECK_COLUMN.facts]: new Date().toISOString() })
            .eq("id", posting.id),
        ),
      );
    },

    async markDetailsChecked(posting, outcome) {
      ok(
        await retry("markDetailsChecked", () =>
          db
            .from("listing_postings")
            .update({ [CHECK_COLUMN[outcome]]: new Date().toISOString() })
            .eq("id", posting.id),
        ),
      );
    },

    async fillUnit(unitId, f) {
      const cur = ok(
        await retry("fillUnit", () =>
          db
            .from("listing_units")
            .select(
              "city, beds, baths, sqft, street, unit, postal, lat, lon, primary_photo, photo_hash::text",
            )
            .eq("id", unitId)
            .single(),
        ),
      ) as Record<string, unknown>;
      const patch: Record<string, unknown> = {};
      const fill = (col: string, v: unknown) => {
        if (cur[col] === null && v !== null && v !== undefined) patch[col] = v;
      };
      fill("city", f.city);
      fill("beds", f.beds);
      fill("baths", f.baths);
      fill("sqft", f.sqft);
      fill("street", f.street);
      // A unit number only belongs with the street it came with.
      if (cur.street === null) fill("unit", f.unit);
      fill("postal", f.postal);
      if (
        cur.lat === null &&
        cur.lon === null &&
        f.lat != null &&
        f.lon != null
      ) {
        patch.lat = f.lat;
        patch.lon = f.lon;
      }
      fill("primary_photo", f.primaryPhoto);
      fill("photo_hash", f.photoHash == null ? null : hashToWire(f.photoHash));
      const cols = Object.keys(patch);
      if (cols.length === 0) return [];
      ok(
        await retry("fillUnit", () =>
          db.from("listing_units").update(patch).eq("id", unitId),
        ),
      );
      if (touchesFingerprint(cols)) await refreshFingerprint(unitId);
      return cols;
    },

    async touchUnit(unitId, p) {
      const cur = ok(
        await retry("touchUnit", () =>
          db.from("listing_units").select("*").eq("id", unitId).single(),
        ),
      ) as Record<string, unknown>;
      const patch: Record<string, unknown> = {
        last_seen_at: new Date().toISOString(),
        status: "active",
      };
      if (p.priceCents !== null) patch.price_cents = p.priceCents;
      const fill = (col: string, v: unknown) => {
        if (cur[col] === null && v !== null && v !== undefined) patch[col] = v;
      };
      fill("street", p.street);
      fill("unit", p.unit);
      fill("city", p.city);
      fill("lat", p.location?.lat ?? null);
      fill("lon", p.location?.lon ?? null);
      fill("beds", p.beds);
      fill("baths", p.baths);
      fill("sqft", p.sqft);
      fill("primary_photo", p.photos[0] ?? null);
      ok(
        await retry("touchUnit", () =>
          db.from("listing_units").update(patch).eq("id", unitId),
        ),
      );
      if (touchesFingerprint(Object.keys(patch))) await refreshFingerprint(unitId);
    },

    async recordMatch(searchId, unitId, distanceMiles) {
      ok(
        await retry("recordMatch", () =>
          db.from("search_matches").upsert(
            {
              search_id: searchId,
              unit_id: unitId,
              distance_miles: distanceMiles,
              last_matched_at: new Date().toISOString(),
            },
            { onConflict: "search_id,unit_id" },
          ),
        ),
      );
    },

    async startRun(searchId, source) {
      const row = must(
        await retry("startRun", () =>
          db
            .from("scrape_runs")
            .insert({
              search_id: searchId,
              source,
              run_date: localRunDate(),
              status: "running",
              started_at: new Date().toISOString(),
            })
            .select("id")
            .single(),
        ),
      );
      return row.id as string;
    },

    async finishRun(runId, status, counts, error) {
      ok(
        await retry("finishRun", () =>
          db
            .from("scrape_runs")
            .update({
              status,
              counts,
              error: error ?? null,
              finished_at: new Date().toISOString(),
            })
            .eq("id", runId),
        ),
      );
    },

    async lastOkRun(searchId, source) {
      const row = ok(
        await retry("lastOkRun", () =>
          db
            .from("scrape_runs")
            .select("counts")
            .eq("search_id", searchId)
            .eq("source", source)
            .eq("status", "ok")
            .order("started_at", { ascending: false })
            .limit(1)
            .maybeSingle(),
        ),
      );
      return (row?.counts as RunCounts | null | undefined) ?? null;
    },

    async failStaleRuns(source, olderThan) {
      const rows = ok(
        await retry("failStaleRuns", () =>
          db
            .from("scrape_runs")
            .update({
              status: "failed",
              error: INTERRUPTED_RUN_ERROR,
              finished_at: new Date().toISOString(),
            })
            .eq("source", source)
            .eq("status", "running")
            .lt("started_at", olderThan.toISOString())
            .select("id"),
        ),
      );
      return rows?.length ?? 0;
    },

    async ranOkToday(searchId, source) {
      const rows = ok(
        await retry("ranOkToday", () =>
          db
            .from("scrape_runs")
            .select("id")
            .eq("search_id", searchId)
            .eq("source", source)
            .eq("run_date", localRunDate())
            .eq("status", "ok")
            .limit(1),
        ),
      );
      return (rows ?? []).length > 0;
    },

    async markStale(source, notSeenSince, bySource = {}) {
      const cutoffs = Object.entries(bySource).filter(([, d]) => d !== undefined) as [string, Date][];
      if (cutoffs.length > 0) {
        const res = await retry("markStale", () =>
          db.rpc("mark_stale_units_by_source", {
            p_source: source,
            p_cutoff: notSeenSince.toISOString(),
            p_source_cutoffs: Object.fromEntries(cutoffs.map(([k, d]) => [k, d.toISOString()])),
          }),
        );
        if (!isMissingFunction(res.error)) return Number(ok(res));
        // Migration 20261224130000 not pushed yet: sweep with the oldest cutoff, which
        // can only under-mark (never retires a unit the per-source rule would keep).
        console.error(
          "mark_stale_units_by_source is missing (push supabase migrations); using the longest stale window",
        );
        notSeenSince = new Date(Math.min(notSeenSince.getTime(), ...cutoffs.map(([, d]) => d.getTime())));
      }
      const n = ok(
        await retry("markStale", () =>
          db.rpc("mark_stale_units", {
            p_source: source,
            p_cutoff: notSeenSince.toISOString(),
          }),
        ),
      );
      return Number(n);
    },

    async realUnitsNewestFirst() {
      // PostgREST caps a response at 1,000 rows, so the pass reads in pages.
      const PAGE = 1000;
      const rows: DedupeRow[] = [];
      for (;;) {
        const from = rows.length;
        const batch = ok(
          await retry("realUnitsNewestFirst", () =>
            db
              .from("listing_units")
              .select(DEDUPE_COLS)
              .eq("is_fixture", false)
              .order("first_seen_at", { ascending: false })
              .order("id", { ascending: false })
              .range(from, from + PAGE - 1),
          ),
        ) as unknown as DedupeRow[];
        rows.push(...batch);
        if (batch.length < PAGE) break;
      }
      return rows.map(toDedupeUnit);
    },

    async unitById(id) {
      const row = ok(
        await retry("unitById", () =>
          db.from("listing_units").select(DEDUPE_COLS).eq("id", id).maybeSingle(),
        ),
      ) as unknown as DedupeRow | null;
      return row ? toDedupeUnit(row) : null;
    },

    async unitsToSplit(opts = {}) {
      const PAGE = 1000;
      const units: (DedupeRow & { region: string | null; primary_photo: string | null })[] = [];
      for (;;) {
        const from = units.length;
        const batch = ok(
          await retry("unitsToSplit", () =>
            db
              .from("listing_units")
              .select(`${DEDUPE_COLS}, region, primary_photo`)
              .eq("is_fixture", opts.fixtures ?? false)
              .order("id", { ascending: true })
              .range(from, from + PAGE - 1),
          ),
        ) as unknown as typeof units;
        units.push(...batch);
        if (batch.length < PAGE) break;
      }
      const postings: StoredPostingRow[] = [];
      // Ids go in the URL, so ask in chunks.
      for (let i = 0; i < units.length; i += 100) {
        const ids = units.slice(i, i + 100).map((u) => u.id);
        for (let from = 0; ; from += PAGE) {
          const batch = ok(
            await retry("unitsToSplit", () =>
              db
                .from("listing_postings")
                .select(STORED_POSTING_COLS)
                .in("unit_id", ids)
                .order("first_seen_at", { ascending: true })
                .order("id", { ascending: true })
                .range(from, from + PAGE - 1),
            ),
          ) as unknown as StoredPostingRow[];
          postings.push(...batch);
          if (batch.length < PAGE) break;
        }
      }
      const byUnit = new Map<string, StoredPosting[]>();
      for (const r of postings) {
        const list = byUnit.get(r.unit_id) ?? [];
        list.push(toStoredPosting(r));
        byUnit.set(r.unit_id, list);
      }
      return units
        .filter((u) => (byUnit.get(u.id)?.length ?? 0) >= (opts.minPostings ?? 2))
        .map((u) => ({
          unit: { ...toDedupeUnit(u), region: u.region, primaryPhoto: u.primary_photo },
          postings: byUnit.get(u.id)!,
        }));
    },

    async postingsOfUnit(unitId) {
      const rows = ok(
        await retry("postingsOfUnit", () =>
          db
            .from("listing_postings")
            .select(STORED_POSTING_COLS)
            .eq("unit_id", unitId)
            .order("first_seen_at", { ascending: true })
            .order("id", { ascending: true }),
        ),
      ) as unknown as StoredPostingRow[];
      return rows.map(toStoredPosting);
    },

    async postingsToClassify() {
      const PAGE = 1000;
      const out: PostingToClassify[] = [];
      for (let from = 0; ; from += PAGE) {
        const batch = ok(
          await retry("postingsToClassify", () =>
            db
              .from("listing_postings")
              .select("id, unit_id, title, housing_type, kind, beds, sqft, listing_units!inner(is_fixture)")
              .eq("listing_units.is_fixture", false)
              .neq("source", "fixture")
              .order("id", { ascending: true })
              .range(from, from + PAGE - 1),
          ),
        ) as unknown as {
          id: string;
          unit_id: string;
          title: string | null;
          housing_type: string | null;
          kind: ListingKind;
          beds: number | string | null;
          sqft: number | null;
        }[];
        out.push(
          ...batch.map((r) => ({
            id: r.id,
            unitId: r.unit_id,
            title: r.title ?? "",
            housingType: r.housing_type,
            kind: r.kind,
            beds: r.beds === null ? null : Number(r.beds),
            sqft: r.sqft,
          })),
        );
        if (batch.length < PAGE) break;
      }
      return out;
    },

    async setPostingKind(postingId, kind) {
      const rows = ok(
        await retry("setPostingKind", () =>
          db
            .from("listing_postings")
            .update({ kind })
            .eq("id", postingId)
            .neq("kind", kind)
            .select("id, unit_id"),
        ),
      ) as { unit_id: string }[];
      // A unit that is an apartment again takes its address key back, if free (review minor 1).
      if (rows[0]) await refreshFingerprint(rows[0].unit_id);
      return rows.length > 0;
    },

    async unitKind(unitId) {
      const row = ok(
        await retry("unitKind", () =>
          db.from("listing_units").select("kind").eq("id", unitId).maybeSingle(),
        ),
      );
      return row ? (row.kind as ListingKind) : null;
    },

    async postingsMissingFacts(opts = {}) {
      const PAGE = 1000;
      const rows: StoredPostingRow[] = [];
      while (rows.length < (opts.limit ?? Infinity)) {
        const from = rows.length;
        const to = Math.min(opts.limit ?? Infinity, from + PAGE) - 1;
        const batch = ok(
          await retry("postingsMissingFacts", () =>
            db
              .from("listing_postings")
              .select(`${STORED_POSTING_COLS}, listing_units!inner(is_fixture)`)
              .eq("listing_units.is_fixture", false)
              .neq("source", "fixture")
              .or("beds.is.null,baths.is.null,sqft.is.null,street.is.null,lat.is.null")
              .order("id", { ascending: true })
              .range(from, to),
          ),
        ) as unknown as StoredPostingRow[];
        rows.push(...batch);
        if (batch.length < to - from + 1) break;
      }
      return rows.map(toStoredPosting);
    },

    async fillPostingFacts(postingId, f, source) {
      const facts = {
        beds: f.beds ?? null,
        baths: f.baths ?? null,
        sqft: f.sqft ?? null,
        street: f.street ?? null,
        unit: f.unit ?? null,
        lat: f.lat ?? null,
        lon: f.lon ?? null,
        photo_hash: f.photoHash == null ? null : hashToWire(f.photoHash),
      };
      const given = Object.fromEntries(Object.entries(facts).filter(([, v]) => v !== null));
      if (Object.keys(given).length === 0) return [];
      return ok(
        await retry("fillPostingFacts", () =>
          db.rpc("fill_posting_facts", { p_id: postingId, p_facts: given, p_source: source }),
        ),
      ) as string[];
    },

    async movePostings(fromUnitId, toUnitId, postingIds) {
      if (postingIds.length === 0) return 0;
      const rows = ok(
        await retry("movePostings", () =>
          db
            .from("listing_postings")
            .update({ unit_id: toUnitId })
            .eq("unit_id", fromUnitId)
            .in("id", postingIds)
            .select("id"),
        ),
      ) as { id: string }[];
      return rows.length;
    },

    async unitsWithoutMatches() {
      // Three id lists, read in pages, joined here: PostgREST has no anti-join.
      const PAGE = 1000;
      const ids = async (table: string, col: string) => {
        const out = new Set<string>();
        for (let from = 0; ; from += PAGE) {
          const batch = ok(
            await retry("unitsWithoutMatches", () =>
              db.from(table).select(col).order(col, { ascending: true }).range(from, from + PAGE - 1),
            ),
          ) as unknown as Record<string, string>[];
          for (const r of batch) out.add(r[col]!);
          if (batch.length < PAGE) break;
        }
        return out;
      };
      const withPostings = await ids("listing_postings", "unit_id");
      const matched = await ids("search_matches", "unit_id");
      const orphans = [...withPostings].filter((id) => !matched.has(id));
      const out: DedupeUnit[] = [];
      for (let i = 0; i < orphans.length; i += 100) {
        const rows = ok(
          await retry("unitsWithoutMatches", () =>
            db
              .from("listing_units")
              .select(DEDUPE_COLS)
              .in("id", orphans.slice(i, i + 100))
              .neq("kind", "not_housing")
              .eq("is_fixture", false),
          ),
        ) as unknown as DedupeRow[];
        out.push(...rows.map(toDedupeUnit));
      }
      return out;
    },

    async setUnitCounts(unitId, c) {
      const patch = {
        ...(c.beds === null ? {} : { beds: c.beds }),
        ...(c.baths === null ? {} : { baths: c.baths }),
        ...(c.sqft == null ? {} : { sqft: c.sqft }),
      };
      if (Object.keys(patch).length === 0) return;
      ok(
        await retry("setUnitCounts", () =>
          db.from("listing_units").update(patch).eq("id", unitId),
        ),
      );
      await refreshFingerprint(unitId);
    },

    async setUnitLead(unitId, lead) {
      ok(
        await retry("setUnitLead", () =>
          db
            .from("listing_units")
            .update({
              primary_photo: lead.primaryPhoto,
              photo_hash: hashToWire(lead.photoHash),
              price_cents: lead.priceCents,
            })
            .eq("id", unitId),
        ),
      );
    },

    async mergeUnits(keepId, dropId) {
      const before = ok(
        await retry("mergeUnits", () =>
          db.from("listing_units").select("street, unit, beds, baths").eq("id", keepId).maybeSingle(),
        ),
      ) as Record<string, unknown> | null;
      // One transaction in Postgres; a retry after a lost response fails on the missing
      // dropped unit, which the caller sees as an error rather than a double merge.
      const res = ok(
        await retry("mergeUnits", () =>
          db.rpc("merge_listing_units", { p_keep: keepId, p_drop: dropId }),
        ),
      ) as { postings: number; matches: number; reviews: number };
      // The merge fills the kept unit's gaps: one of them may be part of its fingerprint.
      if (before && Object.values(before).some((v) => v === null)) await refreshFingerprint(keepId);
      return {
        postings: Number(res.postings),
        matches: Number(res.matches),
        reviews: Number(res.reviews),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// In-memory implementation: same behaviour, no database. Used by ingest tests.
// ---------------------------------------------------------------------------

type MemUnit = {
  id: string;
  fingerprint: string | null;
  street: string | null;
  unit: string | null;
  city: string | null;
  region: string | null;
  postal: string | null;
  lat: number | null;
  lon: number | null;
  beds: number | null;
  baths: number | null;
  sqft: number | null;
  priceCents: number | null;
  photoHash: bigint | null;
  primaryPhoto: string | null;
  status: "active" | "possibly_gone";
  firstSeenAt: number;
  lastSeenAt: number;
};
type MemPosting = StoredFacts & {
  factsSource: Record<string, string>;
  checks: PostingChecks;
  id: string;
  unitId: string;
  source: ListingSource;
  sourceListingId: string;
  priceCents: number | null;
  firstSeenAt: number;
  lastSeenAt: number;
  kind: ListingKind;
  housingType: string | null;
};

const METERS_PER_MILE = 1609.344;

export type MemoryState = {
  units: (MemUnit & { isFixture: boolean })[];
  postings: (MemPosting & {
    url: string;
    title: string;
    flags: string[];
    photos: string[];
    raw: unknown;
    description: string | null;
  })[];
  photoEmbeddings: { photoUrl: string; postingId: string; unitId: string; model: string; dims: number }[];
  textEmbeddings: { unitId: string; model: string; sourceHash: string; dims: number }[];
  photoTags: PhotoTagRow[];
  collectionItems: MemCollectionItem[];
  priceHistory: { postingId: string; priceCents: number; observedAt: Date }[];
  matches: { searchId: string; unitId: string; distanceMiles: number | null }[];
  runs: {
    id: string;
    searchId: string;
    source: ListingSource;
    runDate: string;
    status: "running" | "ok" | "skipped" | "failed";
    counts: RunCounts | null;
    error: string | null;
    startedAt: Date;
    finishedAt: Date | null;
  }[];
  reviews: {
    userId: string;
    unitId: string;
    decision: "like" | "pass";
    decidedAt: Date;
  }[];
  staleCalls: { source: ListingSource; notSeenSince: Date; bySource?: StaleCutoffs }[];
};

/** A collection item as the memory repository keeps it (one source of the three). */
export type MemCollectionItem = {
  id?: string;
  collectionId?: string;
  error?: string;
  /** The collection's owner. */
  ownerUserId?: string;
  unitId?: string;
  imagePath?: string;
  imageUrl?: string;
  status?: "ready" | "pending" | "failed";
};

export type MemoryRepository = ListingRepository & {
  /** Snapshot of everything written (copies, not live references). */
  inspect(): MemoryState;
  /** Test helper: a fact value with no source label, as rows from before facts_source have. */
  writeUnsourcedFact(postingId: string, col: "beds" | "baths", value: number): void;
  /** Test helper: a style-collection item (AGE-51 tag order). */
  addCollectionItem(item: MemCollectionItem): void;
  /** Test helper: a user's Like/Pass on a unit, so ingest tests can check reviews survive merges. */
  addReview(
    userId: string,
    unitId: string,
    decision: "like" | "pass",
    decidedAt?: Date,
  ): void;
};

export function createMemoryRepository(
  opts: { searches?: SearchWithId[]; now?: () => Date } = {},
): MemoryRepository {
  const now = opts.now ?? (() => new Date());
  const searches = opts.searches ?? [];
  const units = new Map<string, MemUnit>();
  const postings = new Map<string, MemPosting>();
  const runs = new Map<string, MemoryState["runs"][number]>();
  const matches = new Map<string, MemoryState["matches"][number]>();
  const priceHistory: MemoryState["priceHistory"] = [];
  const reviews: MemoryState["reviews"] = [];
  const staleCalls: MemoryState["staleCalls"] = [];
  const postingMeta = new Map<
    string,
    {
      url: string;
      title: string;
      flags: string[];
      photos: string[];
      raw: unknown;
      description: string | null;
    }
  >();
  const photoEmbeddings = new Map<string, Omit<PhotoEmbeddingRow, "photoUrl">>();
  const textEmbeddings = new Map<string, TextEmbeddingRow>();
  const photoTags = new Map<string, PhotoTagRow>();
  const collectionItems: MemCollectionItem[] = [];
  const fixtureUnits = new Set<string>();
  const conflicts: string[] = [];
  /** As in Supabase: recompute after beds/baths/street/unit changed; a taken one is kept. */
  const refreshFingerprint = (u: MemUnit) => {
    if (unitKindOf(u.id) !== "apartment") return; // only apartments hold one (review minor 1)
    const fp = fingerprint(u);
    if (fp === null || fp === u.fingerprint) return;
    if ([...units.values()].some((x) => x.id !== u.id && x.fingerprint === fp)) {
      if (!conflicts.includes(u.id)) conflicts.push(u.id);
      return;
    }
    u.fingerprint = fp;
  };
  const fpFields = (u: MemUnit) => [u.street, u.unit, u.beds, u.baths].join("|");
  const cache = new Map<string, GeocodeHit | null>();
  let n = 0;
  const nextId = (kind: string) => `mem-${kind}-${++n}`;

  /** As the Postgres trigger derives it: a unit with no postings keeps the default. */
  const unitKindOf = (unitId: string): ListingKind => {
    const kinds = [...postings.values()].filter((p) => p.unitId === unitId).map((p) => p.kind);
    if (kinds.length === 0) return "apartment";
    if (kinds.every((k) => k === "not_housing")) return "not_housing";
    if (kinds.every((k) => k !== "apartment")) return "room";
    return "apartment";
  };

  /** As the Postgres trigger does: a non-apartment unit holds no fingerprint. */
  const dropFingerprint = (unitId: string) => {
    const u = units.get(unitId);
    if (u && unitKindOf(unitId) !== "apartment") u.fingerprint = null;
  };

  const stored = (p: MemPosting): StoredPosting => {
    const meta = postingMeta.get(p.id)!;
    return {
      id: p.id,
      unitId: p.unitId,
      source: p.source,
      sourceListingId: p.sourceListingId,
      url: meta.url,
      title: meta.title,
      priceCents: p.priceCents,
      photos: [...meta.photos],
      flags: [...meta.flags],
      raw: structuredClone(meta.raw),
      description: meta.description,
      firstSeenAt: new Date(p.firstSeenAt),
      beds: p.beds,
      baths: p.baths,
      sqft: p.sqft,
      street: p.street,
      unit: p.unit,
      lat: p.lat,
      lon: p.lon,
      photoHash: p.photoHash,
      factsSource: { ...p.factsSource },
      checks: { ...p.checks },
      kind: p.kind,
    };
  };

  const dedupeUnit = (u: MemUnit): DedupeUnit => ({
    ...candidate(u),
    city: u.city,
    postal: u.postal,
    firstSeenAt: new Date(u.firstSeenAt),
    kind: unitKindOf(u.id),
  });

  function candidate(u: MemUnit): UnitCandidate {
    return {
    id: u.id,
    lat: u.lat,
    lon: u.lon,
    beds: u.beds,
    baths: u.baths,
    priceCents: u.priceCents,
    sqft: u.sqft,
    photoHash: u.photoHash,
    street: u.street,
    unit: u.unit,
    };
  }

  return {
    inspect() {
      return {
        units: [...units.values()].map((u) => ({
          ...u,
          isFixture: fixtureUnits.has(u.id),
        })),
        postings: [...postings.values()].map((p) => ({
          ...p,
          ...postingMeta.get(p.id)!,
          flags: [...postingMeta.get(p.id)!.flags],
          photos: [...postingMeta.get(p.id)!.photos],
          raw: structuredClone(postingMeta.get(p.id)!.raw),
        })),
        priceHistory: priceHistory.map((h) => ({ ...h })),
        matches: [...matches.values()].map((m) => ({ ...m })),
        runs: [...runs.values()].map((r) => ({
          ...r,
          counts: r.counts ? structuredClone(r.counts) : null,
        })),
        reviews: reviews.map((r) => ({ ...r, decidedAt: new Date(r.decidedAt) })),
        staleCalls: staleCalls.map((c) => ({
          source: c.source,
          notSeenSince: new Date(c.notSeenSince),
          ...(c.bySource ? { bySource: { ...c.bySource } } : {}),
        })),
        photoEmbeddings: [...photoEmbeddings].map(([photoUrl, r]) => ({
          photoUrl,
          postingId: r.postingId,
          unitId: r.unitId,
          model: r.model,
          dims: r.embedding.length,
        })),
        textEmbeddings: [...textEmbeddings.values()].map((r) => ({
          unitId: r.unitId,
          model: r.model,
          sourceHash: r.sourceHash,
          dims: r.embedding.length,
        })),
        photoTags: [...photoTags.values()].map((r) => ({ ...r, tags: [...r.tags] })),
        collectionItems: collectionItems.map((i) => ({ ...i })),
      };
    },
    addCollectionItem(item) {
      collectionItems.push({ ...item });
    },
    writeUnsourcedFact(postingId, col, value) {
      const p = postings.get(postingId);
      if (!p) throw new Error(`unknown posting ${postingId}`);
      p[col] = value;
      delete p.factsSource[col];
    },

    addReview(userId, unitId, decision, decidedAt = now()) {
      const r = reviews.find((x) => x.userId === userId && x.unitId === unitId);
      if (r) Object.assign(r, { decision, decidedAt: new Date(decidedAt) });
      else reviews.push({ userId, unitId, decision, decidedAt: new Date(decidedAt) });
    },
    fingerprintConflicts: () => [...conflicts],

    geocodeCache: {
      async get(q) {
        return cache.has(q) ? cache.get(q)! : undefined;
      },
      async set(q, hit) {
        cache.set(q, hit);
      },
    },

    async activeSearches() {
      return searches.map((s) => ({ ...s }));
    },

    async postingBySourceId(source, id) {
      for (const p of postings.values())
        if (p.source === source && p.sourceListingId === id)
          return {
            id: p.id,
            unitId: p.unitId,
            priceCents: p.priceCents,
            kind: p.kind,
            housingType: p.housingType,
          };
      return null;
    },

    async unitByFingerprint(fp, source) {
      for (const u of units.values())
        if (
          u.fingerprint === fp &&
          unitKindOf(u.id) === "apartment" &&
          (source === "fixture" || !fixtureUnits.has(u.id))
        )
          return candidate(u);
      return null;
    },

    async unitCandidates(p) {
      const loc = p.location;
      if (!loc) return [];
      const out: UnitCandidate[] = [];
      for (const u of units.values()) {
        if (u.lat === null || u.lon === null) continue;
        if (unitKindOf(u.id) !== "apartment") continue;
        if (p.source !== "fixture" && fixtureUnits.has(u.id)) continue;
        const meters =
          haversineMiles(loc, { lat: u.lat, lon: u.lon }) * METERS_PER_MILE;
        if (meters > 100) continue;
        // Unknown on either side is compatible (AGE-22); matchScore weighs the rest.
        const clash = <T>(a: T | null, b: T | null) =>
          a !== null && b !== null && a !== b;
        if (clash(u.beds, p.beds) || clash(u.baths, p.baths)) continue;
        if (
          p.priceCents !== null &&
          u.priceCents !== null &&
          (u.priceCents < p.priceCents * 0.9 ||
            u.priceCents > p.priceCents * 1.1)
        )
          continue;
        out.push(candidate(u));
      }
      return out;
    },

    async createUnit(p, fp, photoHash) {
      if (fp !== null) {
        for (const u of units.values())
          if (u.fingerprint === fp) {
            if (unitKindOf(u.id) === "apartment") return u.id;
            return this.createUnit(p, null, photoHash); // never attach to a room (AGE-27)
          }
      }
      const id = nextId("unit");
      if (p.source === "fixture") fixtureUnits.add(id);
      units.set(id, {
        id,
        fingerprint: fp,
        street: p.street,
        unit: p.unit,
        city: p.city,
        region: p.region,
        postal: p.postal,
        lat: p.location?.lat ?? null,
        lon: p.location?.lon ?? null,
        beds: p.beds,
        baths: p.baths,
        sqft: p.sqft,
        priceCents: p.priceCents,
        photoHash: photoHash === null ? null : BigInt.asUintN(64, photoHash),
        primaryPhoto: p.photos[0] ?? null,
        status: "active",
        firstSeenAt: now().getTime(),
        lastSeenAt: now().getTime(),
      });
      return id;
    },

    async upsertPosting(unitId, p, photoHash) {
      let existing: MemPosting | undefined;
      for (const x of postings.values())
        if (x.source === p.source && x.sourceListingId === p.sourceListingId)
          existing = x;
      const price = p.priceCents ?? existing?.priceCents ?? null;
      const priceChanged = !existing || existing.priceCents !== price;
      const id = existing?.id ?? nextId("posting");
      postingMeta.set(id, {
        url: p.url,
        title: p.title,
        flags: keptPriceFlags(p, price),
        // As in Supabase: an empty list never replaces stored photos.
        photos:
          p.photos.length > 0
            ? [...p.photos]
            : (postingMeta.get(id)?.photos ?? []),
        raw: structuredClone(p.raw ?? null),
        // As in Supabase: a sighting without ad text keeps the stored text.
        description: p.description ?? postingMeta.get(id)?.description ?? null,
      });
      if (priceChanged && p.priceCents !== null)
        priceHistory.push({
          postingId: id,
          priceCents: p.priceCents,
          observedAt: now(),
        });
      postings.set(id, {
        id,
        unitId,
        source: p.source,
        sourceListingId: p.sourceListingId,
        priceCents: price,
        firstSeenAt: existing?.firstSeenAt ?? now().getTime(),
        lastSeenAt: now().getTime(),
        kind: p.kind ?? "apartment",
        housingType: p.housingType ?? existing?.housingType ?? null,
        // A sighting never touches the backfills' check markers.
        checks: existing?.checks ?? noChecks(),
        // Structured facts only; a null never replaces a known one (AGE-24).
        ...(() => {
          // As the Postgres trigger does (AGE-26): a sighting ('structured') replaces a
          // fact only if it changes it and the stored label does not outrank it; only
          // the columns it changes are relabelled.
          const c = factColumns(p, photoHash).columns;
          const old = existing;
          const src: Record<string, string> = { ...(old?.factsSource ?? {}) };
          const take = <T>(key: string, cur: T | null, v: T | undefined, same = (a: T, b: T) => a === b): T | null => {
            if (v === undefined || v === null) return cur;
            if (cur !== null && same(cur, v)) return cur;
            if (cur !== null && factRank("structured") < factRank(src[key])) return cur;
            src[key] = "structured";
            return v;
          };
          const beds = take("beds", old?.beds ?? null, c.beds as number | undefined);
          const baths = take("baths", old?.baths ?? null, c.baths as number | undefined);
          const sqft = take("sqft", old?.sqft ?? null, c.sqft as number | undefined);
          const street = take("street", old?.street ?? null, c.street as string | undefined);
          const unit = take("unit", old?.unit ?? null, c.unit as string | undefined);
          const oldPin = old && (old.lat !== null || old.lon !== null) ? { lat: old.lat, lon: old.lon } : null;
          const pin = take(
            "pin",
            oldPin,
            c.lat === undefined ? undefined : { lat: c.lat as number | null, lon: c.lon as number | null },
            (a, b) => a.lat === b.lat && a.lon === b.lon,
          );
          const hash = take(
            "photo_hash",
            old?.photoHash ?? null,
            photoHash == null ? undefined : BigInt.asUintN(64, photoHash),
          );
          return {
            beds,
            baths,
            sqft,
            street,
            unit,
            lat: pin?.lat ?? null,
            lon: pin?.lon ?? null,
            photoHash: hash,
            factsSource: src,
          };
        })(),
      });
      dropFingerprint(unitId);
      return { postingId: id, priceChanged };
    },

    async postingsWithoutPhotos({ limit, source, unitsSince, missingFacts, recheckCounts, descriptions }) {
      // Map order is insertion order, i.e. first seen first.
      const out: PostingWithoutPhotos[] = [];
      for (const p of postings.values()) {
        if (out.length >= limit) break;
        const meta = postingMeta.get(p.id)!;
        if (
          p.source === "fixture" ||
          fixtureUnits.has(p.unitId) ||
          (source && p.source !== source) ||
          (unitsSince &&
            (units.get(p.unitId)?.firstSeenAt ?? 0) < unitsSince.getTime()) ||
          p.checks.goneAt !== null ||
          (descriptions
            ? meta.description !== null
            : recheckCounts
            ? !countsMayBeWrong(p.beds, p.baths) || p.checks.countsCheckedAt !== null
            : missingFacts
              ? p.factsSource.beds !== undefined || p.checks.factsCheckedAt !== null
              : meta.photos.length > 0 || p.checks.detailsCheckedAt !== null)
        )
          continue;
        out.push({
          id: p.id,
          unitId: p.unitId,
          source: p.source,
          sourceListingId: p.sourceListingId,
          url: meta.url,
          title: meta.title,
          raw: structuredClone(meta.raw),
          unitNeedsPhoto: units.get(p.unitId)?.primaryPhoto == null,
        });
      }
      return out;
    },

    async setPostingDescription(postingId, description) {
      const meta = postingMeta.get(postingId);
      if (!meta) throw new Error(`unknown posting ${postingId}`);
      meta.description = description;
    },

    async unitsNeedingEmbeddings({ model, textModel = model, fixtures = false }) {
      return [...units.values()]
        .filter((u) => fixtureUnits.has(u.id) === fixtures && unitKindOf(u.id) !== "not_housing")
        .map((u) => ({
          unitId: u.id,
          postings: [...postings.values()]
            .filter((p) => p.unitId === u.id)
            .map((p) => {
              const meta = postingMeta.get(p.id)!;
              return {
                id: p.id,
                title: meta.title,
                description: meta.description,
                photos: [...meta.photos],
                photoHash: p.photoHash === null ? null : BigInt.asIntN(64, p.photoHash).toString(),
                lastSeenAt: new Date(p.lastSeenAt).toISOString(),
              };
            }),
          embeddedPhotos: [
            ...new Set(
              [...postings.values()].filter((p) => p.unitId === u.id).flatMap((p) => postingMeta.get(p.id)!.photos),
            ),
          ].filter((url) => photoEmbeddings.get(url)?.model === model),
          ownPhotos: [...photoEmbeddings]
            .filter(([, r]) => r.unitId === u.id && r.model === model)
            .map(([url]) => url),
          textHash: (() => {
            const t = textEmbeddings.get(u.id);
            return t && t.model === textModel ? t.sourceHash : null;
          })(),
        }));
    },

    async untaggedPhotos({ limit, searches }) {
      const ids = new Set(searches.map((x) => x.id));
      const owners = new Set(searches.map((x) => x.ownerId).filter(Boolean));
      const unit = (unitId: string): TagUnit => {
        const r = reviews
          .filter((x) => x.unitId === unitId && owners.has(x.userId))
          .sort((a, b) => a.decidedAt.getTime() - b.decidedAt.getTime())
          .at(-1);
        return {
          unitId,
          review: r?.decision ?? null,
          postings: [...postings.values()]
            .filter((p) => p.unitId === unitId)
            .map((p) => ({
              photos: [...postingMeta.get(p.id)!.photos],
              photoHash: p.photoHash === null ? null : BigInt.asIntN(64, p.photoHash).toString(),
              lastSeenAt: new Date(p.lastSeenAt).toISOString(),
            })),
        };
      };
      const ready = collectionItems.filter((i) => (i.status ?? "ready") === "ready");
      return orderTagPhotos({
        images: ready.flatMap<TagImage>((i, n) => {
          const ownerUserId = i.ownerUserId ?? "owner";
          if (i.imagePath && !uploadPathOwned(i.imagePath, ownerUserId, i.collectionId ?? "collection")) {
            i.status = "failed";
            i.error = PATH_NOT_OWNED;
            return [];
          }
          if (i.imagePath) return [{ key: storagePhotoKey(i.imagePath), source: { imagePath: i.imagePath }, ownerUserId }];
          if (i.imageUrl) return [{ key: collectionItemKey(i.id ?? `item-${n}`), source: { url: i.imageUrl }, ownerUserId }];
          return [];
        }),
        collectionUnits: ready.flatMap((i) => (i.unitId ? [unit(i.unitId)] : [])),
        // Newest match first, as in Supabase (insertion order stands in for last_matched_at).
        searchUnits: [...matches.values()]
          .filter((m) => ids.has(m.searchId))
          .reverse()
          .map((m) => unit(m.unitId)),
        embedded: new Set(photoEmbeddings.keys()),
        tagged: new Set(photoTags.keys()),
        limit,
      }).map((p) => ({
        photoUrl: p.photoUrl,
        fetchUrl: "url" in p.source ? p.source.url : `memory-signed://${STYLE_REFERENCES_BUCKET}/${p.source.imagePath}`,
        ownerUserId: p.ownerUserId,
      }));
    },

    async upsertPhotoTags(rows) {
      for (const r of rows) photoTags.set(r.photoUrl, { ...r, tags: [...r.tags] });
    },

    async upsertPhotoEmbeddings(rows) {
      for (const { photoUrl, ...r } of rows)
        photoEmbeddings.set(photoUrl, { ...r, embedding: Float32Array.from(r.embedding) });
    },

    async upsertTextEmbedding(row) {
      textEmbeddings.set(row.unitId, { ...row, embedding: Float32Array.from(row.embedding) });
    },

    async prunePhotoEmbeddings(unitId, keep) {
      let n = 0;
      for (const [url, r] of photoEmbeddings)
        if (r.unitId === unitId && !keep.includes(url)) {
          photoEmbeddings.delete(url);
          n++;
        }
      return n;
    },

    async setPostingPhotos(postingId, photos) {
      const meta = postingMeta.get(postingId);
      if (!meta) throw new Error(`unknown posting ${postingId}`);
      if (photos.length > 0) meta.photos = [...photos];
    },

    async galleryTargets({ source, limit, allow = () => true }) {
      // Newest first; Map order breaks ties (a later insert is newer).
      const candidates = [...postings.values()]
        .map((p, i) => ({ p, i }))
        .filter(({ p }) => {
          const meta = postingMeta.get(p.id)!;
          return (
            p.source === source &&
            meta.photos.length === 0 &&
            meta.url !== "" &&
            p.checks.goneAt === null &&
            p.checks.detailsCheckedAt === null &&
            p.kind !== "not_housing" &&
            !fixtureUnits.has(p.unitId) &&
            units.get(p.unitId)?.status === "active"
          );
        })
        .sort((a, b) => b.p.firstSeenAt - a.p.firstSeenAt || b.i - a.i);
      const urls: string[] = [];
      const seen = new Set<string>();
      for (const { p } of candidates) {
        if (urls.length >= limit) break;
        const url = postingMeta.get(p.id)!.url;
        if (seen.has(url)) continue;
        seen.add(url);
        if (allow(url)) urls.push(url);
      }
      return urls;
    },

    async postingsAtUrl(source, url) {
      const out: GalleryPosting[] = [];
      for (const p of postings.values()) {
        const meta = postingMeta.get(p.id)!;
        if (p.source !== source || meta.url !== url || fixtureUnits.has(p.unitId)) continue;
        out.push({
          id: p.id,
          unitId: p.unitId,
          source: p.source,
          sourceListingId: p.sourceListingId,
          url: meta.url,
          title: meta.title,
          raw: structuredClone(meta.raw),
          photos: [...meta.photos],
          unitNeedsPhoto: units.get(p.unitId)?.primaryPhoto == null,
        });
      }
      return out;
    },

    async markCountsChecked(posting) {
      const p = postings.get(posting.id);
      if (!p) throw new Error(`unknown posting ${posting.id}`);
      p.checks.countsCheckedAt = now();
    },

    async correctPostingCounts(postingId, counts, source) {
      const p = postings.get(postingId);
      if (!p) throw new Error(`unknown posting ${postingId}`);
      const cols: string[] = [];
      for (const k of ["beds", "baths"] as const) {
        const v = counts[k];
        if (v === null) continue;
        p.factsSource[k] = source; // confirmed by the page, changed or not
        if (p[k] !== v) {
          p[k] = v;
          cols.push(k);
        }
      }
      return cols;
    },

    async markFactsChecked(posting) {
      const p = postings.get(posting.id);
      if (!p) throw new Error(`unknown posting ${posting.id}`);
      p.checks.factsCheckedAt = now();
    },

    async markDetailsChecked(posting, outcome) {
      const p = postings.get(posting.id);
      if (!p) throw new Error(`unknown posting ${posting.id}`);
      if (outcome === "gone") p.checks.goneAt = now();
      else p.checks.detailsCheckedAt = now();
    },

    async fillUnit(unitId, f) {
      const u = units.get(unitId);
      if (!u) throw new Error(`unknown unit ${unitId}`);
      const filled: string[] = [];
      const fill = <K extends keyof MemUnit>(
        key: K,
        col: string,
        v: MemUnit[K] | null | undefined,
      ) => {
        if (u[key] === null && v !== null && v !== undefined) {
          u[key] = v;
          filled.push(col);
        }
      };
      const hadStreet = u.street !== null;
      fill("city", "city", f.city);
      fill("beds", "beds", f.beds);
      fill("baths", "baths", f.baths);
      fill("sqft", "sqft", f.sqft);
      fill("street", "street", f.street);
      if (!hadStreet) fill("unit", "unit", f.unit);
      fill("postal", "postal", f.postal);
      if (u.lat === null && u.lon === null && f.lat != null && f.lon != null) {
        u.lat = f.lat;
        u.lon = f.lon;
        filled.push("lat", "lon");
      }
      fill("primaryPhoto", "primary_photo", f.primaryPhoto);
      fill(
        "photoHash",
        "photo_hash",
        f.photoHash == null ? null : BigInt.asUintN(64, f.photoHash),
      );
      if (filled.some((c) => ["beds", "baths", "street", "unit"].includes(c))) refreshFingerprint(u);
      return filled;
    },

    async touchUnit(unitId, p) {
      const u = units.get(unitId);
      if (!u) throw new Error(`unknown unit ${unitId}`);
      u.lastSeenAt = now().getTime();
      u.status = "active";
      if (p.priceCents !== null) u.priceCents = p.priceCents;
      const before = fpFields(u);
      u.street ??= p.street;
      u.unit ??= p.unit;
      u.city ??= p.city;
      u.lat ??= p.location?.lat ?? null;
      u.lon ??= p.location?.lon ?? null;
      u.beds ??= p.beds;
      u.baths ??= p.baths;
      u.sqft ??= p.sqft;
      u.primaryPhoto ??= p.photos[0] ?? null;
      if (fpFields(u) !== before) refreshFingerprint(u);
    },

    async recordMatch(searchId, unitId, distanceMiles) {
      matches.set(`${searchId}|${unitId}`, { searchId, unitId, distanceMiles });
    },

    async startRun(searchId, source) {
      const id = nextId("run");
      const runDate = localRunDate(now());
      runs.set(id, {
        id,
        searchId,
        source,
        runDate,
        status: "running",
        counts: null,
        error: null,
        startedAt: now(),
        finishedAt: null,
      });
      return id;
    },

    async finishRun(runId, status, counts, error) {
      const r = runs.get(runId);
      if (!r) throw new Error(`unknown run ${runId}`);
      r.status = status;
      r.counts = structuredClone(counts);
      r.error = error ?? null;
      r.finishedAt = now();
    },

    async failStaleRuns(source, olderThan) {
      let n = 0;
      for (const r of runs.values())
        if (r.source === source && r.status === "running" && r.startedAt < olderThan) {
          r.status = "failed";
          r.error = INTERRUPTED_RUN_ERROR;
          r.finishedAt = now();
          n++;
        }
      return n;
    },

    async lastOkRun(searchId, source) {
      // Map order is start order, so the last match is the latest attempt.
      let best: MemoryState["runs"][number] | undefined;
      for (const r of runs.values())
        if (r.searchId === searchId && r.source === source && r.status === "ok")
          best = r;
      return best?.counts ? structuredClone(best.counts) : null;
    },

    async ranOkToday(searchId, source) {
      const today = localRunDate(now());
      for (const r of runs.values())
        if (
          r.searchId === searchId &&
          r.source === source &&
          r.runDate === today &&
          r.status === "ok"
        )
          return true;
      return false;
    },

    async markStale(source, notSeenSince, bySource) {
      staleCalls.push({
        source,
        notSeenSince: new Date(notSeenSince),
        ...(bySource ? { bySource: { ...bySource } } : {}),
      });
      const cutoff = (s: ListingSource) => (bySource?.[s] ?? notSeenSince).getTime();
      let count = 0;
      for (const u of units.values()) {
        if (u.status !== "active") continue;
        const own = [...postings.values()].filter((p) => p.unitId === u.id);
        if (!own.some((p) => p.source === source)) continue;
        if (own.some((p) => p.lastSeenAt >= cutoff(p.source))) continue;
        u.status = "possibly_gone";
        count++;
      }
      return count;
    },

    async realUnitsNewestFirst() {
      // Insertion order breaks ties, newest first, like the id tie-break in SQL.
      return [...units.values()]
        .filter((u) => !fixtureUnits.has(u.id))
        .reverse()
        .sort((a, b) => b.firstSeenAt - a.firstSeenAt)
        .map(dedupeUnit);
    },

    async unitById(id) {
      const u = units.get(id);
      return u ? dedupeUnit(u) : null;
    },

    async unitsToSplit(opts = {}) {
      const out: UnitToSplit[] = [];
      for (const u of units.values()) {
        if (fixtureUnits.has(u.id) !== (opts.fixtures ?? false)) continue;
        const own = [...postings.values()]
          .filter((p) => p.unitId === u.id)
          .sort((a, b) => a.firstSeenAt - b.firstSeenAt);
        if (own.length < (opts.minPostings ?? 2)) continue;
        out.push({
          unit: { ...dedupeUnit(u), region: u.region, primaryPhoto: u.primaryPhoto },
          postings: own.map(stored),
        });
      }
      return out;
    },

    async postingsOfUnit(unitId) {
      return [...postings.values()]
        .filter((p) => p.unitId === unitId)
        .sort((a, b) => a.firstSeenAt - b.firstSeenAt)
        .map(stored);
    },

    async postingsToClassify() {
      return [...postings.values()]
        .filter((p) => p.source !== "fixture" && !fixtureUnits.has(p.unitId))
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((p) => ({
          id: p.id,
          unitId: p.unitId,
          title: postingMeta.get(p.id)?.title ?? "",
          housingType: p.housingType,
          kind: p.kind,
          beds: p.beds,
          sqft: p.sqft,
        }));
    },

    async setPostingKind(postingId, kind) {
      const p = postings.get(postingId);
      if (!p) throw new Error(`unknown posting ${postingId}`);
      if (p.kind === kind) return false;
      p.kind = kind;
      dropFingerprint(p.unitId);
      const u = units.get(p.unitId);
      if (u) refreshFingerprint(u);
      return true;
    },

    async unitKind(unitId) {
      return units.has(unitId) ? unitKindOf(unitId) : null;
    },

    async postingsMissingFacts(opts = {}) {
      const out: StoredPosting[] = [];
      const byId = [...postings.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
      for (const p of byId) {
        if (out.length >= (opts.limit ?? Infinity)) break;
        if (p.source === "fixture" || fixtureUnits.has(p.unitId)) continue;
        if (p.beds !== null && p.baths !== null && p.sqft !== null && p.street !== null && p.lat !== null) continue;
        out.push(stored(p));
      }
      return out;
    },

    async fillPostingFacts(postingId, f, source) {
      const p = postings.get(postingId);
      if (!p) throw new Error(`unknown posting ${postingId}`);
      const written: string[] = [];
      // Set when null or of unknown source, as the Postgres function does.
      const open = (key: string, cur: unknown) => cur === null || p.factsSource[key] === undefined;
      const set = (key: string, col: "beds" | "baths" | "sqft" | "street" | "unit") => {
        const v = f[col];
        if (v != null && open(key, p[col])) {
          (p as Record<string, unknown>)[col] = v;
          p.factsSource[key] = source;
          written.push(col);
        }
      };
      for (const k of ["beds", "baths", "sqft", "street", "unit"] as const) set(k, k);
      if (f.lat != null && f.lon != null && ((p.lat === null && p.lon === null) || p.factsSource.pin === undefined)) {
        p.lat = f.lat;
        p.lon = f.lon;
        p.factsSource.pin = source;
        written.push("lat", "lon");
      }
      if (f.photoHash != null && open("photo_hash", p.photoHash)) {
        p.photoHash = BigInt.asUintN(64, f.photoHash);
        p.factsSource.photo_hash = source;
        written.push("photo_hash");
      }
      return written;
    },

    async movePostings(fromUnitId, toUnitId, postingIds) {
      if (!units.has(toUnitId)) throw new Error(`unknown unit ${toUnitId}`);
      let n = 0;
      for (const id of postingIds) {
        const p = postings.get(id);
        if (p && p.unitId === fromUnitId) {
          p.unitId = toUnitId;
          n++;
        }
      }
      return n;
    },

    async unitsWithoutMatches() {
      const matched = new Set([...matches.values()].map((m) => m.unitId));
      const held = new Set([...postings.values()].map((p) => p.unitId));
      return [...units.values()]
        .filter((u) => held.has(u.id) && !matched.has(u.id) && !fixtureUnits.has(u.id) && unitKindOf(u.id) !== "not_housing")
        .map(dedupeUnit);
    },

    async setUnitCounts(unitId, c) {
      const u = units.get(unitId);
      if (!u) throw new Error(`unknown unit ${unitId}`);
      if (c.beds !== null) u.beds = c.beds;
      if (c.baths !== null) u.baths = c.baths;
      if (c.sqft != null) u.sqft = c.sqft;
      refreshFingerprint(u);
    },

    async setUnitLead(unitId, lead) {
      const u = units.get(unitId);
      if (!u) throw new Error(`unknown unit ${unitId}`);
      u.primaryPhoto = lead.primaryPhoto;
      u.photoHash = lead.photoHash === null ? null : BigInt.asUintN(64, lead.photoHash);
      u.priceCents = lead.priceCents;
    },

    async mergeUnits(keepId, dropId) {
      const k = units.get(keepId);
      const d = units.get(dropId);
      if (keepId === dropId) throw new Error("cannot merge a unit into itself");
      if (!k || !d) throw new Error(`unknown unit ${k ? dropId : keepId}`);
      if (fixtureUnits.has(keepId) !== fixtureUnits.has(dropId))
        throw new Error("will not merge a test fixture with a real unit");
      if (unitKindOf(keepId) !== unitKindOf(dropId))
        throw new Error("will not merge units of different kinds");
      const counts: MergeCounts = { postings: 0, matches: 0, reviews: 0 };

      for (const p of postings.values())
        if (p.unitId === dropId) {
          p.unitId = keepId;
          counts.postings++;
        }
      for (const [key, m] of [...matches]) {
        if (m.unitId !== dropId) continue;
        matches.delete(key);
        const kept = matches.get(`${m.searchId}|${keepId}`);
        // The nearer distance wins; null (unknown) loses to any number.
        const distances = [kept?.distanceMiles, m.distanceMiles].filter(
          (x): x is number => x !== null && x !== undefined,
        );
        matches.set(`${m.searchId}|${keepId}`, {
          searchId: m.searchId,
          unitId: keepId,
          distanceMiles: distances.length ? Math.min(...distances) : null,
        });
        counts.matches++;
      }
      for (const r of reviews.filter((x) => x.unitId === dropId)) {
        const i = reviews.indexOf(r);
        reviews.splice(i, 1);
        const kept = reviews.find(
          (x) => x.userId === r.userId && x.unitId === keepId,
        );
        if (kept && kept.decidedAt >= r.decidedAt) continue;
        if (kept) reviews.splice(reviews.indexOf(kept), 1);
        reviews.push({ ...r, unitId: keepId });
        counts.reviews++;
      }

      units.delete(dropId);
      fixtureUnits.delete(dropId);
      // As the foreign keys cascade: the dropped unit's vectors go with it.
      for (const [url, r] of photoEmbeddings) if (r.unitId === dropId) photoEmbeddings.delete(url);
      textEmbeddings.delete(dropId);
      const before = fpFields(k);
      // Fill, never overwrite. A unit number belongs with its street; a hash with its photo.
      const streetsAgree =
        k.street === null || d.street === null || k.street === d.street;
      if (k.street === null) k.street = d.street;
      if (k.unit === null && streetsAgree) k.unit = d.unit;
      k.city ??= d.city;
      k.region ??= d.region;
      k.postal ??= d.postal;
      if (k.lat === null && k.lon === null) {
        k.lat = d.lat;
        k.lon = d.lon;
      }
      k.beds ??= d.beds;
      k.baths ??= d.baths;
      k.sqft ??= d.sqft;
      k.priceCents ??= d.priceCents;
      if (k.primaryPhoto === null && d.primaryPhoto !== null) {
        k.primaryPhoto = d.primaryPhoto;
        k.photoHash = d.photoHash;
      }
      k.fingerprint ??= d.fingerprint;
      k.firstSeenAt = Math.min(k.firstSeenAt, d.firstSeenAt);
      k.lastSeenAt = Math.max(k.lastSeenAt, d.lastSeenAt);
      if (d.status === "active") k.status = "active";
      if (fpFields(k) !== before) refreshFingerprint(k);
      return counts;
    },
  };
}
