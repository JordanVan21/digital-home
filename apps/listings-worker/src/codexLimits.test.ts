import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCodexRateLimits, readCodexSession } from "./codexLimits";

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

describe("readCodexSession", () => {
  it("finds the run by its working directory: model and tokens", async () => {
    const fixture = await readFile(FIXTURE, "utf8");
    await rollout("2026-12-23", "other", fixture.replaceAll("dh-codex-tag-FIXTURE", "elsewhere"), NOW - 5_000);
    await rollout("2026-12-23", "ours", fixture, NOW - 30_000);
    expect(readCodexSession(dir, "/private/tmp/dh-codex-tag-FIXTURE/batch", NOW - 60_000)).toEqual({
      model: "gpt-6.2-sol",
      tokens: 19744,
    });
    expect(readCodexSession(dir, "/nowhere", NOW - 60_000)).toBeNull();
  });
});
