import { setDecision } from "./data";

export type Decision = "like" | "pass" | null;
export type SaveResult = {
  /** written: saved. skipped: replaced by a newer decision before its turn. failed: not saved. */
  outcome: "written" | "skipped" | "failed";
  /** The decision the server has now (the last one written successfully). */
  confirmed: Decision;
  /** False when a newer save for this apartment is still queued; its result settles things. */
  final: boolean;
};

const chains = new Map<string, Promise<SaveResult>>();
const latest = new Map<string, number>();
const confirmed = new Map<string, Decision>();
/** The latest decision asked for, per apartment, while its saves are still queued or in flight. */
const intents = new Map<string, Decision>();
let seq = 0;

/** Records what the server says about an apartment the first time it's seen. */
export function seedDecision(unitId: string, decision: Decision): void {
  if (!confirmed.has(unitId)) confirmed.set(unitId, decision);
}

/** The server-confirmed decision we know of (null if never seen or unreviewed). */
export const confirmedDecision = (unitId: string): Decision =>
  confirmed.get(unitId) ?? null;

/**
 * Saves a decision for one apartment, after any earlier save for it has settled.
 * Writes for the same apartment never overlap, and a queued write already replaced
 * by a newer intent is skipped, so the last decision the user made is the last one
 * written. Never rejects: callers reconcile to `confirmed` when a final save fails.
 * Shared by the deck, the shortlist and "Review again".
 */
export function saveDecision(unitId: string, decision: Decision): Promise<SaveResult> {
  const mine = ++seq;
  latest.set(unitId, mine);
  intents.set(unitId, decision);
  const result = (outcome: SaveResult["outcome"]): SaveResult => ({
    outcome,
    confirmed: confirmedDecision(unitId),
    final: latest.get(unitId) === mine,
  });
  const write = async (): Promise<SaveResult> => {
    if (latest.get(unitId) !== mine) return result("skipped");
    try {
      await setDecision(unitId, decision);
      confirmed.set(unitId, decision);
      return result("written");
    } catch {
      return result("failed");
    }
  };
  const before = chains.get(unitId);
  // Nothing in flight for this apartment: write now. Otherwise wait for it.
  const run = before ? before.then(write) : write();
  chains.set(unitId, run);
  void run.then(() => {
    if (chains.get(unitId) === run) {
      chains.delete(unitId);
      intents.delete(unitId);
    }
    if (chains.size === 0) for (const cb of [...idleListeners]) cb();
  });
  return run;
}

/**
 * The decision still being saved for an apartment (the latest one asked for), or undefined when
 * nothing is queued for it. A list loaded meanwhile may not show it yet.
 */
export const pendingDecision = (unitId: string): Decision | undefined =>
  chains.has(unitId) ? intents.get(unitId) : undefined;

const idleListeners = new Set<() => void>();

/** True when no save is queued or in flight. */
export const isIdle = (): boolean => chains.size === 0;

/** Calls `cb` each time the save queue drains (every save settled). Returns an unsubscribe. */
export function onIdle(cb: () => void): () => void {
  idleListeners.add(cb);
  return () => void idleListeners.delete(cb);
}

/** Resolves once every queued save has settled (for tests). */
export async function settled(): Promise<void> {
  while (chains.size) await Promise.all([...chains.values()]);
}

/** Forgets everything: on sign-out or an account switch, and in tests. */
export function resetSaveQueue(): void {
  chains.clear();
  latest.clear();
  confirmed.clear();
  intents.clear();
}
