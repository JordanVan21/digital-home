import { afterEach, describe, expect, it, vi } from "vitest";

const data = vi.hoisted(() => ({ setDecision: vi.fn() }));
vi.mock("./data", () => data);

import { confirmedDecision, pendingDecision, resetSaveQueue, saveDecision, seedDecision, settled } from "./saveQueue";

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
  resetSaveQueue();
  vi.clearAllMocks();
});

describe("saveDecision", () => {
  it("L → U → X: writes like, skips the replaced undo, then writes pass", async () => {
    const like = deferred();
    data.setDecision.mockImplementationOnce(() => like.promise).mockResolvedValue(undefined);
    seedDecision("a", null);
    const l = saveDecision("a", "like");
    const u = saveDecision("a", null);
    const x = saveDecision("a", "pass");
    // Only the first write is in flight; the others wait for it.
    expect(data.setDecision.mock.calls).toEqual([["a", "like"]]);
    like.resolve();
    expect(await l).toEqual({ outcome: "written", confirmed: "like", final: false });
    expect(await u).toEqual({ outcome: "skipped", confirmed: "like", final: false });
    expect(await x).toEqual({ outcome: "written", confirmed: "pass", final: true });
    expect(data.setDecision.mock.calls).toEqual([
      ["a", "like"],
      ["a", "pass"],
    ]);
  });
  it("a failure reports the last decision the server accepted", async () => {
    data.setDecision.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"));
    seedDecision("b", "like");
    expect(await saveDecision("b", "pass")).toEqual({
      outcome: "written",
      confirmed: "pass",
      final: true,
    });
    expect(await saveDecision("b", "like")).toEqual({
      outcome: "failed",
      confirmed: "pass",
      final: true,
    });
    expect(confirmedDecision("b")).toBe("pass");
  });
  it("an earlier failure isn't final while a newer save is queued", async () => {
    const like = deferred();
    data.setDecision.mockImplementationOnce(() => like.promise).mockResolvedValue(undefined);
    seedDecision("c", null);
    const l = saveDecision("c", "like");
    const x = saveDecision("c", "pass");
    like.reject(new Error("offline"));
    expect(await l).toEqual({ outcome: "failed", confirmed: null, final: false });
    expect(await x).toEqual({ outcome: "written", confirmed: "pass", final: true });
  });
  it("seeds only the first time an apartment is seen", () => {
    seedDecision("d", "like");
    seedDecision("d", null);
    expect(confirmedDecision("d")).toBe("like");
  });
  it("different apartments don't wait for each other", async () => {
    const slow = deferred();
    data.setDecision.mockImplementationOnce(() => slow.promise).mockResolvedValue(undefined);
    void saveDecision("e", "like");
    await saveDecision("f", "pass");
    expect(data.setDecision).toHaveBeenCalledWith("f", "pass");
    slow.resolve();
    await settled();
  });
});

describe("pendingDecision", () => {
  it("is the latest decision asked for while saves are queued, then undefined", async () => {
    const first = deferred();
    data.setDecision.mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
    expect(pendingDecision("a")).toBeUndefined();
    void saveDecision("a", "like");
    void saveDecision("a", "pass");
    expect(pendingDecision("a")).toBe("pass");
    first.resolve();
    await settled();
    expect(pendingDecision("a")).toBeUndefined();
  });
  it("is cleared after a failed save too", async () => {
    data.setDecision.mockRejectedValueOnce(new Error("offline"));
    void saveDecision("a", "like");
    expect(pendingDecision("a")).toBe("like");
    await settled();
    expect(pendingDecision("a")).toBeUndefined();
  });
});
