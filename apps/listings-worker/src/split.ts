import { LISTING_FLAGS, type ListingFlag, type NormalizedPosting } from "@house/contracts";
import {
  bedsBathsFromTitle,
  bestMatch,
  contradicts,
  evaluateCriteria,
  hasHouseNumber,
  normalizeStreet,
  reconcileUnitFacts,
  unitFactsFromPostings,
  type PostingFacts,
  type UnitCandidate,
} from "@house/listings";
import type { IngestContext } from "./ingest";
import type { ListingRepository, SearchWithId, StoredPosting, UnitToSplit } from "./repository";

export type SplitGroup = {
  /** The unit this group ends up on: the original for the first group, a new one otherwise (null in a dry run). */
  unitId: string | null;
  postings: { id: string; title: string; priceCents: number | null; photo: boolean }[];
};

export type SplitUnitReport = {
  unitId: string;
  label: string;
  /** groups[0] stays on the unit (its anchor first); each other group becomes a new unit. */
  groups: SplitGroup[];
};

export type SplitCounts = {
  /** Units with 2+ postings that were re-checked. */
  checked: number;
  /** Of those, units whose postings fall into more than one group. */
  split: number;
  /** New units made (0 in a dry run). */
  created: number;
  /** Postings moved to new units (0 in a dry run). */
  moved: number;
  /** Photos fetched and hashed. */
  hashed: number;
  /** Search matches recorded for new units. */
  matches: number;
  /** Units whose unknown beds/baths were filled from their postings' titles. */
  countsSet: number;
  /** Units with postings but no search match (an interrupted split) given their matches. */
  healed: number;
  /** Units that had facts (size, street, pin ...) filled from their postings' own. */
  factsFilled: number;
  /** Units whose known beds/baths/size every (best-sourced) posting contradicts, corrected to theirs (AGE-25). */
  factsCorrected: number;
  /** Known unit facts that every posting contradicts with no source label (or a street): reported, left as they are. */
  conflicts: number;
};

export const emptySplitCounts = (): SplitCounts => ({
  checked: 0, split: 0, created: 0, moved: 0, hashed: 0, matches: 0, countsSet: 0, healed: 0,
  factsFilled: 0, factsCorrected: 0, conflicts: 0,
});

export type SplitResult = {
  dryRun: boolean;
  units: SplitUnitReport[];
  counts: SplitCounts;
  /** Why the pass did not run (another job held a source). */
  stopped?: string;
};

export type SplitDeps = {
  repo: ListingRepository;
  /** Perceptual hash of a photo URL; null when it cannot be fetched or decoded. */
  hashPhoto: IngestContext["hashPhoto"];
  searches: SearchWithId[];
  /** One line per notable event (a unit fact every posting contradicts); defaults to stderr. */
  log?: (line: string) => void;
};

/** Wrap `f` so that calls start at least `gapMs` apart (one at a time). */
export function spaced<A extends unknown[], R>(
  f: (...args: A) => Promise<R>,
  gapMs: number,
  opts: { sleep?: (ms: number) => Promise<void>; clock?: () => number } = {},
): (...args: A) => Promise<R> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const clock = opts.clock ?? Date.now;
  let last = -Infinity;
  let chain: Promise<unknown> = Promise.resolve();
  return (...args) => {
    const run = chain.then(async () => {
      const wait = last + gapMs - clock();
      if (wait > 0) await sleep(wait);
      last = clock();
      return f(...args);
    });
    chain = run.catch(() => {});
    return run;
  };
}

/** The beds and baths the postings' titles agree on; null where they say nothing or disagree. */
function titleCounts(postings: StoredPosting[]): { beds: number | null; baths: number | null } {
  const agreed = (key: "beds" | "baths") => {
    const values = new Set(
      postings.map((p) => bedsBathsFromTitle(p.title)[key]).filter((v): v is number => v !== null),
    );
    return values.size === 1 ? [...values][0]! : null;
  };
  return { beds: agreed("beds"), baths: agreed("baths") };
}

/** How much a posting tells us: a photo counts most, then a price. */
const dataScore = (p: StoredPosting) => (p.photos.length > 0 ? 2 : 0) + (p.priceCents !== null ? 1 : 0);

const pinOf = (p: PostingFacts, u: { lat: number | null; lon: number | null }) => {
  const [lat, lon] = p.lat !== null && p.lon !== null ? [p.lat, p.lon] : [u.lat, u.lon];
  return lat !== null && lon !== null ? { lat, lon } : null;
};

/**
 * A stored posting as ingest would have normalised it, as far as it is known: its own
 * facts, with beds and baths from its title where it has none. Its place is its own pin,
 * else the unit's, and the unit's locality.
 */
function asPosting(p: StoredPosting, u: UnitToSplit["unit"]): NormalizedPosting {
  return {
    source: p.source,
    sourceListingId: p.sourceListingId,
    url: p.url,
    title: p.title,
    priceCents: p.priceCents,
    beds: p.beds ?? bedsBathsFromTitle(p.title).beds,
    baths: p.baths ?? bedsBathsFromTitle(p.title).baths,
    sqft: p.sqft,
    street: p.street,
    unit: p.unit,
    city: u.city,
    region: u.region,
    postal: u.postal,
    location: pinOf(p, u),
    photos: p.photos,
    postedAt: null,
    flags: p.flags.filter((f): f is ListingFlag => (LISTING_FLAGS as readonly string[]).includes(f)),
    raw: p.raw,
    kind: p.kind,
  };
}

/**
 * Re-check every unit holding 2+ postings for unrelated ads (AGE-23, AGE-24). The anchor
 * is the oldest posting with the most data; every other posting is re-checked with the
 * current matchScore against the anchor of each group so far (the unit's own group first)
 * and joins the best one it matches; one that matches none joins the first group whose
 * anchor nothing it says contradicts, and starts a group of its own only when it
 * contradicts them all (AGE-25). A contradiction is what caps matchScore at 0.3 (known,
 * different beds, baths, size, street or unit) or a different kind; missing facts, and a
 * different photo, are not one: the missing positive evidence that keeps ingest from
 * merging never splits an existing unit. Each posting is
 * judged on its own facts (beds, baths, size, street, unit, pin, photo hash) where it has
 * them; beds/baths fall back to its title and then to the unit's, the pin to the unit's,
 * and a missing photo hash is fetched. Each group after the first becomes a new unit built
 * from its postings' facts, with search matches recomputed; the kept unit takes its
 * anchor's photo and price. Reviews stay on the kept unit. Units in `exclude` are never
 * regrouped (a person kept them whole). Afterwards the kept unit's unknown facts are
 * filled from its remaining postings, and a known beds/baths/size the best-sourced
 * postings all contradict is corrected to theirs; one only unlabelled postings contradict
 * (or a street) is only reported.
 *
 * Not one transaction: a unit is created, then the postings are moved onto it, then its
 * matches are recorded. Interrupted, the worst left behind is an empty unit with no
 * matches (invisible in the app); a rerun re-checks what is still on the old unit.
 */
export async function splitUnits(
  deps: SplitDeps,
  opts: { dryRun: boolean; exclude?: string[] },
): Promise<SplitResult> {
  const excluded = new Set(opts.exclude ?? []);
  const { repo } = deps;
  const log = deps.log ?? ((line: string) => console.error(line));
  const counts = emptySplitCounts();
  const reports: SplitUnitReport[] = [];

  /**
   * Fill the unit's unknown facts from what its postings say: their own facts and, for
   * beds/baths, what their titles agree on. A title never overrides listing data. A known
   * beds/baths/size that the best-sourced postings all contradict follows them (AGE-25:
   * `--recheck-counts` corrected the postings); one only unlabelled postings contradict,
   * or a contradicted street, is logged and left.
   */
  const fillFacts = async (u: UnitToSplit["unit"], members: StoredPosting[]) => {
    const { fill, correct, conflicts } = reconcileUnitFacts(u, members);
    for (const c of conflicts) {
      counts.conflicts++;
      log(`unit ${u.id}: ${c.field} is ${c.unit} but every posting says ${c.postings}; left as it is`);
    }
    if (Object.keys(correct).length > 0) {
      counts.factsCorrected++;
      for (const [f, v] of Object.entries(correct)) log(`unit ${u.id}: ${f} ${u[f as keyof typeof correct]} -> ${v} (its postings' own)`);
      if (!opts.dryRun)
        await repo.setUnitCounts(u.id, { beds: correct.beds ?? null, baths: correct.baths ?? null, sqft: correct.sqft ?? null });
    }
    if (Object.keys(fill).length > 0) {
      counts.factsFilled++;
      if (!opts.dryRun) await repo.fillUnit(u.id, fill);
    }
    const t = titleCounts(members);
    const change = {
      beds: u.beds === null && fill.beds === undefined ? t.beds : null,
      baths: u.baths === null && fill.baths === undefined ? t.baths : null,
    };
    if (change.beds === null && change.baths === null) return;
    counts.countsSet++;
    if (!opts.dryRun) await repo.setUnitCounts(u.id, change);
  };

  // Resume an interrupted split: a unit made by split whose postings were moved before
  // its search matches were recorded is invisible. Any unit with postings and no match
  // gets its matches recomputed from its own fields, as ingest would have recorded them.
  for (const u of await repo.unitsWithoutMatches()) {
    const p: NormalizedPosting = {
      source: "craigslist", // any real source; only the unit's own fields matter here
      sourceListingId: `unit:${u.id}`,
      url: "",
      title: "",
      priceCents: u.priceCents,
      beds: u.beds,
      baths: u.baths,
      sqft: u.sqft,
      street: u.street,
      unit: u.unit,
      city: u.city,
      region: null,
      postal: u.postal,
      location: u.lat !== null && u.lon !== null ? { lat: u.lat, lon: u.lon } : null,
      photos: [],
      postedAt: null,
      flags: [],
      raw: null,
    };
    counts.healed++;
    for (const search of deps.searches) {
      const verdict = evaluateCriteria(p, search);
      if (!verdict.keep) continue;
      counts.matches++;
      if (!opts.dryRun) await repo.recordMatch(search.id, u.id, verdict.distanceMiles);
    }
  }

  for (const { unit, postings } of await repo.unitsToSplit({ minPostings: 1 })) {
    if (postings.length === 1) {
      await fillFacts(unit, postings);
      continue;
    }
    counts.checked++;
    // A posting's own street settles identity without its photo; hash only where it cannot.
    const ownStreet = (p: StoredPosting) => p.street !== null && hasHouseNumber(normalizeStreet(p.street));
    const needPhotos = !postings.every(ownStreet);
    const hashes = new Map<string, bigint | null>();
    for (const p of postings) {
      const url = p.photos[0];
      if (p.photoHash !== null) hashes.set(p.id, p.photoHash);
      else if (!url || !needPhotos) hashes.set(p.id, null);
      else if (url === unit.primaryPhoto && unit.photoHash !== null) hashes.set(p.id, unit.photoHash);
      else {
        hashes.set(p.id, await deps.hashPhoto(url));
        counts.hashed++;
      }
    }

    // The anchor stays with the unit, and so do its Likes: one of the unit's own kind first
    // (review minor 2), so a data-rich room ad never turns an apartment's unit into a room.
    const ownKind = (p: StoredPosting) => (p.kind === unit.kind ? 0 : 1);
    const ordered = [...postings].sort(
      (a, b) =>
        ownKind(a) - ownKind(b) ||
        dataScore(b) - dataScore(a) ||
        a.firstSeenAt.getTime() - b.firstSeenAt.getTime(),
    );
    const anchor = ordered[0]!;
    const groups: { anchor: StoredPosting; members: StoredPosting[] }[] = [
      { anchor, members: [anchor] },
    ];
    // Beds/baths: the posting's own, else its title's, else the unit's own (one of its
    // postings' listing data gave them). A title naming other counts still clashes.
    const ownRooms = (p: StoredPosting) => {
      const t = bedsBathsFromTitle(p.title);
      return { beds: p.beds ?? t.beds, baths: p.baths ?? t.baths };
    };
    const rooms = (p: StoredPosting) => {
      const own = ownRooms(p);
      return { beds: own.beds ?? unit.beds, baths: own.baths ?? unit.baths };
    };
    const asCandidate = (a: StoredPosting, i: number, own = false): UnitCandidate => {
      const pin = pinOf(a, unit);
      return {
        id: String(i),
        lat: pin?.lat ?? null,
        lon: pin?.lon ?? null,
        ...(own ? ownRooms(a) : rooms(a)),
        priceCents: a.priceCents,
        sqft: a.sqft,
        photoHash: hashes.get(a.id) ?? null,
        street: a.street,
        unit: a.unit,
      };
    };
    for (const p of postings) {
      if (p === anchor) continue;
      const asp = { ...asPosting(p, unit), ...rooms(p) };
      const hash = hashes.get(p.id) ?? null;
      // A room and an apartment are never one unit, however alike (AGE-27).
      const sameKind = groups.flatMap((g, i) => (g.anchor.kind === p.kind ? [asCandidate(g.anchor, i)] : []));
      const best = bestMatch(asp, hash, sameKind);
      if (best) {
        groups[Number(best.candidate.id)]!.members.push(p);
        continue;
      }
      // No proof it belongs is not proof it does not (AGE-24, AGE-25): a posting joins the
      // first group (the unit's own first) whose anchor nothing it says contradicts, and
      // only one that contradicts every group starts its own. A contradiction is a known,
      // different fact or kind; a different photo is not one. Only the postings' own facts
      // count here: the unit's beds/baths fallback is for grouping identical reposts, never
      // a reason to call one different.
      const own = { ...asp, ...ownRooms(p) };
      const fits = groups.find(
        (g, i) => g.anchor.kind === p.kind && !contradicts(own, asCandidate(g.anchor, i, true)),
      );
      if (fits) fits.members.push(p);
      else groups.push({ anchor: p, members: [p] });
    }
    if (excluded.has(unit.id)) {
      // A person kept it whole: its postings may still fill the unit's unknown facts.
      await fillFacts(unit, postings);
      continue;
    }
    await fillFacts(unit, groups[0]!.members);
    if (groups.length === 1) continue;
    counts.split++;

    const report: SplitUnitReport = {
      unitId: unit.id,
      label: `${unit.street ?? "(no street)"}, ${unit.city ?? unit.postal ?? "?"}`,
      groups: [],
    };
    for (const [i, g] of groups.entries()) {
      let unitId: string | null = i === 0 ? unit.id : null;
      if (i > 0 && !opts.dryRun) {
        // The new unit's facts are its postings' consensus, else the anchor's title.
        const facts = unitFactsFromPostings(g.members);
        const titled = titleCounts(g.members);
        const p: NormalizedPosting = {
          ...asPosting(g.anchor, unit),
          beds: facts.beds ?? titled.beds,
          baths: facts.baths ?? titled.baths,
          sqft: facts.sqft,
          street: facts.street,
          unit: facts.unit,
          location: pinOf(facts, unit),
        };
        unitId = await repo.createUnit(p, null, hashes.get(g.anchor.id) ?? null);
        counts.created++;
        counts.moved += await repo.movePostings(unit.id, unitId, g.members.map((m) => m.id));
        for (const search of deps.searches) {
          const verdict = evaluateCriteria(p, search);
          if (!verdict.keep) continue;
          await repo.recordMatch(search.id, unitId, verdict.distanceMiles);
          counts.matches++;
        }
      }
      report.groups.push({
        unitId,
        postings: g.members.map((m) => ({
          id: m.id,
          title: m.title,
          priceCents: m.priceCents,
          photo: m.photos.length > 0,
        })),
      });
    }
    if (!opts.dryRun && anchor.photos[0])
      await repo.setUnitLead(unit.id, {
        primaryPhoto: anchor.photos[0],
        photoHash: hashes.get(anchor.id) ?? null,
        priceCents: anchor.priceCents ?? unit.priceCents,
      });
    reports.push(report);
  }
  return { dryRun: opts.dryRun, units: reports, counts };
}

/** One block per split unit, biggest first: each group with its postings, then the totals. */
export function formatSplit(r: SplitResult): string {
  const size = (u: SplitUnitReport) => u.groups.reduce((n, g) => n + g.postings.length, 0);
  const blocks = [...r.units]
    .sort((a, b) => size(b) - size(a))
    .map((u) =>
      [
        `${u.label}  ${size(u)} postings -> ${u.groups.length} units  [${u.unitId}]`,
        ...u.groups.flatMap((g, i) =>
          g.postings.map(
            (p, j) =>
              `  ${j === 0 ? (i === 0 ? "keep" : `new${i}`).padEnd(5) : "     "} ${p.priceCents === null ? "$?" : `$${Math.round(p.priceCents / 100)}`}  ${p.photo ? "photo" : "     "}  ${p.title}`,
          ),
        ),
      ].join("\n"),
    );
  const c = r.counts;
  const into = r.units.reduce((n, u) => n + u.groups.length, 0);
  const total = r.dryRun
    ? `dry run: ${c.split} of ${c.checked} units would split into ${into}; ${c.countsSet} units would get beds/baths from titles; ${c.factsFilled} units would get facts from their postings; ${c.factsCorrected} units would get facts corrected to their postings' (${c.conflicts} conflicts left as they are); ${c.healed} units without search matches would get them (${c.hashed} photos hashed); nothing changed`
    : `split ${c.split} of ${c.checked} units: ${c.created} new units, ${c.moved} postings moved, ${c.matches} search matches recorded; ${c.countsSet} units got beds/baths from titles; ${c.factsFilled} units got facts from their postings; ${c.factsCorrected} units got facts corrected to their postings' (${c.conflicts} conflicts left as they are); ${c.healed} units without matches healed (${c.hashed} photos hashed)`;
  return [...blocks, total, ...(r.stopped ? [`stopped: ${r.stopped}`] : [])].join("\n\n");
}
