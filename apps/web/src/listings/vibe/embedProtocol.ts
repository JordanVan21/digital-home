/** Messages between the page and the model worker (embedWorker.ts), and small vector helpers. */

/** The worker runs two models: the text encoder (typed vibes) and the image encoder (reference photos). */
export type ModelPart = "text" | "image";

/**
 * Where a model load is. Only `downloading-model` reports bytes; the runtime (onnxruntime's wasm)
 * and session creation report nothing until they finish, then `ready`.
 */
export type LoadPhase = "downloading-model" | "loading-runtime" | "creating-session" | "ready";

export type EmbedRequest =
  | { id: number; kind: "text"; text: string }
  | { id: number; kind: "image"; image: Blob };

export type EmbedResponse =
  /** Bytes of the part's model files fetched so far (from the network or the browser cache). */
  | { kind: "progress"; part: ModelPart; loaded: number; total: number }
  | { kind: "phase"; part: ModelPart; phase: Exclude<LoadPhase, "ready"> }
  | { kind: "ready"; part: ModelPart }
  | { id: number; kind: "vector"; vector: Float32Array }
  /** With `part`, that model failed to load; without, only this request failed. */
  | { id: number; kind: "error"; message: string; part?: ModelPart };

/** Unit length, so cosine similarity is a dot product (the worker's vectors are stored this way). */
export function l2normalize(v: Float32Array): Float32Array {
  let s = 0;
  for (const x of v) s += x * x;
  const n = Math.sqrt(s) || 1;
  return v.map((x) => x / n);
}

/** pgvector's text form, "[0.1,0.2,…]", which PostgREST passes to a `vector` parameter. */
export const toQueryVector = (v: Float32Array): string => `[${Array.from(v).join(",")}]`;

/** A typed vibe plus a collection's style: the normalized sum (spec §4.6 item 3). */
export function blend(a: Float32Array, b: Float32Array): Float32Array {
  return l2normalize(a.map((x, i) => x + (b[i] ?? 0)));
}
