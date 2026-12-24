import { useCallback, useEffect, useRef, useState } from "react";
import { Activity } from "lucide-react";
import { latestRuns, type RunSummary as Run } from "./data";
import {
  count,
  dayBefore,
  onDay,
  pacificDay,
  pacificHour,
  plural,
  SOURCE_ORDER,
  ZONE,
  sourceLabel,
} from "./format";
import { Popover } from "./Popover";

export type Tone = "neutral" | "caution" | "running" | "none";

export type RunLine = {
  source: string;
  name: string;
  tone: Tone;
  line: string;
  /** "Hasn't run today…", shown above the line when the source missed today. */
  stale: string | null;
  countLine: string | null;
  problems: string[];
  details: string | null;
};

const STALE_TEXT = "Hasn't run today. The Mac may have been asleep or off.";

/** "this morning" / "today" (a run started after noon) / "yesterday" / "on Mon, Dec 21". */
function dayWords(run: Run, now: Date): string {
  const today = pacificDay(now);
  if (run.runDate === today) {
    if (run.startedAt && pacificHour(new Date(run.startedAt)) >= 12)
      return "today";
    return "this morning";
  }
  if (run.runDate === dayBefore(today)) return "yesterday";
  return onDay(run.runDate);
}

const reasonText = (error: string | null) => {
  if (!error?.trim()) return "no reason given";
  const t = error.trim().replace(/\.+$/, "");
  return t.charAt(0).toLowerCase() + t.slice(1);
};
const failedReason = (error: string | null) => {
  const t = (error ?? "").trim().toLowerCase();
  if (t.startsWith("suspiciously few results"))
    return "it found far fewer ads than usual";
  if (t.startsWith("deadline exceeded")) return "it took too long and was stopped";
  return "something went wrong";
};

/**
 * Pacific weekdays (0 = Sunday) a source runs on; a source not listed runs every day.
 * Mirrors the default CHROME_SCRAPE_DAYS (Mon,Thu) in daily-scrape.sh (AGE-42).
 */
export const SOURCE_DAYS: Partial<Record<string, number[]>> = {
  zillow: [1, 4],
  apartments_com: [1, 4],
};
const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const weekdayOf = (day: string) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
};

/** A twice-weekly source's latest scheduled day that is over (its day after 9 AM, or earlier). */
function lastDueDay(days: number[], now: Date): string {
  let day = pacificDay(now);
  if (pacificHour(now) < 9) day = dayBefore(day);
  while (!days.includes(weekdayOf(day))) day = dayBefore(day);
  return day;
}

/**
 * True when the source missed its latest scheduled run: a daily source whose latest run
 * is before today, past 9 AM Pacific; a twice-weekly one that has not run since its last
 * scheduled day.
 */
export function missedToday(run: Run, now: Date): boolean {
  const days = SOURCE_DAYS[run.source];
  if (days) return run.runDate < lastDueDay(days, now);
  return run.runDate < pacificDay(now) && pacificHour(now) >= 9;
}

/** A twice-weekly source that is not due today counts as current with an older run. */
const notDueToday = (run: Run, now: Date) => {
  const days = SOURCE_DAYS[run.source];
  return !!days && !days.includes(weekdayOf(pacificDay(now)));
};

function staleText(run: Run, now: Date): string {
  const days = SOURCE_DAYS[run.source];
  if (!days) return STALE_TEXT;
  return `Missed its ${WEEKDAY_NAMES[weekdayOf(lastDueDay(days, now))]} check. The Mac may have been asleep or off.`;
}

/** Plain-words description of one source's latest run. */
export function describeRun(run: Run, now: Date): RunLine {
  const day = dayWords(run, now);
  let tone: Tone = "neutral";
  let line: string;
  let details: string | null = null;
  const c = run.counts;
  if (run.status === "running") {
    tone = "running";
    line = "Checking now…";
  } else if (run.status === "skipped") {
    tone = "caution";
    line = `Skipped ${day}: ${reasonText(run.error)}`;
  } else if (run.status === "failed") {
    tone = "caution";
    line = `Didn't finish ${day}: ${failedReason(run.error)}. Your apartments weren't changed.`;
    details = run.error;
  } else {
    const n = c?.new ?? 0;
    line = n ? `Ran ${day}: ${count(n)} new` : `Ran ${day}: nothing new`;
  }
  let countLine: string | null = null;
  const problems: string[] = [];
  if (c && (run.status === "ok" || run.status === "failed")) {
    const filtered = Object.values(c.filtered ?? {}).reduce(
      (a, b) => a + (b ?? 0),
      0,
    );
    const parts = [
      c.found ? `${count(c.found)} ads checked` : "",
      c.updated ? `${count(c.updated)} updated` : "",
      c.merged ? `${count(c.merged)} matched to apartments already here` : "",
      filtered ? `${count(filtered)} didn't fit your search` : "",
    ].filter(Boolean);
    countLine = parts.length ? parts.join(" · ") : null;
    if (c.parseFailures)
      problems.push(
        c.parseFailures === 1
          ? "1 ad couldn't be read"
          : `${count(c.parseFailures)} ads couldn't be read`,
      );
    if (c.gaps?.supplement_failed)
      problems.push("Some extra results couldn't be loaded");
    if (c.gaps?.band_saturated)
      problems.push(
        `Too many ads at one price; up to ${count(c.gaps.band_saturated)} may be missing`,
      );
    if (c.skippedDetails)
      problems.push(
        `${plural(c.skippedDetails, "ad was", "ads were")} saved without full details`,
      );
  }
  return {
    source: run.source,
    name: sourceLabel(run.source),
    tone,
    line,
    stale: run.status !== "running" && missedToday(run, now) ? staleText(run, now) : null,
    countLine,
    problems,
    details,
  };
}

/** Sources in display order; a source with no run is left out. */
export function orderRuns(runs: Run[]): Run[] {
  return [...runs].sort(
    (a, b) =>
      SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source),
  );
}

/** The header pill: worst status wins. */
export function headerStatus(
  runs: Run[] | null,
  now: Date,
  failedToLoad = false,
): { tone: Tone; text: string } {
  if (failedToLoad) return { tone: "none", text: "Status unavailable" };
  if (!runs || runs.length === 0) return { tone: "none", text: "Not run yet" };
  const today = pacificDay(now);
  if (runs.some((r) => r.status === "running"))
    return { tone: "running", text: "Checking now…" };
  if (runs.some((r) => r.status === "failed"))
    return { tone: "caution", text: "Last check had a problem" };
  if (runs.some((r) => missedToday(r, now)))
    return { tone: "caution", text: "Not updated today" };
  if (runs.some((r) => r.status === "skipped" && r.runDate === today))
    return { tone: "caution", text: "Partly updated this morning" };
  if (runs.every((r) => r.status === "ok" && (r.runDate === today || notDueToday(r, now))))
    return { tone: "neutral", text: "Updated this morning" };
  // Before 9 AM, yesterday's run is still the latest one expected.
  const latest = runs.map((r) => r.runDate).sort().at(-1)!;
  return {
    tone: "neutral",
    text: `Updated ${latest === dayBefore(today) ? "yesterday" : onDay(latest)}`,
  };
}

const SCHEDULE_WINDOW_MS = 26 * 60 * 60 * 1000;

function lastFinished(runs: Run[] | null): Date | undefined {
  return (runs ?? [])
    .filter((r) => r.status !== "skipped" && r.finishedAt)
    .map((r) => new Date(r.finishedAt!))
    .filter((d) => !Number.isNaN(d.getTime()))
    .sort((a, b) => b.getTime() - a.getTime())[0];
}

/** True when a run finished within 26 hours, so the 8 AM schedule is credible. */
export function schedulePromised(runs: Run[] | null, now: Date): boolean {
  const ended = lastFinished(runs);
  return !!ended && now.getTime() - ended.getTime() <= SCHEDULE_WINDOW_MS;
}

/**
 * The line under "Daily check": the 8 AM schedule is promised only when the latest
 * finished run (any status but skipped) ended within 26 hours; else just when it last ran.
 */
export function scheduleNote(runs: Run[] | null, now: Date): string {
  const ended = lastFinished(runs);
  if (!ended) return neverRan();
  if (schedulePromised(runs, now)) return "Runs every morning at 8 AM.";
  const part = new Map(
    new Intl.DateTimeFormat("en-US", {
      timeZone: ZONE,
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })
      .formatToParts(ended)
      .map((p) => [p.type, p.value]),
  );
  const time = `${part.get("hour")}:${part.get("minute")} ${part.get("dayPeriod")}`;
  return `Last checked ${part.get("month")} ${part.get("day")}, ${time}.`;
}

export const neverRan = () => "Not run yet.";

/** Runs for a search, loaded once and again on demand when older than 60 s. */
export function useRuns(searchId: string) {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [failed, setFailed] = useState(false);
  const loadedAt = useRef(0);
  const load = useCallback(async () => {
    loadedAt.current = Date.now();
    try {
      setRuns(await latestRuns(searchId));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [searchId]);
  useEffect(() => {
    void load();
  }, [load]);
  const refreshIfOld = useCallback(() => {
    if (Date.now() - loadedAt.current > 60000) void load();
  }, [load]);
  return { runs, failed, reload: load, refreshIfOld };
}

function Dot({ tone }: { tone: Tone }) {
  if (tone === "none") return null;
  return <span className={`run-dot ${tone}`} aria-hidden="true" />;
}

/** The list of sources and what their latest check did. */
export function RunList({
  runs,
  failed,
  onRetry,
  now = new Date(),
  compact = false,
}: {
  runs: Run[] | null;
  failed: boolean;
  onRetry: () => void;
  now?: Date;
  compact?: boolean;
}) {
  if (failed)
    return (
      <div className="run-list">
        <p>Couldn't load the scraper status.</p>
        <button className="glass-button pill-button" onClick={onRetry}>
          Try again
        </button>
      </div>
    );
  if (!runs) return <p className="run-list muted">Loading…</p>;
  if (runs.length === 0)
    return <p className="run-list muted">{neverRan()}</p>;
  return (
    <div className={`run-list${compact ? " compact" : ""}`}>
      {orderRuns(runs).map((run) => {
        const d = describeRun(run, now);
        return (
          <section key={d.source} className="run-source">
            {!compact && <h3>{d.name}</h3>}
            {d.stale && (
              <p className="run-line">
                <Dot tone="caution" />
                <span className="caution-text">{d.stale}</span>
              </p>
            )}
            <p className="run-line">
              <Dot tone={d.tone} />
              <span className={d.tone === "caution" ? "caution-text" : ""}>
                {compact ? `${d.name}: ${d.line}` : d.line}
              </span>
            </p>
            {!compact && d.countLine && (
              <p className="run-counts">{d.countLine}</p>
            )}
            {!compact &&
              d.problems.map((p) => (
                <p key={p} className="run-problem caution-text">
                  {p}
                </p>
              ))}
            {!compact && d.details && (
              <details className="run-details">
                <summary>Details</summary>
                <p>{d.details}</p>
              </details>
            )}
          </section>
        );
      })}
    </div>
  );
}

/** Header status pill that opens the "Daily check" popover. */
export function RunStatus({
  runs,
  failed,
  onRetry,
  onOpen,
}: {
  runs: Run[] | null;
  failed: boolean;
  onRetry: () => void;
  onOpen: () => void;
}) {
  const now = new Date();
  const status = runs || failed ? headerStatus(runs, now, failed) : null;
  return (
    <Popover
      className="run-popover"
      label="Daily check"
      onOpen={onOpen}
      trigger={(props) => (
        <button
          {...props}
          className="status-pill glass-inset"
          aria-label={status ? `Daily check: ${status.text}` : "Daily check"}
          title={status?.text ?? "Daily check"}
        >
          {status ? <Dot tone={status.tone} /> : <Activity size={15} />}
          <span>{status?.text ?? "Daily check"}</span>
        </button>
      )}
    >
      <h2>Daily check</h2>
      <p className="muted">{scheduleNote(runs, now)}</p>
      <RunList runs={runs} failed={failed} onRetry={onRetry} now={now} />
    </Popover>
  );
}
