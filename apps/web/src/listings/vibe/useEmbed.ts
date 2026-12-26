/**
 * Embeds a typed vibe (or a reference photo) in the browser with the same pinned model the worker
 * used for listing photos (AGE-54). The model runs in a Web Worker so the page never janks, and
 * its files stay in the browser's cache after the first download.
 */
import { useSyncExternalStore } from "react";
import type { EmbedRequest, EmbedResponse, LoadPhase, ModelPart } from "./embedProtocol";

export type ModelStatus = {
  state: "idle" | "loading" | "ready" | "error";
  /** While loading: which step (only downloading reports bytes). */
  phase?: LoadPhase;
  /** Bytes fetched so far and in all (0 until the first progress report). */
  loaded: number;
  total: number;
  message?: string;
};

const IDLE: ModelStatus = { state: "idle", loaded: 0, total: 0 };

type Pending = { resolve: (v: Float32Array) => void; reject: (e: Error) => void; part: ModelPart };

/** What a stalled or too-slow model load says (the panel shows it with a Try again button). */
export const LOAD_FAILED_MESSAGE = "Vibe search couldn't load. Try again";

export type LoadLimits = {
  /** While the model files download: give up when progress hasn't advanced for this long. */
  stallMs: number;
  /** Give up when the model isn't ready this long after its load began (covers every phase). */
  maxMs: number;
};
const LIMITS: LoadLimits = { stallMs: 30_000, maxMs: 300_000 };

/**
 * One lazily started worker shared by every caller. `makeWorker` is injectable for tests.
 * While a model loads, a watchdog stops the worker if the model download stalls (no new bytes for
 * 30 s) or the whole load runs past 5 minutes. Fetching the runtime and creating the session report
 * no bytes, so only the overall limit applies to them.
 * the next request then starts a fresh worker (files already downloaded stay in the browser cache).
 */
export function createEmbedClient(makeWorker: () => Worker, limits: LoadLimits = LIMITS) {
  let worker: Worker | null = null;
  let seq = 0;
  const pending = new Map<number, Pending>();
  const statuses: Record<ModelPart, ModelStatus> = { text: IDLE, image: IDLE };
  const listeners = new Set<() => void>();
  const setStatus = (part: ModelPart, s: ModelStatus) => {
    statuses[part] = s;
    for (const l of [...listeners]) l();
  };

  type Watch = {
    overall: ReturnType<typeof setTimeout>;
    /** Running only while the model files download. */
    stall: ReturnType<typeof setTimeout> | null;
    loaded: number;
  };
  const watches = new Map<ModelPart, Watch>();
  const unwatch = (part: ModelPart) => {
    const w = watches.get(part);
    if (!w) return;
    clearTimeout(w.overall);
    if (w.stall) clearTimeout(w.stall);
    watches.delete(part);
  };
  const giveUp = (part: ModelPart, reason: string) => {
    // The reason only: no query text, image or account details.
    console.warn(`Vibe search: the ${part} model load was stopped (${reason}).`);
    crash(LOAD_FAILED_MESSAGE);
  };
  const stallTimer = (part: ModelPart) =>
    setTimeout(() => giveUp(part, `no download progress for ${limits.stallMs / 1000} s`), limits.stallMs);
  const watch = (part: ModelPart) => {
    if (watches.has(part)) return;
    watches.set(part, {
      overall: setTimeout(() => giveUp(part, `not ready after ${limits.maxMs / 1000} s`), limits.maxMs),
      stall: stallTimer(part),
      loaded: -1,
    });
  };
  /** Progress that moved forward restarts the stall clock; a repeat of the same bytes doesn't. */
  const progressed = (part: ModelPart, loaded: number) => {
    const w = watches.get(part);
    if (!w || !w.stall || loaded <= w.loaded) return;
    w.loaded = loaded;
    clearTimeout(w.stall);
    w.stall = stallTimer(part);
  };
  /** The stall clock runs only while downloading; the runtime and session phases have no bytes to count. */
  const phased = (part: ModelPart, phase: LoadPhase) => {
    const w = watches.get(part);
    if (!w) return;
    if (w.stall) clearTimeout(w.stall);
    w.stall = phase === "downloading-model" ? stallTimer(part) : null;
  };

  const onMessage = (m: EmbedResponse) => {
    if (m.kind === "progress") {
      progressed(m.part, m.loaded);
      setStatus(m.part, { ...statuses[m.part], state: "loading", loaded: m.loaded, total: m.total });
    } else if (m.kind === "phase") {
      phased(m.part, m.phase);
      setStatus(m.part, { ...statuses[m.part], state: "loading", phase: m.phase });
    } else if (m.kind === "ready") {
      unwatch(m.part);
      setStatus(m.part, { ...statuses[m.part], state: "ready", phase: "ready", message: undefined });
    } else {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.kind === "vector") {
        unwatch(p.part);
        if (statuses[p.part].state !== "ready")
          setStatus(p.part, { ...statuses[p.part], state: "ready", phase: "ready" });
        p.resolve(m.vector);
      } else {
        if (m.part) {
          unwatch(m.part);
          setStatus(m.part, { ...statuses[m.part], state: "error", message: m.message });
        }
        p.reject(new Error(m.message));
      }
    }
  };

  const crash = (message: string) => {
    unwatch("text");
    unwatch("image");
    worker?.terminate();
    worker = null;
    for (const [, p] of pending) {
      p.reject(new Error(message));
      setStatus(p.part, { ...statuses[p.part], state: "error", message });
    }
    pending.clear();
  };

  const ensure = (): Worker => {
    if (worker) return worker;
    const w = makeWorker();
    w.onmessage = (e: MessageEvent<EmbedResponse>) => onMessage(e.data);
    w.onerror = (e: ErrorEvent) => crash(`The search model stopped: ${e.message || "unknown error"}`);
    worker = w;
    return w;
  };

  const ask = (part: ModelPart, req: { kind: "text"; text: string } | { kind: "image"; image: Blob }) =>
    new Promise<Float32Array>((resolve, reject) => {
      const w = ensure();
      const id = ++seq;
      pending.set(id, { resolve, reject, part });
      if (statuses[part].state !== "ready") {
        setStatus(part, { ...statuses[part], state: "loading", phase: "downloading-model", message: undefined });
        watch(part);
      }
      w.postMessage({ ...req, id } as EmbedRequest);
    });

  return {
    embedText: (text: string) => ask("text", { kind: "text", text }),
    embedImage: (image: Blob) => ask("image", { kind: "image", image }),
    status: (part: ModelPart): ModelStatus => statuses[part],
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
  };
}

const client = createEmbedClient(
  () => new Worker(new URL("./embedWorker.ts", import.meta.url), { type: "module" }),
);

/** The vibe's vector: L2-normalized, the same space as the stored listing vectors. */
export const embedTextInBrowser = (text: string): Promise<Float32Array> => client.embedText(text);
/** A reference photo's vector (for collections, Task 8). */
export const embedImageInBrowser = (file: Blob): Promise<Float32Array> => client.embedImage(file);

/** The model's download and load state, re-rendering as it changes. */
export function useModelStatus(part: ModelPart = "text"): ModelStatus {
  return useSyncExternalStore(client.subscribe, () => client.status(part));
}
