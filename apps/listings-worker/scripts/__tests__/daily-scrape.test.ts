// Runs the real daily-scrape.sh against stub `claude` and `pnpm` binaries on PATH.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "daily-scrape.sh",
);
const today = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles",
}).format(new Date());

/** A fake repo with the script, stub binaries, and a log of every pnpm call. */
function sandbox(claudeBody: string, pnpmBody = "exit 0") {
  const root = mkdtempSync(join(tmpdir(), "daily-scrape-"));
  const scripts = join(root, "apps/listings-worker/scripts");
  const inbox = join(root, "apps/listings-worker/inbox");
  const bin = join(root, "bin");
  mkdirSync(scripts, { recursive: true });
  mkdirSync(bin);
  copyFileSync(SCRIPT, join(scripts, "daily-scrape.sh"));
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("claude", claudeBody);
  stub("pnpm", `printf '%s\\n' "$*" >> "$STUB_LOG"\n${pnpmBody}`);
  const log = join(root, "pnpm.log");
  const run = (env: Record<string, string> = {}) => {
    const started = Date.now();
    const r = spawnSync("/bin/bash", [join(scripts, "daily-scrape.sh")], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        STUB_LOG: log,
        INBOX: inbox,
        TODAY: today,
        ...env,
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    const calls = existsSync(log)
      ? readFileSync(log, "utf8").trim().split("\n")
      : [];
    return { ...r, calls, ms: Date.now() - started };
  };
  return { root, inbox, run };
}

describe("daily-scrape.sh", () => {
  it("TERMs then KILLs a claude that ignores TERM, and records skips", () => {
    const { root, run } = sandbox(
      `echo $$ > "$STUB_PIDS"; trap '' TERM; sleep 60 & echo $! >> "$STUB_PIDS"; wait`,
    );
    const pids = join(root, "pids");
    const r = run({
      CLAUDE_TIMEOUT_SECS: "1",
      CLAUDE_KILL_GRACE_SECS: "1",
      STUB_PIDS: pids,
    });
    expect(r.status).toBe(1);
    expect(r.ms).toBeLessThan(15_000);
    expect(r.stdout).toMatch(/claude timed out after 1s/);
    expect(r.stdout).toMatch(/claude exited 137/);
    for (const pid of readFileSync(pids, "utf8").trim().split("\n"))
      expect(() => process.kill(Number(pid), 0)).toThrow();
    expect(r.calls).toEqual([
      "listings:once",
      expect.stringMatching(/^listings ingest --skip zillow --reason Chrome or Claude unavailable: claude exit 137/),
      expect.stringMatching(/^listings ingest --skip apartments_com --reason Chrome or Claude unavailable: claude exit 137/),
    ]);
  });

  it("ingests inbox files by absolute path, --complete only when meta says so, and records a failed ingest", () => {
    const { inbox, run } = sandbox(
      `mkdir -p "$INBOX"
echo '[]' > "$INBOX/zillow-$TODAY.json"
echo '{"complete":true,"pages":3,"stoppedBecause":"end"}' > "$INBOX/zillow-$TODAY.json.meta.json"
echo '[]' > "$INBOX/apartments_com-$TODAY.json"
echo '{"complete":false,"pages":25,"stoppedBecause":"page_cap"}' > "$INBOX/apartments_com-$TODAY.json.meta.json"
echo "RESULT zillow ok 0 listings"`,
      `case "$*" in *"zillow-"*) echo "Cannot read file" >&2; exit 2;; esac; exit 0`,
    );
    const r = run();
    expect(r.status).toBe(1);
    const z = join(inbox, `zillow-${today}.json`);
    const a = join(inbox, `apartments_com-${today}.json`);
    expect(r.calls).toEqual([
      "listings:once",
      `listings ingest ${z} --source zillow --complete`,
      "listings ingest --skip zillow --reason ingest failed: exit 2: Cannot read file",
      `listings ingest ${a} --source apartments_com`,
    ]);
  });

  it("ingests a partial file before recording the challenge skip", () => {
    const { inbox, run } = sandbox(
      `mkdir -p "$INBOX"
echo '[]' > "$INBOX/zillow-$TODAY.json"
echo '{"complete":false,"pages":2,"stoppedBecause":"challenge"}' > "$INBOX/zillow-$TODAY.json.meta.json"
echo 'zillow: press-and-hold challenge on page 3' > "$INBOX/zillow-$TODAY.skipped.txt"
echo '[]' > "$INBOX/apartments_com-$TODAY.json"
echo '{"complete":true,"pages":1,"stoppedBecause":"end"}' > "$INBOX/apartments_com-$TODAY.json.meta.json"`,
    );
    const r = run();
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([
      "listings:once",
      `listings ingest ${join(inbox, `zillow-${today}.json`)} --source zillow`,
      "listings ingest --skip zillow --reason zillow: press-and-hold challenge on page 3",
      `listings ingest ${join(inbox, `apartments_com-${today}.json`)} --source apartments_com --complete`,
    ]);
  });

  it("passes the narrow tool lists to claude", () => {
    const { root, run } = sandbox(`printf '%s\\n' "$@" > "$STUB_ARGS"`);
    const argsFile = join(root, "args");
    run({ STUB_ARGS: argsFile });
    const args = readFileSync(argsFile, "utf8").trim().split("\n");
    const allowed = args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--disallowedTools"));
    const denied = args.slice(args.indexOf("--disallowedTools") + 1, args.indexOf("--"));
    expect(allowed).not.toContain("Read");
    expect(allowed.some((t) => t.includes("javascript_tool"))).toBe(false);
    expect(allowed.filter((t) => t.startsWith("Bash("))).toEqual([
      "Bash(pnpm --filter @house/listings-worker exec tsx scripts/active-searches.ts)",
    ]);
    expect(allowed.filter((t) => /^(Read|Write)\(/.test(t))).toEqual([
      `Write(/${root}/apps/listings-worker/inbox/**)`,
      `Read(/${root}/apps/listings-worker/inbox/**)`,
    ]);
    expect(denied).toEqual([
      "mcp__claude-in-chrome__javascript_tool",
      "Read(.env*)",
      "Read(**/.env*)",
      "Bash(cat:*)",
    ]);
    expect(args.at(-1)).toBe("/scrape-listings zillow apartments_com");
  });
});
