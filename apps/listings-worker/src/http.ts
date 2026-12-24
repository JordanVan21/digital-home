/**
 * Polite HTTP for scrapers: honest User-Agent, per-host spacing, bounded retries
 * with exponential backoff on 429/5xx/network errors. Never evades blocks.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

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
  return politeRequest(url, opts, "text/html,application/json", async (res) => ({
    status: res.status,
    text: await res.text(),
    url: res.url || url,
  }));
}

export interface PoliteBytesResult {
  status: number;
  body: Buffer;
  contentType: string | null;
}

/** `politeFetch` for a binary resource (a listing photo, AGE-50): same spacing, retries and User-Agent. */
export async function politeFetchBytes(
  url: string,
  opts: { minIntervalMs?: number } = {},
): Promise<PoliteBytesResult> {
  return politeRequest(url, opts, "image/*", async (res) => ({
    status: res.status,
    body: Buffer.from(await res.arrayBuffer()),
    contentType: res.headers.get("content-type"),
  }));
}

async function politeRequest<T extends { status: number }>(
  url: string,
  opts: { minIntervalMs?: number },
  accept: string,
  read: (res: Response) => Promise<T>,
): Promise<T> {
  const interval = opts.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const host = new URL(url).host;

  for (let attempt = 0; ; attempt++) {
    await waitForSlot(host, interval);
    try {
      const res = await fetch(url, {
        headers: {
          "user-agent": USER_AGENT,
          accept,
        },
        redirect: "follow",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const result = await read(res);
      if (!retryable(res.status) || attempt >= RETRY_BACKOFF_MS.length)
        return result;
    } catch (err) {
      if (attempt >= RETRY_BACKOFF_MS.length) throw err;
    }
    await sleep(RETRY_BACKOFF_MS[attempt]!);
  }
}

// ---------------------------------------------------------------------------------------
// Image fetches from URLs anyone may have supplied (collection links; AGE-51, Task 8).

/** Largest image `safeFetchImage` downloads. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Redirects `safeFetchImage` follows, each re-validated. */
export const MAX_IMAGE_REDIRECTS = 3;

export type ResolvedAddress = { address: string; family: 4 | 6 };

/** Addresses no fetch of a user-supplied URL may reach (IPv4 and IPv6). */
const blocked = (() => {
  const b = new BlockList();
  for (const [net, bits] of [
    ["0.0.0.0", 8], // "this" network
    ["10.0.0.0", 8],
    ["100.64.0.0", 10], // CGNAT
    ["127.0.0.0", 8],
    ["169.254.0.0", 16], // link-local, cloud metadata
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4], // multicast
    ["240.0.0.0", 4], // reserved, broadcast
  ] as const)
    b.addSubnet(net, bits, "ipv4");
  for (const [net, bits] of [
    ["::", 128],
    ["::1", 128],
    ["::", 96], // IPv4-compatible (deprecated)
    ["64:ff9b::", 96], // NAT64
    ["64:ff9b:1::", 48], // local-use NAT64
    ["2001::", 32], // Teredo
    ["2002::", 16], // 6to4
    ["100::", 64],
    ["2001:db8::", 32],
    ["fc00::", 7], // ULA
    ["fe80::", 10], // link-local
    ["fec0::", 10],
    ["ff00::", 8], // multicast
  ] as const)
    b.addSubnet(net, bits, "ipv6");
  return b;
})();

/** The IPv4 address inside an IPv4-mapped IPv6 one (`::ffff:a.b.c.d` or `::ffff:7f00:1`). */
function mappedV4(ip: string): string | null {
  const m = /^::ffff:(.+)$/i.exec(ip);
  if (!m) return null;
  if (isIP(m[1]!) === 4) return m[1]!;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(m[1]!);
  if (!hex) return null;
  const hi = parseInt(hex[1]!, 16);
  const lo = parseInt(hex[2]!, 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** True for a public unicast address; false for private, loopback, link-local, CGNAT, multicast, ULA or no IP. */
export function isPublicAddress(ip: string): boolean {
  const v4 = mappedV4(ip);
  if (v4) return isPublicAddress(v4);
  const family = isIP(ip);
  if (family === 0) return false;
  return !blocked.check(ip, family === 4 ? "ipv4" : "ipv6");
}

export type ImageHopResult = {
  status: number;
  /** A redirect's Location header. */
  location: string | null;
  contentType: string | null;
  /** The body of a 200 image (null otherwise, or when cut off). */
  body: Buffer | null;
  /** The body was over the limit (by Content-Length or as it streamed); the download was stopped. */
  tooLarge: boolean;
};

/** One request to `url`, connecting only to `pinned`. */
export type ImageHop = (url: URL, pinned: ResolvedAddress, maxBytes: number) => Promise<ImageHopResult>;

export type SafeImageResult = {
  status: number;
  body: Buffer;
  contentType: string | null;
  /** Set when the URL or its answer broke a rule: nothing was (or will be) used. */
  refused?: string;
};

const refuse = (refused: string): SafeImageResult => ({ status: 0, body: Buffer.alloc(0), contentType: null, refused });

async function lookupAll(host: string): Promise<ResolvedAddress[]> {
  const all = await dnsLookup(host, { all: true, verbatim: true });
  return all.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
}

/** The real hop: https to the pinned address (SNI and certificate checked against the host name). */
const httpsHop: ImageHop = (url, pinned, maxBytes) =>
  new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const req = httpsRequest(
      {
        host,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        ...(isIP(host) ? {} : { servername: host }),
        headers: { "user-agent": USER_AGENT, accept: "image/*" },
        // Every connection goes to the address that was validated: DNS cannot rebind it.
        lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) =>
          o?.all ? cb(null, [{ address: pinned.address, family: pinned.family }]) : cb(null, pinned.address, pinned.family)) as never,
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentType = (res.headers["content-type"] as string | undefined) ?? null;
        const location = (res.headers.location as string | undefined) ?? null;
        const done = (r: Partial<ImageHopResult>) =>
          resolve({ status, location, contentType, body: null, tooLarge: false, ...r });
        if (status !== 200 || !contentType || !/^image\//i.test(contentType.trim())) {
          res.resume();
          return done({});
        }
        const declared = Number(res.headers["content-length"]);
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.destroy();
          return done({ tooLarge: true });
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) {
            res.destroy();
            done({ tooLarge: true });
          } else chunks.push(c);
        });
        res.on("end", () => done({ body: Buffer.concat(chunks) }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`timed out after ${REQUEST_TIMEOUT_MS} ms`)));
    // The socket timeout is per idle gap; a slow-drip body also gets a total deadline.
    const total = setTimeout(() => req.destroy(new Error(`no answer within ${2 * REQUEST_TIMEOUT_MS} ms`)), 2 * REQUEST_TIMEOUT_MS);
    req.on("close", () => clearTimeout(total));
    req.on("error", reject);
    req.end();
  });

/**
 * Fetch an image from a URL that may come from a user (a pasted link) without letting it
 * reach the Mac's own network. https only, no credentials in the URL; the host's addresses
 * must all be public (no private, loopback, link-local, CGNAT, multicast or ULA) and the
 * connection goes to the validated address; at most 3 redirects, each checked the same
 * way; the answer must be image/* of at most 10 MB. A broken rule returns `refused` (never
 * retried); other statuses pass through (404, 429…); network errors throw. Polite: per-host
 * spacing and the honest User-Agent, no retries.
 */
export async function safeFetchImage(
  url: string,
  opts: {
    resolve?: (host: string) => Promise<ResolvedAddress[]>;
    hop?: ImageHop;
    maxBytes?: number;
    minIntervalMs?: number;
  } = {},
): Promise<SafeImageResult> {
  const resolveHost = opts.resolve ?? lookupAll;
  const hop = opts.hop ?? httpsHop;
  const maxBytes = opts.maxBytes ?? MAX_IMAGE_BYTES;
  let current: URL;
  try {
    current = new URL(url);
  } catch {
    return refuse("not a valid URL");
  }
  for (let redirects = 0; ; redirects++) {
    if (current.protocol !== "https:") return refuse(`only https URLs are fetched (got ${current.protocol})`);
    if (current.username || current.password) return refuse("URL carries credentials");
    const host = current.hostname.replace(/^\[|\]$/g, "");
    let pinned: ResolvedAddress;
    if (isIP(host)) pinned = { address: host, family: isIP(host) === 6 ? 6 : 4 };
    else {
      const addresses = await resolveHost(host);
      if (addresses.length === 0) return refuse(`${host}: no address`);
      const bad = addresses.find((a) => !isPublicAddress(a.address));
      if (bad) return refuse(`${host}: ${bad.address} is not a public address`);
      pinned = addresses[0]!;
    }
    if (!isPublicAddress(pinned.address)) return refuse(`${host}: ${pinned.address} is not a public address`);
    await waitForSlot(current.host, opts.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS);
    const res = await hop(current, pinned, maxBytes);
    if ([301, 302, 303, 307, 308].includes(res.status) && res.location) {
      if (redirects >= MAX_IMAGE_REDIRECTS) return refuse(`more than ${MAX_IMAGE_REDIRECTS} redirects`);
      try {
        current = new URL(res.location, current);
      } catch {
        return refuse("redirect to an invalid URL");
      }
      continue;
    }
    if (res.tooLarge) return refuse(`image over ${maxBytes / (1024 * 1024)} MB`);
    if (res.status !== 200) return { status: res.status, body: Buffer.alloc(0), contentType: res.contentType };
    if (!res.contentType || !/^image\//i.test(res.contentType.trim()) || !res.body)
      return refuse(`not an image (${res.contentType ?? "no content type"})`);
    return { status: 200, body: res.body, contentType: res.contentType };
  }
}
