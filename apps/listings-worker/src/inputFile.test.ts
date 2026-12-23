import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeCtx, rawListing } from "./ingest.test-helpers";
import { readInputFile, resolveInputPath } from "./inputFile";
import { execute } from "./run";

afterEach(() => vi.unstubAllEnvs());

describe("CLI file arguments", () => {
  it("resolve against INIT_CWD (where the user ran pnpm), else the process cwd", () => {
    vi.stubEnv("INIT_CWD", "/repo");
    expect(resolveInputPath("apps/x/inbox/z.json")).toBe("/repo/apps/x/inbox/z.json");
    expect(resolveInputPath("/abs/z.json")).toBe("/abs/z.json");
    vi.stubEnv("INIT_CWD", undefined);
    expect(resolveInputPath("z.json")).toBe(join(process.cwd(), "z.json"));
  });

  it("a real inbox file given by a path relative to INIT_CWD ingests", async () => {
    const root = mkdtempSync(join(tmpdir(), "listings-init-cwd-"));
    mkdirSync(join(root, "inbox"));
    writeFileSync(
      join(root, "inbox", "zillow-2026-12-22.json"),
      JSON.stringify([rawListing({ source: "zillow", sourceListingId: "123" })]),
    );
    vi.stubEnv("INIT_CWD", root);
    const ctx = makeCtx();
    const { rows, exitCode } = await execute(
      {
        kind: "ingest",
        file: "inbox/zillow-2026-12-22.json",
        source: "zillow",
        force: false,
        complete: false,
        deadlineMinutes: 5,
      },
      {
        repo: ctx.repo,
        adapters: [],
        geocode: ctx.geocode,
        reverseGeocodeCity: ctx.reverseGeocodeCity,
        hashPhoto: ctx.hashPhoto,
        readFile: readInputFile,
        now: ctx.now,
      },
    );
    expect(exitCode).toBe(0);
    expect(rows[0]).toMatchObject({ status: "ok", counts: { found: 1, new: 1 } });
  });
});
