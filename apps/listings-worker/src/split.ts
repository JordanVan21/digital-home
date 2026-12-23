import { LISTING_FLAGS, type ListingFlag, type NormalizedPosting } from "@house/contracts";
import { bestMatch, evaluateCriteria, type UnitCandidate } from "@house/listings";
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
  /** Address-less units with 2+ postings that were re-checked. */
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
};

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

/** How much a posting tells us: a photo counts most, then a price. */
const dataScore = (p: StoredPosting) => (p.photos.length > 0 ? 2 : 0) + (p.priceCents !== null ? 1 : 0);

/**
 * A stored posting as ingest would have normalised it, as far as it is known. A posting
 * keeps no beds, baths, size or street of its own, so those are unknown; its place is
 * the unit's pin and locality (every posting on the unit was matched to that pin).
 */
function asPosting(p: StoredPosting, u: UnitToSplit["unit"]): NormalizedPosting {
  return {
    source: p.source,
    sourceListingId: p.sourceListingId,
    url: p.url,
    title: p.title,
    priceCents: p.priceCents,
    beds: null,
    baths: null,
    sqft: null,
    street: null,
    unit: null,
    city: u.city,
    region: u.region,
    postal: u.postal,
    location: u.lat !== null && u.lon !== null ? { lat: u.lat, lon: u.lon } : null,
    photos: p.photos,
    postedAt: null,
    flags: p.flags.filter((f): f is ListingFlag => (LISTING_FLAGS as readonly string[]).includes(f)),
    raw: p.raw,
  };
}

/**
 * Undo AGE-23's bad merges: units without an address identity whose postings were
 * joined only by a shared city-level pin (a pin fingerprint, or pin + price). For each,
 * the anchor is the oldest posting with the most data; every other posting is re-checked
 * with the current matchScore against the anchor of each group so far (the unit's own
 * group first) and joins the best one it matches, else starts a group of its own. As a
 * posting has no street of its own, only a photo match can keep it. Each group after the
 * first becomes a new unit built from its anchor, with search matches recomputed; the
 * kept unit takes its anchor's photo and price. Reviews stay on the kept unit.
 *
 * Not one transaction: a unit is created, then the postings are moved onto it, then its
 * matches are recorded. Interrupted, the worst left behind is an empty unit with no
 * matches (invisible in the app); a rerun re-checks what is still on the old unit.
 */
export async function splitUnits(deps: SplitDeps, opts: { dryRun: boolean }): Promise<SplitResult> {
  const { repo } = deps;
  const counts: SplitCounts = { checked: 0, split: 0, created: 0, moved: 0, hashed: 0, matches: 0 };
  const reports: SplitUnitReport[] = [];

  for (const { unit, postings } of await repo.unitsToSplit()) {
    counts.checked++;
    const hashes = new Map<string, bigint | null>();
    for (const p of postings) {
      const url = p.photos[0];
      if (!url) hashes.set(p.id, null);
      else if (url === unit.primaryPhoto && unit.photoHash !== null) hashes.set(p.id, unit.photoHash);
      else {
        hashes.set(p.id, await deps.hashPhoto(url));
        counts.hashed++;
      }
    }

    const ordered = [...postings].sort(
      (a, b) => dataScore(b) - dataScore(a) || a.firstSeenAt.getTime() - b.firstSeenAt.getTime(),
    );
    const anchor = ordered[0]!;
    const groups: { anchor: StoredPosting; members: StoredPosting[] }[] = [
      { anchor, members: [anchor] },
    ];
    const asCandidate = (a: StoredPosting, i: number): UnitCandidate => ({
      id: String(i),
      lat: unit.lat,
      lon: unit.lon,
      beds: null,
      baths: null,
      priceCents: a.priceCents,
      sqft: null,
      photoHash: hashes.get(a.id) ?? null,
      street: null,
      unit: null,
    });
    for (const p of postings) {
      if (p === anchor) continue;
      const best = bestMatch(
        asPosting(p, unit),
        hashes.get(p.id) ?? null,
        groups.map((g, i) => asCandidate(g.anchor, i)),
      );
      if (best) groups[Number(best.candidate.id)]!.members.push(p);
      else groups.push({ anchor: p, members: [p] });
    }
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
        const p = asPosting(g.anchor, unit);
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
    ? `dry run: ${c.split} of ${c.checked} units would split into ${into} (${c.hashed} photos hashed); nothing changed`
    : `split ${c.split} of ${c.checked} units: ${c.created} new units, ${c.moved} postings moved, ${c.matches} search matches recorded (${c.hashed} photos hashed)`;
  return [...blocks, total, ...(r.stopped ? [`stopped: ${r.stopped}`] : [])].join("\n\n");
}
