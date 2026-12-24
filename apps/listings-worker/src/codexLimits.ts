/**
 * Codex usage as the CLI records it (AGE-51). `codex exec` prints only token counts; each
 * run's session log, `<sessions>/YYYY/MM/DD/rollout-*.jsonl`, also carries the account's
 * `rate_limits`: `primary` (5-hour window) and `secondary` (weekly), each with
 * `used_percent` and `resets_at` (epoch seconds). Read-only; never throws.
 */
import { readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Limits } from "@house/listings";
import { z } from "zod";

const Window = z.object({ used_percent: z.number(), resets_at: z.number().nullish() });
const RateLimits = z.object({
  limit_id: z.string().nullish(),
  primary: Window.nullish(),
  secondary: Window.nullish(),
});
const TokenUsage = z.object({ total_tokens: z.number() });

type Rollout = { path: string; mtimeMs: number };

const DAY_MS = 86_400_000;
const pad = (n: number) => String(n).padStart(2, "0");

/**
 * Rollout files modified at or after `sinceMs`, newest first. Only day folders from a day
 * before `sinceMs` on are listed (folders are local dates; the day before covers zones).
 */
function rolloutsSince(sessionsDir: string, sinceMs: number): Rollout[] {
  const from = new Date(sinceMs - DAY_MS);
  const fromKey = `${from.getFullYear()}-${pad(from.getMonth() + 1)}-${pad(from.getDate())}`;
  const out: Rollout[] = [];
  const list = (d: string) => {
    try {
      return readdirSync(d);
    } catch {
      return [];
    }
  };
  for (const y of list(sessionsDir).filter((n) => /^\d{4}$/.test(n)))
    for (const m of list(join(sessionsDir, y)).filter((n) => /^\d{2}$/.test(n)))
      for (const d of list(join(sessionsDir, y, m)).filter((n) => /^\d{2}$/.test(n))) {
        if (`${y}-${m}-${d}` < fromKey) continue;
        const dir = join(sessionsDir, y, m, d);
        for (const f of list(dir)) {
          if (!/^rollout-.*\.jsonl$/.test(f)) continue;
          try {
            const mtimeMs = statSync(join(dir, f)).mtimeMs;
            if (mtimeMs >= sinceMs) out.push({ path: join(dir, f), mtimeMs });
          } catch {
            // vanished between listing and stat
          }
        }
      }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Each line of the file parsed as JSON (unreadable lines and files are skipped). */
function jsonLines(path: string): Record<string, unknown>[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line) as unknown;
      if (v && typeof v === "object") out.push(v as Record<string, unknown>);
    } catch {
      // a partly written last line
    }
  }
  return out;
}

const payloadOf = (l: Record<string, unknown>) =>
  (l.payload && typeof l.payload === "object" ? l.payload : {}) as Record<string, unknown>;

/** A window's percent now: 0 once it has reset since the reading. */
const percent = (w: z.infer<typeof Window>, nowMs: number) =>
  w.resets_at != null && w.resets_at * 1000 <= nowMs ? 0 : w.used_percent;

function lastLimits(path: string, nowMs: number): Limits | null {
  const lines = jsonLines(path);
  for (let i = lines.length - 1; i >= 0; i--) {
    const parsed = RateLimits.safeParse(payloadOf(lines[i]!).rate_limits);
    if (!parsed.success) continue;
    const { limit_id, primary, secondary } = parsed.data;
    if ((limit_id && limit_id !== "codex") || !primary || !secondary) continue;
    return { primary: percent(primary, nowMs), secondary: percent(secondary, nowMs) };
  }
  return null;
}

/**
 * The account's Codex usage from the newest rollout file written at or after `sinceMs`,
 * whichever session wrote it. Only for the reading before a run starts (a stale reading
 * errs toward stopping early); readings after a batch come from the run's own rollout
 * (`takeCodexSession`). A file with no reading is passed over. Null when there is none.
 */
export function readCodexRateLimits(sessionsDir: string, sinceMs: number, nowMs: number = Date.now()): Limits | null {
  for (const r of rolloutsSince(sessionsDir, sinceMs)) {
    const limits = lastLimits(r.path, nowMs);
    if (limits) return limits;
  }
  return null;
}

/**
 * The run whose working directory was `cwd` (the batch's fresh directory, as Codex records
 * it: pass its realpath): every rollout written at or after `sinceMs` whose session_meta
 * has that cwd (the run's own, plus any helper agent it spawned). Returns the model, the
 * tokens (summed) and the newest file's last usage reading, then deletes exactly those
 * files: each holds a full copy of the batch's photos. No other file is touched.
 */
export function takeCodexSession(
  sessionsDir: string,
  cwd: string,
  sinceMs: number,
  nowMs: number = Date.now(),
): { model: string | null; tokens: number | null; limits: Limits | null; deleted: string[] } {
  const own = rolloutsSince(sessionsDir, sinceMs).filter((r) => {
    const meta = jsonLines(r.path).find((l) => l.type === "session_meta");
    return !!meta && payloadOf(meta).cwd === cwd;
  });
  let model: string | null = null;
  let tokens: number | null = null;
  let limits: Limits | null = null;
  const deleted: string[] = [];
  try {
    // Newest first: its model and reading win.
    for (const r of own) {
      const lines = jsonLines(r.path);
      let fileTokens: number | null = null;
      let fileModel: string | null = null;
      for (const l of lines) {
        const p = payloadOf(l);
        if (l.type === "turn_context" && typeof p.model === "string") fileModel = p.model;
        if (p.type === "token_count" && p.info && typeof p.info === "object") {
          const usage = TokenUsage.safeParse((p.info as Record<string, unknown>).total_token_usage);
          if (usage.success) fileTokens = usage.data.total_tokens;
        }
      }
      model ??= fileModel;
      if (fileTokens !== null) tokens = (tokens ?? 0) + fileTokens;
      limits ??= lastLimits(r.path, nowMs);
    }
  } finally {
    for (const r of own)
      try {
        unlinkSync(r.path);
        deleted.push(r.path);
      } catch {
        // already gone
      }
  }
  return { model, tokens, limits, deleted };
}
