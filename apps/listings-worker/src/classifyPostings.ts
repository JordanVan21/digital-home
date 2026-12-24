import type { ListingKind } from "@house/contracts";
import { LISTING_KINDS } from "@house/contracts";
import { classifyListing } from "@house/listings";
import type { ListingRepository } from "./repository";

export type ClassifyResult = {
  dryRun: boolean;
  postings: Record<ListingKind, number>;
  /** Units by the kind their postings give them. */
  units: Record<ListingKind, number>;
  /** Postings whose kind this pass changed (in a dry run: would change). */
  changed: number;
  /** Sample titles (distinct, first seen first) of each non-apartment kind. */
  samples: Record<Exclude<ListingKind, "apartment">, string[]>;
};

const zero = (): Record<ListingKind, number> => ({ apartment: 0, room: 0, not_housing: 0 });

/**
 * Classify every stored real posting from its title and housing type (AGE-27) and store the
 * kinds; a unit's kind follows its postings (a database trigger; here derived the same way
 * for the counts). Reads no listing site, so it takes no source lock. Rerunnable: a posting
 * already of the right kind is left alone. A dry run changes nothing.
 */
export async function classifyPostings(
  deps: { repo: ListingRepository },
  opts: { dryRun: boolean; sampleSize?: number },
): Promise<ClassifyResult> {
  const sampleSize = opts.sampleSize ?? 30;
  const result: ClassifyResult = {
    dryRun: opts.dryRun,
    postings: zero(),
    units: zero(),
    changed: 0,
    samples: { room: [], not_housing: [] },
  };
  const unitKinds = new Map<string, ListingKind[]>();
  const seenTitle = new Set<string>();
  for (const p of await deps.repo.postingsToClassify()) {
    const kind = classifyListing({ title: p.title, housingType: p.housingType, beds: p.beds, sqft: p.sqft });
    result.postings[kind]++;
    unitKinds.set(p.unitId, [...(unitKinds.get(p.unitId) ?? []), kind]);
    if (kind !== p.kind) {
      result.changed++;
      if (!opts.dryRun) await deps.repo.setPostingKind(p.id, kind);
    }
    if (kind !== "apartment" && result.samples[kind].length < sampleSize) {
      const key = `${kind}:${p.title.toLowerCase()}`;
      if (!seenTitle.has(key)) {
        seenTitle.add(key);
        result.samples[kind].push(p.title);
      }
    }
  }
  for (const kinds of unitKinds.values())
    result.units[
      kinds.every((k) => k === "not_housing")
        ? "not_housing"
        : kinds.every((k) => k !== "apartment")
          ? "room"
          : "apartment"
    ]++;
  return result;
}

export function formatClassify(r: ClassifyResult): string {
  const row = (label: string, c: Record<ListingKind, number>) =>
    `${label.padEnd(10)}${LISTING_KINDS.map((k) => `${k} ${c[k]}`.padEnd(18)).join("")}`.trimEnd();
  return [
    ...(r.dryRun ? ["(dry run: nothing written)"] : []),
    row("postings", r.postings),
    row("units", r.units),
    `changed   ${r.changed}`,
    ...(["not_housing", "room"] as const).flatMap((k) =>
      r.samples[k].length ? ["", `${k} samples:`, ...r.samples[k].map((t) => `  ${t}`)] : [],
    ),
  ].join("\n");
}
