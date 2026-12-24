import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCodexRateLimits, takeCodexSession } from "./codexLimits";

// A real rollout's session_meta, turn_context and token_count lines, numbers only (no content).
const FIXTURE = fileURLToPath(new URL("./__fixtures__/codex-rollout.jsonl", import.meta.url));
// 2026-12-24T05:55Z, before both windows' resets_at in the fixture.
const NOW = Date.parse("2026-12-24T06:00:00Z");

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "codex-limits-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A rollout file under sessions/YYYY/MM/DD with the given mtime. */
async function rollout(day: string, name: string, body: string, mtimeMs: number): Promise<string> {
  const d = join(dir, ...day.split("-"));
  await mkdir(d, { recursive: true });
  const f = join(d, `rollout-${name}.jsonl`);
  await writeFile(f, body);
  await utimes(f, mtimeMs / 1000, mtimeMs / 1000);
  return f;
}

const withLimits = (fixture: string, primary: number, secondary: number) =>
  fixture
    .replace('"primary":{"used_percent":0.0', `"primary":{"used_percent":${primary}`)
    .replace('"secondary":{"used_percent":35.0', `"secondary":{"used_percent":${secondary}`);

describe("readCodexRateLimits", () => {
  it("reads the newest rollout file after sinceMs, in the real format", async () => {
    const fixture = await readFile(FIXTURE, "utf8");
    await rollout("2026-12-23", "older", withLimits(fixture, 12, 30), NOW - 60_000);
    await rollout("2026-12-23", "newest", fixture, NOW - 30_000);
    expect(readCodexRateLimits(dir, NOW - 120_000, NOW)).toEqual({ primary: 0, secondary: 35 });
  });

  it("takes the last rate_limits line of the file", async () => {
    const fixture = await readFile(FIXTURE, "utf8");
    await rollout("2026-12-23", "a", fixture + withLimits(fixture, 7, 36), NOW - 30_000);
    expect(readCodexRateLimits(dir, NOW - 120_000, NOW)).toEqual({ primary: 7, secondary: 36 });
  });

  it("is null with no rollout after sinceMs, and skips a newer file with no rate_limits", async () => {
    const fixture = await readFile(FIXTURE, "utf8");
    await rollout("2026-12-23", "old", fixture, NOW - 3_600_000);
    expect(readCodexRateLimits(dir, NOW - 60_000, NOW)).toBeNull();
    await rollout("2026-12-23", "empty", '{"type":"session_meta","payload":{}}\n', NOW - 10_000);
    expect(readCodexRateLimits(dir, NOW - 7_200_000, NOW)).toEqual({ primary: 0, secondary: 35 });
    expect(readCodexRateLimits(join(dir, "missing"), 0, NOW)).toBeNull();
  });

  it("counts a window that has reset since the reading as 0", async () => {
    const fixture = await readFile(FIXTURE, "utf8");
    await rollout("2026-12-23", "a", withLimits(fixture, 60, 35), NOW - 30_000);
    // primary resets_at is 1798109240 (2026-12-24T10:07:20Z).
    expect(readCodexRateLimits(dir, 0, Date.parse("2026-12-24T11:00:00Z"))).toEqual({ primary: 0, secondary: 35 });
  });
});

describe("takeCodexSession", () => {
  const OWN = "/private/tmp/dh-codex-tag-FIXTURE/batch";

  it("reads the run's own rollouts (found by cwd): model, tokens summed, its own limits; then deletes only those", async () => {
    const fixture = await readFile(FIXTURE, "utf8");
    const own = await rollout("2026-12-23", "own", withLimits(fixture, 50, 36), NOW - 30_000);
    // A helper agent the run spawned writes its own rollout with the same cwd.
    const helper = await rollout("2026-12-23", "own-helper", withLimits(fixture, 49, 36), NOW - 40_000);
    // The executive's concurrent session: newer, lower numbers, another cwd. Never read, never touched.
    const foreign = await rollout(
      "2026-12-23",
      "foreign",
      withLimits(fixture, 12, 35).replaceAll("dh-codex-tag-FIXTURE", "elsewhere"),
      NOW - 1_000,
    );
    expect(readCodexRateLimits(dir, NOW - 60_000, NOW)).toEqual({ primary: 12, secondary: 35 });
    const got = takeCodexSession(dir, OWN, NOW - 60_000, NOW);
    expect(got).toEqual({
      model: "gpt-6.2-sol",
      tokens: 2 * 19744,
      limits: { primary: 50, secondary: 36 },
      deleted: expect.arrayContaining([own, helper]),
    });
    expect(got.deleted).toHaveLength(2);
    expect(existsSync(own)).toBe(false);
    expect(existsSync(helper)).toBe(false);
    expect(existsSync(foreign)).toBe(true);
  });

  it("finds nothing (and deletes nothing) for another cwd or older files", async () => {
    const fixture = await readFile(FIXTURE, "utf8");
    const old = await rollout("2026-12-23", "old", fixture, NOW - 3_600_000);
    expect(takeCodexSession(dir, OWN, NOW - 60_000, NOW)).toEqual({ model: null, tokens: null, limits: null, deleted: [] });
    expect(takeCodexSession(dir, "/nowhere", 0, NOW).deleted).toEqual([]);
    expect(existsSync(old)).toBe(true);
  });

  it("deletes its own rollout even when it holds no usable line", async () => {
    const f = await rollout("2026-12-23", "broken", `{"type":"session_meta","payload":{"cwd":"${OWN}"}}\n{oops\n`, NOW - 5_000);
    expect(takeCodexSession(dir, OWN, NOW - 60_000, NOW)).toEqual({ model: null, tokens: null, limits: null, deleted: [f] });
    expect(existsSync(f)).toBe(false);
  });
});
