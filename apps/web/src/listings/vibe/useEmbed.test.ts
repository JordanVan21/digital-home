import { describe, expect, it, vi } from "vitest";
import type { EmbedRequest, EmbedResponse } from "./embedProtocol";
import { l2normalize, toQueryVector } from "./embedProtocol";
import { createEmbedClient } from "./useEmbed";

/** A stand-in for the model worker: records requests, lets the test answer. */
function fakeWorker() {
  const sent: EmbedRequest[] = [];
  const w = {
    onmessage: null as ((e: MessageEvent<EmbedResponse>) => void) | null,
    onerror: null as ((e: ErrorEvent) => void) | null,
    postMessage: vi.fn((m: EmbedRequest) => sent.push(m)),
    terminate: vi.fn(),
  };
  const reply = (m: EmbedResponse) => w.onmessage?.({ data: m } as MessageEvent<EmbedResponse>);
  return { w, sent, reply };
}

describe("createEmbedClient", () => {
  it("starts no worker until something is embedded", () => {
    const make = vi.fn();
    createEmbedClient(make);
    expect(make).not.toHaveBeenCalled();
  });

  it("embeds text, reporting download progress until the model is ready", async () => {
    const f = fakeWorker();
    const c = createEmbedClient(() => f.w as unknown as Worker);
    const seen: string[] = [];
    c.subscribe(() => seen.push(`${c.status("text").state}:${c.status("text").loaded}`));
    expect(c.status("text").state).toBe("idle");
    const p = c.embedText("high rise");
    expect(f.sent).toEqual([{ id: 1, kind: "text", text: "high rise" }]);
    expect(c.status("text").state).toBe("loading");
    f.reply({ kind: "progress", part: "text", loaded: 40e6, total: 99e6 });
    expect(c.status("text")).toMatchObject({ state: "loading", loaded: 40e6, total: 99e6 });
    f.reply({ kind: "ready", part: "text" });
    f.reply({ id: 1, kind: "vector", vector: new Float32Array([0.6, 0.8]) });
    await expect(p).resolves.toEqual(new Float32Array([0.6, 0.8]));
    expect(c.status("text").state).toBe("ready");
    expect(seen).toContain("loading:40000000");
  });

  it("matches answers to requests and reuses the one worker", async () => {
    const f = fakeWorker();
    const make = vi.fn(() => f.w as unknown as Worker);
    const c = createEmbedClient(make);
    const a = c.embedText("a");
    const b = c.embedImage(new Blob(["x"]));
    f.reply({ id: 2, kind: "vector", vector: new Float32Array([1]) });
    f.reply({ id: 1, kind: "vector", vector: new Float32Array([2]) });
    await expect(a).resolves.toEqual(new Float32Array([2]));
    await expect(b).resolves.toEqual(new Float32Array([1]));
    expect(make).toHaveBeenCalledTimes(1);
    expect(f.sent[1]).toMatchObject({ id: 2, kind: "image" });
  });

  it("a failed load rejects and shows an error; the next call tries again", async () => {
    const f = fakeWorker();
    const c = createEmbedClient(() => f.w as unknown as Worker);
    const p = c.embedText("a");
    f.reply({ id: 1, kind: "error", part: "text", message: "network down" });
    await expect(p).rejects.toThrow("network down");
    expect(c.status("text")).toMatchObject({ state: "error", message: "network down" });
    const q = c.embedText("a");
    expect(c.status("text").state).toBe("loading");
    f.reply({ id: 2, kind: "vector", vector: new Float32Array([1]) });
    await expect(q).resolves.toBeInstanceOf(Float32Array);
  });

  it("a worker crash rejects everything waiting and starts a fresh worker next time", async () => {
    const first = fakeWorker();
    const second = fakeWorker();
    const make = vi.fn().mockReturnValueOnce(first.w).mockReturnValueOnce(second.w);
    const c = createEmbedClient(make as unknown as () => Worker);
    const p = c.embedText("a");
    first.w.onerror?.({ message: "boom" } as ErrorEvent);
    await expect(p).rejects.toThrow(/boom/);
    expect(first.w.terminate).toHaveBeenCalled();
    expect(c.status("text").state).toBe("error");
    const q = c.embedText("b");
    second.reply({ id: 2, kind: "vector", vector: new Float32Array([1]) });
    await expect(q).resolves.toBeInstanceOf(Float32Array);
    expect(make).toHaveBeenCalledTimes(2);
  });
});

describe("vectors", () => {
  it("l2normalize gives unit length", () => {
    const v = l2normalize(new Float32Array([3, 4]));
    expect(Array.from(v)).toEqual([0.6000000238418579, 0.800000011920929]);
  });
  it("a zero vector stays zero", () => {
    expect(Array.from(l2normalize(new Float32Array([0, 0])))).toEqual([0, 0]);
  });
  it("toQueryVector writes pgvector's text form", () => {
    expect(toQueryVector(new Float32Array([0.5, -0.25, 0]))).toBe("[0.5,-0.25,0]");
  });
});
