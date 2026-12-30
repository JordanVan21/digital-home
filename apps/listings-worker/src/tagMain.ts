import { execFile, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, readdir, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_TAG_TOKEN_BUDGET } from "@house/listings";
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { readCodexRateLimits, takeCodexSession } from "./codexLimits";
import { createFileFailureMemory } from "./embedJob";
import { FAILURES_FILE } from "./embedMain";
import { createSupabaseRepository } from "./repository";
import { scrapeOwnerIdsFromEnv, selectScrapeSearches } from "./searchPolicy";
import { TAG_DIR_PREFIX, formatTag, parseTagArgs, runTagJob, type CodexRunner, type TagResult, type TagStop } from "./tagJob";

/** One Codex call's wall-clock limit; a hung call is a timeout and stops the job. */
const CODEX_TIMEOUT_MS = 10 * 60_000;
/** Photos are sent at about this size (longest side), as JPEG. */
const TAG_IMAGE_PX = 768;

/** Stops that are Codex's or a host's doing: a skip, exit 1. Caps and limits are a normal end. */
const SKIP_STOPS: ReadonlySet<TagStop> = new Set(["usage_limit", "not_logged_in", "timeout", "codex_error", "blocked_by_host"]);

/** The Codex CLI: `CODEX_BIN`, else the standalone install, else `codex` on PATH. */
export function codexBin(env: NodeJS.ProcessEnv): string {
  if (env.CODEX_BIN) return env.CODEX_BIN;
  const local = join(homedir(), ".local", "bin", "codex");
  return existsSync(local) ? local : "codex";
}

/**
 * What Codex sees of our environment: enough to find its login and a shell, nothing from
 * the repo's .env (the service-role key stays out of a process that reads untrusted
 * images). CODEX_HOME is left unset, so sessions land in ~/.codex/sessions.
 */
export function codexEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = ["HOME", "USER", "LOGNAME", "PATH", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TERM"];
  return Object.fromEntries(keep.flatMap((k) => (env[k] === undefined ? [] : [[k, env[k]]])));
}

type Exec = { code: number | string | null; stdout: string; stderr: string; timedOut: boolean };

/** Codex processes still running: killed if this process ends first (hard deadline, TERM). */
const children = new Set<ChildProcess>();
let reaperInstalled = false;
function installReaper() {
  if (reaperInstalled) return;
  reaperInstalled = true;
  const killAll = () => {
    for (const c of children) c.kill("SIGTERM");
  };
  process.on("exit", killAll);
  process.once("SIGTERM", () => {
    killAll();
    process.exit(143);
  });
}

/**
 * Remove `dh-codex-tag-*` batch directories in `dir` older than `maxAgeMs`: what a killed
 * run left behind (its `finally` never ran). Returns the paths removed.
 */
export async function sweepStaleBatchDirs(dir: string, nowMs: number, maxAgeMs: number): Promise<string[]> {
  const removed: string[] = [];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.startsWith(TAG_DIR_PREFIX)) continue;
    const path = join(dir, name);
    try {
      const st = await stat(path);
      if (!st.isDirectory() || nowMs - st.mtimeMs < maxAgeMs) continue;
      await rm(path, { recursive: true, force: true });
      removed.push(path);
    } catch {
      // gone meanwhile
    }
  }
  return removed;
}

/** `execFile` (no shell), stdin closed at once: `codex exec` would otherwise wait to read it. */
function run(bin: string, args: string[], opts: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<Exec> {
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      args,
      { cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }) | null;
        children.delete(child);
        resolve({
          code: e ? (e.code ?? -1) : 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? "") + (e && typeof e.code === "string" ? `\n${e.message}` : ""),
          timedOut: !!e?.killed && e.signal === "SIGTERM",
        });
      },
    );
    children.add(child);
    installReaper();
    child.stdin?.end();
  });
}

/** The model the tags were judged with (2026-12-24); pinned so the user's config cannot change it. */
export const CODEX_TAG_MODEL = "gpt-6.2-sol";

/**
 * Codex features turned off for tagging: every tool that could run a command, execute
 * code or reach files or apps (shell, unified exec, code mode, plugins, apps, browser,
 * computer use, sub-agents, image generation, local image viewing). The photos arrive
 * attached; the model only needs to look at them.
 */
export const CODEX_DISABLED_FEATURES = [
  "shell_tool",
  "unified_exec",
  "code_mode_host",
  "plugins",
  "apps",
  "browser_use",
  "browser_use_external",
  "in_app_browser",
  "computer_use",
  "multi_agent",
  "image_generation",
  "view_image",
] as const;

/**
 * `codex exec` for one batch: read-only in the batch's fresh directory, web search off,
 * the user's config.toml ignored (no MCP servers, plugins or hooks; auth still works),
 * the tool features above off, the model and a low effort pinned, no notify hook. The
 * prompt goes before `-i`, which takes many values.
 */
export function codexExecArgs(o: {
  dir: string;
  out: string;
  prompt: string;
  images: string[];
  /** Defaults to the tagging model and effort; the recon structure pass pins its own. */
  model?: string;
  effort?: "low" | "medium" | "high";
}): string[] {
  return [
    "exec",
    "--skip-git-repo-check",
    "--ignore-user-config",
    "-s",
    "read-only",
    "-C",
    o.dir,
    "-m",
    o.model ?? CODEX_TAG_MODEL,
    "-c",
    `model_reasoning_effort="${o.effort ?? "low"}"`,
    "-c",
    "notify=[]",
    "-c",
    "tools.web_search=false",
    ...CODEX_DISABLED_FEATURES.flatMap((f) => ["--disable", f]),
    "--output-last-message",
    o.out,
    o.prompt,
    "-i",
    ...o.images,
  ];
}

/**
 * The real runner: `codexExecArgs`, the answer written to a file beside the batch's
 * directory. Tokens, model and the usage reading come from the run's own session log
 * (found by its cwd), which is then deleted: it holds a copy of every photo. Not
 * `--ephemeral`: an ephemeral run reports no rate limits anywhere (checked 2026-12-24).
 */
export function createCodexRunner(opts: { bin: string; sessionsDir: string; env: NodeJS.ProcessEnv }): CodexRunner {
  return async (dir, images, prompt) => {
    const out = join(dirname(dir), "last-message.txt");
    const since = Date.now() - 5_000;
    const args = codexExecArgs({ dir, out, prompt, images });
    let res: Exec;
    let session: ReturnType<typeof takeCodexSession>;
    try {
      res = await run(opts.bin, args, { cwd: dir, env: opts.env, timeoutMs: CODEX_TIMEOUT_MS });
    } finally {
      // Read, then delete, the run's own rollout on every path (error and timeout too).
      session = takeCodexSession(opts.sessionsDir, dir, since);
    }
    const lastMessage = await readFile(out, "utf8").catch(() => "");
    const stderr = res.timedOut ? `${res.stderr}\ncodex timed out after ${CODEX_TIMEOUT_MS / 1000} s` : res.stderr;
    return {
      exitCode: typeof res.code === "number" ? res.code : -1,
      lastMessage,
      stderr: stderr.slice(-4000),
      tokens: session.tokens,
      model: session.model,
      limits: session.limits,
    };
  };
}

/** A tag-photos run that never reached Codex. */
const skippedRun = (stoppedBecause: TagStop, skipped: string): TagResult => ({
  tagged: 0,
  batches: 0,
  stoppedBecause,
  skipped,
  failed: 0,
  skippedPhotos: 0,
  malformed: 0,
  unparsed: 0,
  tokens: 0,
  limits: { start: null, end: null },
});

/**
 * `pnpm listings tag-photos [--max-batches N] [--deadline-minutes N]` (AGE-51). Exit
 * codes: 0 ok (finished, or stopped by the usage cap, max batches or the deadline); 1
 * skipped (Codex limit, not logged in, timeout or error; photo hosts blocking); 2 usage.
 */
export async function runTagPhotos(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; result?: TagResult }> {
  let args;
  try {
    args = parseTagArgs(argv);
  } catch (e) {
    console.error((e as Error).message);
    return { exitCode: 2 };
  }
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the repo-root .env");
    return { exitCode: 2 };
  }
  const budgetEnv = Number(env.CODEX_TAG_TOKEN_BUDGET);
  const budget = Number.isInteger(budgetEnv) && budgetEnv > 0 ? budgetEnv : DEFAULT_TAG_TOKEN_BUDGET;
  const bin = codexBin(env);
  const cenv = codexEnv(env);
  const sessionsDir = join(homedir(), ".codex", "sessions");

  const report = (result: TagResult) => {
    console.log(formatTag(result));
    return { exitCode: SKIP_STOPS.has(result.stoppedBecause) ? 1 : 0, result };
  };
  // Images a killed earlier run left in $TMPDIR (6 h: well past any run's deadline).
  for (const d of await sweepStaleBatchDirs(tmpdir(), Date.now(), 6 * 3_600_000)) console.log(`removed stale ${d}`);
  // Signed in? A cheap check before any download.
  const status = await run(bin, ["login", "status"], { env: cenv, timeoutMs: 30_000 });
  if (!/logged in/i.test(`${status.stdout}\n${status.stderr}`) || /not logged in/i.test(`${status.stdout}\n${status.stderr}`))
    return report(skippedRun("not_logged_in", `Codex not logged in: ${(status.stdout + status.stderr).trim().slice(0, 300)}`));

  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const repo = createSupabaseRepository(db);
  const { searches } = selectScrapeSearches(await repo.activeSearches(), { ownerIds: scrapeOwnerIdsFromEnv(env) });
  const failures = await createFileFailureMemory(FAILURES_FILE);
  try {
    const result = await runTagJob(repo, createCodexRunner({ bin, sessionsDir, env: cenv }), {
      searches: searches.map((s) => ({ id: s.id, ownerId: s.ownerId })),
      maxBatches: args.maxBatches,
      deadlineMinutes: args.deadlineMinutes,
      budget,
      readLimits: (sinceMs) => readCodexRateLimits(sessionsDir, sinceMs),
      prepareImage: (body) =>
        sharp(body)
          .rotate()
          .resize(TAG_IMAGE_PX, TAG_IMAGE_PX, { fit: "inside", withoutEnlargement: true })
          .jpeg({ quality: 80 })
          .toBuffer(),
      failures,
      log: (l) => console.log(l),
    });
    return report(result);
  } finally {
    await failures.save();
  }
}
