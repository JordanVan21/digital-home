import type { LatLon } from "@house/contracts";
import {
  judgePlaceCandidates,
  placesQuery,
  type PlaceCandidate,
  type PlaceMatchUnit,
  type PlaceNoMatchReason,
} from "@house/listings";

// `pnpm listings places-match` (AGE-47): give each apartment unit a Google place id, or a
// recorded no_match with a reason. Only the place id and our own match metadata are stored
// (Google Maps Platform terms); ratings and photos are fetched on demand by the `places`
// Edge Function. Idempotent: a unit matched (or found unmatched) within --refresh-days is
// skipped, so a rerun costs no calls.

/** An apartment unit as places-match reads it. */
export type PlacesUnit = PlaceMatchUnit & { id: string };

/** One row of `listing_place_matches`. */
export type PlaceMatchRow = {
  unitId: string;
  status: "matched" | "no_match";
  placeId: string | null;
  displayName: string | null;
  matchedBy: "address" | "distance" | null;
  placeKind: "building" | "address" | null;
  confidence: number | null;
  distanceM: number | null;
  reason: PlaceNoMatchReason | null;
  query: string | null;
  matchedAt: string;
  /** Google's address of the match, for `--audit` output only: the store never writes it. */
  googleAddress?: string | null;
};

export interface PlacesMatchStore {
  /** Real (non-fixture) apartment units, newest first. */
  apartmentUnits(): Promise<PlacesUnit[]>;
  /** When each unit was last matched (or found unmatched). */
  matchedAt(): Promise<Map<string, string>>;
  save(row: PlaceMatchRow): Promise<void>;
}

/** Text Search (New); throws PlacesApiError on a non-retryable failure. */
export type SearchText = (query: string, bias: LatLon | null) => Promise<PlaceCandidate[]>;

export class PlacesApiError extends Error {}

export type PlacesMatchOptions = {
  dryRun: boolean;
  limit?: number;
  refreshDays: number;
  deadlineAt?: number;
  clock?: () => number;
};

export type PlacesMatchResult = {
  dryRun: boolean;
  /** Units due for (re)matching before --limit. */
  due: number;
  selected: number;
  /** Text Search requests made (each billed by Google). */
  calls: number;
  matched: number;
  noMatch: Partial<Record<PlaceNoMatchReason, number>>;
  rows: PlaceMatchRow[];
  stopped?: string;
};

const DAY_MS = 86_400_000;

/** Units with no match row first (newest first), then those whose row is older than refreshDays (oldest first). */
export function unitsDue(
  units: readonly PlacesUnit[],
  matchedAt: ReadonlyMap<string, string>,
  refreshDays: number,
  now: number,
): PlacesUnit[] {
  const fresh: PlacesUnit[] = [];
  const stale: { u: PlacesUnit; at: number }[] = [];
  for (const u of units) {
    const at = matchedAt.get(u.id);
    if (at === undefined) fresh.push(u);
    else if (now - Date.parse(at) > refreshDays * DAY_MS) stale.push({ u, at: Date.parse(at) });
  }
  return [...fresh, ...stale.sort((a, b) => a.at - b.at).map((s) => s.u)];
}

export async function placesMatch(
  deps: { store: PlacesMatchStore; searchText: SearchText },
  opts: PlacesMatchOptions,
): Promise<PlacesMatchResult> {
  const clock = opts.clock ?? Date.now;
  const [units, matchedAt] = await Promise.all([deps.store.apartmentUnits(), deps.store.matchedAt()]);
  const due = unitsDue(units, matchedAt, opts.refreshDays, clock());
  const r: PlacesMatchResult = { dryRun: opts.dryRun, due: due.length, selected: 0, calls: 0, matched: 0, noMatch: {}, rows: [] };
  for (const u of due.slice(0, opts.limit ?? due.length)) {
    if (opts.deadlineAt !== undefined && clock() >= opts.deadlineAt) return { ...r, stopped: "deadline exceeded" };
    r.selected++;
    const query = placesQuery(u);
    let verdict: ReturnType<typeof judgePlaceCandidates>;
    if (query === null) verdict = { status: "no_match", reason: "no_address" };
    else {
      r.calls++;
      try {
        verdict = judgePlaceCandidates(u, await deps.searchText(query, u.location));
      } catch (err) {
        // A bad key, quota or outage: stop, and record nothing for this unit (a rerun retries it).
        return { ...r, stopped: `Places API: ${(err as Error).message}` };
      }
    }
    const row: PlaceMatchRow =
      verdict.status === "matched"
        ? {
            unitId: u.id,
            status: "matched",
            placeId: verdict.placeId,
            displayName: verdict.displayName,
            matchedBy: verdict.matchedBy,
            placeKind: verdict.placeKind,
            confidence: verdict.confidence,
            distanceM: verdict.distanceM,
            reason: null,
            query,
            matchedAt: new Date(clock()).toISOString(),
            googleAddress: verdict.formattedAddress,
          }
        : {
            unitId: u.id,
            status: "no_match",
            placeId: null,
            displayName: null,
            matchedBy: null,
            placeKind: null,
            confidence: null,
            distanceM: null,
            reason: verdict.reason,
            query,
            matchedAt: new Date(clock()).toISOString(),
          };
    if (verdict.status === "matched") r.matched++;
    else r.noMatch[verdict.reason] = (r.noMatch[verdict.reason] ?? 0) + 1;
    r.rows.push(row);
    if (!opts.dryRun) await deps.store.save(row);
  }
  return r;
}

export function formatPlacesMatch(r: PlacesMatchResult): string {
  const rows: [string, number][] = [
    ["due", r.due],
    ["selected", r.selected],
    ["text_search_calls", r.calls],
    ["matched", r.matched],
    ...Object.entries(r.noMatch)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]): [string, number] => [`no_match:${k}`, v]),
  ];
  const width = Math.max(...rows.map(([k]) => k.length)) + 2;
  return [
    ...(r.dryRun ? ["(dry run: nothing written)"] : []),
    ...rows.map(([k, v]) => `${k.padEnd(width)}${v}`),
    ...(r.stopped ? ["", `stopped early: ${r.stopped}`] : []),
  ].join("\n");
}

export type PlacesMatchArgs = { dryRun: boolean; limit?: number; refreshDays: number; audit?: boolean };

/** `places-match [--limit N] [--dry-run] [--refresh-days 30]` (arguments after the command name). */
export function parsePlacesMatchArgs(argv: readonly string[]): PlacesMatchArgs {
  const out: PlacesMatchArgs = { dryRun: false, refreshDays: 30 };
  const int = (flag: string, v: string | undefined, min: number) => {
    const n = Number(v);
    if (v === undefined || !Number.isInteger(n) || n < min) throw new Error(`${flag} needs an integer >= ${min}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--audit") out.audit = true;
    else if (a === "--limit") out.limit = int(a, argv[++i], 0);
    else if (a === "--refresh-days") out.refreshDays = int(a, argv[++i], 0);
    else throw new Error(`places-match: unknown argument ${a} (takes --limit N, --dry-run, --refresh-days N)`);
  }
  return out;
}
