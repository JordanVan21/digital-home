// Structure-pass model runners (Apartment List -> 3D POC, Task 3; spec §4.6, §4.8.4).
// Both run on the executive's subscriptions, sandboxed to a fresh temp dir that holds
// only the unit's image(s): no shell, no web, strict Zod validation of the reply (PlanIR)
// with one retry on an invalid reply, and the temp dir (and Codex's session log, which
// holds a copy of the image) deleted afterwards.
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PlanIRSchema, type PlanIR } from "@house/contracts";
import type { Limits } from "@house/listings";
import { z } from "zod";
import { takeCodexSession } from "../codexLimits";
import { codexStop } from "../tagJob";
import { codexBin, codexEnv, codexExecArgs } from "../tagMain";

/** Claude Sonnet-class model, pinned (resolved from `--model sonnet` on 2026-12-29). */
export const CLAUDE_STRUCTURE_MODEL = "claude-sonnet-5-5";
/** The Codex model seen in the T4 tagging runs; geometry gets medium effort, not low. */
export const CODEX_STRUCTURE_MODEL = "gpt-6.2-sol";
export const CODEX_STRUCTURE_EFFORT = "medium" as const;
/** One call's wall-clock limit. */
export const CALL_TIMEOUT_MS = 10 * 60_000;

export type ExecResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean };
export type Exec = (
  bin: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; stdin?: string; timeoutMs: number },
) => Promise<ExecResult>;

export type CallUsage = {
  model: string | null;
  /** Claude: list-price equivalent from `total_cost_usd` (billed to the subscription, not paid). */
  costUsd: number | null;
  turns: number | null;
  /** Codex: total tokens from its session log; Claude: input + output + cache tokens. */
  tokens: number | null;
  durationMs: number;
  /** Codex only: the account's usage windows after the call (percent). */
  limits?: Limits | null;
};
export type Attempt = { usage: CallUsage; error: string | null };
export type StopReason = "usage_limit" | "not_logged_in" | "timeout" | "error" | "invalid";
export type ModelRun<T = PlanIR> =
  | { ok: true; plan: T; attempts: Attempt[] }
  | { ok: false; stop: StopReason; why: string; attempts: Attempt[]; lastReply?: string };
/** Reads a model's reply into a validated result (default: PlanIR). */
export type ReplyParser<T> = (text: string) => { ok: true; plan: T } | { ok: false; error: string };

type CallOutcome =
  | { kind: "reply"; text: string; usage: CallUsage }
  | { kind: "stop"; stop: Exclude<StopReason, "invalid">; why: string; usage: CallUsage };

/** The first balanced JSON object in a reply (tolerates code fences or a stray sentence). */
export function extractJson(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0,
    inStr = false,
    esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/** Drop object keys whose value is null: models write `"label": null` for "none", PlanIR wants the key absent. A required key dropped this way still fails Zod. */
export function dropNulls(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dropNulls);
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (x === null ? [] : [[k, dropNulls(x)]])));
  return v;
}

export function parsePlanReply(text: string): { ok: true; plan: PlanIR } | { ok: false; error: string } {
  const json = extractJson(text);
  if (!json) return { ok: false, error: "The reply holds no JSON object." };
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (e) {
    return { ok: false, error: `The reply is not valid JSON: ${(e as Error).message}` };
  }
  const parsed = PlanIRSchema.safeParse(dropNulls(value));
  if (!parsed.success)
    return { ok: false, error: `The JSON is not a valid PlanIR: ${parsed.error.issues.slice(0, 8).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
  return { ok: true, plan: parsed.data };
}

const retryPrompt = (prompt: string, error: string) =>
  `${prompt}\n\nYour previous reply was not valid: ${error.slice(0, 1500)}\nReply again with ONLY the corrected JSON object.`;

/** One call, then one retry only if the reply was invalid. A stop (limit, error) never retries. */
async function withRetry<T>(prompt: string, call: (prompt: string) => Promise<CallOutcome>, parse: ReplyParser<T>): Promise<ModelRun<T>> {
  const attempts: Attempt[] = [];
  let lastReply = "";
  let error = "";
  for (let i = 0; i < 2; i++) {
    const out = await call(i === 0 ? prompt : retryPrompt(prompt, error));
    if (out.kind === "stop") {
      attempts.push({ usage: out.usage, error: out.why });
      return { ok: false, stop: out.stop, why: out.why, attempts };
    }
    lastReply = out.text;
    const parsed = parse(out.text);
    if (parsed.ok) {
      attempts.push({ usage: out.usage, error: null });
      return { ok: true, plan: parsed.plan, attempts };
    }
    error = parsed.error;
    attempts.push({ usage: out.usage, error });
  }
  return { ok: false, stop: "invalid", why: error, attempts, lastReply: lastReply.slice(0, 4000) };
}

/** spawn (no shell) in its own process group; stdin written then closed; killed on timeout. */
export const spawnExec: Exec = (bin, args, o) =>
  new Promise((resolve) => {
    const child = spawn(bin, args, { cwd: o.cwd, env: o.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [],
      err: Buffer[] = [];
    let timedOut = false;
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    const kill = (sig: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, sig);
      } catch {
        /* gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 10_000).unref();
    }, o.timeoutMs);
    const onExit = () => kill("SIGTERM");
    process.once("exit", onExit);
    const done = (code: number | null, extra = "") => {
      clearTimeout(timer);
      process.removeListener("exit", onExit);
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") + extra, timedOut });
    };
    child.on("close", (code) => done(code));
    child.on("error", (e) => done(null, `\n${e.message}`));
    child.stdin.on("error", () => {});
    child.stdin.end(o.stdin ?? "");
  });

/** A fresh dir (realpath: macOS records /private/var/...) with copies of the images. */
function stage(prefix: string, images: string[], sub?: string): { root: string; dir: string; staged: string[] } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const dir = sub ? join(root, sub) : root;
  mkdirSync(dir, { recursive: true });
  const staged = images.map((img) => {
    const to = join(dir, basename(img));
    copyFileSync(img, to);
    return to;
  });
  return { root, dir, staged };
}

const ClaudeResult = z.object({
  type: z.string().optional(),
  subtype: z.string().optional(),
  is_error: z.boolean().optional(),
  result: z.string().optional(),
  total_cost_usd: z.number().optional(),
  num_turns: z.number().optional(),
  api_error: z.unknown().optional(),
  modelUsage: z
    .record(
      z.object({
        inputTokens: z.number().optional(),
        outputTokens: z.number().optional(),
        cacheReadInputTokens: z.number().optional(),
        cacheCreationInputTokens: z.number().optional(),
      }),
    )
    .optional(),
});

/**
 * `claude -p`, Read confined to the temp dir and every other built-in tool that could act
 * (Bash, WebFetch, WebSearch, Edit, Write) denied; no MCP servers, skills or saved session.
 * Prompt on stdin, JSON reply. The temp dir is deleted afterwards.
 */
export type RunOptions<T> = {
  /** Reply parser (default: PlanIR). */
  parse?: ReplyParser<T>;
  /** What the images are, for the line that introduces them (default: "floor-plan image"). */
  imagesAre?: string;
};

export async function runClaude<T = PlanIR>(
  images: string[],
  prompt: string,
  deps: { exec?: Exec; bin?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } & RunOptions<T> = {},
): Promise<ModelRun<T>> {
  const parse = (deps.parse ?? parsePlanReply) as ReplyParser<T>;
  const what = deps.imagesAre ?? `floor-plan image${images.length > 1 ? "s" : ""}`;
  const exec = deps.exec ?? spawnExec;
  const { root, dir, staged } = stage("dh-recon-claude-", images);
  try {
    const args = [
      "-p",
      "--model",
      CLAUDE_STRUCTURE_MODEL,
      "--output-format",
      "json",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--tools",
      "Read",
      "--allowedTools",
      `Read(/${dir}/**)`,
      "--disallowedTools",
      "Bash",
      "WebFetch",
      "WebSearch",
      "Edit",
      "Write",
    ];
    const lead = `Use the Read tool to open the ${what}: ${staged.join(", ")}. Read nothing else.\n\n`;
    return await withRetry(lead + prompt, async (p) => {
      const t0 = Date.now();
      const r = await exec(deps.bin ?? "claude", args, { cwd: dir, env: codexEnv(deps.env ?? process.env), stdin: p, timeoutMs: deps.timeoutMs ?? CALL_TIMEOUT_MS });
      const usage: CallUsage = { model: null, costUsd: null, turns: null, tokens: null, durationMs: Date.now() - t0 };
      if (r.timedOut) return { kind: "stop", stop: "timeout", why: "claude timed out", usage };
      let parsed: z.infer<typeof ClaudeResult> | null = null;
      try {
        const v = ClaudeResult.safeParse(JSON.parse(r.stdout));
        if (v.success) parsed = v.data;
      } catch {
        /* not JSON */
      }
      const text = `${parsed?.result ?? ""}\n${r.stdout}\n${r.stderr}`;
      if (parsed) {
        const models = Object.entries(parsed.modelUsage ?? {});
        usage.model = models[0]?.[0] ?? null;
        usage.costUsd = parsed.total_cost_usd ?? null;
        usage.turns = parsed.num_turns ?? null;
        usage.tokens = models.length
          ? models.reduce((s, [, m]) => s + (m.inputTokens ?? 0) + (m.outputTokens ?? 0) + (m.cacheReadInputTokens ?? 0) + (m.cacheCreationInputTokens ?? 0), 0)
          : null;
      }
      if (parsed?.api_error === "usage_limit_reached" || /hit your (session|usage|weekly) limit|usage limit reached/i.test(text))
        return { kind: "stop", stop: "usage_limit", why: (parsed?.result ?? r.stderr).trim().slice(0, 300), usage };
      if (/not logged in|please run \/login|invalid api key/i.test(text))
        return { kind: "stop", stop: "not_logged_in", why: text.trim().slice(0, 300), usage };
      if (!parsed || parsed.is_error || r.code !== 0)
        return { kind: "stop", stop: "error", why: `claude exited ${r.code}: ${text.trim().slice(-300)}`, usage };
      return { kind: "reply", text: parsed.result ?? "", usage };
    }, parse);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * `codex exec` with the hardened argv from tagMain (user config ignored, tools disabled,
 * read-only, web search off, minimal env), model pinned at medium effort. Tokens come from
 * the run's own session log, which is then deleted; the temp dir too.
 */
export async function runCodex<T = PlanIR>(
  images: string[],
  prompt: string,
  deps: { exec?: Exec; bin?: string; env?: NodeJS.ProcessEnv; sessionsDir?: string; timeoutMs?: number } & RunOptions<T> = {},
): Promise<ModelRun<T>> {
  const parse = (deps.parse ?? parsePlanReply) as ReplyParser<T>;
  const exec = deps.exec ?? spawnExec;
  const env = deps.env ?? process.env;
  const sessionsDir = deps.sessionsDir ?? join(homedir(), ".codex", "sessions");
  const { root, dir, staged } = stage("dh-recon-codex-", images, "batch");
  const out = join(root, "last-message.txt");
  try {
    const lead = deps.imagesAre
      ? `The ${deps.imagesAre} are attached, in this order: ${staged.map((f) => basename(f)).join(", ")}.\n\n`
      : `The floor-plan image${staged.length > 1 ? "s are" : " is"} attached.\n\n`;
    return await withRetry(lead + prompt, async (p) => {
      const t0 = Date.now();
      const since = t0 - 5_000;
      rmSync(out, { force: true });
      const args = codexExecArgs({ dir, out, prompt: p, images: staged, model: CODEX_STRUCTURE_MODEL, effort: CODEX_STRUCTURE_EFFORT });
      let r: ExecResult;
      let session: ReturnType<typeof takeCodexSession>;
      try {
        r = await exec(deps.bin ?? codexBin(env), args, { cwd: dir, env: codexEnv(env), timeoutMs: deps.timeoutMs ?? CALL_TIMEOUT_MS });
      } finally {
        session = takeCodexSession(sessionsDir, dir, since);
      }
      const usage: CallUsage = { model: session.model, costUsd: null, turns: null, tokens: session.tokens, durationMs: Date.now() - t0, limits: session.limits };
      if (r.timedOut) return { kind: "stop", stop: "timeout", why: "codex timed out", usage };
      const stop = codexStop({ exitCode: r.code ?? -1, stderr: r.stderr });
      if (stop) {
        const kind = stop.stop === "usage_limit" || stop.stop === "not_logged_in" || stop.stop === "timeout" ? stop.stop : "error";
        return { kind: "stop", stop: kind, why: stop.why, usage };
      }
      let text = "";
      try {
        text = readFileSync(out, "utf8");
      } catch {
        /* no answer written */
      }
      return { kind: "reply", text, usage };
    }, parse);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
