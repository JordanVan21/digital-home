/**
 * Floor plans from a building's own website (spec §4.1a, option A; Task 1).
 *
 * Generic across leasing-site patterns rather than per-vendor scrapers:
 * 1. Every image reference on a page becomes a candidate: <img> src / data-src / srcset,
 *    lazy-load and background-image elements, links to image files, <source srcset>,
 *    og:image, and image URLs inside inline scripts (RentCafe / Entrata / RealPage JSON).
 * 2. Each candidate gets its "card": the smallest ancestor (<= 4,000 chars of text) whose
 *    text names a bed count (Studio, 1 Bed, One Bedroom...). The card gives the plan
 *    name, beds, baths and sqft.
 * 3. `classifyCandidate` keeps only plan images: logos, icons, hero banners, maps,
 *    badges, placeholders and room/amenity photos are excluded by alt text, filename and
 *    URL path; a plan needs a floor-plan signal (URL path or alt says floor plan / fp) or a
 *    card with beds plus a plan-ish container or a filename matching the plan name.
 * 4. Candidates group into plans by name; each plan keeps its images largest first,
 *    deduplicated by normalised URL (query, WxH size segments and @2x stripped).
 * Plain HTTP first (`fetchSiteFloorplans`); the Chrome fallback (sweep.ts) runs the
 * site-plans-* snippets, which return compact rows for `plansFromSnippetRows`.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { NodeType, parse, type HTMLElement, type Node } from "node-html-parser";
import { isPublicAddress, politeFetch } from "../http";
import type { UnitType } from "./shortlist";

export type PlanCard = { name: string; text: string };
export type PlanCandidate = {
  url: string;
  alt: string;
  /** Container class/id names (and, for script URLs, the text just before the URL). */
  hints: string;
  card: PlanCard | null;
  from: "img" | "bg" | "link" | "meta" | "script" | "snippet";
  /** Size rank for choosing the best copy (largest declared width wins). */
  rank: number;
};
export type SitePlan = {
  name: string;
  beds: number | null;
  baths: number | null;
  sqft: number | null;
  sqftMax: number | null;
  /** Plan image URLs, best (largest) first, one per distinct drawing URL. */
  images: string[];
  /** Page the plan was read from. */
  page?: string;
};
export type PlanImage = { url: string; usedBy: string[]; hash?: string };

const BED_RE = /\bstudio\b|\b\d+(?:\.\d)?\s*(?:bed(?:room)?s?|bdrm?|bd|br)\b|\b(?:one|two|three|four)[\s-]+bed(?:room)?s?\b|\bjr\.?\s*1\b/i;
const WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4 };

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const decode = (s: string) =>
  s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#x2F;/gi, "/");
export const normName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Beds (studio = 0), baths and sqft from a card's text. */
export function parseCardText(text: string): { beds: number | null; baths: number | null; sqft: number | null; sqftMax: number | null } {
  const t = squash(text);
  let beds: number | null = null;
  const b = /\b(\d+(?:\.\d)?)\s*(?:bed(?:room)?s?|bdrm?|bd|br)\b/i.exec(t);
  const w = /\b(one|two|three|four)[\s-]+bed(?:room)?s?\b/i.exec(t);
  if (b) beds = Number(b[1]);
  else if (w) beds = WORDS[w[1]!.toLowerCase()]!;
  else if (/\bstudio\b/i.test(t)) beds = 0;
  const ba = /\b(\d+(?:\.\d)?)\s*(?:bath(?:room)?s?|ba)\b/i.exec(t);
  const num = (s: string) => Number(s.replace(/,/g, ""));
  let sqft: number | null = null;
  let sqftMax: number | null = null;
  const range = /(?<![$\d,.])\b(\d{1,2},?\d{3}|\d{3,4})\s*(?:-|–|to)\s*(\d{1,2},?\d{3}|\d{3,4})\s*(?:sq\.?\s*ft\.?|sqft|square\s+f(?:ee|oo)t|sf)\b/i.exec(t);
  const after = /(?<![$\d,.])\b(\d{1,2},?\d{3}|\d{3,4})\s*(?:sq\.?\s*ft\.?|sqft|square\s+f(?:ee|oo)t|sf)\b/i.exec(t);
  const before = /\b(?:sq\.?\s*ft\.?|sqft|square\s+f(?:ee|oo)t)\s*:?\s*(\d{1,2},?\d{3}|\d{3,4})\b/i.exec(t);
  if (range) [sqft, sqftMax] = [num(range[1]!), num(range[2]!)];
  else if (after) sqft = num(after[1]!);
  else if (before) sqft = num(before[1]!);
  return { beds, baths: ba ? Number(ba[1]) : null, sqft, sqftMax: sqftMax ?? sqft };
}

/** Size rank: the largest width a URL declares (WxH segment, width=, w_, -WxH, @2x). */
export function sizeRank(url: string, descriptor = ""): number {
  let r = 0;
  for (const m of url.matchAll(/(\d{2,4})x(\d{2,4})/g)) r = Math.max(r, Number(m[1]));
  const q = /[?&](?:w|width|maxwidth)=(\d{2,4})/i.exec(url) ?? /[/,]w_(\d{2,4})/.exec(url);
  if (q) r = Math.max(r, Number(q[1]));
  const wf = /-p-(\d{3,4})\.[a-z]+$/i.exec(url.split("?")[0]!);
  if (wf) r = Math.max(r, Number(wf[1]));
  const d = /^(\d{2,4})w$/.exec(descriptor);
  if (d) r = Math.max(r, Number(d[1]));
  if (/@2x\./i.test(url) || descriptor === "2x") r = Math.max(r, 1) + 1;
  return r;
}

/** One key per drawing: host + path without query, size segments or @2x. */
export function imageKey(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname
      .replace(/\/\d{2,4}x\d{2,4}[a-z]?(?=\/)/gi, "")
      .replace(/[-_]\d{2,4}x\d{2,4}(?=\.[a-z]+$)/i, "")
      .replace(/@\dx(?=\.[a-z]+$)/i, "")
      .replace(/-p-\d{3,4}(?=\.[a-z]+$)/i, "") // Webflow responsive copies
      .replace(/\/[a-z]_[a-z0-9_,]+(?=\/)/gi, ""); // Cloudinary-style transforms
    return (u.hostname.replace(/^www\./, "") + decodeURIComponent(path)).toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

const resolve = (raw: string, base: string): string | null => {
  const s = decode(raw.trim());
  if (!s || s.startsWith("data:") || s.startsWith("blob:") || s.startsWith("javascript:")) return null;
  try {
    const u = new URL(s, base);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
};

const IMG_EXT = /\.(?:jpe?g|png|webp|gif|avif|svg)(?:$|[?#])/i;
const NAME_SELECTORS = ["[class*=fp-name]", "[class*=plan-name]", "[class*=floorplan-name]", "[class*=planname]", "[class*=name]", "h1", "h2", "h3", "h4", "h5", "[class*=title]"];
const GENERIC_NAMES = /^(photos?(\s*\(\d+\))?|floor ?plans?|details|view|select|apply|tour|gallery|more|starting.*|call.*|from.*|price.*|rent.*|available.*|\$.*)$/i;

/** Text with a space between every node (node-html-parser's .text glues block elements together). */
function textOf(n: Node, memo: WeakMap<Node, string>): string {
  const hit = memo.get(n);
  if (hit !== undefined) return hit;
  const t = n.nodeType === NodeType.TEXT_NODE ? n.text : n.nodeType === NodeType.ELEMENT_NODE ? n.childNodes.map((c) => textOf(c, memo)).join(" ") : "";
  memo.set(n, t);
  return t;
}

/** Distinct bed mentions in a text: more than one means the element spans several plans. */
const bedMentions = (text: string) => new Set([...text.matchAll(new RegExp(BED_RE.source, "gi"))].map((m) => m[0].toLowerCase().replace(/\s+/g, " "))).size;

function cardFor(el: HTMLElement, cache: Map<HTMLElement, PlanCard | null>, memo: WeakMap<Node, string>): PlanCard | null {
  let node: HTMLElement | null = el;
  const visited: HTMLElement[] = [];
  let found: PlanCard | null = null;
  for (let depth = 0; node && depth < 14; depth++, node = node.parentNode as HTMLElement | null) {
    if (cache.has(node)) {
      found = cache.get(node)!;
      break;
    }
    visited.push(node);
    if (!node.rawTagName) break;
    const text = squash(textOf(node, memo));
    if (text.length > 4000) break;
    if (BED_RE.test(text)) {
      if (bedMentions(text) === 1) found = { name: cardName(node, memo), text };
      break;
    }
  }
  for (const v of visited) cache.set(v, found);
  return found;
}

function cardName(card: HTMLElement, memo: WeakMap<Node, string>): string {
  for (const sel of NAME_SELECTORS) {
    for (const e of card.querySelectorAll(sel)) {
      const t = squash(textOf(e, memo));
      if (t && t.length <= 40 && !GENERIC_NAMES.test(t) && !BED_RE.test(t)) return t;
    }
  }
  return "";
}

function hintsFor(el: HTMLElement): string {
  const out: string[] = [];
  let node: HTMLElement | null = el;
  for (let d = 0; node && d < 8; d++, node = node.parentNode as HTMLElement | null) {
    const c = node.getAttribute?.("class");
    const id = node.getAttribute?.("id");
    if (c) out.push(c);
    if (id) out.push(`#${id}`);
  }
  return squash(out.join(" ")).slice(0, 300);
}

/** Every image reference on a page, with its card and container hints. */
export function candidatesFromHtml(html: string, pageUrl: string): PlanCandidate[] {
  const root = parse(html, { blockTextElements: { script: true, style: false, noscript: false, pre: true } });
  const cache = new Map<HTMLElement, PlanCard | null>();
  const memo = new WeakMap<Node, string>();
  const out: PlanCandidate[] = [];
  const add = (el: HTMLElement, raw: string | undefined, from: PlanCandidate["from"], descriptor = "") => {
    if (!raw) return;
    const url = resolve(raw, pageUrl);
    if (!url) return;
    const alt = squash(decode(el.getAttribute("alt") ?? el.getAttribute("title") ?? el.getAttribute("aria-label") ?? ""));
    out.push({ url, alt, hints: hintsFor(el), card: cardFor(el, cache, memo), from, rank: sizeRank(url, descriptor) });
  };
  const srcset = (el: HTMLElement, v: string | undefined, from: PlanCandidate["from"]) => {
    for (const part of (v ?? "").split(/,\s+(?=\S)/)) {
      const [u, d] = part.trim().split(/\s+/);
      add(el, u, from, d ?? "");
    }
  };
  for (const el of root.querySelectorAll("img, source")) {
    for (const a of ["src", "data-src", "data-lazy-src", "data-original", "data-lazy", "data-full", "data-zoom-image"]) add(el, el.getAttribute(a), "img");
    srcset(el, el.getAttribute("srcset"), "img");
    srcset(el, el.getAttribute("data-srcset"), "img");
  }
  for (const el of root.querySelectorAll("[data-src], [data-bg], [data-background], [data-image], [style*=background]")) {
    if (el.rawTagName?.toLowerCase() === "img" || el.rawTagName?.toLowerCase() === "source") continue;
    for (const a of ["data-src", "data-bg", "data-background", "data-image"]) {
      const v = el.getAttribute(a);
      if (v && IMG_EXT.test(v)) add(el, v, "bg");
    }
    const m = /url\(\s*['"]?([^'")]+)['"]?\s*\)/i.exec(el.getAttribute("style") ?? "");
    if (m) add(el, m[1], "bg");
  }
  for (const el of root.querySelectorAll("a[href]")) {
    const h = el.getAttribute("href") ?? "";
    if (IMG_EXT.test(h)) add(el, h, "link");
  }
  for (const el of root.querySelectorAll("meta[property='og:image'], meta[name='twitter:image']")) {
    const url = resolve(el.getAttribute("content") ?? "", pageUrl);
    if (url) out.push({ url, alt: "", hints: "og:image page share image", card: null, from: "meta", rank: sizeRank(url) });
  }
  for (const el of root.querySelectorAll("script")) {
    const text = el.text.replace(/\\\//g, "/");
    for (const m of text.matchAll(/https?:\/\/[a-z0-9.-]+\/[^\s"'<>\\]+?\.(?:jpe?g|png|webp)(?:\?[^\s"'<>\\]*)?(?=["'\s\\])/gi)) {
      const url = resolve(m[0], pageUrl);
      if (!url) continue;
      const before = text.slice(Math.max(0, m.index! - 120), m.index!);
      out.push({ url, alt: "", hints: squash(before), card: null, from: "script", rank: sizeRank(url) });
    }
  }
  return out;
}

const REJECT_RE =
  /(^|[^a-z])(logos?|icons?|favicon|sprite|placeholder|coming[-_ ]?soon|no[-_ ]?image|not[-_ ]?available|spinner|loader|loading|avatar|badge|banner|hero|staticmap|maps?|marker|social|facebook|instagram|twitter|youtube|equal[-_ ]?housing|eho|wheelchair|handicap|arrow|longarrow|chevron|play[-_ ]?button|qr)([^a-z]|$)/i;
const PHOTO_RE =
  /(kitchen|living|dining|bathroom|pool|gym|fitness|lounge|courtyard|exterior|interior|lobby|amenit|clubhouse|patio|balcony|views?\b|aerial|rooftop|neighbou?rhood|community|resident|photo|gallery|mls|apt[_-]?\d|model[-_ ]?home|staged|dog|bbq|grill|deck)/i;
const STRONG_PATH_RE = /floor[-_ ]?plans?|floorplan|(^|[^a-z0-9])fp([^a-z]|$)|[-_]fp([^a-z]|$)|(^|[-_ /.])2d([-_ .]|$)/i;
const STRONG_ALT_RE = /floor\s*-?\s*plan/i;
const PLAN_HINT_RE = /floor|plan|(^|[^a-z])fp/i;
const BAD_HOST_RE = /(^|\.)(maps\.googleapis\.com|maps\.gstatic\.com|google-analytics\.com|doubleclick\.net|facebook\.com|gravatar\.com)$/i;

/** Width / height when the URL declares both (Cloudinary w_/h_, the last pair wins). */
function aspect(url: string): number | null {
  const ws = [...url.matchAll(/[,/]w_(\d{2,4})/g)];
  const hs = [...url.matchAll(/[,/]h_(\d{2,4})/g)];
  if (!ws.length || !hs.length) return null;
  const w = Number(ws[ws.length - 1]![1]);
  const h = Number(hs[hs.length - 1]![1]);
  return h > 0 ? w / h : null;
}

/** A plan name from a filename stem: no CMS id prefix, no responsive-size suffix. */
export const stemName = (stem: string) =>
  stem.replace(/^[0-9a-f]{12,}[_-]/i, "").replace(/-p-\d{3,4}$/i, "").replace(/[_]+/g, " ").trim();

/** Plan or not, and why (for the report's audit trail). */
export function classifyCandidate(c: PlanCandidate): { plan: boolean; why: string } {
  let u: URL;
  try {
    u = new URL(c.url);
  } catch {
    return { plan: false, why: "bad URL" };
  }
  const path = decodeURIComponent(u.pathname);
  const file = path.split("/").pop() ?? "";
  const stem = file.replace(/\.[a-z0-9]+$/i, "");
  if (BAD_HOST_RE.test(u.hostname)) return { plan: false, why: `host ${u.hostname}` };
  if (c.from === "meta") return { plan: false, why: "page share image" };
  const strongPath = STRONG_PATH_RE.test(path);
  const strongAlt = STRONG_ALT_RE.test(c.alt);
  const reject = REJECT_RE.exec(`${path} ${c.alt}`);
  if (reject) return { plan: false, why: `non-plan word "${reject[2]}"` };
  if (/\.(svg|gif|ico)$/i.test(file) && !strongPath) return { plan: false, why: "icon format" };
  if (!c.card && !strongPath && /floor\s*plans?\s+(at|in|for)\b/i.test(c.alt)) return { plan: false, why: "page banner (\"floor plans at ...\")" };
  const ratio = aspect(c.url);
  if (ratio !== null && ratio > 3) return { plan: false, why: `banner shape (${ratio.toFixed(1)}:1)` };
  const photo = PHOTO_RE.exec(`${stem} ${c.alt}`);
  if (photo && !strongAlt) return { plan: false, why: `photo word "${photo[1]}"` };
  if (c.from === "script") {
    return strongPath || STRONG_ALT_RE.test(c.hints) || /floor_?plan/i.test(c.hints) ? { plan: true, why: "script URL with floor-plan key or path" } : { plan: false, why: "script URL without plan signal" };
  }
  if (strongPath || strongAlt) return { plan: true, why: strongAlt ? "alt says floor plan" : "URL path says floor plan" };
  if (c.card) {
    const beds = parseCardText(c.card.text).beds;
    const name = normName(c.card.name);
    const stemMatch = name.length > 0 && normName(stem).includes(name);
    if (beds !== null && (stemMatch || PLAN_HINT_RE.test(c.hints)))
      return { plan: true, why: stemMatch ? "filename matches the plan card" : "image in a floor-plan card" };
    return { plan: false, why: "card without a plan signal" };
  }
  return { plan: false, why: "no plan signal" };
}

/** Group accepted candidates into plans (document order), images best first. */
export function plansFromCandidates(cands: PlanCandidate[], page?: string): { plans: SitePlan[]; rejected: number } {
  const plans = new Map<string, SitePlan & { keys: Map<string, { url: string; rank: number; order: number }> }>();
  let rejected = 0;
  let order = 0;
  for (const c of cands) {
    if (!classifyCandidate(c).plan) {
      rejected++;
      continue;
    }
    const stem = (decodeURIComponent(new URL(c.url).pathname).split("/").pop() ?? "").replace(/\.[a-z0-9]+$/i, "");
    const name = squash(c.card?.name || (c.alt && c.alt.length <= 40 && !STRONG_ALT_RE.test(c.alt) ? c.alt : "") || stemName(stem));
    const key = normName(name) || c.url;
    // No card: the alt text or the filename may still say the beds ("..._1bdr_5545.webp").
    const facts = parseCardText(c.card ? c.card.text : `${c.alt} ${stem.replace(/[_-]+/g, " ")}`);
    let p = plans.get(key);
    if (!p) {
      p = { name, ...facts, images: [], page, keys: new Map() };
      plans.set(key, p);
    } else if (p.beds === null && facts.beds !== null) Object.assign(p, facts);
    const k = imageKey(c.url);
    const prev = p.keys.get(k);
    if (!prev) p.keys.set(k, { url: c.url, rank: c.rank, order: order++ });
    else if (c.rank > prev.rank) p.keys.set(k, { url: c.url, rank: c.rank, order: prev.order });
  }
  return {
    plans: [...plans.values()].map(({ keys, ...p }) => ({
      ...p,
      images: [...keys.values()].sort((a, b) => b.rank - a.rank || a.order - b.order).map((x) => x.url),
    })),
    rejected,
  };
}

export function parseSitePlans(html: string, pageUrl: string): { plans: SitePlan[]; rejected: number; candidates: number } {
  const cands = candidatesFromHtml(html, pageUrl);
  return { ...plansFromCandidates(cands, pageUrl), candidates: cands.length };
}

/**
 * One record per distinct plan drawing (each plan's best image), with every plan using it.
 * Same normalised URL, or the same content hash when `hashOf` is given (downloaded bytes).
 */
export function dedupePlanImages(plans: SitePlan[], hashOf?: (url: string) => string | undefined): PlanImage[] {
  const out: PlanImage[] = [];
  const byKey = new Map<string, PlanImage>();
  for (const p of plans) {
    const url = p.images[0];
    if (!url) continue;
    const hash = hashOf?.(url);
    const key = hash ? `h:${hash}` : `u:${imageKey(url)}`;
    const urlKey = `u:${imageKey(url)}`;
    const hit = byKey.get(key) ?? byKey.get(urlKey);
    if (hit) {
      if (!hit.usedBy.includes(p.name)) hit.usedBy.push(p.name);
      continue;
    }
    const rec: PlanImage = { url, usedBy: [p.name], ...(hash ? { hash } : {}) };
    out.push(rec);
    byKey.set(key, rec);
    byKey.set(urlKey, rec);
  }
  return out;
}

const siteOf = (host: string) => host.toLowerCase().replace(/^www\./, "");

/** Same-site links to floor-plan pages (not the page itself), at most 3. */
export function floorplanLinks(html: string, pageUrl: string): string[] {
  const root = parse(html);
  const here = new URL(pageUrl);
  const out: string[] = [];
  for (const a of root.querySelectorAll("a[href]")) {
    const href = a.getAttribute("href") ?? "";
    const text = squash(a.text);
    if (!/floor[-_ ]?plans?|floorplans/i.test(`${href} ${text}`)) continue;
    const abs = resolve(href, pageUrl);
    if (!abs) continue;
    const u = new URL(abs);
    u.hash = "";
    if (siteOf(u.hostname) !== siteOf(here.hostname)) continue;
    if (IMG_EXT.test(u.pathname)) continue;
    const s = u.href;
    const self = new URL(pageUrl);
    self.hash = "";
    if (s === self.href || out.includes(s)) continue;
    out.push(s);
  }
  return out.slice(0, 3);
}

/** A block page's reason, or null for a normal page. */
export function detectBlock(status: number, text: string): string | null {
  if ([401, 403, 407, 429, 503].includes(status)) return `blocked (HTTP ${status})`;
  if (/<title>\s*just a moment|cf-chl|cf_chl_|challenge-platform|_incapsula_resource|px-captcha|perimeterx|ddos-guard/i.test(text)) return "bot challenge page";
  if (text.length < 20_000 && /captcha|verify you are (a )?human|are you a robot/i.test(text)) return "CAPTCHA page";
  return null;
}

/** Hosting / leasing platform hints, for the failure reason. */
export function platformHints(html: string): string[] {
  const out: string[] = [];
  for (const [name, re] of [
    ["RentCafe/Yardi", /rentcafe|securecafe|yardi/i],
    ["Entrata", /entrata/i],
    ["RealPage", /realpage|onlineleasing/i],
    ["SightMap/Engrain", /sightmap|engrain/i],
    ["AppFolio", /appfolio/i],
    ["G5", /g5search|g5-/i],
    ["Knock", /knockrentals|knck/i],
    ["Next.js", /__NEXT_DATA__/],
    ["React/SPA", /id=["']root["']|data-reactroot|__NUXT__/i],
  ] as const)
    if (re.test(html)) out.push(name);
  return out;
}

export type PageFetch = (url: string) => Promise<{ status: number; text: string; url: string }>;
export type SitePage = { url: string; status: number; plans: number; candidates: number; block: string | null };
export type SiteResult = {
  source: "http" | "chrome";
  website: string;
  plans: SitePlan[];
  pages: SitePage[];
  failure: string | null;
  platform: string[];
};

/** Refuse a website whose host is not a public address (it comes from third-party data). */
export async function publicHost(url: string): Promise<string | null> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "not a valid URL";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return `scheme ${u.protocol}`;
  if (u.username || u.password) return "URL carries credentials";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
  if (addrs.length === 0) return `${host}: no address`;
  const bad = addrs.find((a) => !isPublicAddress(a));
  return bad ? `${host}: ${bad} is not public` : null;
}

function mergePlans(into: SitePlan[], more: SitePlan[]) {
  for (const p of more) {
    const hit = into.find((q) => normName(q.name) === normName(p.name));
    if (!hit) into.push(p);
    else for (const u of p.images) if (!hit.images.some((v) => imageKey(v) === imageKey(u))) hit.images.push(u);
  }
}

/** Plain-HTTP floor plans: the home page, then up to 2 floor-plan pages it links to. */
export async function fetchSiteFloorplans(website: string, deps: { fetchPage?: PageFetch; checkHost?: (url: string) => Promise<string | null> } = {}): Promise<SiteResult> {
  const fetchPage: PageFetch = deps.fetchPage ?? ((u) => politeFetch(u));
  const result: SiteResult = { source: "http", website, plans: [], pages: [], failure: null, platform: [] };
  const refused = await (deps.checkHost ?? (deps.fetchPage ? async () => null : publicHost))(website);
  if (refused) return { ...result, failure: `website refused: ${refused}` };
  const queue = [website];
  const seen = new Set<string>();
  let firstBlock: string | null = null;
  while (queue.length && result.pages.length < 3) {
    const url = queue.shift()!;
    if (seen.has(url)) continue;
    seen.add(url);
    let page: { status: number; text: string; url: string };
    try {
      page = await fetchPage(url);
    } catch (err) {
      result.pages.push({ url, status: 0, plans: 0, candidates: 0, block: `network error: ${String((err as Error).message ?? err).slice(0, 120)}` });
      firstBlock ??= `network error at ${url}`;
      continue;
    }
    const block = detectBlock(page.status, page.text);
    if (block || page.status !== 200) {
      result.pages.push({ url, status: page.status, plans: 0, candidates: 0, block });
      if (block) firstBlock ??= `${block} at ${url}`;
      if (block && result.pages.length === 1) break; // the site refuses us: don't keep knocking
      continue;
    }
    const finalUrl = page.url || url;
    const parsed = parseSitePlans(page.text, finalUrl);
    result.pages.push({ url, status: page.status, plans: parsed.plans.length, candidates: parsed.candidates, block: null });
    for (const h of platformHints(page.text)) if (!result.platform.includes(h)) result.platform.push(h);
    mergePlans(result.plans, parsed.plans);
    if (result.plans.some((p) => p.beds !== null && p.beds <= 1)) break;
    for (const l of floorplanLinks(page.text, finalUrl)) if (!seen.has(l)) queue.push(l);
  }
  if (result.plans.length === 0)
    result.failure = firstBlock ?? `no floor-plan images on ${result.pages.length} page(s)${result.platform.length ? ` (${result.platform.join(", ")}: plans may load in JavaScript or an embed)` : ""}`;
  return result;
}

/**
 * Plans from the Chrome site snippet's compact rows:
 * [url, alt, hints, cardName, bedsText, bathsText, sqftText] (url may be root-relative).
 */
export function plansFromSnippetRows(rows: unknown[], pageUrl: string): SitePlan[] {
  const cands: PlanCandidate[] = [];
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 7 || !r.every((x) => typeof x === "string")) continue;
    const [raw, alt, hints, name, beds, baths, sqft] = r as string[];
    const url = resolve(raw!, pageUrl);
    if (!url) continue;
    const text = squash([beds, baths, sqft].join(" "));
    const cardName = GENERIC_NAMES.test(name!.trim()) ? "" : name!;
    cands.push({ url, alt: alt!, hints: hints!, card: cardName || text ? { name: cardName, text } : null, from: "snippet", rank: sizeRank(url) });
  }
  return plansFromCandidates(cands, pageUrl).plans;
}

export type UnitMatch = { unit: UnitType; plan: SitePlan | null; how: string };

const sqftClose = (p: SitePlan, u: UnitType): boolean | null => {
  if (p.sqft === null || u.sqftMin === null) return null;
  const [a0, a1] = [p.sqft, p.sqftMax ?? p.sqft];
  const [b0, b1] = [u.sqftMin, u.sqftMax ?? u.sqftMin];
  return a0 <= b1 * 1.05 && b0 <= a1 * 1.05;
};
const sqftGap = (p: SitePlan, u: UnitType) => Math.abs((p.sqft ?? 0) - (u.sqftMin ?? 0));

/** Each Apartment List unit type's site plan: by beds, then sqft within 5%, then label. */
export function matchPlansToUnits(plans: SitePlan[], units: UnitType[]): UnitMatch[] {
  return units.map((unit) => {
    const label = normName(unit.label);
    const labelEq = (p: SitePlan) => label.length > 0 && normName(p.name) === label;
    const sameBeds = plans.filter((p) => p.beds !== null && p.beds === unit.beds);
    const pool = sameBeds.filter((p) => sqftClose(p, unit) !== false);
    if (pool.length === 1) return { unit, plan: pool[0]!, how: labelEq(pool[0]!) ? "sqft+label" : sqftClose(pool[0]!, unit) === null ? "beds" : "sqft" };
    if (pool.length > 1) {
      const eq = pool.filter(labelEq);
      if (eq.length === 1) return { unit, plan: eq[0]!, how: "sqft+label" };
      const part = pool.filter((p) => label && (normName(p.name).includes(label) || label.includes(normName(p.name))));
      if (part.length === 1) return { unit, plan: part[0]!, how: "sqft+partial label" };
      const best = [...pool].sort((a, b) => sqftGap(a, unit) - sqftGap(b, unit))[0]!;
      return { unit, plan: best, how: `closest sqft of ${pool.length}` };
    }
    const eq = sameBeds.filter(labelEq);
    if (eq.length === 1) return { unit, plan: eq[0]!, how: "label (sqft differs)" };
    const unknownBeds = plans.filter((p) => p.beds === null && labelEq(p));
    if (unknownBeds.length === 1) return { unit, plan: unknownBeds[0]!, how: "label (site beds unknown)" };
    // Filename-named plans ("Pierce_Plan-A-1-1.png" for "Plan A-1"): the name, with or
    // without one trailing revision number, ends with the label; only a unique hit counts.
    if (label.length >= 2) {
      const suffix = plans.filter((p) => p.beds === null && [p.name, p.name.replace(/[-_ ]\d+$/, "")].some((n) => normName(n).endsWith(label)));
      if (suffix.length === 1) return { unit, plan: suffix[0]!, how: "label suffix (site beds unknown)" };
    }
    return { unit, plan: null, how: sameBeds.length ? "no plan within 5% sqft" : "no plan with these beds" };
  });
}
