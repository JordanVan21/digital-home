// Runs the real daily-scrape.sh against stub `claude` and `pnpm` binaries on PATH.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = join(HERE, "..");
const SKILL = join(HERE, "../../../../.claude/skills/scrape-listings/SKILL.md");
const today = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles",
}).format(new Date());
/** Today's weekday in Pacific time, as `date +%a` prints it in the C locale ("Mon"). */
const weekday = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  weekday: "short",
}).format(new Date());
const otherDay = weekday === "Sun" ? "Mon" : "Sun";
const ALL_DAYS = "Mon,Tue,Wed,Thu,Fri,Sat,Sun";
/** The last steps of every run: vibe-search vectors (AGE-50), Codex photo tags (AGE-51), then place ids (AGE-47). */
const EMBED_CALL = "listings embed --limit 400 --deadline-minutes 150";
const TAG_CALL = "listings tag-photos";
const PLACES_CALL = "listings places-match --limit 200";
const TAIL = [EMBED_CALL, TAG_CALL, PLACES_CALL];
const PLAN_CALL =
  "--filter @house/listings-worker exec tsx scripts/active-searches.ts";
const plan = (n: number) =>
  JSON.stringify({ inboxDir: "/x", today, searches: Array(n).fill({ id: "s" }) });

/** A fake repo with the script, the guard, the skill, stub binaries, and a log of every pnpm call. */
function sandbox(claudeBody: string, pnpmBody = "exit 0", searches = 1) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "daily-scrape-")));
  const scripts = join(root, "apps/listings-worker/scripts");
  const inbox = join(root, "apps/listings-worker/inbox");
  const bin = join(root, "bin");
  mkdirSync(scripts, { recursive: true });
  mkdirSync(join(root, ".claude/skills/scrape-listings"), { recursive: true });
  mkdirSync(bin);
  for (const f of ["daily-scrape.sh", "chrome-url-guard.mjs"])
    copyFileSync(join(SCRIPTS, f), join(scripts, f));
  // The reviewed JavaScript snippets the guard allows byte for byte (AGE-58).
  mkdirSync(join(scripts, "chrome-snippets"));
  for (const f of readdirSync(join(SCRIPTS, "chrome-snippets")))
    copyFileSync(join(SCRIPTS, "chrome-snippets", f), join(scripts, "chrome-snippets", f));
  copyFileSync(SKILL, join(root, ".claude/skills/scrape-listings/SKILL.md"));
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("claude", claudeBody);
  stub(
    "pnpm",
    `printf '%s\\n' "$*" >> "$STUB_LOG"
case "$*" in *active-searches*) printf '%s' '${plan(searches)}'; exit 0;; esac
${pnpmBody}`,
  );
  // Stands in for macOS pmset: AC power unless STUB_POWER says otherwise.
  stub(
    "pmset",
    `[ "$*" = "-g ps" ] && echo "Now drawing from '\${STUB_POWER:-AC Power}'"`,
  );
  // Stands in for macOS caffeinate on every host: logs its args, then runs the command.
  stub(
    "caffeinate",
    `[ -n "\${STUB_CAF:-}" ] && printf '%s\\n' "$*" >> "$STUB_CAF"
shift 2; exec "$@"`,
  );
  const log = join(root, "pnpm.log");
  const script = join(scripts, "daily-scrape.sh");
  const envFor = (env: Record<string, string>) => {
    // An inherited DAILY_SCRAPE_AWAKE (tests run from inside a daily run) would skip the wrap.
    const base: NodeJS.ProcessEnv = { ...process.env };
    delete base.DAILY_SCRAPE_AWAKE;
    delete base.CHROME_SCRAPE_DAYS;
    return {
      ...base,
      PATH: `${bin}:${process.env.PATH}`,
      STUB_LOG: log,
      INBOX: inbox,
      TODAY: today,
      // Most tests are about the Chrome step, whatever day they run on (AGE-42).
      CHROME_SCRAPE_DAYS: ALL_DAYS,
      ...env,
    };
  };
  const callsSoFar = () =>
    existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const run = (env: Record<string, string> = {}, args: string[] = []) => {
    const started = Date.now();
    const r = spawnSync("/bin/bash", [script, ...args], {
      env: envFor(env),
      encoding: "utf8",
      timeout: 30_000,
    });
    return { ...r, calls: callsSoFar(), ms: Date.now() - started };
  };
  /** Starts the script, sends `signal` once `ready()` holds, and resolves when it exits. */
  const runAndSignal = (
    env: Record<string, string>,
    ready: () => boolean,
    signal: NodeJS.Signals,
  ) =>
    new Promise<{ status: number | null; stdout: string; calls: string[] }>(
      (resolve, reject) => {
        const child = spawn("/bin/bash", [script], { env: envFor(env) });
        let stdout = "";
        child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
        child.stderr.resume();
        const poll = setInterval(() => {
          if (ready()) {
            clearInterval(poll);
            child.kill(signal);
          }
        }, 50);
        child.on("error", reject);
        child.on("close", (status) => {
          clearInterval(poll);
          resolve({ status, stdout, calls: callsSoFar() });
        });
      },
    );
  return { root, inbox, scripts, run, runAndSignal };
}

// The two watchdog tests take timeout (1 s) + grace (2 s) + script start-up (the guard
// self-test and plan parsing start node several times: 0.3 to 2.5 s, more on a busy host),
// so 3.3 to 6 s in all. vitest's 5 s default made them fail about half the time. Wall time
// also counts host sleep, so run these on an awake machine.
const WATCHDOG_TEST_MS = 20_000;

const lines = (file: string) =>
  existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : [];

const dead = (pidsFile: string) => {
  for (const pid of readFileSync(pidsFile, "utf8").trim().split("\n"))
    expect(() => process.kill(Number(pid), 0), `pid ${pid}`).toThrow();
};

describe("daily-scrape.sh", () => {
  it("TERMs then KILLs a claude that ignores TERM, and records skips", () => {
    const { root, run } = sandbox(
      `echo $$ > "$STUB_PIDS"; trap '' TERM; sleep 60 & echo $! >> "$STUB_PIDS"; wait`,
    );
    const pids = join(root, "pids");
    const r = run({
      CLAUDE_TIMEOUT_SECS: "1",
      CLAUDE_KILL_GRACE_SECS: "2",
      STUB_PIDS: pids,
    });
    expect(r.status).toBe(1);
    expect(r.ms).toBeLessThan(15_000);
    expect(r.stdout).toMatch(/claude timed out after 1s/);
    expect(r.stdout).toMatch(/sending KILL/);
    expect(r.stdout).toMatch(/claude exited 137 \(stopped by the 1s timeout\)/);
    dead(pids);
    expect(r.calls).toEqual([
      "listings:once",
      PLAN_CALL,
      expect.stringMatching(/^listings ingest --skip zillow --reason Chrome or Claude unavailable: claude exit 137/),
      expect.stringMatching(/^listings ingest --skip apartments_com --reason Chrome or Claude unavailable: claude exit 137/),
      ...TAIL,
    ]);
  }, WATCHDOG_TEST_MS);

  it("KILLs a TERM-ignoring group member after the leader exits on TERM", () => {
    const { root, run } = sandbox(
      `echo $$ > "$STUB_PIDS"
(trap '' TERM; exec sleep 60) &
echo $! >> "$STUB_PIDS"
trap 'exit 143' TERM
sleep 60 & wait`,
    );
    const pids = join(root, "pids");
    const r = run({
      CLAUDE_TIMEOUT_SECS: "1",
      CLAUDE_KILL_GRACE_SECS: "2",
      STUB_PIDS: pids,
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/claude exited 143 \(stopped by the 1s timeout\)/);
    expect(r.stdout).toMatch(/still alive after 2s; sending KILL/);
    dead(pids);
  }, WATCHDOG_TEST_MS);

  it("runs claude sandboxed: inbox cwd, skill + plan prompt, hook settings, no Bash", () => {
    const { root, run } = sandbox(
      `pwd > "$STUB_OUT.cwd"; printf '%s\\n' "$@" > "$STUB_OUT.args"
while [ $# -gt 0 ]; do [ "$1" = --settings ] && cp "$2" "$STUB_OUT.settings"; shift; done`,
    );
    const out = join(root, "claude");
    run({ STUB_OUT: out });
    const inbox = join(root, "apps/listings-worker/inbox");
    expect(readFileSync(`${out}.cwd`, "utf8").trim()).toBe(inbox);

    const args = readFileSync(`${out}.args`, "utf8").split("\n");
    const at = (flag: string) => args.indexOf(flag);
    expect(args.slice(0, 2)).toEqual(["-p", "--chrome"]);
    const allowed = args.slice(at("--allowedTools") + 1, at("--disallowedTools"));
    const denied = args.slice(at("--disallowedTools") + 1, at("--"));
    expect(allowed).toEqual([
      "mcp__claude-in-chrome__tabs_context_mcp",
      "mcp__claude-in-chrome__tabs_create_mcp",
      "mcp__claude-in-chrome__tabs_close_mcp",
      "mcp__claude-in-chrome__navigate",
      "mcp__claude-in-chrome__computer",
      "mcp__claude-in-chrome__read_page",
      "mcp__claude-in-chrome__find",
      "mcp__claude-in-chrome__form_input",
      "mcp__claude-in-chrome__get_page_text",
      // Only the reviewed snippet runs: the URL guard checks its code byte for byte (AGE-58).
      "mcp__claude-in-chrome__javascript_tool",
      `Read(/${inbox}/**)`,
      // Edit rules cover every file-editing tool; a Write(...) rule is ignored with a warning.
      `Edit(/${inbox}/**)`,
    ]);
    expect(allowed.some((t) => t.startsWith("Bash"))).toBe(false);
    expect(allowed.some((t) => t.startsWith("Write"))).toBe(false);
    expect(denied).toEqual([
      "Bash",
      "mcp__claude-in-chrome__browser_batch",
      "mcp__claude-in-chrome__file_upload",
      "mcp__claude-in-chrome__shortcuts_execute",
      "mcp__claude-in-chrome__select_browser",
      "mcp__claude-in-chrome__switch_browser",
      "Read(.env*)",
      "Read(**/.env*)",
    ]);

    const prompt = args.slice(at("--") + 1).join("\n");
    expect(prompt).toMatch(/^# Scrape listings through Chrome/);
    expect(prompt).not.toMatch(/^name: scrape-listings/m);
    expect(prompt).toContain("Arguments: `zillow apartments_com`");
    expect(prompt).not.toContain("$ARGUMENTS");
    // AGE-58: the gallery phase's one rule for the JavaScript tool reaches the nested run.
    expect(prompt).toContain("Only call the JavaScript tool with the exact snippet text given in the plan; never modify");
    expect(prompt).toContain(`SCRAPE PLAN (read by the daily script; use it and run nothing):\n${plan(1)}`);

    const settings = JSON.parse(readFileSync(`${out}.settings`, "utf8"));
    const [entry] = settings.hooks.PreToolUse;
    expect(entry.matcher).toBe(
      "mcp__claude-in-chrome__navigate|mcp__claude-in-chrome__tabs_create_mcp|mcp__claude-in-chrome__browser_batch|mcp__claude-in-chrome__javascript_tool",
    );
    expect(entry.hooks).toEqual([
      {
        type: "command",
        // The node on PATH (`command -v node`), then the guard, both double-quoted.
        command: expect.stringMatching(
          new RegExp(
            `^"/[^"]*/node" "${join(root, "apps/listings-worker/scripts/chrome-url-guard.mjs").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"$`,
          ),
        ),
      },
    ]);
    // The wired command really denies a file: URL.
    const hook = spawnSync("/bin/bash", ["-c", entry.hooks[0].command], {
      input: JSON.stringify({
        tool_name: "mcp__claude-in-chrome__navigate",
        tool_input: { url: `file://${root}/.env` },
      }),
      encoding: "utf8",
    });
    expect(JSON.parse(hook.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    // ... and runs only the exact reviewed snippet (AGE-58).
    const snippet = readFileSync(join(root, "apps/listings-worker/scripts/chrome-snippets/gallery-photos.js"), "utf8");
    const js = (text: string) =>
      spawnSync("/bin/bash", ["-c", entry.hooks[0].command], {
        input: JSON.stringify({
          tool_name: "mcp__claude-in-chrome__javascript_tool",
          tool_input: { action: "javascript_exec", text, tabId: 1 },
        }),
        encoding: "utf8",
      }).stdout;
    expect(js(snippet)).toBe("");
    expect(JSON.parse(js(`${snippet};`)).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it.each([
    ["the guard file is missing", (guard: string) => rmSync(guard)],
    ["the guard allows everything", (guard: string) => writeFileSync(guard, "")],
    ["the guard denies everything", (guard: string) =>
      writeFileSync(guard, 'console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } }))')],
    ["the guard crashes", (guard: string) => writeFileSync(guard, "process.exit(1)")],
    // AGE-58: the self-test also runs the snippet, a one-character change and arbitrary JavaScript.
    ["the guard allows any JavaScript", (guard: string) =>
      writeFileSync(guard, `let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => { if (s.includes("file:")) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } })); });`)],
    ["the guard allows a changed snippet", (guard: string) =>
      writeFileSync(guard, `let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => { if (s.includes("file:") || s.includes("document.cookie")) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } })); });`)],
    ["the snippet file is missing", (guard: string) =>
      rmSync(join(dirname(guard), "chrome-snippets"), { recursive: true })],
  ])("never starts claude when %s, and records both sources as skipped", (_why, breakGuard) => {
    const { root, run } = sandbox(`touch "$STUB_RAN"`);
    breakGuard(join(root, "apps/listings-worker/scripts/chrome-url-guard.mjs"));
    const r = run({ STUB_RAN: join(root, "ran") });
    expect(r.status).toBe(1);
    expect(existsSync(join(root, "ran"))).toBe(false);
    expect(r.stdout).toMatch(/URL guard self-test failed .*; not starting claude/);
    expect(r.calls).toEqual([
      "listings:once",
      PLAN_CALL,
      "listings ingest --skip zillow --reason URL guard self-test failed",
      "listings ingest --skip apartments_com --reason URL guard self-test failed",
      ...TAIL,
    ]);
  });

  it("does not start Chrome when there are no active searches", () => {
    const { root, run } = sandbox(`touch "$STUB_RAN"`, "exit 0", 0);
    const r = run({ STUB_RAN: join(root, "ran") });
    expect(r.status).toBe(0);
    expect(existsSync(join(root, "ran"))).toBe(false);
    expect(r.calls).toEqual(["listings:once", PLAN_CALL, ...TAIL]);
  });

  it("ingests by absolute path, --complete only from meta; skips only when the worker recorded nothing", () => {
    const { inbox, run } = sandbox(
      `echo '[]' > "zillow-$TODAY.json"
echo '{"complete":true,"pages":3,"stoppedBecause":"end"}' > "zillow-$TODAY.json.meta.json"
echo '[]' > "apartments_com-$TODAY.json"
echo '{"complete":false,"pages":25,"stoppedBecause":"page_cap"}' > "apartments_com-$TODAY.json.meta.json"`,
      `case "$*" in
  *"zillow-"*) echo "Cannot read file" >&2; exit 2;;
  *"apartments_com-"*) exit 1;;
esac; exit 0`,
    );
    const r = run();
    expect(r.status).toBe(1);
    const z = join(inbox, `zillow-${today}.json`);
    const a = join(inbox, `apartments_com-${today}.json`);
    expect(r.calls).toEqual([
      "listings:once",
      PLAN_CALL,
      `listings ingest ${z} --source zillow --complete`,
      "listings ingest --skip zillow --reason ingest failed: exit 2: Cannot read file",
      `listings ingest ${a} --source apartments_com`,
      ...TAIL,
    ]);
    expect(r.stdout).toMatch(/apartments_com: ingest recorded a failed run/);
  });

  it("ingests a partial file before the challenge skip, and --ingest-only never repeats it", () => {
    const { inbox, run } = sandbox(
      `echo '[]' > "zillow-$TODAY.json"
echo '{"complete":false,"pages":2,"stoppedBecause":"challenge"}' > "zillow-$TODAY.json.meta.json"
echo 'zillow: press-and-hold challenge on page 3' > "zillow-$TODAY.skipped.txt"`,
    );
    const r = run();
    const z = join(inbox, `zillow-${today}.json`);
    expect(r.calls).toEqual([
      "listings:once",
      PLAN_CALL,
      `listings ingest ${z} --source zillow`,
      "listings ingest --skip zillow --reason zillow: press-and-hold challenge on page 3",
      expect.stringMatching(/^listings ingest --skip apartments_com --reason Chrome or Claude unavailable: claude exit 0, no inbox file/),
      ...TAIL,
    ]);

    const again = run({}, ["--ingest-only"]);
    expect(again.status).toBe(0);
    expect(again.calls.slice(r.calls.length)).toEqual([
      `listings ingest ${z} --source zillow`,
      ...TAIL,
    ]);
    expect(again.stdout).toMatch(/apartments_com: no inbox file for .*; nothing to ingest/);
  });

  it("re-runs itself once under caffeinate -i -s so the Mac stays awake for the whole run", () => {
    const { root, scripts, run } = sandbox("exit 0");
    const caf = join(root, "caf.log");
    const r = run({ STUB_CAF: caf }, ["--ingest-only"]);
    expect(r.status).toBe(0);
    expect(readFileSync(caf, "utf8").trim().split("\n")).toEqual([
      `-i -s /bin/bash ${join(scripts, "daily-scrape.sh")} --ingest-only`,
    ]);
    expect(r.stdout).toMatch(/daily-scrape start --ingest-only/);
    expect(r.stdout).toMatch(/zillow: no inbox file for .*; nothing to ingest/);
  });

  it("runs without caffeinate where it is missing, and says the Mac may sleep", () => {
    const { run } = sandbox("exit 0");
    const r = run({ CAFFEINATE: "no-such-caffeinate" }, ["--ingest-only"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/caffeinate not found; the Mac may sleep during this run/);
    expect(r.stdout).toMatch(/zillow: no inbox file for .*; nothing to ingest/);
  });

  it("moves an earlier run's files for today aside, so a stale complete meta never marks a partial scrape complete", () => {
    // claude dies after writing page-1 cards, before any meta: the earlier complete:true
    // meta must not be what the ingest sees.
    const { inbox, run } = sandbox(`echo '[]' > "zillow-$TODAY.json"; exit 1`);
    mkdirSync(inbox, { recursive: true });
    const earlier = {
      [`zillow-${today}.json`]: '[{"earlier":true}]',
      [`zillow-${today}.json.meta.json`]: '{"complete":true,"pages":7,"stoppedBecause":"end"}',
      [`zillow-${today}.skipped.txt.recorded`]: "zillow: challenge on page 2",
      [`apartments_com-${today}.skipped.txt`]: "apartments_com: access denied",
    };
    for (const [name, body] of Object.entries(earlier)) writeFileSync(join(inbox, name), body);

    const r = run();
    const z = join(inbox, `zillow-${today}.json`);
    expect(r.status).toBe(1);
    expect(r.calls).toEqual([
      "listings:once",
      PLAN_CALL,
      `listings ingest ${z} --source zillow`,
      expect.stringMatching(/^listings ingest --skip apartments_com --reason Chrome or Claude unavailable: claude exit 1, no inbox file/),
      ...TAIL,
    ]);
    // Kept, not deleted: each earlier file is in previous/ with a timestamp suffix.
    const previous = readdirSync(join(inbox, "previous")).sort();
    expect(previous).toHaveLength(4);
    for (const [name, body] of Object.entries(earlier)) {
      const moved = previous.find((f) => f.startsWith(`${name}.`));
      expect(moved, name).toMatch(new RegExp(`^${name.replace(/[.]/g, "\\.")}\\.\\d{8}T\\d{6}Z$`));
      expect(readFileSync(join(inbox, "previous", moved!), "utf8")).toBe(body);
    }
    expect(r.stdout).toMatch(/zillow: moved an earlier run's zillow-.*\.json\.meta\.json to previous\//);

    // --ingest-only moves nothing: it ingests what is there now.
    const again = run({}, ["--ingest-only"]);
    expect(again.status).toBe(0);
    expect(again.calls.slice(r.calls.length)).toEqual([`listings ingest ${z} --source zillow`, ...TAIL]);
    expect(readdirSync(join(inbox, "previous"))).toHaveLength(4);
  });

  it.each([
    ["TERM", 143],
    ["INT", 130],
  ] as const)("on SIG%s stops claude's whole process group, then exits %i", async (sig, code) => {
    // Leader exits on TERM; a member ignores it. The 60 s timeout never fires: the signal does it.
    const { root, runAndSignal } = sandbox(
      `echo $$ > "$STUB_PIDS"
(trap '' TERM; exec sleep 60) &
echo $! >> "$STUB_PIDS"
trap 'exit 143' TERM
sleep 60 & wait`,
    );
    const pids = join(root, "pids");
    const r = await runAndSignal(
      { CLAUDE_TIMEOUT_SECS: "60", CLAUDE_KILL_GRACE_SECS: "2", STUB_PIDS: pids },
      () => lines(pids).length === 2,
      `SIG${sig}`,
    );
    expect(r.status).toBe(code);
    expect(r.stdout).toMatch(new RegExp(`got SIG${sig}; stopping`));
    expect(r.stdout).not.toMatch(/timed out/);
    expect(r.stdout).toMatch(/still alive after 2s; sending KILL/);
    dead(pids);
    expect(r.calls).toEqual(["listings:once", PLAN_CALL]);
  }, WATCHDOG_TEST_MS);

  it("does not wrap again when DAILY_SCRAPE_AWAKE is already set", () => {
    const { root, run } = sandbox("exit 0");
    const caf = join(root, "caf.log");
    const r = run({ STUB_CAF: caf, DAILY_SCRAPE_AWAKE: "1" }, ["--ingest-only"]);
    expect(r.status).toBe(0);
    expect(existsSync(caf)).toBe(false);
    expect(r.stdout).not.toMatch(/caffeinate not found/);
    expect(r.stdout).toMatch(/zillow: no inbox file for .*; nothing to ingest/);
  });

  describe("embed step (AGE-50)", () => {
    it("runs after ingest and before places-match; its failure is logged and never fails the scrape", () => {
      const { run } = sandbox(
        "exit 0",
        `case "$*" in *embed*) echo "embed blew up" >&2; exit 3;; esac; exit 0`,
      );
      const r = run({ CHROME_SCRAPE_DAYS: otherDay });
      expect(r.calls).toEqual(["listings:once", EMBED_CALL, TAG_CALL, PLACES_CALL]);
      expect(r.stdout).toMatch(/embed failed \(exit 3\); continuing/);
      expect(r.status).toBe(0);
    });

    it("is left out on battery power, with a log line", () => {
      const { run } = sandbox("exit 0");
      const r = run({ CHROME_SCRAPE_DAYS: otherDay, STUB_POWER: "Battery Power" });
      expect(r.calls).toEqual(["listings:once", PLACES_CALL]);
      expect(r.stdout).toMatch(/embed skipped: on battery power/);
      expect(r.status).toBe(0);
    });
  });

  describe("tag-photos step (AGE-51)", () => {
    it("runs after embed and before places-match; its failure is logged and never fails the scrape", () => {
      const { run } = sandbox(
        "exit 0",
        `case "$*" in *tag-photos*) echo "codex usage limit" >&2; exit 1;; esac; exit 0`,
      );
      const r = run({ CHROME_SCRAPE_DAYS: otherDay });
      expect(r.calls).toEqual(["listings:once", EMBED_CALL, TAG_CALL, PLACES_CALL]);
      expect(r.stdout).toMatch(/tag-photos failed \(exit 1\); continuing/);
      expect(r.status).toBe(0);
    });

    it("runs even when embed failed, and its success never hides another step's failure", () => {
      const { run } = sandbox(
        "exit 0",
        `case "$*" in *embed*) exit 3;; *places-match*) exit 1;; esac; exit 0`,
      );
      const r = run({ CHROME_SCRAPE_DAYS: otherDay });
      expect(r.calls).toEqual(["listings:once", EMBED_CALL, TAG_CALL, PLACES_CALL]);
      expect(r.status).toBe(1);
    });

    it("is left out on battery power, with a log line", () => {
      const { run } = sandbox("exit 0");
      const r = run({ CHROME_SCRAPE_DAYS: otherDay, STUB_POWER: "Battery Power" });
      expect(r.calls).not.toContain(TAG_CALL);
      expect(r.stdout).toMatch(/tag-photos skipped: on battery power/);
    });
  });

  describe("Chrome step schedule (AGE-42)", () => {
    it("runs only Craigslist on a day not in CHROME_SCRAPE_DAYS, and records nothing for Chrome sources", () => {
      const { root, inbox, run } = sandbox(`touch "$STUB_RAN"`);
      mkdirSync(inbox, { recursive: true });
      writeFileSync(join(inbox, `zillow-${today}.json`), "[]"); // e.g. from a manual run
      const r = run({ STUB_RAN: join(root, "ran"), CHROME_SCRAPE_DAYS: otherDay });
      expect(r.status).toBe(0);
      expect(existsSync(join(root, "ran"))).toBe(false);
      expect(r.calls).toEqual(["listings:once", ...TAIL]);
      expect(r.stdout).toContain(
        `chrome step not scheduled today (${weekday}; CHROME_SCRAPE_DAYS=${otherDay})`,
      );
      expect(r.stdout).not.toMatch(/skip/);
      // Nothing moved aside either: --ingest-only can still pick the file up.
      expect(existsSync(join(inbox, `zillow-${today}.json`))).toBe(true);
    });

    it("--chrome-now forces the Chrome step on an unscheduled day", () => {
      const { root, run } = sandbox(`touch "$STUB_RAN"`);
      const r = run({ STUB_RAN: join(root, "ran"), CHROME_SCRAPE_DAYS: otherDay }, ["--chrome-now"]);
      expect(existsSync(join(root, "ran"))).toBe(true);
      expect(r.calls.slice(0, 2)).toEqual(["listings:once", PLAN_CALL]);
      expect(r.stdout).toMatch(/daily-scrape start --chrome-now/);
      expect(r.stdout).not.toMatch(/not scheduled/);
    });

    it("defaults to Mon,Thu", () => {
      const { root, run } = sandbox(`touch "$STUB_RAN"`);
      const r = run({ STUB_RAN: join(root, "ran"), CHROME_SCRAPE_DAYS: "" });
      const scheduled = weekday === "Mon" || weekday === "Thu";
      expect(existsSync(join(root, "ran"))).toBe(scheduled);
      if (!scheduled)
        expect(r.stdout).toContain(`not scheduled today (${weekday}; CHROME_SCRAPE_DAYS=Mon,Thu)`);
    });

    it("matches day names case-insensitively, by their first three letters, with spaces", () => {
      const { root, run } = sandbox(`touch "$STUB_RAN"`);
      const long = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Los_Angeles",
        weekday: "long",
      }).format(new Date());
      run({ STUB_RAN: join(root, "ran"), CHROME_SCRAPE_DAYS: `${otherDay}, ${long.toLowerCase()}` });
      expect(existsSync(join(root, "ran"))).toBe(true);
    });

    it("logs an unknown day name and ignores it", () => {
      const { root, run } = sandbox(`touch "$STUB_RAN"`);
      const r = run({ STUB_RAN: join(root, "ran"), CHROME_SCRAPE_DAYS: `Funday,${otherDay}` });
      expect(existsSync(join(root, "ran"))).toBe(false);
      expect(r.stdout).toMatch(/CHROME_SCRAPE_DAYS: ignoring unknown day "Funday"/);
    });

    it("--ingest-only ingests today's files whatever the day", () => {
      const { inbox, run } = sandbox("exit 0");
      mkdirSync(inbox, { recursive: true });
      const z = join(inbox, `zillow-${today}.json`);
      writeFileSync(z, "[]");
      const r = run({ CHROME_SCRAPE_DAYS: otherDay }, ["--ingest-only"]);
      expect(r.status).toBe(0);
      expect(r.calls).toEqual([`listings ingest ${z} --source zillow`, ...TAIL]);
    });

    it("rejects an unknown argument", () => {
      const { run } = sandbox("exit 0");
      const r = run({}, ["--chrome-later"]);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/usage: daily-scrape\.sh \[--ingest-only\] \[--chrome-now\]/);
      expect(r.calls).toEqual([]);
    });
  });

  describe("gallery files (AGE-58)", () => {
    it("ingests a gallery file with --gallery after the source's results, and never as a skip", () => {
      const { inbox, run } = sandbox(
        `echo '[]' > "zillow-$TODAY.json"
echo '{"complete":true,"pages":3,"stoppedBecause":"end","cappedCities":[]}' > "zillow-$TODAY.json.meta.json"
echo '[{"url":"https://www.zillow.com/homedetails/1_zpid/","photos":[]}]' > "zillow-gallery-$TODAY.json"
echo '[]' > "apartments_com-$TODAY.json"`,
      );
      const r = run();
      expect(r.status).toBe(0);
      expect(r.calls).toEqual([
        "listings:once",
        PLAN_CALL,
        `listings ingest ${join(inbox, `zillow-${today}.json`)} --source zillow --complete`,
        `listings ingest ${join(inbox, `zillow-gallery-${today}.json`)} --source zillow --gallery`,
        `listings ingest ${join(inbox, `apartments_com-${today}.json`)} --source apartments_com`,
        ...TAIL,
      ]);
      expect(r.stdout).toMatch(/zillow: ingested zillow-gallery-.*\.json/);
    });

    it("a failed gallery ingest fails the run but records no skip; a gallery block is logged, not recorded", () => {
      const { inbox, run } = sandbox(
        `echo '[]' > "zillow-$TODAY.json"
echo '[]' > "zillow-gallery-$TODAY.json"
echo 'zillow: press-and-hold challenge on gallery page 12' > "zillow-gallery-$TODAY.skipped.txt"
echo '[]' > "apartments_com-$TODAY.json"`,
        `case "$*" in *"--gallery"*) echo "Cannot read file" >&2; exit 2;; esac; exit 0`,
      );
      const r = run();
      expect(r.status).toBe(1);
      expect(r.calls.filter((c) => c.includes("--skip"))).toEqual([]);
      expect(r.stdout).toMatch(/zillow: gallery ingest failed \(exit 2\)/);
      expect(r.stdout).toMatch(/zillow: gallery phase stopped: zillow: press-and-hold challenge on gallery page 12/);
      expect(existsSync(join(inbox, `zillow-gallery-${today}.skipped.txt.recorded`))).toBe(true);
      expect(existsSync(join(inbox, `zillow-gallery-${today}.skipped.txt`))).toBe(false);
    });

    it("moves an earlier run's gallery files aside; --ingest-only ingests today's gallery", () => {
      const { inbox, run } = sandbox(`exit 0`);
      mkdirSync(inbox, { recursive: true });
      writeFileSync(join(inbox, `zillow-gallery-${today}.json`), "[]");
      writeFileSync(join(inbox, `zillow-gallery-${today}.skipped.txt.recorded`), "x");
      run();
      const previous = readdirSync(join(inbox, "previous"));
      expect(previous.some((f) => f.startsWith(`zillow-gallery-${today}.json.`))).toBe(true);
      expect(previous.some((f) => f.startsWith(`zillow-gallery-${today}.skipped.txt.recorded.`))).toBe(true);

      writeFileSync(join(inbox, `apartments_com-gallery-${today}.json`), "[]");
      const again = run({}, ["--ingest-only"]);
      expect(again.calls).toContain(
        `listings ingest ${join(inbox, `apartments_com-gallery-${today}.json`)} --source apartments_com --gallery`,
      );
    });
  });

  it("never ingests --complete when the meta lists capped cities, even if it says complete", () => {
    const { inbox, run } = sandbox(
      `echo '[]' > "apartments_com-$TODAY.json"
echo '{"complete":true,"pages":80,"stoppedBecause":"end","cappedCities":["Oakland, CA"]}' > "apartments_com-$TODAY.json.meta.json"
echo '[]' > "zillow-$TODAY.json"
echo '{"complete":true,"pages":3,"stoppedBecause":"end","cappedCities":[]}' > "zillow-$TODAY.json.meta.json"`,
    );
    const r = run();
    expect(r.calls).toContain(`listings ingest ${join(inbox, `apartments_com-${today}.json`)} --source apartments_com`);
    expect(r.calls).toContain(`listings ingest ${join(inbox, `zillow-${today}.json`)} --source zillow --complete`);
  });
});
