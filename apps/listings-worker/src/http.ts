/**
 * Polite HTTP for scrapers: honest User-Agent, per-host spacing, bounded retries
 * with exponential backoff on 429/5xx/network errors. Never evades blocks.
 */
export const USER_AGENT =
  "DigitalHomeBot/0.1 (+personal apartment search; contact via github.com/JordanVan21/digital-home)";

const DEFAULT_MIN_INTERVAL_MS = 2000;
const RETRY_BACKOFF_MS = [2000, 4000, 8000];
const REQUEST_TIMEOUT_MS = 30_000;

export interface PoliteFetchResult {
  status: number;
  text: string;
  /** Final URL after redirects. */
  url: string;
}

/** Earliest time the next request to each host may start. */
const nextSlotByHost = new Map<string, number>();

export function resetPoliteFetch(): void {
  nextSlotByHost.clear();
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Reserve the next start slot for a host (concurrent callers queue behind each other).
 * Callers mixing different intervals for one host overwrite each other's spacing.
 */
async function waitForSlot(host: string, intervalMs: number): Promise<void> {
  const now = Date.now();
  const start = Math.max(now, nextSlotByHost.get(host) ?? 0);
  nextSlotByHost.set(host, start + intervalMs);
  if (start > now) await sleep(start - now);
}

const retryable = (status: number) => status === 429 || status >= 500;

export async function politeFetch(
  url: string,
  opts: { minIntervalMs?: number } = {},
): Promise<PoliteFetchResult> {
  const interval = opts.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const host = new URL(url).host;

  for (let attempt = 0; ; attempt++) {
    await waitForSlot(host, interval);
    try {
      const res = await fetch(url, {
        headers: {
          "user-agent": USER_AGENT,
          accept: "text/html,application/json",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const result = {
        status: res.status,
        text: await res.text(),
        url: res.url || url,
      };
      if (!retryable(res.status) || attempt >= RETRY_BACKOFF_MS.length)
        return result;
    } catch (err) {
      if (attempt >= RETRY_BACKOFF_MS.length) throw err;
    }
    await sleep(RETRY_BACKOFF_MS[attempt]!);
  }
}
