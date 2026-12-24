import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CODEX_DISABLED_FEATURES, CODEX_TAG_MODEL, codexExecArgs, createCodexRunner, sweepStaleBatchDirs } from "./tagMain";

describe("codexExecArgs", () => {
  const args = codexExecArgs({ dir: "/t/batch", out: "/t/last.txt", prompt: "PROMPT", images: ["/t/batch/1.jpg", "/t/batch/2.jpg"] });
  const pair = (flag: string, value: string) =>
    args.some((a, i) => a === flag && args[i + 1] === value);

  it("is the sandboxed read-only exec, prompt before -i and the images last", () => {
    expect(args.slice(0, 2)).toEqual(["exec", "--skip-git-repo-check"]);
    expect(pair("-s", "read-only")).toBe(true);
    expect(pair("-C", "/t/batch")).toBe(true);
    expect(pair("-c", "tools.web_search=false")).toBe(true);
    expect(pair("--output-last-message", "/t/last.txt")).toBe(true);
    expect(args.slice(-4)).toEqual(["PROMPT", "-i", "/t/batch/1.jpg", "/t/batch/2.jpg"]);
  });

  it("pins the model, low effort and no notify hook, and ignores the user's config (MCP servers, plugins)", () => {
    expect(CODEX_TAG_MODEL).toBe("gpt-6.2-sol");
    expect(pair("-m", "gpt-6.2-sol")).toBe(true);
    expect(pair("-c", 'model_reasoning_effort="low"')).toBe(true);
    expect(pair("-c", "notify=[]")).toBe(true);
    expect(args).toContain("--ignore-user-config");
  });

  it("disables every tool that could run a command or read a file", () => {
    for (const f of ["shell_tool", "unified_exec", "code_mode_host", "plugins", "apps", "computer_use", "browser_use"]) {
      expect(CODEX_DISABLED_FEATURES).toContain(f);
      expect(pair("--disable", f)).toBe(true);
    }
  });
});

/**
 * A stand-in `codex`: reads stdin to its end (hangs unless the runner closes it), writes
 * a rollout with its -C dir as cwd into $SESSIONS (plus a foreign one), the answer to
 * --output-last-message, and exits $STUB_EXIT.
 */
function stubCodex() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codex-stub-")));
  const sessions = join(root, "sessions");
  const bin = join(root, "codex");
  writeFileSync(
    bin,
    `#!/bin/bash
cat > /dev/null
while [ $# -gt 0 ]; do
  case "$1" in -C) dir="$2"; shift;; --output-last-message) out="$2"; shift;; esac
  shift
done
day="$SESSIONS/$(date +%Y/%m/%d)"; mkdir -p "$day"
rl='"rate_limits":{"limit_id":"codex","primary":{"used_percent":7.0,"window_minutes":300,"resets_at":4102444800},"secondary":{"used_percent":36.0,"window_minutes":10080,"resets_at":4102444800}}'
{ echo "{\\"type\\":\\"session_meta\\",\\"payload\\":{\\"cwd\\":\\"$dir\\"}}"
  echo "{\\"type\\":\\"turn_context\\",\\"payload\\":{\\"model\\":\\"gpt-stub\\"}}"
  echo "{\\"type\\":\\"event_msg\\",\\"payload\\":{\\"type\\":\\"token_count\\",\\"info\\":{\\"total_token_usage\\":{\\"total_tokens\\":1234}},$rl}}"
} > "$day/rollout-own-$$.jsonl"
echo '{"type":"session_meta","payload":{"cwd":"/elsewhere"}}' > "$day/rollout-foreign-$$.jsonl"
printf '%s' '{"image":1,"room":"other","tags":[],"caption":"x"}' > "$out"
echo "stub stderr" >&2
exit "\${STUB_EXIT:-0}"
`,
  );
  chmodSync(bin, 0o755);
  const batch = join(root, "run", "batch");
  mkdirSync(batch, { recursive: true });
  const files = () => readdirSync(sessions, { recursive: true }) as string[];
  return { bin, sessions, batch, files };
}

describe("createCodexRunner", () => {
  for (const exit of ["0", "1"]) {
    it(`returns the run's own tokens, model and limits, and deletes only its own rollout (exit ${exit})`, async () => {
      const { bin, sessions, batch, files } = stubCodex();
      const run = createCodexRunner({ bin, sessionsDir: sessions, env: { PATH: process.env.PATH, SESSIONS: sessions, STUB_EXIT: exit } });
      const r = await run(batch, [join(batch, "1.jpg")], "PROMPT");
      expect(r).toMatchObject({
        exitCode: Number(exit),
        lastMessage: '{"image":1,"room":"other","tags":[],"caption":"x"}',
        tokens: 1234,
        model: "gpt-stub",
        limits: { primary: 7, secondary: 36 },
      });
      expect(r.stderr).toContain("stub stderr");
      const left = files().filter((f) => f.endsWith(".jsonl"));
      expect(left.some((f) => f.includes("rollout-foreign-"))).toBe(true);
      expect(left.some((f) => f.includes("rollout-own-"))).toBe(false);
      expect(existsSync(join(batch, "..", "last-message.txt"))).toBe(true);
    });
  }
});

describe("sweepStaleBatchDirs", () => {
  it("removes batch dirs a killed run left behind (older than the cutoff) and nothing else", async () => {
    const root = mkdtempSync(join(tmpdir(), "sweep-"));
    const old = join(root, "dh-codex-tag-old");
    const fresh = join(root, "dh-codex-tag-fresh");
    const other = join(root, "something-else");
    for (const d of [old, fresh, other]) mkdirSync(join(d, "batch"), { recursive: true });
    const now = Date.now();
    for (const d of [old, other]) utimesSync(d, (now - 7 * 3_600_000) / 1000, (now - 7 * 3_600_000) / 1000);
    expect(await sweepStaleBatchDirs(root, now, 6 * 3_600_000)).toEqual([old]);
    expect([existsSync(old), existsSync(fresh), existsSync(other)]).toEqual([false, true, true]);
  });
});
