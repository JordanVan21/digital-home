import { afterEach, describe, expect, it, vi } from "vitest";

const data = vi.hoisted(() => ({ setDecision: vi.fn() }));
vi.mock("./data", () => data);

import { saveDecision, settled } from "./saveQueue";

function deferred() {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("saveDecision", () => {
  it("L → U → X: writes in order, skips the superseded undo, ends on pass", async () => {
    const like = deferred();
    data.setDecision.mockImplementationOnce(() => like.promise).mockResolvedValue(undefined);
    const l = saveDecision("a", "like");
    const u = saveDecision("a", null);
    const x = saveDecision("a", "pass");
    await Promise.resolve();
    // Only the first write is in flight; the others wait for it.
    expect(data.setDecision.mock.calls).toEqual([["a", "like"]]);
    like.resolve();
    await Promise.all([l, u, x]);
    await settled();
    expect(data.setDecision.mock.calls).toEqual([
      ["a", "like"],
      ["a", "pass"],
    ]);
    expect(data.setDecision.mock.calls.filter((c) => c[1] === "pass")).toHaveLength(1);
  });
  it("a failed earlier write doesn't stop the latest one", async () => {
    const like = deferred();
    data.setDecision.mockImplementationOnce(() => like.promise).mockResolvedValue(undefined);
    const l = saveDecision("b", "like");
    const x = saveDecision("b", "pass");
    like.reject(new Error("offline"));
    await expect(l).rejects.toThrow("offline");
    await x;
    expect(data.setDecision).toHaveBeenLastCalledWith("b", "pass");
  });
  it("different apartments don't wait for each other", async () => {
    const slow = deferred();
    data.setDecision.mockImplementationOnce(() => slow.promise).mockResolvedValue(undefined);
    void saveDecision("c", "like");
    await saveDecision("d", "pass");
    expect(data.setDecision).toHaveBeenCalledWith("d", "pass");
    slow.resolve();
    await settled();
  });
});
