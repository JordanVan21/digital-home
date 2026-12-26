/// <reference lib="webworker" />
/**
 * The vibe model, off the main thread (AGE-54). Loads EMBED_MODEL at EMBED_REVISION, the same
 * files the listings worker embedded photos and ad text with, and answers one request at a time.
 *
 * - Text: the q4f16 text encoder (~99 MB). It matched the worker's fp32 top 10 on 9.1 of 10
 *   phrases in Task 1's browser check. Never the `_quantized` q8 files: their wasm kernels drift.
 * - Image (reference photos, Task 8): the fp16 vision encoder (~186 MB), loaded only when asked.
 * - SigLIP reads exactly 64 tokens (padding "max_length"), and its vector is `pooler_output`,
 *   L2-normalized, as in apps/listings-worker/src/embed/model.ts.
 *
 * Files are kept in the browser's Cache API by transformers.js (env.useBrowserCache), so the
 * download happens once.
 *
 * The onnxruntime-web runtime (wasm + its .mjs loader, pinned exactly in package.json to the
 * version transformers.js 4.3.2 depends on) is served from our own origin by Vite, in dev and in
 * the build, instead of transformers.js's jsdelivr default.
 *
 * Load phases go to the page: downloading-model (with bytes), loading-runtime (fetching and
 * compiling the runtime), creating-session, then ready. Only the download reports bytes, so the
 * page's stall rule applies to it alone (useEmbed.ts).
 */
import { EMBED_DIM, EMBED_MODEL, EMBED_REVISION } from "@house/contracts";
import {
  AutoProcessor,
  AutoTokenizer,
  RawImage,
  SiglipTextModel,
  SiglipVisionModel,
  env,
  type ProgressInfo,
  type Tensor,
} from "@huggingface/transformers";
import { InferenceSession } from "onnxruntime-web/webgpu";
import ortAsyncifyMjs from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import ortAsyncifyWasm from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import ortMjs from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url";
import ortWasm from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { l2normalize, type EmbedRequest, type EmbedResponse, type ModelPart } from "./embedProtocol";

env.allowLocalModels = false;
env.useBrowserCache = true;

// transformers.js has already chosen its jsdelivr defaults (the asyncify build, or the plain one on
// Safari below 26 without WebGPU). Keep its choice of build; serve the files from our origin.
const ortWasmEnv = env.backends.onnx?.wasm as { wasmPaths?: string | { wasm?: string; mjs?: string } } | undefined;
if (ortWasmEnv) {
  const chosen = typeof ortWasmEnv.wasmPaths === "object" ? (ortWasmEnv.wasmPaths.wasm ?? "") : "";
  const plain = chosen !== "" && !chosen.includes(".asyncify");
  ortWasmEnv.wasmPaths = plain ? { wasm: ortWasm, mjs: ortMjs } : { wasm: ortAsyncifyWasm, mjs: ortAsyncifyMjs };
}

const scope = self as unknown as DedicatedWorkerGlobalScope;
const post = (m: EmbedResponse) => scope.postMessage(m);
const PIN = { revision: EMBED_REVISION } as const;

/** The part loading now (requests run one at a time). */
let loadingPart: ModelPart | null = null;

// The session is created right after the runtime is ready: that call marks the phase change.
// (transformers.js calls InferenceSession.create from this same module, so the wrapper sees it.)
const createSession = InferenceSession.create.bind(InferenceSession);
(InferenceSession as { create: typeof InferenceSession.create }).create = ((...args: unknown[]) => {
  if (loadingPart) post({ kind: "phase", part: loadingPart, phase: "creating-session" });
  return (createSession as (...a: unknown[]) => ReturnType<typeof InferenceSession.create>)(...args);
}) as typeof InferenceSession.create;

/**
 * Reports the summed bytes of a part's files as they arrive. When the model's .onnx file is done,
 * transformers.js goes on to fetch and start the runtime: the loading-runtime phase.
 */
function progress(part: ModelPart) {
  const files = new Map<string, { loaded: number; total: number }>();
  return (p: ProgressInfo) => {
    if (p.status === "done" && /\.onnx$/.test(p.file)) post({ kind: "phase", part, phase: "loading-runtime" });
    if (p.status !== "progress") return;
    files.set(p.file, { loaded: p.loaded, total: p.total });
    let loaded = 0;
    let total = 0;
    for (const f of files.values()) {
      loaded += f.loaded;
      total += f.total;
    }
    post({ kind: "progress", part, loaded, total });
  };
}

function once<T>(load: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | undefined;
  return () =>
    (p ??= load().catch((err) => {
      // A failed load (offline, say) is tried again on the next request.
      p = undefined;
      throw err;
    }));
}

const text = once(async () => {
  post({ kind: "phase", part: "text", phase: "downloading-model" });
  const progress_callback = progress("text");
  const tokenizer = await AutoTokenizer.from_pretrained(EMBED_MODEL, { ...PIN, progress_callback });
  const model = await SiglipTextModel.from_pretrained(EMBED_MODEL, {
    ...PIN,
    dtype: "q4f16",
    device: "wasm",
    progress_callback,
  });
  post({ kind: "ready", part: "text" });
  return { tokenizer, model };
});

const vision = once(async () => {
  post({ kind: "phase", part: "image", phase: "downloading-model" });
  const progress_callback = progress("image");
  const processor = await AutoProcessor.from_pretrained(EMBED_MODEL, { ...PIN, progress_callback });
  const model = await SiglipVisionModel.from_pretrained(EMBED_MODEL, {
    ...PIN,
    dtype: "fp16",
    device: "wasm",
    progress_callback,
  });
  post({ kind: "ready", part: "image" });
  return { processor, model };
});

function vectorOf(out: { pooler_output: Tensor }): Float32Array {
  const data = out.pooler_output.data as Float32Array;
  if (data.length !== EMBED_DIM) throw new Error(`embedding has ${data.length} dims, expected ${EMBED_DIM}`);
  return l2normalize(Float32Array.from(data));
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function handle(req: EmbedRequest): Promise<void> {
  const part: ModelPart = req.kind;
  let loaded;
  loadingPart = part;
  try {
    loaded = req.kind === "text" ? await text() : await vision();
  } catch (e) {
    post({ id: req.id, kind: "error", part, message: message(e) });
    return;
  } finally {
    loadingPart = null;
  }
  try {
    let vector: Float32Array;
    if (req.kind === "text") {
      const { tokenizer, model } = loaded as Awaited<ReturnType<typeof text>>;
      const inputs = tokenizer([req.text], { padding: "max_length", max_length: 64, truncation: true });
      vector = vectorOf(await model(inputs));
    } else {
      const { processor, model } = loaded as Awaited<ReturnType<typeof vision>>;
      const image = await RawImage.fromBlob(req.image);
      vector = vectorOf(await model(await processor(image)));
    }
    scope.postMessage({ id: req.id, kind: "vector", vector } satisfies EmbedResponse, [vector.buffer]);
  } catch (e) {
    post({ id: req.id, kind: "error", message: message(e) });
  }
}

// One at a time: wasm inference is single-flight anyway, and order stays predictable.
let chain: Promise<void> = Promise.resolve();
scope.onmessage = (e: MessageEvent<EmbedRequest>) => {
  chain = chain.then(() => handle(e.data));
};
