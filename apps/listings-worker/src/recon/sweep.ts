/**
 * `pnpm recon sweep` (Task 1): import the Apartment List shortlist, then measure how many
 * buildings get studio/1-bed floor plans automatically from their own websites.
 *
 * Per building: plain HTTP first (fetchSiteFloorplans); if that finds no studio/1-bed plan,
 * one locked-down Chrome run on that site's host only (site-links.js, site-plans-*.js);
 * otherwise "none" with the reasons. Found plans are downloaded with safeFetchImage,
 * deduplicated by content hash, cached in .cache/recon/plans/ and uploaded to the private
 * `listing-media` bucket. The shortlist and units go to saved_listings /
 * saved_listing_units; the coverage report to .cache/recon/coverage.json.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { safeFetchImage } from "../http";
import { CACHE_DIR, rulesPreamble, runChrome, type SnippetCall } from "./chromeRun";
import { importShortlist, type SavedBuilding, type UnitType } from "./shortlist";
import {
  dedupePlanImages,
  fetchSiteFloorplans,
  imageKey,
  matchPlansToUnits,
  plansFromSnippetRows,
  type PlanImage,
  type SitePlan,
  type SiteResult,
  type UnitMatch,
} from "./siteFloorplans";

export const SITE_SNIPPETS = ["site-links.js", ...Array.from({ length: 12 }, (_, p) => `site-plans-${p}.js`)];
export const MEDIA_BUCKET = "listing-media";
const DEFAULT_EMAIL = "jeffrey.guo00703@gmail.com";

const smallOrStudio = (beds: number | null) => beds !== null && beds >= 0 && beds <= 1;

/** HTTP found no studio/1-bed plan: try the Chrome sandbox. */
export const needsChrome = (http: SiteResult) => !http.plans.some((p) => smallOrStudio(p.beds));

export const unitKey = (u: UnitType) => `${u.label.toLowerCase().replace(/\s+/g, " ").trim()}|${u.beds}|${u.sqftMin ?? ""}`;

export type CoverageRow = {
  alId: string;
  name: string;
  website: string | null;
  studio1b: number;
  /** Distinct studio/1-bed plan drawings with a downloaded image (after hash dedupe). */
  plansFound: number;
  unitsMatched: number;
  source: "http" | "chrome" | "none";
  failure: string | null;
  images: PlanImage[];
  matches: UnitMatch[];
  plans: SitePlan[];
};

/**
 * One building's coverage. `hashOf(url)` is the downloaded image's content hash, or
 * undefined when it did not download (such a plan is never counted).
 */
export function coverageRow(b: SavedBuilding, http: SiteResult | null, chrome: SiteResult | null, hashOf: (url: string) => string | undefined): CoverageRow {
  const small = b.units.filter((u) => smallOrStudio(u.beds));
  const base = { alId: b.alId, name: b.name, website: b.website, studio1b: small.length };
  if (!b.website) return { ...base, plansFound: 0, unitsMatched: 0, source: "none", failure: "no website on Apartment List", images: [], matches: [], plans: [] };
  const used = chrome && chrome.plans.some((p) => smallOrStudio(p.beds) || p.beds === null) && (!http || needsChrome(http)) ? chrome : http;
  const matches = matchPlansToUnits(used?.plans ?? [], small);
  // Candidate plans: studio/1-bed by the site's own card, or unknown beds matched to such a unit.
  const matchedNames = new Set(matches.filter((m) => m.plan).map((m) => m.plan!.name));
  const candidates = (used?.plans ?? []).filter((p) => smallOrStudio(p.beds) || (p.beds === null && matchedNames.has(p.name)));
  const downloaded = candidates.filter((p) => p.images[0] && hashOf(p.images[0]) !== undefined);
  const images = dedupePlanImages(downloaded, hashOf);
  const okNames = new Set(downloaded.map((p) => p.name));
  const goodMatches = matches.map((m) => (m.plan && !okNames.has(m.plan.name) ? { ...m, plan: null, how: `${m.how}; image did not download` } : m));
  const source = images.length > 0 ? (used === chrome ? "chrome" : "http") : "none";
  const reasons: string[] = [];
  if (images.length === 0) {
    if (candidates.length > 0) reasons.push(`${candidates.length} plan images did not download`);
    else {
      if (http?.failure) reasons.push(`http: ${http.failure}`);
      else if (http) reasons.push("http: no studio/1-bed plans");
      if (chrome?.failure) reasons.push(`chrome: ${chrome.failure}`);
      else if (chrome) reasons.push("chrome: no studio/1-bed plans");
    }
  }
  return {
    ...base,
    plansFound: images.length,
    unitsMatched: goodMatches.filter((m) => m.plan).length,
    source,
    failure: reasons.length ? reasons.join("; ") : null,
    images,
    matches: goodMatches,
    plans: used?.plans ?? [],
  };
}

export function summarize(rows: CoverageRow[]) {
  return {
    buildings: rows.length,
    withPlans: rows.filter((r) => r.plansFound > 0).length,
    plansFound: rows.reduce((n, r) => n + r.plansFound, 0),
    studio1bUnits: rows.reduce((n, r) => n + r.studio1b, 0),
    unitsMatched: rows.reduce((n, r) => n + r.unitsMatched, 0),
    bySource: { http: rows.filter((r) => r.source === "http").length, chrome: rows.filter((r) => r.source === "chrome").length, none: rows.filter((r) => r.source === "none").length },
  };
}

const cell = (s: string | number | null) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");

export function coverageMarkdown(rows: CoverageRow[]): string {
  const s = summarize(rows);
  return [
    "| Building | Website | Studio/1-bed units | Plans found | Units matched | Source | Failure reason |",
    "|---|---|---|---|---|---|---|",
    ...rows.map((r) => `| ${cell(r.name)} | ${cell(r.website)} | ${r.studio1b} | ${r.plansFound} | ${r.unitsMatched} | ${r.source} | ${cell(r.failure)} |`),
    "",
    `**Automatic coverage: ${s.withPlans} of ${s.buildings} buildings, ${s.plansFound} studio/1-bed plans found** (${s.unitsMatched} of ${s.studio1bUnits} studio/1-bed unit types matched to a plan; by source: http ${s.bySource.http}, chrome ${s.bySource.chrome}, none ${s.bySource.none}).`,
  ].join("\n");
}

/** Plans and failure from one Chrome site run's snippet results. */
export function sitePlansFromCalls(calls: SnippetCall[], website: string, denials: string[]): SiteResult {
  const plans: SitePlan[] = [];
  const pages = new Map<string, unknown[]>();
  let block = false;
  let withheld = 0;
  const frames = new Set<string>();
  for (const c of calls) {
    if (/^\s*\[BLOCKED/.test(c.raw)) withheld++;
    const v = c.value as { kind?: string; url?: string; rows?: unknown[]; block?: boolean; frames?: string[] } | undefined;
    if (v?.kind === "links") {
      if (v.block) block = true;
      for (const f of v.frames ?? []) frames.add(f);
    }
    if (v?.kind === "site" && typeof v.url === "string" && Array.isArray(v.rows)) pages.set(v.url, [...(pages.get(v.url) ?? []), ...v.rows]);
  }
  for (const [url, rows] of pages) {
    for (const p of plansFromSnippetRows(rows, url)) if (!plans.some((q) => q.name === p.name)) plans.push({ ...p, page: url });
  }
  let failure: string | null = null;
  if (plans.length === 0) {
    if (block) failure = "bot check or CAPTCHA in Chrome";
    else if (denials.length) failure = `guard blocked: ${denials[0]!.replace(/^Blocked:\s*/, "").slice(0, 160)}`;
    else if (calls.length === 0) failure = "Chrome run returned no snippet results (page did not load?)";
    else if (withheld) failure = `Chrome extension withheld ${withheld} result(s)`;
    else failure = `no floor-plan images on ${pages.size || 1} rendered page(s)${frames.size ? ` (embeds: ${[...frames].join(", ")})` : ""}`;
  }
  return { source: "chrome", website, plans, pages: [...pages.keys()].map((url) => ({ url, status: 200, plans: 0, candidates: pages.get(url)!.length, block: null })), failure, platform: [...frames] };
}

export function sitePrompt(website: string): string {
  return `${rulesPreamble(SITE_SNIPPETS)}

Task (read-only): find the floor-plan images on one apartment building's website.
1. Navigate to ${website} and wait for it to settle (read_page once; if it still shows a loading state, read_page once more).
2. Run site-links.js once, then site-plans-0.js. If the site-plans result's "pages" is more than 1, also run site-plans-1.js, site-plans-2.js ... up to site-plans-<pages-1>.js (at most site-plans-11.js).
3. If no site-plans row so far has a non-empty 5th element (a bed count) and site-links.js listed links, navigate to the FIRST link only, wait as in step 1, and run site-plans-0.js (and further pages as in step 2) there.
4. Never click (not tabs, not "view floor plan", not cookie banners). If a page is a CAPTCHA, bot check or error, stop. Results are recorded automatically; you do not need to copy them.
5. Close your tab and reply in one short line: what you saw (plans visible, blocked, empty, or loading forever).`;
}

export type SiteCache = { at: string; website: string; chrome: SiteResult | null; usageLimit?: boolean };

/** A cached Chrome result to reuse on a resumed sweep: same website, < 24 h old, not cut by a usage limit. */
export function reusableChrome(cache: SiteCache | null, website: string, now = Date.now()): SiteResult | null {
  if (!cache || cache.usageLimit || cache.website !== website || !cache.chrome) return null;
  return now - Date.parse(cache.at) < 24 * 3600_000 ? cache.chrome : null;
}

/** One Chrome run on the site's host only. `usageLimit` is set when Claude stopped on a limit. */
export async function chromeSiteFloorplans(website: string): Promise<SiteResult & { usageLimit?: string }> {
  const host = new URL(website).hostname.toLowerCase();
  const run = await runChrome({ prompt: sitePrompt(website), snippets: SITE_SNIPPETS, hosts: [host], timeoutMs: 12 * 60_000, label: `site-${host.replace(/[^a-z0-9]+/g, "-")}` });
  if (run.usageLimit) return { source: "chrome", website, plans: [], pages: [], failure: `Claude usage limit (${run.usageLimit})`, platform: [], usageLimit: run.usageLimit };
  if (run.guardFailures.length) return { source: "chrome", website, plans: [], pages: [], failure: `guard self-test failed: ${run.guardFailures[0]}`, platform: [] };
  const r = sitePlansFromCalls(run.calls, website, run.denials);
  if (r.failure && run.timedOut) r.failure = `Chrome run timed out; ${r.failure}`;
  return r;
}

type Download = { url: string; hash: string; path: string; contentType: string; bytes: number } | { url: string; error: string };

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif" };

/** Download a plan's best image (falling back to the next copy) into the cache. */
async function downloadPlan(p: SitePlan, alId: string): Promise<Download> {
  let last = "no image";
  for (const url of p.images.slice(0, 3)) {
    try {
      const r = await safeFetchImage(url);
      if (r.refused) {
        last = `refused: ${r.refused}`;
        continue;
      }
      if (r.status !== 200) {
        last = `HTTP ${r.status}`;
        continue;
      }
      const hash = createHash("sha256").update(r.body).digest("hex");
      const contentType = (r.contentType ?? "image/jpeg").split(";")[0]!.trim().toLowerCase();
      const dir = join(CACHE_DIR, "plans", alId);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${hash.slice(0, 16)}.${EXT[contentType] ?? "img"}`);
      writeFileSync(path, r.body);
      return { url, hash, path, contentType, bytes: r.body.length };
    } catch (err) {
      last = `error: ${String((err as Error).message ?? err).slice(0, 120)}`;
    }
  }
  return { url: p.images[0] ?? "", error: last };
}

async function executiveUserId(db: SupabaseClient, email: string): Promise<string> {
  const { data, error } = await db.auth.admin.listUsers({ perPage: 1000 });
  if (error) throw error;
  const user = data.users.find((u) => u.email?.toLowerCase() === email.toLowerCase());
  if (!user) throw new Error(`no auth user with email ${email}`);
  return user.id;
}

/** Upsert the building and its unit types; returns the saved_listing id. */
async function storeBuilding(db: SupabaseClient, userId: string, b: SavedBuilding, row: CoverageRow, sweepDetail: unknown, planPaths: Map<string, { path: string; url: string }>): Promise<string> {
  const { data, error } = await db
    .from("saved_listings")
    .upsert(
      {
        user_id: userId,
        source: "apartmentlist",
        source_id: b.alId,
        source_url: `https://www.apartmentlist.com/shortlist/${b.alId}`,
        name: b.name,
        address: b.address || null,
        lat: b.lat ?? null,
        lon: b.lon ?? null,
        website: b.website,
        interest: b.interest ?? null,
        photos: b.photos,
        status: "imported",
        plan_source: row.source,
        plans_found: row.plansFound,
        plan_failure: row.failure,
        plan_sweep: sweepDetail,
        problems: b.problems ?? [],
        imported_at: new Date().toISOString(),
        removed_at: null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id,source,source_id" },
    )
    .select("id")
    .single();
  if (error) throw error;
  const id = (data as { id: string }).id;
  const seen = new Set<string>();
  const rows = b.units
    .map((u) => {
      const m = row.matches.find((x) => x.unit === u);
      const plan = m?.plan ? planPaths.get(m.plan.name) : undefined;
      return {
        saved_listing_id: id,
        user_id: userId,
        unit_key: unitKey(u),
        label: u.label,
        beds: u.beds >= 0 ? u.beds : null,
        baths: u.baths,
        sqft_min: u.sqftMin,
        sqft_max: u.sqftMax,
        rent_min_cents: u.rentMin !== null ? Math.round(u.rentMin * 100) : null,
        plan_images: plan ? [plan.path] : [],
        plan_source: plan ? "site" : null,
        plan_url: plan?.url ?? null,
        plan_match: m?.plan ? `${m.plan.name} (${m.how})` : (m?.how ?? null),
        removed_at: null,
        updated_at: new Date().toISOString(),
      };
    })
    .filter((r) => (seen.has(r.unit_key) ? false : (seen.add(r.unit_key), true)));
  if (rows.length) {
    const { error: e2 } = await db.from("saved_listing_units").upsert(rows, { onConflict: "saved_listing_id,unit_key" });
    if (e2) throw e2;
  }
  // Unit types no longer listed: mark, never delete (a built house may hang off them).
  const { data: existing, error: e3 } = await db.from("saved_listing_units").select("id, unit_key").eq("saved_listing_id", id).is("removed_at", null);
  if (e3) throw e3;
  const gone = (existing as Array<{ id: string; unit_key: string }>).filter((r) => !seen.has(r.unit_key)).map((r) => r.id);
  if (gone.length) await db.from("saved_listing_units").update({ removed_at: new Date().toISOString() }).in("id", gone);
  return id;
}

export type CoverageReport = { at: string; summary: ReturnType<typeof summarize>; rows: CoverageRow[]; markdown: string; usageLimit?: string | null };

export async function sweep(opts: { skipImport?: boolean; resume?: boolean; noChrome?: boolean; noDb?: boolean; only?: string[]; email?: string } = {}): Promise<CoverageReport> {
  mkdirSync(CACHE_DIR, { recursive: true });
  const shortlistFile = join(CACHE_DIR, "shortlist.json");
  let buildings: SavedBuilding[];
  if (opts.skipImport && existsSync(shortlistFile)) {
    buildings = (JSON.parse(readFileSync(shortlistFile, "utf8")) as { buildings: SavedBuilding[] }).buildings;
    console.log(`shortlist: ${buildings.length} buildings from the cache`);
  } else {
    const { buildings: b, run } = await importShortlist();
    if (run.guardFailures.length) throw new Error(`guard self-test failed: ${run.guardFailures.join("; ")}`);
    if (run.usageLimit) throw new Error(`shortlist import stopped by a Claude usage limit (${run.usageLimit}); nothing stored`);
    buildings = b;
    writeFileSync(shortlistFile, JSON.stringify({ at: new Date().toISOString(), buildings, run: { ...run, calls: run.calls.length } }, null, 2));
    console.log(`shortlist: ${buildings.length} buildings imported (claude exit ${run.exitCode}${run.timedOut ? ", timed out" : ""})`);
  }
  if (opts.only?.length) buildings = buildings.filter((b) => opts.only!.includes(b.alId));

  const db = opts.noDb ? null : createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const userId = db ? await executiveUserId(db, opts.email ?? process.env.RECON_USER_EMAIL ?? DEFAULT_EMAIL) : null;

  const rows: CoverageRow[] = [];
  const details: Record<string, unknown> = {};
  const siteDir = join(CACHE_DIR, "sites");
  mkdirSync(siteDir, { recursive: true });
  let limitHit: string | null = null;
  const limited = new Set<string>();
  for (const b of buildings) {
    let http: SiteResult | null = null;
    let chrome: SiteResult | null = null;
    if (b.website) {
      http = await fetchSiteFloorplans(b.website);
      console.log(`${b.alId} ${b.name}: http ${http.plans.length} plans${http.failure ? ` (${http.failure})` : ""}`);
      if (needsChrome(http) && !opts.noChrome) {
        const cacheFile = join(siteDir, `${b.alId}.json`);
        const cached = opts.resume && existsSync(cacheFile) ? reusableChrome(JSON.parse(readFileSync(cacheFile, "utf8")) as SiteCache, b.website) : null;
        if (cached) {
          chrome = cached;
          console.log(`${b.alId} ${b.name}: chrome ${chrome.plans.length} plans (cached)`);
        } else if (limitHit) {
          // A usage limit already stopped Claude: don't spend runs that cannot work.
          chrome = { source: "chrome", website: b.website, plans: [], pages: [], failure: `skipped: Claude usage limit (${limitHit})`, platform: [] };
          limited.add(b.alId);
        } else {
          const r = await chromeSiteFloorplans(b.website);
          if (r.usageLimit) {
            limitHit = r.usageLimit;
            limited.add(b.alId);
          }
          chrome = r;
          writeFileSync(cacheFile, JSON.stringify({ at: new Date().toISOString(), website: b.website, chrome: r, usageLimit: !!r.usageLimit } satisfies SiteCache, null, 2));
          console.log(`${b.alId} ${b.name}: chrome ${chrome.plans.length} plans${chrome.failure ? ` (${chrome.failure})` : ""}`);
        }
      }
    }
    // Download every studio/1-bed (or unknown-bed) plan's image once; hash for dedupe.
    const used = chrome && chrome.plans.length && (!http || needsChrome(http)) ? chrome : http;
    const downloads = new Map<string, Download>();
    const small = b.units.filter((u) => smallOrStudio(u.beds));
    const matchedUnknown = new Set(matchPlansToUnits(used?.plans ?? [], small).filter((m) => m.plan && m.plan.beds === null).map((m) => m.plan!.name));
    for (const p of used?.plans ?? []) {
      if (!(smallOrStudio(p.beds) || matchedUnknown.has(p.name)) || !p.images[0]) continue;
      const key = imageKey(p.images[0]);
      if (!downloads.has(key)) downloads.set(key, await downloadPlan(p, b.alId));
    }
    const hashOf = (url: string) => {
      const d = downloads.get(imageKey(url));
      return d && "hash" in d ? d.hash : undefined;
    };
    const row = coverageRow(b, http, chrome, hashOf);
    rows.push(row);
    const detail = {
      http: http && { failure: http.failure, pages: http.pages, platform: http.platform, plans: http.plans.length },
      chrome: chrome && { failure: chrome.failure, pages: chrome.pages, plans: chrome.plans.length },
      plans: row.plans.map((p) => ({ name: p.name, beds: p.beds, baths: p.baths, sqft: p.sqft, sqftMax: p.sqftMax, image: p.images[0] ?? null })),
      images: row.images,
      downloads: [...downloads.values()].map((d) => ("hash" in d ? { url: d.url, hash: d.hash, bytes: d.bytes, file: d.path } : d)),
      matches: row.matches.map((m) => ({ unit: m.unit.label, beds: m.unit.beds, sqft: m.unit.sqftMin, plan: m.plan?.name ?? null, how: m.how })),
    };
    details[b.alId] = detail;

    if (db && userId && limited.has(b.alId)) {
      console.log(`${b.alId}: not stored (Chrome stopped by a usage limit; previous rows kept)`);
    } else if (db && userId) {
      // Upload each distinct drawing once, under the saved listing's folder.
      const planPaths = new Map<string, { path: string; url: string }>();
      const listingId = await storeBuilding(db, userId, b, row, detail, new Map());
      for (const img of row.images) {
        const d = downloads.get(imageKey(img.url));
        if (!d || !("hash" in d)) continue;
        const path = `${userId}/${listingId}/plans/${d.hash.slice(0, 16)}.${EXT[d.contentType] ?? "img"}`;
        const { error } = await db.storage.from(MEDIA_BUCKET).upload(path, readFileSync(d.path), { contentType: d.contentType, upsert: true });
        if (error) console.error(`${b.alId}: upload ${path}: ${error.message}`);
        else for (const name of img.usedBy) planPaths.set(name, { path, url: d.url });
      }
      // Plans that share a drawing by hash map to the same stored path.
      for (const p of row.plans) {
        if (planPaths.has(p.name) || !p.images[0]) continue;
        const h = hashOf(p.images[0]);
        const twin = row.images.find((i) => i.hash === h || imageKey(i.url) === imageKey(p.images[0]!));
        const hit = twin && twin.usedBy.map((n) => planPaths.get(n)).find(Boolean);
        if (hit) planPaths.set(p.name, hit);
      }
      await storeBuilding(db, userId, b, row, detail, planPaths);
    }
  }
  if (db && userId && !opts.only?.length) {
    const ids = buildings.map((b) => b.alId);
    const { data } = await db.from("saved_listings").select("id, source_id").eq("user_id", userId).eq("status", "imported");
    const gone = ((data ?? []) as Array<{ id: string; source_id: string }>).filter((r) => !ids.includes(r.source_id)).map((r) => r.id);
    if (gone.length) await db.from("saved_listings").update({ status: "removed", removed_at: new Date().toISOString() }).in("id", gone);
  }
  const report: CoverageReport = { at: new Date().toISOString(), summary: summarize(rows), rows, markdown: coverageMarkdown(rows), usageLimit: limitHit };
  if (limitHit) console.error(`Claude usage limit hit (${limitHit}): ${limited.size} building(s) not stored; rerun with --resume after the reset.`);
  writeFileSync(join(CACHE_DIR, "coverage.json"), JSON.stringify({ ...report, details }, null, 2));
  return report;
}

export async function runSweepCli(args: string[]): Promise<number> {
  const flag = (f: string) => args.includes(f);
  const at = args.indexOf("--only");
  const report = await sweep({
    skipImport: flag("--skip-import") || flag("--resume"),
    resume: flag("--resume"),
    noChrome: flag("--no-chrome"),
    noDb: flag("--no-db"),
    only: at >= 0 ? (args[at + 1] ?? "").split(",").filter(Boolean) : undefined,
  });
  console.log(report.markdown);
  return report.usageLimit ? 1 : 0;
}
