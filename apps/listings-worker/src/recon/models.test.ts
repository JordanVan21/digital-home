import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CLAUDE_STRUCTURE_MODEL,
  CODEX_STRUCTURE_MODEL,
  parsePlanReply,
  runClaude,
  runCodex,
  type Exec,
} from "./models";

const PLAN = {
  units: "plan_px",
  rooms: [
    { id: "r1", type: "living", polygon: [[0, 0], [100, 0], [100, 100], [0, 100]] },
    { id: "r2", type: "bathroom", polygon: [[100, 0], [150, 0], [150, 100], [100, 100]] },
  ],
  openings: [{ kind: "door", roomIds: ["r1", "r2"], at: [100, 50], width_px: 20 }],
  fixtures: [],
  confidence: 0.7,
  notes: [],
};

function image(): string {
  const d = mkdtempSync(join(tmpdir(), "models-test-img-"));
  const p = join(d, "plan.png");
  writeFileSync(p, "fake png");
  return p;
}

const claudeJson = (result: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 2,
    total_cost_usd: 0.031,
    result,
    modelUsage: { [CLAUDE_STRUCTURE_MODEL]: { inputTokens: 10, outputTokens: 900 } },
    ...extra,
  });

describe("parsePlanReply", () => {
  it("accepts a fenced JSON object and rejects an invalid PlanIR", () => {
    expect(parsePlanReply("```json\n" + JSON.stringify(PLAN) + "\n```").ok).toBe(true);
    expect(parsePlanReply("Here you go: " + JSON.stringify(PLAN)).ok).toBe(true);
    const bad = parsePlanReply(JSON.stringify({ ...PLAN, rooms: [] }));
    expect(bad.ok).toBe(false);
    expect(parsePlanReply("not json").ok).toBe(false);
  });

  it("reads null optional fields as absent, but still requires required ones", () => {
    const withNulls = { ...PLAN, rooms: PLAN.rooms.map((r) => ({ ...r, label: null, dims: null })), edges: null };
    expect(parsePlanReply(JSON.stringify(withNulls)).ok).toBe(true);
    expect(parsePlanReply(JSON.stringify({ ...PLAN, confidence: null })).ok).toBe(false);
  });
});

describe("runClaude", () => {
  it("runs claude -p sandboxed in a fresh temp dir holding only the image, and records cost and turns", async () => {
    const seen: { args: string[]; cwd: string; stdin?: string; files: string[]; env: NodeJS.ProcessEnv }[] = [];
    const exec: Exec = async (_bin, args, o) => {
      seen.push({ args, cwd: o.cwd, stdin: o.stdin, files: readdirSync(o.cwd), env: o.env });
      return { code: 0, stdout: claudeJson(JSON.stringify(PLAN)), stderr: "", timedOut: false };
    };
    const r = await runClaude([image()], "PROMPT", { exec, env: { HOME: "/h", PATH: "/bin", SUPABASE_SERVICE_ROLE_KEY: "secret" } });
    expect(r.ok).toBe(true);
    const [call] = seen;
    expect(call.files).toEqual(["plan.png"]);
    expect(call.args).toEqual(expect.arrayContaining(["-p", "--model", CLAUDE_STRUCTURE_MODEL, "--output-format", "json"]));
    expect(call.args).toContain(`Read(/${call.cwd}/**)`);
    const dis = call.args.indexOf("--disallowedTools");
    expect(call.args.slice(dis + 1, dis + 6)).toEqual(["Bash", "WebFetch", "WebSearch", "Edit", "Write"]);
    expect(call.args).not.toContain("PROMPT");
    expect(call.stdin).toContain("PROMPT");
    expect(call.stdin).toContain(join(call.cwd, "plan.png"));
    expect(call.env.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
    expect(existsSync(call.cwd)).toBe(false);
    expect(r.attempts).toHaveLength(1);
    expect(r.attempts[0].usage).toMatchObject({ model: CLAUDE_STRUCTURE_MODEL, costUsd: 0.031, turns: 2 });
  });

  it("retries once on an invalid reply, quoting the error", async () => {
    const prompts: string[] = [];
    const replies = ["sorry, no JSON", JSON.stringify(PLAN)];
    const exec: Exec = async (_b, _a, o) => {
      prompts.push(o.stdin ?? "");
      return { code: 0, stdout: claudeJson(replies.shift()!), stderr: "", timedOut: false };
    };
    const r = await runClaude([image()], "PROMPT", { exec });
    expect(r.ok).toBe(true);
    expect(r.attempts).toHaveLength(2);
    expect(r.attempts[0].error).toMatch(/JSON/);
    expect(prompts[1]).toMatch(/previous reply was not valid/i);
  });

  it("gives up after the one retry", async () => {
    const exec: Exec = async () => ({ code: 0, stdout: claudeJson("{}"), stderr: "", timedOut: false });
    const r = await runClaude([image()], "PROMPT", { exec });
    expect(r).toMatchObject({ ok: false, stop: "invalid" });
    expect(r.attempts).toHaveLength(2);
  });

  it("stops on a usage limit without retrying", async () => {
    let calls = 0;
    const exec: Exec = async () => {
      calls++;
      return {
        code: 1,
        stdout: claudeJson("You've hit your session limit · resets 9pm", { is_error: true, api_error: "usage_limit_reached" }),
        stderr: "",
        timedOut: false,
      };
    };
    const r = await runClaude([image()], "PROMPT", { exec });
    expect(r).toMatchObject({ ok: false, stop: "usage_limit" });
    expect(calls).toBe(1);
  });
});

describe("runCodex", () => {
  it("uses the hardened argv at medium effort, records tokens and deletes its own session log", async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), "models-test-sessions-"));
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const day = join(sessionsDir, String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
    mkdirSync(day, { recursive: true });
    const other = join(day, "rollout-other.jsonl");
    writeFileSync(other, JSON.stringify({ type: "session_meta", payload: { cwd: "/somewhere/else" } }) + "\n");
    let seen: { args: string[]; env: NodeJS.ProcessEnv; dir: string; files: string[] } | null = null;
    const exec: Exec = async (_bin, args, o) => {
      const dir = args[args.indexOf("-C") + 1];
      seen = { args, env: o.env, dir, files: readdirSync(dir) };
      writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify(PLAN));
      writeFileSync(
        join(day, "rollout-own.jsonl"),
        [
          { type: "session_meta", payload: { cwd: dir } },
          { type: "turn_context", payload: { model: CODEX_STRUCTURE_MODEL } },
          { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 12345 } } } },
        ]
          .map((l) => JSON.stringify(l))
          .join("\n"),
      );
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    };
    const r = await runCodex([image()], "PROMPT", { exec, sessionsDir, env: { HOME: "/h", PATH: "/bin", SUPABASE_SERVICE_ROLE_KEY: "secret" } });
    expect(r.ok).toBe(true);
    const s = seen!;
    expect(s.files).toEqual(["plan.png"]);
    for (const a of ["--ignore-user-config", "--skip-git-repo-check", "tools.web_search=false", "notify=[]"]) expect(s.args).toContain(a);
    expect(s.args.slice(s.args.indexOf("-s"), s.args.indexOf("-s") + 2)).toEqual(["-s", "read-only"]);
    expect(s.args[s.args.indexOf("-m") + 1]).toBe(CODEX_STRUCTURE_MODEL);
    expect(s.args).toContain('model_reasoning_effort="medium"');
    for (const f of ["shell_tool", "unified_exec", "view_image", "browser_use"]) expect(s.args).toContain(f);
    const i = s.args.indexOf("-i");
    expect(s.args[i - 1]).toContain("PROMPT");
    expect(s.args.slice(i + 1)).toEqual([join(s.dir, "plan.png")]);
    expect(s.env.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
    expect(r.attempts[0].usage).toMatchObject({ model: CODEX_STRUCTURE_MODEL, tokens: 12345 });
    expect(existsSync(join(day, "rollout-own.jsonl"))).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(s.dir)).toBe(false);
  });

  it("stops on a Codex usage limit", async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), "models-test-sessions-"));
    const exec: Exec = async () => ({ code: 1, stdout: "", stderr: "ERROR: You've hit your usage limit. Try again later.", timedOut: false });
    const r = await runCodex([image()], "PROMPT", { exec, sessionsDir });
    expect(r).toMatchObject({ ok: false, stop: "usage_limit" });
    expect(r.attempts).toHaveLength(1);
  });
});
