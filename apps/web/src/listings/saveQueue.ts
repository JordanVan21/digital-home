import { setDecision } from "./data";

type Decision = "like" | "pass" | null;

const chains = new Map<string, Promise<void>>();
const latest = new Map<string, number>();
let seq = 0;

/**
 * Saves a decision for one apartment, after any earlier save for it has settled.
 * Writes for the same apartment never overlap, and a queued write that has
 * already been replaced by a newer intent is skipped, so the last decision the
 * user made is always the last one written. Shared by the deck and the shortlist.
 */
export function saveDecision(unitId: string, decision: Decision): Promise<void> {
  const mine = ++seq;
  latest.set(unitId, mine);
  const before = chains.get(unitId);
  // Nothing in flight for this apartment: write now. Otherwise wait for it.
  const run = before
    ? before
        .catch(() => undefined)
        .then(() =>
          latest.get(unitId) === mine ? setDecision(unitId, decision) : undefined,
        )
    : Promise.resolve(setDecision(unitId, decision));
  chains.set(unitId, run);
  const done = () => {
    if (chains.get(unitId) === run) {
      chains.delete(unitId);
      latest.delete(unitId);
    }
  };
  run.then(done, done);
  return run;
}

/** Resolves once every queued save has settled (for tests). */
export async function settled(): Promise<void> {
  while (chains.size) await Promise.allSettled([...chains.values()]);
}
