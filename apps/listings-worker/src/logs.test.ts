import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stamp, trimLog } from "./logs";

describe("trimLog", () => {
  it("keeps only the last lines", async () => {
    const dir = await mkdtemp(join(tmpdir(), "log-"));
    const f = join(dir, "a.log");
    await writeFile(
      f,
      Array.from({ length: 10 }, (_, i) => `l${i}`).join("\n") + "\n",
    );
    await trimLog(f, 3);
    expect(await readFile(f, "utf8")).toBe("l7\nl8\nl9\n");
  });
  it("leaves a short or missing file alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "log-"));
    const f = join(dir, "a.log");
    await writeFile(f, "x\n");
    await trimLog(f, 3);
    expect(await readFile(f, "utf8")).toBe("x\n");
    await expect(trimLog(join(dir, "none.log"), 3)).resolves.toBeUndefined();
  });
  it("stamps with ISO time", () => {
    expect(stamp("hi", new Date("2026-12-22T16:00:00Z"))).toBe(
      "2026-12-22T16:00:00.000Z hi",
    );
  });
});
