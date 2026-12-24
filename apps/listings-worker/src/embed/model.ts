/**
 * Local image/text embeddings in one shared space (vibe search, AGE-48). Runs the
 * pinned transformers.js model on CPU; no API calls. Every vector is L2-normalized,
 * so cosine similarity is a plain dot product.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { EMBED_DIM, EMBED_MODEL, EMBED_REVISION } from "@house/contracts";
import {
  AutoProcessor,
  AutoTokenizer,
  CLIPTextModelWithProjection,
  CLIPVisionModelWithProjection,
  RawImage,
  SiglipTextModel,
  SiglipVisionModel,
  env,
  type Tensor,
} from "@huggingface/transformers";

/** The model families the worker knows how to run. */
export type ModelFamily = "clip" | "siglip";

export interface ModelSpec {
  id: string;
  dim: number;
  family: ModelFamily;
  /** Hub commit to load; unset loads `main` (only the comparison candidates). */
  revision?: string;
}

/** The candidates Task 1 compared (scripts/model-sanity.ts). */
export const CANDIDATE_MODELS: readonly ModelSpec[] = [
  { id: "Xenova/clip-vit-base-patch32", dim: 512, family: "clip" },
  { id: "Xenova/siglip-base-patch16-224", dim: 768, family: "siglip", revision: EMBED_REVISION },
];

export interface Embedder {
  spec: ModelSpec;
  embedImages(images: Buffer[]): Promise<Float32Array[]>;
  embedTexts(texts: string[]): Promise<Float32Array[]>;
}

/** Weights live outside node_modules so reinstalls don't refetch ~600 MB. */
env.cacheDir = process.env.EMBED_MODEL_CACHE ?? join(homedir(), ".cache", "digital-home", "transformers");

/** Images per forward pass: keeps peak memory bounded on long backfills. */
const IMAGE_BATCH = 8;
const TEXT_BATCH = 32;

/**
 * Weight precision. The worker runs fp32. The browser should load fp16, which matches
 * fp32 exactly; its wasm q8 kernels drift (see the vibe model-choice doc).
 */
export type EmbedDtype = "fp32" | "q8";

function l2rows(t: Tensor, dim: number): Float32Array[] {
  const data = t.data as Float32Array;
  const [rows, cols] = t.dims as [number, number];
  if (cols !== dim) throw new Error(`embedding has ${cols} dims, expected ${dim}`);
  const out: Float32Array[] = [];
  for (let r = 0; r < rows; r++) {
    const v = Float32Array.from(data.subarray(r * cols, (r + 1) * cols));
    const n = Math.hypot(...v) || 1;
    for (let i = 0; i < v.length; i++) v[i]! /= n;
    out.push(v);
  }
  return out;
}

async function inBatches<T>(items: T[], size: number, run: (batch: T[]) => Promise<Float32Array[]>) {
  const out: Float32Array[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await run(items.slice(i, i + size))));
  return out;
}

function once<T>(load: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | undefined;
  return () => {
    // A failed load (e.g. offline on first run) is retried on the next call.
    p ??= load().catch((err) => {
      p = undefined;
      throw err;
    });
    return p;
  };
}

/** Build a lazy embedder: nothing loads until the first call of each half. */
export function createEmbedder(spec: ModelSpec, dtype: EmbedDtype = "fp32"): Embedder {
  const siglip = spec.family === "siglip";
  // Every file (weights, tokenizer, processor) comes from the pinned commit.
  const PIN = spec.revision ? { revision: spec.revision } : {};
  const LOAD = { dtype, device: "cpu", ...PIN } as const;
  const text = once(async () => ({
    tokenizer: await AutoTokenizer.from_pretrained(spec.id, PIN),
    model: await (siglip ? SiglipTextModel : CLIPTextModelWithProjection).from_pretrained(spec.id, LOAD),
  }));
  const vision = once(async () => ({
    processor: await AutoProcessor.from_pretrained(spec.id, PIN),
    model: await (siglip ? SiglipVisionModel : CLIPVisionModelWithProjection).from_pretrained(spec.id, LOAD),
  }));

  return {
    spec,
    async embedTexts(texts) {
      if (texts.length === 0) return [];
      const { tokenizer, model } = await text();
      return inBatches(texts, TEXT_BATCH, async (batch) => {
        // SigLIP was trained on fixed 64-token padding; CLIP pads to the longest.
        const inputs = siglip
          ? tokenizer(batch, { padding: "max_length", max_length: 64, truncation: true })
          : tokenizer(batch, { padding: true, truncation: true });
        const out = await model(inputs);
        return l2rows(siglip ? out.pooler_output : out.text_embeds, spec.dim);
      });
    },
    async embedImages(images) {
      if (images.length === 0) return [];
      const { processor, model } = await vision();
      return inBatches(images, IMAGE_BATCH, async (batch) => {
        const raws = await Promise.all(batch.map((b) => RawImage.fromBlob(new Blob([new Uint8Array(b)]))));
        const out = await model(await processor(raws));
        return l2rows(siglip ? out.pooler_output : out.image_embeds, spec.dim);
      });
    },
  };
}

const chosen = CANDIDATE_MODELS.find((m) => m.id === EMBED_MODEL);
if (!chosen || chosen.dim !== EMBED_DIM) {
  throw new Error(`EMBED_MODEL ${EMBED_MODEL} / EMBED_DIM ${EMBED_DIM} is not a known model spec`);
}
/** The model every stored vector comes from: EMBED_MODEL at EMBED_REVISION. */
export const PINNED_MODEL: ModelSpec = chosen;
const shared = createEmbedder(chosen);

/** Embed photos (any format sharp decodes) with the pinned model. */
export const embedImages = (images: Buffer[]) => shared.embedImages(images);
/** Embed text with the pinned model, in the same space as `embedImages`. */
export const embedTexts = (texts: string[]) => shared.embedTexts(texts);
