import { readFileSync } from "node:fs";
import { EMBED_DIM, EMBED_MODEL, EMBED_REVISION } from "@house/contracts";
import { describe, expect, it } from "vitest";
import { PINNED_MODEL, embedImages, embedTexts } from "./model";

// Runs the real model on CPU. The weights download once into the model cache
// (see model.ts), so only the first run touches the network.
const TIMEOUT_MS = 300_000;

const norm = (v: Float32Array) => Math.sqrt(v.reduce((s, x) => s + x * x, 0));
const dot = (a: Float32Array, b: Float32Array) => a.reduce((s, x, i) => s + x * b[i]!, 0);

describe("embedding model", () => {
  it("loads EMBED_MODEL pinned to a Hub commit", () => {
    expect(PINNED_MODEL).toMatchObject({ id: EMBED_MODEL, dim: EMBED_DIM, revision: EMBED_REVISION });
    expect(EMBED_REVISION).toMatch(/^[0-9a-f]{40}$/);
  });

  it(
    "embeds text into EMBED_DIM unit vectors",
    async () => {
      const [v] = await embedTexts(["a"]);
      expect(v!.length).toBe(EMBED_DIM);
      expect(Math.abs(norm(v!) - 1)).toBeLessThan(1e-4);
    },
    TIMEOUT_MS,
  );

  it(
    "embeds images into EMBED_DIM unit vectors in the text space",
    async () => {
      const photo = readFileSync(new URL("./__fixtures__/high-rise-exterior.jpg", import.meta.url));
      const [img] = await embedImages([photo]);
      expect(img!.length).toBe(EMBED_DIM);
      expect(Math.abs(norm(img!) - 1)).toBeLessThan(1e-4);

      const [highRise, cottage] = await embedTexts([
        "high rise apartment building",
        "small cottage with garden",
      ]);
      expect(dot(img!, highRise!)).toBeGreaterThan(dot(img!, cottage!));
    },
    TIMEOUT_MS,
  );

  it("returns an empty list for empty input", async () => {
    expect(await embedTexts([])).toEqual([]);
    expect(await embedImages([])).toEqual([]);
  });
});
