// Structure-pass comparison, Claude vs Codex (Apartment List -> 3D POC, Task 3; spec §4.6).
//   pnpm recon compare [--dry-run] [--rescore] [--only <id,...>] [--models claude,codex]
// --rescore re-scores the cached readings without calling any model.
// Ground truth: .cache/recon/truth.json (labelled by the orchestrator). sqft: the matched
// Apartment List unit in .cache/recon/coverage.json. Each (plan, model, prompt version) is
// cached under .cache/recon/compare/results, so a rerun skips finished pairs; a usage limit
// stops that model cleanly and the next run resumes. Writes .cache/recon/compare.md, a
// summary JSON and one overlay PNG per plan and model. Images never leave .cache.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { PlanRoomTypeSchema, type HouseLayout, type PlanIR, type PlanRoomType } from "@house/contracts";
import { buildHouse, SQFT_TO_M2 } from "@house/reconstruct";
import sharp, { type OverlayOptions } from "sharp";
import { z } from "zod";
import { CACHE_DIR } from "./chromeRun";
import { CLAUDE_STRUCTURE_MODEL, CODEX_STRUCTURE_EFFORT, CODEX_STRUCTURE_MODEL, runClaude, runCodex, type ModelRun } from "./models";
import { STRUCTURE_PROMPT_VERSION, structurePrompt } from "./structurePrompt";

export const COMPARE_DIR = join(CACHE_DIR, "compare");
/** Area within this fraction of the listing passes. */
export const AREA_TOLERANCE = 0.15;

// ---------- ground truth and sqft ----------

export const TruthPlanSchema = z.object({
  id: z.string().min(1),
  file: z.string().min(1),
  building: z.string(),
  label: z.string(),
  style: z.enum(["2d", "isometric"]),
  beds: z.number().int().min(0),
  rooms: z.array(PlanRoomTypeSchema).min(1),
  adjacency: z.array(z.tuple([PlanRoomTypeSchema, PlanRoomTypeSchema])),
  doors: z.number().int().min(0),
  dims_note: z.string().optional(),
});
export type TruthPlan = z.infer<typeof TruthPlanSchema>;
export const TruthSchema = z.object({ plans: z.array(TruthPlanSchema).min(1) });

const CoverageSchema = z.object({
  rows: z.array(
    z.object({
      alId: z.string(),
      images: z.array(z.object({ hash: z.string(), usedBy: z.array(z.string()) })),
      matches: z.array(
        z.object({
          unit: z.object({
            label: z.string(),
            beds: z.number().nullable(),
            baths: z.number().nullable().optional(),
            sqftMin: z.number().nullable(),
            sqftMax: z.number().nullable(),
          }),
          plan: z.object({ name: z.string(), sqft: z.number().nullable().optional() }).nullable(),
          how: z.string().optional(),
        }),
      ),
    }),
  ),
});

export type SqftInfo = {
  sqft: number;
  /** The Apartment List unit label(s) the sqft came from. */
  units: string[];
  beds: number | null;
  baths: number | null;
  how: string;
  /** The building site's own sqft for the plan, when it gave one. */
  siteSqft: number | null;
  flags: string[];
};

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** How well a coverage match ties the unit to the plan: lower is better. */
const matchRank = (how = "") => (how === "sqft+label" ? 0 : /label suffix/.test(how) ? 1 : /label/.test(how) ? 2 : 3);

/**
 * The listed sqft for a plan image: the image (by hash prefix = file name) → the site plan
 * names using it → the Apartment List units matched to those plans → the best-matched
 * units' sqftMin–sqftMax midpoint (median if several). Ambiguity is flagged, not hidden.
 */
export function resolveSqft(coverage: unknown, file: string): SqftInfo {
  const cov = CoverageSchema.parse(coverage);
  const parts = file.split("/");
  const alId = parts[parts.indexOf("plans") + 1];
  const hash = basename(file, extname(file));
  const row = cov.rows.find((r) => r.alId === alId);
  const image = row?.images.find((i) => i.hash.startsWith(hash));
  if (!row || !image) throw new Error(`${file} is not in coverage.json`);
  const candidates = row.matches.filter((m) => m.plan && image.usedBy.includes(m.plan.name) && m.unit.sqftMin != null && m.unit.sqftMax != null);
  if (!candidates.length) throw new Error(`${file}: no matched unit with sqft`);
  const best = Math.min(...candidates.map((m) => matchRank(m.how)));
  const chosen = candidates.filter((m) => matchRank(m.how) === best);
  const mids = chosen.map((m) => (m.unit.sqftMin! + m.unit.sqftMax!) / 2);
  const flags: string[] = [];
  if (chosen.length > 1 && new Set(mids).size > 1)
    flags.push(`${chosen.length} candidate units (${chosen.map((m) => `${m.unit.label} ${m.unit.sqftMin}–${m.unit.sqftMax}`).join("; ")}); used the median midpoint`);
  for (const m of chosen) {
    const mid = (m.unit.sqftMin! + m.unit.sqftMax!) / 2;
    if ((m.unit.sqftMax! - m.unit.sqftMin!) / mid > AREA_TOLERANCE) flags.push(`${m.unit.label} lists a wide range ${m.unit.sqftMin}–${m.unit.sqftMax}`);
  }
  const siteSqft = chosen.find((m) => m.plan?.sqft != null)?.plan?.sqft ?? null;
  return {
    sqft: median(mids),
    units: chosen.map((m) => m.unit.label),
    beds: chosen[0].unit.beds,
    baths: chosen[0].unit.baths ?? null,
    how: chosen[0].how ?? "",
    siteSqft,
    flags,
  };
}

// ---------- scoring ----------

export type Score = {
  ok: boolean;
  reason?: string;
  rooms: number;
  truthRooms: number;
  roomDelta: number;
  roomsExact: boolean;
  typeRecall: number;
  adjacencyFound: number;
  adjacencyTotal: number;
  areaSqft: number | null;
  areaOff: number | null;
  areaWithin15: boolean;
  /** Where the scale came from. "sqft" means the area equals the listing by construction. */
  areaBasis: HouseLayout["scale"]["source"] | null;
  doors: number;
  truthDoors: number;
  doorsWithin1: boolean;
  warnings: number;
  /** The bar: builds, room count within ±1, area within 15%. */
  pass: boolean;
};

/** Multiset intersection size. */
function multisetMatches(truth: readonly string[], got: readonly string[]): number {
  const left = new Map<string, number>();
  for (const t of got) left.set(t, (left.get(t) ?? 0) + 1);
  let n = 0;
  for (const t of truth)
    if ((left.get(t) ?? 0) > 0) {
      left.set(t, left.get(t)! - 1);
      n++;
    }
  return n;
}

/** Truth type pairs found among the layout's connections (doors, sliders, open edges), each connection used once. Inferred doors don't count. */
function adjacencyFound(truth: TruthPlan, layout: HouseLayout): number {
  const typeOf = new Map(layout.rooms.map((r) => [r.roomId, r.type]));
  const pool = layout.connections.filter((c) => !c.inferred).map((c) => [typeOf.get(c.roomA)!, typeOf.get(c.roomB)!] as [PlanRoomType, PlanRoomType]);
  let n = 0;
  for (const [a, b] of truth.adjacency) {
    const i = pool.findIndex(([x, y]) => (x === a && y === b) || (x === b && y === a));
    if (i >= 0) {
      pool.splice(i, 1);
      n++;
    }
  }
  return n;
}

/** `carveNested: false` scores the reading as Task 3 did, before the nested-room repair. */
export function scorePlan(truth: TruthPlan, sqft: number, plan: PlanIR | null, idSeed: string, opts: { carveNested?: boolean } = {}): Score {
  const rooms = plan?.rooms.length ?? 0;
  const doors = plan?.openings.filter((o) => o.kind === "door" || o.kind === "slider").length ?? 0;
  const base = {
    rooms,
    truthRooms: truth.rooms.length,
    roomDelta: rooms - truth.rooms.length,
    roomsExact: rooms === truth.rooms.length,
    typeRecall: plan ? multisetMatches(truth.rooms, plan.rooms.map((r) => r.type)) / truth.rooms.length : 0,
    adjacencyTotal: truth.adjacency.length,
    doors,
    truthDoors: truth.doors,
    doorsWithin1: !!plan && Math.abs(doors - truth.doors) <= 1,
  };
  if (!plan)
    return { ...base, ok: false, reason: "no valid reading", adjacencyFound: 0, areaSqft: null, areaOff: null, areaWithin15: false, areaBasis: null, warnings: 0, pass: false };
  const built = buildHouse(plan, { sqft, idSeed, carveNested: opts.carveNested });
  if (!built.ok)
    return { ...base, ok: false, reason: built.reason, adjacencyFound: 0, areaSqft: null, areaOff: null, areaWithin15: false, areaBasis: null, warnings: 0, pass: false };
  const areaSqft = built.layout.scale.areaM2 / SQFT_TO_M2;
  const areaOff = (areaSqft - sqft) / sqft;
  const areaWithin15 = Math.abs(areaOff) <= AREA_TOLERANCE;
  return {
    ...base,
    ok: true,
    adjacencyFound: adjacencyFound(truth, built.layout),
    areaSqft,
    areaOff,
    areaWithin15,
    areaBasis: built.layout.scale.source,
    warnings: built.warnings.length,
    pass: Math.abs(base.roomDelta) <= 1 && areaWithin15,
  };
}

export type Tally = { passes: number; of: number };
export function summarise(rows: { style: TruthPlan["style"]; score: Score }[]): { overall: Tally; "2d": Tally; isometric: Tally } {
  const t = (rs: typeof rows): Tally => ({ passes: rs.filter((r) => r.score.pass).length, of: rs.length });
  return { overall: t(rows), "2d": t(rows.filter((r) => r.style === "2d")), isometric: t(rows.filter((r) => r.style === "isometric")) };
}

// ---------- running, cached and resumable ----------

export type ModelName = "claude" | "codex";
export type Runner = (images: string[], prompt: string) => Promise<ModelRun>;
export type CompareItem = { id: string; images: string[]; prompt: string };

/** Stops that end a model's run for now (the pair is retried next time); never cached. */
const HALTS = new Set(["usage_limit", "not_logged_in"]);
/** Results worth caching: a reading, or an invalid one after the retry. Timeouts and errors are retried next run. */
const isFinal = (r: ModelRun) => r.ok || r.stop === "invalid";

export async function runComparison(
  items: CompareItem[],
  runners: Partial<Record<ModelName, Runner>>,
  opts: { cacheDir: string; promptVersion: string; log?: (line: string) => void },
): Promise<{
  results: Record<string, Record<string, ModelRun | null>>;
  /** Failed, uncached runs (timeouts, errors) kept for the report. */
  failures: Record<string, Record<string, ModelRun>>;
  stopped: Record<string, string | null>;
  cached: Record<string, number>;
}> {
  mkdirSync(opts.cacheDir, { recursive: true });
  const log = opts.log ?? (() => {});
  const results: Record<string, Record<string, ModelRun | null>> = {};
  const failures: Record<string, Record<string, ModelRun>> = {};
  const stopped: Record<string, string | null> = {};
  const cached: Record<string, number> = {};
  const one = async (model: string, run: Runner) => {
    results[model] = {};
    failures[model] = {};
    stopped[model] = null;
    cached[model] = 0;
    for (const item of items) {
      const path = join(opts.cacheDir, `${item.id}.${model}.${opts.promptVersion}.json`);
      if (existsSync(path)) {
        results[model][item.id] = JSON.parse(readFileSync(path, "utf8")) as ModelRun;
        cached[model]++;
        continue;
      }
      if (stopped[model]) {
        results[model][item.id] = null;
        continue;
      }
      log(`${model} ${item.id}: running`);
      const r = await run(item.images, item.prompt);
      if (isFinal(r)) {
        writeFileSync(path, JSON.stringify(r, null, 2));
        results[model][item.id] = r;
        log(`${model} ${item.id}: ${r.ok ? "ok" : "invalid"} (${r.attempts.length} attempt(s))`);
      } else if (!r.ok) {
        results[model][item.id] = null;
        failures[model][item.id] = r;
        log(`${model} ${item.id}: ${r.stop}: ${r.why}`);
        if (HALTS.has(r.stop)) stopped[model] = `${r.stop}: ${r.why}`;
      }
    }
  };
  await Promise.all(Object.entries(runners).map(([m, r]) => one(m, r!)));
  return { results, failures, stopped, cached };
}

// ---------- overlays ----------

const TYPE_COLOUR: Record<string, string> = {
  living: "#4e79a7",
  dining: "#76b7b2",
  kitchen: "#f28e2b",
  bedroom: "#59a14f",
  bathroom: "#b07aa1",
  closet: "#9c755f",
  laundry: "#edc948",
  hall: "#bab0ac",
  entry: "#e15759",
  patio: "#8cd17d",
  balcony: "#8cd17d",
  utility: "#79706e",
  other: "#d37295",
};
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function planSvg(plan: PlanIR, w: number, h: number): string {
  const rooms = plan.rooms
    .map((r) => {
      const pts = r.polygon.map(([x, y]) => `${x},${y}`).join(" ");
      const cx = r.polygon.reduce((s, p) => s + p[0], 0) / r.polygon.length;
      const cy = r.polygon.reduce((s, p) => s + p[1], 0) / r.polygon.length;
      const c = TYPE_COLOUR[r.type] ?? "#888";
      return `<polygon points="${pts}" fill="${c}" fill-opacity="0.35" stroke="${c}" stroke-width="3"/><text x="${cx}" y="${cy}" font-family="Helvetica, Arial" font-size="${Math.max(12, w / 60)}" text-anchor="middle" fill="#111">${esc(r.id)} ${esc(r.type)}</text>`;
    })
    .join("");
  const ops = plan.openings
    .map((o) => {
      const c = o.kind === "door" ? "#d62728" : o.kind === "slider" ? "#2ca02c" : "#1f77b4";
      return `<circle cx="${o.at[0]}" cy="${o.at[1]}" r="7" fill="${c}" fill-opacity="0.8"/>`;
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${rooms}${ops}</svg>`;
}

/** The image on the left; on the right the same image faded with the PlanIR drawn over it (image pixels; isometric readings use their own top-down frame). */
export async function renderOverlay(imagePath: string, plan: PlanIR | null, outPath: string, caption: string): Promise<void> {
  const img = sharp(imagePath).flatten({ background: "#ffffff" });
  const { width: w = 800, height: h = 600 } = await img.metadata();
  const original = await img.png().toBuffer();
  const faded = await sharp(original)
    .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#fff" fill-opacity="0.6"/></svg>`) }])
    .png()
    .toBuffer();
  const capH = 28;
  const layers: OverlayOptions[] = [
    { input: original, left: 0, top: capH },
    { input: faded, left: w, top: capH },
    {
      input: Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${w * 2}" height="${capH}"><text x="8" y="20" font-family="Helvetica, Arial" font-size="16" fill="#111">${esc(caption)}</text></svg>`,
      ),
      left: 0,
      top: 0,
    },
  ];
  if (plan) layers.push({ input: Buffer.from(planSvg(plan, w, h)), left: w, top: capH });
  await sharp({ create: { width: w * 2, height: h + capH, channels: 3, background: "#ffffff" } })
    .composite(layers)
    .png()
    .toFile(outPath);
}

// ---------- report ----------

export type Row = {
  truth: TruthPlan;
  sqft: SqftInfo;
  model: ModelName;
  run: ModelRun | null;
  failure: ModelRun | null;
  /** Without the nested-room carve (Task 3's numbers). */
  score: Score;
  /** With the nested-room carve. */
  repaired: Score;
  overlay: string;
};

const pct = (x: number | null) => (x == null ? "–" : `${x >= 0 ? "+" : ""}${Math.round(x * 100)}%`);
const yn = (b: boolean) => (b ? "yes" : "no");

function usageCell(r: ModelRun | null): string {
  if (!r) return "–";
  const parts = r.attempts.map((a) => {
    const u = a.usage;
    const bits = [u.costUsd != null ? `$${u.costUsd.toFixed(3)}` : null, u.turns != null ? `${u.turns} turns` : null, u.tokens != null ? `${u.tokens} tok` : null, `${Math.round(u.durationMs / 1000)} s`];
    if (u.limits) bits.push(`5h ${u.limits.primary}% wk ${u.limits.secondary}%`);
    return bits.filter(Boolean).join(", ");
  });
  return parts.join(" + retry: ");
}

function repairCell(after: Score, before: Score): string {
  if (!after.ok) return `fail: ${(after.reason ?? "").replace(/\|/g, "/")}`;
  const adj = after.adjacencyFound !== before.adjacencyFound || !before.ok ? `, adjacency ${after.adjacencyFound}/${after.adjacencyTotal}` : "";
  return `ok, ${after.rooms}/${after.truthRooms} rooms${adj}, ${after.pass ? "pass" : "no"}`;
}

export function formatCompare(rows: Row[], meta: { promptVersion: string; stopped: Record<string, string | null> }): string {
  const lines: string[] = [];
  lines.push(`# Structure pass: Claude vs Codex`, ``);
  lines.push(`Prompt ${meta.promptVersion}. Claude \`${CLAUDE_STRUCTURE_MODEL}\`; Codex \`${CODEX_STRUCTURE_MODEL}\` at ${CODEX_STRUCTURE_EFFORT} effort.`);
  lines.push(`The bar: buildHouse ok AND room count within ±1 AND area within 15% of the listing.`, ``);
  for (const [m, why] of Object.entries(meta.stopped)) if (why) lines.push(`**${m} stopped:** ${why}`, ``);
  lines.push(
    `Columns up to **pass** score each reading as Task 3 did. **repair: nested carve** re-scores the same cached reading with the nested-room carve in \`packages/reconstruct\` (a room ≥ 90% inside another is subtracted from it, keeping both).`,
    ``,
  );
  lines.push(`## Totals`, ``, `| model | overall | 2D | isometric | after nested carve |`, `|---|---|---|---|---|`);
  for (const m of ["claude", "codex"] as const) {
    const rs = rows.filter((r) => r.model === m);
    if (!rs.length) continue;
    const t = summarise(rs.map((r) => ({ style: r.truth.style, score: r.score })));
    const a = summarise(rs.map((r) => ({ style: r.truth.style, score: r.repaired })));
    lines.push(
      `| ${m} | ${t.overall.passes}/${t.overall.of} | ${t["2d"].passes}/${t["2d"].of} | ${t.isometric.passes}/${t.isometric.of} | ${a.overall.passes}/${a.overall.of} |`,
    );
  }
  lines.push(``, `## Per plan`, ``);
  lines.push(`| plan | style | listed sqft | model | build | rooms (Δ) | types | adjacency | area (basis) | doors | pass | repair: nested carve | usage |`);
  lines.push(`|---|---|---|---|---|---|---|---|---|---|---|---|---|`);
  for (const r of rows) {
    const s = r.score;
    const build = r.run ? (s.ok ? "ok" : `fail: ${s.reason}`) : r.failure ? `no run: ${r.failure.ok ? "" : r.failure.stop}` : "not run";
    const invalid = r.run && !r.run.ok ? `invalid: ${r.run.why.slice(0, 80)}` : build;
    lines.push(
      `| ${r.truth.id} | ${r.truth.style} | ${Math.round(r.sqft.sqft)} | ${r.model} | ${invalid.replace(/\|/g, "/")} | ${s.rooms}/${s.truthRooms} (${s.roomDelta >= 0 ? "+" : ""}${s.roomDelta}) | ${Math.round(s.typeRecall * 100)}% | ${s.adjacencyFound}/${s.adjacencyTotal} | ${s.areaSqft == null ? "–" : Math.round(s.areaSqft)} ${pct(s.areaOff)} (${s.areaBasis ?? "–"}) | ${s.doors}/${s.truthDoors} | ${yn(s.pass)} | ${repairCell(r.repaired, r.score)} | ${usageCell(r.run ?? r.failure)} |`,
    );
  }
  lines.push(``, `## sqft sources`, ``);
  for (const r of rows.filter((x) => x.model === rows[0]?.model))
    lines.push(`- ${r.truth.id}: ${Math.round(r.sqft.sqft)} from ${r.sqft.units.join(", ")} (${r.sqft.how}); site ${r.sqft.siteSqft ?? "–"}${r.sqft.flags.length ? `. **${r.sqft.flags.join("; ")}**` : ""}`);
  lines.push(``, `## Overlays`, ``);
  for (const r of rows) lines.push(`- ${r.truth.id} / ${r.model}: \`${r.overlay}\``);
  return lines.join("\n") + "\n";
}

// ---------- CLI ----------

export async function runCompareCli(argv: string[]): Promise<number> {
  const flag = (n: string) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const dryRun = argv.includes("--dry-run");
  // Re-score the cached readings only: no model is called; an uncached pair stays "not run".
  const rescore = argv.includes("--rescore");
  const only = flag("--only")?.split(",");
  const models = (flag("--models")?.split(",") ?? ["claude", "codex"]) as ModelName[];
  const truth = TruthSchema.parse(JSON.parse(readFileSync(join(CACHE_DIR, "truth.json"), "utf8"))).plans.filter((p) => !only || only.includes(p.id));
  const coverage = JSON.parse(readFileSync(join(CACHE_DIR, "coverage.json"), "utf8")) as unknown;
  const inputs = join(COMPARE_DIR, "inputs");
  mkdirSync(inputs, { recursive: true });

  const prepared = [];
  for (const t of truth) {
    const sqft = resolveSqft(coverage, t.file);
    // One format for both models (webp in, PNG out), native size so PlanIR pixels map onto the image.
    const png = join(inputs, `${t.id}.png`);
    const { width, height } = await sharp(join(CACHE_DIR, t.file)).flatten({ background: "#ffffff" }).png().toFile(png);
    const prompt = structurePrompt({ widthPx: width, heightPx: height, beds: sqft.beds ?? t.beds, baths: sqft.baths, sqft: sqft.sqft });
    prepared.push({ truth: t, sqft, png, prompt });
  }
  if (dryRun) {
    for (const p of prepared) console.log(`${p.truth.id}\t${p.truth.style}\t${p.sqft.sqft}\tbeds ${p.sqft.beds}\t${p.sqft.flags.join("; ")}`);
    console.log(`\n--- prompt (${STRUCTURE_PROMPT_VERSION}) for ${prepared[0]?.truth.id} ---\n${prepared[0]?.prompt}`);
    return 0;
  }

  const runners: Partial<Record<ModelName, Runner>> = {};
  const cachedOnly: Runner = async () => ({ ok: false, stop: "error", why: "not cached (--rescore never calls a model)", attempts: [] });
  if (models.includes("claude")) runners.claude = rescore ? cachedOnly : (i, p) => runClaude(i, p);
  if (models.includes("codex")) runners.codex = rescore ? cachedOnly : (i, p) => runCodex(i, p);
  const res = await runComparison(
    prepared.map((p) => ({ id: p.truth.id, images: [p.png], prompt: p.prompt })),
    runners,
    { cacheDir: join(COMPARE_DIR, "results"), promptVersion: STRUCTURE_PROMPT_VERSION, log: (l) => console.log(l) },
  );

  const rows: Row[] = [];
  for (const p of prepared)
    for (const model of Object.keys(runners) as ModelName[]) {
      const run = res.results[model][p.truth.id] ?? null;
      const reading = run?.ok ? run.plan : null;
      const score = scorePlan(p.truth, p.sqft.sqft, reading, `${p.truth.id}:${model}`, { carveNested: false });
      const repaired = scorePlan(p.truth, p.sqft.sqft, reading, `${p.truth.id}:${model}`);
      const overlay = join(COMPARE_DIR, `${p.truth.id}.${model}.png`);
      const caption = `${p.truth.id} / ${model}: ${run ? (run.ok ? (score.ok ? `built, ${score.rooms}/${score.truthRooms} rooms, area ${pct(score.areaOff)}, ${score.pass ? "PASS" : "fail"}` : `build failed: ${score.reason}`) : "invalid reply") : "not run"}${repaired.pass !== score.pass ? `; nested carve: ${repaired.pass ? "PASS" : "fail"}` : ""}`;
      await renderOverlay(p.png, run?.ok ? run.plan : null, overlay, caption.slice(0, 160));
      rows.push({ truth: p.truth, sqft: p.sqft, model, run, failure: res.failures[model][p.truth.id] ?? null, score, repaired, overlay });
    }
  const md = formatCompare(rows, { promptVersion: STRUCTURE_PROMPT_VERSION, stopped: res.stopped });
  writeFileSync(join(CACHE_DIR, "compare.md"), md);
  writeFileSync(
    join(COMPARE_DIR, "summary.json"),
    JSON.stringify({ at: new Date().toISOString(), promptVersion: STRUCTURE_PROMPT_VERSION, stopped: res.stopped, rows: rows.map(({ run, failure, ...r }) => ({ ...r, attempts: (run ?? failure)?.attempts ?? [] })) }, null, 2),
  );
  console.log(md);
  return Object.values(res.stopped).some(Boolean) ? 1 : 0;
}
