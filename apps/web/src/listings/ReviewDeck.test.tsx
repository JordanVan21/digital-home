// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { makeCard, makeRun } from "./testCards";
import type { UnitCard } from "./data";

const data = vi.hoisted(() => ({
  listUnits: vi.fn(),
  setDecision: vi.fn(),
  latestRuns: vi.fn(),
}));
vi.mock("./data", () => data);

import { createRef } from "react";
import { ReviewDeck, type DeckHandle } from "./ReviewDeck";
import { resetSaveQueue, saveDecision, seedDecision, settled } from "./saveQueue";

function deferred() {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const cards = (n: number, from = 1): UnitCard[] =>
  Array.from({ length: n }, (_, i) =>
    makeCard({ id: `u${from + i}`, street: `${from + i} Elm Ave` }),
  );

function setup(over: Partial<Parameters<typeof ReviewDeck>[0]> = {}) {
  const props = {
    searchId: "s1",
    centerLabel: "Fremont, CA",
    active: true,
    likedCount: 3,
    runs: [],
    runsFailed: false,
    reloadRuns: vi.fn(),
    onLeft: vi.fn(),
    onLikedDelta: vi.fn(),
    onToast: vi.fn(),
    announce: vi.fn(),
    onSeeShortlist: vi.fn(),
    ...over,
  };
  const ref = createRef<DeckHandle>();
  render(
    <div className="listings">
      <input aria-label="Somewhere to type" />
      <ReviewDeck {...props} ref={ref} />
    </div>,
  );
  return { ...props, ref };
}
const key = (k: string, init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(window, { key: k, ...init });
/**
 * Waits for an apartment, then for effects to flush: the key listener attaches in a passive
 * effect, which under load can land after the text is already on screen.
 */
async function ready(text: string) {
  await screen.findByText(text);
  await act(async () => {});
}
const showing = () => screen.getByRole("heading", { level: 2 }).textContent;

beforeEach(() => {
  data.setDecision.mockResolvedValue(undefined);
  data.listUnits.mockImplementation(async (_s: string, f: { decision: string }) =>
    f.decision === "unreviewed"
      ? { units: cards(3), total: 3, nextCursor: null }
      : { units: [], total: 0, nextCursor: null },
  );
});
afterEach(() => {
  resetSaveQueue();
  vi.useRealTimers();
  cleanup();
  vi.clearAllMocks();
});

describe("facts (AGE-26)", () => {
  it("shows a studio with a half bath, and no 'not listed' chip for known facts", async () => {
    data.listUnits.mockImplementation(async (_s: string, f: { decision: string }) =>
      f.decision === "unreviewed"
        ? { units: [makeCard({ id: "s", street: "1518 Clement Ave", beds: 0, baths: 1.5, sqft: 540, flags: [] })], total: 1, nextCursor: null }
        : { units: [], total: 0, nextCursor: null },
    );
    setup();
    await screen.findByText("1518 Clement Ave");
    expect(screen.getByText("Studio · 1.5 ba · 540 sq ft")).toBeTruthy();
    expect(screen.queryByText("Bedrooms not listed")).toBeNull();
    expect(screen.queryByText("Bathrooms not listed")).toBeNull();
  });
});

describe("Like / Pass / Undo", () => {
  it("L likes the shown apartment and advances to the next", async () => {
    const p = setup();
    await ready("1 Elm Ave");
    key("l");
    expect(data.setDecision).toHaveBeenCalledWith("u1", "like");
    expect(showing()).toBe("2 Elm Ave");
    expect(p.onLikedDelta).toHaveBeenCalledWith(1);
    expect(p.announce).toHaveBeenLastCalledWith(
      "Liked 1 Elm Ave. Next: 2 Elm Ave, $2,450.",
    );
    expect(screen.getByText("2 left to review")).toBeTruthy();
  });
  it("the Like button does the same and keeps focus", async () => {
    setup();
    await ready("1 Elm Ave");
    const like = screen.getByRole("button", { name: "Like" });
    like.focus();
    fireEvent.click(like);
    expect(data.setDecision).toHaveBeenCalledWith("u1", "like");
    expect(showing()).toBe("2 Elm Ave");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Like" }));
  });
  it("X passes (case-insensitive, Shift allowed)", async () => {
    setup();
    await ready("1 Elm Ave");
    key("X", { shiftKey: true });
    expect(data.setDecision).toHaveBeenCalledWith("u1", "pass");
    expect(showing()).toBe("2 Elm Ave");
  });
  it("U brings back the previous apartment and clears its decision", async () => {
    const p = setup();
    await ready("1 Elm Ave");
    key("l");
    key("x");
    expect(showing()).toBe("3 Elm Ave");
    key("u");
    await act(() => settled());
    expect(data.setDecision).toHaveBeenLastCalledWith("u2", null);
    expect(showing()).toBe("2 Elm Ave");
    key("u");
    await act(() => settled());
    expect(data.setDecision).toHaveBeenLastCalledWith("u1", null);
    expect(showing()).toBe("1 Elm Ave");
    expect(p.onLikedDelta).toHaveBeenLastCalledWith(-1);
    expect(p.announce).toHaveBeenLastCalledWith("Undid Like on 1 Elm Ave.");
    // Nothing left to undo: U does nothing, the button is disabled.
    data.setDecision.mockClear();
    key("u");
    expect(data.setDecision).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(true);
  });
  it("arrows step through photos without wrapping", async () => {
    setup();
    await ready("1 Elm Ave");
    expect(screen.getByText("1 / 3")).toBeTruthy();
    key("ArrowLeft");
    expect(screen.getByText("1 / 3")).toBeTruthy();
    key("ArrowRight");
    key("ArrowRight");
    key("ArrowRight");
    expect(screen.getByText("3 / 3")).toBeTruthy();
  });
  it("a failed save brings the apartment back and drops it from undo", async () => {
    data.setDecision.mockRejectedValueOnce(new Error("offline"));
    const p = setup();
    await ready("1 Elm Ave");
    key("x");
    await waitFor(() =>
      expect(p.onToast).toHaveBeenCalledWith(
        "Couldn't save that. The apartment is back. Try again.",
      ),
    );
    expect(showing()).toBe("1 Elm Ave");
    expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("shortcuts are ignored", () => {
  it("while typing in an input", async () => {
    setup();
    await ready("1 Elm Ave");
    const input = screen.getByLabelText("Somewhere to type");
    input.focus();
    fireEvent.keyDown(input, { key: "l" });
    fireEvent.keyDown(input, { key: "x" });
    fireEvent.keyDown(input, { key: "u" });
    fireEvent.keyDown(input, { key: "ArrowRight" });
    expect(data.setDecision).not.toHaveBeenCalled();
    expect(screen.getByText("1 / 3")).toBeTruthy();
  });
  it("with a modifier, on key repeat, or when the tab isn't active", async () => {
    setup();
    await ready("1 Elm Ave");
    key("l", { metaKey: true });
    key("x", { ctrlKey: true });
    key("l", { repeat: true });
    expect(data.setDecision).not.toHaveBeenCalled();
    cleanup();
    setup({ active: false });
    await ready("1 Elm Ave");
    key("l");
    expect(data.setDecision).not.toHaveBeenCalled();
  });
  it("while a dialog (popover or account menu) is open", async () => {
    setup();
    await ready("1 Elm Ave");
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.querySelector(".listings")!.appendChild(dialog);
    key("l");
    expect(data.setDecision).not.toHaveBeenCalled();
  });
});

describe("paging", () => {
  it("requests the next batch with nextCursor once 10 or fewer remain", async () => {
    const cursor = { sort: "2026-12-20", id: "u12" };
    data.listUnits.mockImplementation(
      async (_s: string, _f: unknown, page: { cursor?: unknown }) =>
        page.cursor
          ? { units: cards(5, 12), total: 16, nextCursor: null }
          : { units: cards(12), total: 17, nextCursor: cursor },
    );
    setup();
    await ready("1 Elm Ave");
    expect(data.listUnits).toHaveBeenCalledTimes(1);
    key("l");
    expect(data.listUnits).toHaveBeenCalledTimes(1); // 11 left
    key("l"); // 10 left
    // Generous timeout: this only waits on promises, but CI machines can be busy.
    await waitFor(() => expect(data.listUnits).toHaveBeenCalledTimes(2), { timeout: 5000 });
    expect(data.listUnits).toHaveBeenLastCalledWith(
      "s1",
      { decision: "unreviewed" },
      { limit: 50, cursor },
    );
    // u12 was already in the queue; it isn't added twice.
    for (let i = 0; i < 10; i++) key("x");
    expect(showing()).toBe("13 Elm Ave");
  });
});

describe("empty states and apartment details", () => {
  it("no apartments yet", async () => {
    // 10:00 Pacific, so the next check is tomorrow.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-22T18:00:00Z"));
    data.listUnits.mockResolvedValue({ units: [], total: 0, nextCursor: null });
    setup();
    expect(await screen.findByText("No apartments yet")).toBeTruthy();
    expect(screen.getByText("Not run yet.", { exact: false })).toBeTruthy();
    expect(data.listUnits).toHaveBeenCalledWith("s1", { decision: "all" }, { limit: 1 });
  });
  it("all caught up when everything has been reviewed", async () => {
    data.listUnits.mockImplementation(async (_s: string, f: { decision: string }) =>
      f.decision === "unreviewed"
        ? { units: [], total: 0, nextCursor: null }
        : { units: cards(1), total: 40, nextCursor: null },
    );
    const p = setup();
    expect(await screen.findByText("You're all caught up")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "See shortlist (3)" }));
    expect(p.onSeeShortlist).toHaveBeenCalled();
  });
  it("end of deck promises the 8 AM check only after a recent run (AGE-39)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-22T18:00:00Z"));
    data.listUnits.mockImplementation(async (_s: string, f: { decision: string }) =>
      f.decision === "unreviewed"
        ? { units: [], total: 0, nextCursor: null }
        : { units: cards(1), total: 40, nextCursor: null },
    );
    setup({ runs: [makeRun()] });
    expect(await screen.findByText("You're all caught up")).toBeTruthy();
    expect(
      screen.getByText(
        "You've been through every apartment. New ones arrive after the next daily check, tomorrow at 8 AM.",
      ),
    ).toBeTruthy();
  });
  it("end of deck makes no schedule promise without a recent run (AGE-39)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-22T18:00:00Z"));
    data.listUnits.mockImplementation(async (_s: string, f: { decision: string }) =>
      f.decision === "unreviewed"
        ? { units: [], total: 0, nextCursor: null }
        : { units: cards(1), total: 40, nextCursor: null },
    );
    for (const runs of [[], [makeRun({ finishedAt: "2026-12-20T16:09:00Z" })]]) {
      cleanup();
      setup({ runs });
      expect(await screen.findByText("You're all caught up")).toBeTruthy();
      expect(
        screen.getByText(
          "You've been through every apartment. New ones appear after the next check.",
        ),
      ).toBeTruthy();
    }
  });
  it("reviewing the last one shows all caught up, and U brings it back", async () => {
    data.listUnits.mockResolvedValue({ units: cards(1), total: 1, nextCursor: null });
    setup();
    await ready("1 Elm Ave");
    key("x");
    expect(await screen.findByText("You're all caught up")).toBeTruthy();
    key("u");
    expect(showing()).toBe("1 Elm Ave");
  });
  it("shows price, flags in words, sources and a disabled Build 3D home", async () => {
    data.listUnits.mockResolvedValue({
      units: [
        makeCard({
          priceCents: 232000,
          priceMinCents: 232000,
          priceMaxCents: 259000,
          flags: ["price_from", "location_unknown"],
          status: "possibly_gone",
          postings: [
            { source: "craigslist", url: "https://b", title: "B", priceCents: 259000 },
            { source: "craigslist", url: "https://a", title: "A", priceCents: 232000 },
          ],
        }),
      ],
      total: 1,
      nextCursor: null,
    });
    setup();
    expect(await screen.findByText("$2,320–$2,590")).toBeTruthy();
    expect(screen.getByText("Price is a starting price")).toBeTruthy();
    expect(screen.getByText("Location approximate")).toBeTruthy();
    expect(screen.getByText("About 8.4 mi from Fremont")).toBeTruthy();
    expect(screen.getByText("Possibly no longer listed")).toBeTruthy();
    expect(screen.queryByText(/price_from|location_unknown/)).toBeNull();
    expect(screen.getByText("In 2 ads")).toBeTruthy();
    const links = screen.getAllByRole("link").filter((a) => a.textContent?.startsWith("Craigslist"));
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://a", "https://b"]);
    expect(links[0].getAttribute("target")).toBe("_blank");
    const build = screen.getByRole("button", { name: "Build 3D home (coming soon)" });
    expect(build.getAttribute("aria-disabled")).toBe("true");
    expect(build.getAttribute("title")).toBe("Coming soon");
    expect((build as HTMLButtonElement).disabled).toBe(false);
  });
  it("says Price not listed for an unknown price", async () => {
    data.listUnits.mockResolvedValue({
      units: [makeCard({ priceCents: null, priceMinCents: null, priceMaxCents: null, flags: ["price_unknown"] })],
      total: 1,
      nextCursor: null,
    });
    setup();
    expect(await screen.findByText("Price not listed")).toBeTruthy();
    expect(screen.queryByText("/mo")).toBeNull();
  });
  it("shows the first-batch error with a retry", async () => {
    data.listUnits.mockRejectedValueOnce(new Error("Failed to fetch"));
    setup();
    expect(await screen.findByText("Couldn't load your apartments.")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    });
    expect(await screen.findByText("1 Elm Ave")).toBeTruthy();
  });
});

describe("ordered saves and late failures", () => {
  it("L → U → X on one apartment writes like, then only pass, in order", async () => {
    const like = deferred();
    data.setDecision.mockImplementationOnce(() => like.promise);
    setup();
    await ready("1 Elm Ave");
    key("l");
    key("u");
    expect(showing()).toBe("1 Elm Ave");
    key("x");
    expect(showing()).toBe("2 Elm Ave");
    expect(data.setDecision.mock.calls).toEqual([["u1", "like"]]);
    await act(async () => {
      like.resolve();
      await settled();
    });
    expect(data.setDecision.mock.calls).toEqual([
      ["u1", "like"],
      ["u1", "pass"],
    ]);
    expect(screen.getByText("2 left to review")).toBeTruthy();
  });
  it("a like that fails after it was undone doesn't bring anything back twice", async () => {
    const like = deferred();
    data.setDecision.mockImplementationOnce(() => like.promise);
    const p = setup();
    await ready("1 Elm Ave");
    key("l");
    key("u");
    await act(async () => {
      like.reject(new Error("offline"));
      await settled();
    });
    expect(p.onToast).not.toHaveBeenCalled();
    expect(showing()).toBe("1 Elm Ave");
    expect(screen.getByText("3 left to review")).toBeTruthy();
    // +1 for the like, −1 for the undo, nothing more.
    expect(vi.mocked(p.onLikedDelta).mock.calls).toEqual([[1], [-1]]);
    await act(() => settled());
    expect(data.setDecision).toHaveBeenLastCalledWith("u1", null);
    expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(true);
  });
  it("a like that fails after U then X doesn't resurrect the passed apartment", async () => {
    const like = deferred();
    const pass = deferred();
    data.setDecision
      .mockImplementationOnce(() => like.promise)
      .mockImplementationOnce(() => pass.promise);
    const p = setup();
    await ready("1 Elm Ave");
    key("l");
    key("u");
    key("x");
    await act(async () => {
      like.reject(new Error("offline"));
      await Promise.resolve();
    });
    expect(showing()).toBe("2 Elm Ave");
    await act(async () => {
      pass.resolve();
      await settled();
    });
    expect(p.onToast).not.toHaveBeenCalled();
    expect(showing()).toBe("2 Elm Ave");
    expect(screen.getByText("2 left to review")).toBeTruthy();
    // The pass is still undoable.
    key("u");
    expect(showing()).toBe("1 Elm Ave");
  });
  it("Review again puts the apartment first and drops its stale undo entry", async () => {
    const p = setup();
    await ready("1 Elm Ave");
    key("l");
    expect(showing()).toBe("2 Elm Ave");
    act(() => p.ref.current!.requeue(makeCard({ id: "u1", street: "1 Elm Ave", decision: "like" })));
    expect(showing()).toBe("1 Elm Ave");
    expect(screen.getByText("3 left to review")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(true);
    // If that save fails for good, the deck goes back to what the server has (like).
    act(() =>
      p.ref.current!.reconcile(makeCard({ id: "u1", street: "1 Elm Ave" }), "like", "Couldn't change that. Try again."),
    );
    expect(showing()).toBe("2 Elm Ave");
    expect(p.ref.current!.decisionOf("u1")).toBe("like");
    expect(p.onToast).toHaveBeenLastCalledWith("Couldn't change that. Try again.");
  });
  it("(B) L in flight → U → X; L saves, X fails: shows the saved like, count matches", async () => {
    const like = deferred();
    data.setDecision
      .mockImplementationOnce(() => like.promise)
      .mockImplementationOnce(() => Promise.reject(new Error("offline")));
    const p = setup();
    await ready("1 Elm Ave");
    key("l");
    key("u");
    key("x");
    expect(showing()).toBe("2 Elm Ave");
    await act(async () => {
      like.resolve();
      await settled();
    });
    // The undo was skipped; the server has "like", so the deck shows like (not unreviewed).
    expect(data.setDecision.mock.calls).toEqual([
      ["u1", "like"],
      ["u1", "pass"],
    ]);
    expect(p.ref.current!.decisionOf("u1")).toBe("like");
    expect(showing()).toBe("2 Elm Ave");
    expect(screen.getByText("2 left to review")).toBeTruthy();
    const likes = vi.mocked(p.onLikedDelta).mock.calls.reduce((a, [d]) => a + d, 0);
    expect(likes).toBe(1);
    expect(p.onToast).toHaveBeenCalledWith("Couldn't save that. Try again.");
    // Undo now undoes the like the server has.
    key("u");
    expect(showing()).toBe("1 Elm Ave");
  });
});

/** Small seeded generator so a failing sequence can be replayed. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t >>> 0) % 4294967296) / 4294967296;
  };
}

describe("property: the deck ends where the server is", () => {
  it("random L/U/X with random save failures always settles to the last written decision", async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const random = rng(seed);
      const server = new Map<string, "like" | "pass" | null>();
      data.setDecision.mockImplementation(async (id: string, d: "like" | "pass" | null) => {
        // Settle after a few ticks so writes overlap with later key presses.
        for (let i = Math.floor(random() * 3); i > 0; i--) await Promise.resolve();
        if (random() < 0.35) throw new Error("offline");
        server.set(id, d);
      });
      const p = setup();
      await ready("1 Elm Ave");
      for (let step = 0; step < 14; step++) {
        const r = random();
        key(r < 0.4 ? "l" : r < 0.7 ? "x" : "u");
        if (random() < 0.5) await act(async () => Promise.resolve());
      }
      await act(() => settled());
      const ids = ["u1", "u2", "u3"];
      for (const id of ids)
        expect([seed, id, p.ref.current!.decisionOf(id)]).toEqual([seed, id, server.get(id) ?? null]);
      const likes = vi.mocked(p.onLikedDelta).mock.calls.reduce((a, [d]) => a + d, 0);
      expect([seed, likes]).toEqual([seed, ids.filter((id) => server.get(id) === "like").length]);
      const unreviewed = ids.filter((id) => !server.get(id)).length;
      if (unreviewed)
        expect(screen.getByText(unreviewed === 1 ? "1 left to review" : `${unreviewed} left to review`)).toBeTruthy();
      cleanup();
      resetSaveQueue();
      vi.clearAllMocks();
    }
  });

});

/** Calls that load a page of apartments (not the count-only refresh). */
const batches = () =>
  data.listUnits.mock.calls.filter((c: unknown[]) => (c[2] as { limit: number }).limit !== 1).length;

describe("load more failures", () => {
  it("retries once after 3 s, then shows Couldn't load more with a working Try again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const cursor = { sort: "k", id: "u2" };
    data.listUnits
      .mockResolvedValueOnce({ units: cards(2), total: 5, nextCursor: cursor })
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ units: cards(3, 3), total: 3, nextCursor: null });
    setup();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(showing()).toBe("1 Elm Ave");
    expect(data.listUnits).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(data.listUnits).toHaveBeenCalledTimes(3);
    // Nothing shows while there are still apartments to review.
    expect(screen.queryByText("Couldn't load more apartments.")).toBeNull();
    key("x");
    key("x");
    expect(screen.getByText("Couldn't load more apartments.")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(data.listUnits).toHaveBeenCalledTimes(4);
    expect(data.listUnits).toHaveBeenLastCalledWith("s1", { decision: "unreviewed" }, { limit: 50, cursor });
    expect(showing()).toBe("3 Elm Ave");
  });
  it("doesn't stack retries when the deck changes during the 3 s wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    data.listUnits
      .mockResolvedValueOnce({ units: cards(3), total: 6, nextCursor: { sort: "k", id: "u3" } })
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"));
    setup();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(batches()).toBe(2);
    // Each decision re-runs the refill check while the retry is waiting.
    key("x");
    key("x");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(batches()).toBe(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(batches()).toBe(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(vi.getTimerCount()).toBe(0);
  });
  it("clears the pending retry when it unmounts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    data.listUnits
      .mockResolvedValueOnce({ units: cards(2), total: 5, nextCursor: { sort: "k", id: "u2" } })
      .mockRejectedValueOnce(new Error("offline"));
    setup();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("left to review count (AGE-28)", () => {
  /** A server with 100 unreviewed: counts what setDecision has saved, serves batches and counts. */
  function fakeServer(delayBatch?: { release: () => void }) {
    const reviewed = new Set<string>();
    let hold: Promise<void> | null = null;
    if (delayBatch) {
      hold = new Promise<void>((r) => (delayBatch.release = r));
    }
    data.setDecision.mockImplementation(async (id: string, d: string | null) => {
      await new Promise((r) => setTimeout(r, 20));
      if (d === null) reviewed.delete(id);
      else reviewed.add(id);
    });
    let batchNo = 0;
    data.listUnits.mockImplementation(
      async (_s: string, _f: unknown, page: { limit: number; cursor?: unknown }) => {
        const total = 100 - reviewed.size;
        if (page.limit === 1) return { units: cards(1), total, nextCursor: null };
        const n = batchNo++;
        if (n === 1 && hold) await hold;
        return {
          units: n === 0 ? cards(12) : cards(40, 13 + (n - 1) * 40),
          total,
          nextCursor: n < 2 ? { sort: "k", id: `u${n}` } : null,
        };
      },
    );
    return reviewed;
  }
  const countIs = (n: number) =>
    waitFor(() => expect(screen.getByText(`${n} left to review`)).toBeTruthy(), { timeout: 3000 });

  it("rapid L/X with a batch load in between ends on the server's total", async () => {
    const gate = { release: () => {} };
    const reviewed = fakeServer(gate);
    setup();
    await ready("1 Elm Ave");
    for (const k of ["l", "x", "x", "l", "x"]) {
      key(k);
      await act(async () => new Promise((r) => setTimeout(r, 5)));
    }
    expect(screen.getByText("95 left to review")).toBeTruthy();
    await act(async () => gate.release());
    expect(screen.getByText("95 left to review")).toBeTruthy();
    await act(() => settled());
    await countIs(95);
    expect(reviewed.size).toBe(5);
    // Once the refresh has run, the server says 95 and the deck agrees.
    await new Promise((r) => setTimeout(r, 700));
    await countIs(95);
    key("x");
    expect(screen.getByText("94 left to review")).toBeTruthy();
  });

  it("Review again on an apartment liked in an earlier visit adds one; if the save fails it goes back", async () => {
    data.listUnits.mockResolvedValue({ units: cards(3), total: 3, nextCursor: null });
    data.setDecision.mockRejectedValue(new Error("offline"));
    const p = setup();
    await screen.findByText("3 left to review");
    const liked = makeCard({ id: "old", street: "9 Oak St", decision: "like" });
    seedDecision("old", "like"); // what the Shortlist records when it loads the card
    act(() => p.ref.current!.requeue(liked));
    const saved = saveDecision("old", null);
    expect(screen.getByText("4 left to review")).toBeTruthy();
    const r = await act(() => saved);
    expect(r.outcome).toBe("failed");
    act(() => p.ref.current!.reconcile(liked, r.confirmed, "Couldn't change that. Try again."));
    expect(screen.getByText("3 left to review")).toBeTruthy();
  });

  it("Review again that saves is counted once, before and after the refresh", async () => {
    const reviewed = fakeServer();
    reviewed.add("old"); // the server knows it as decided
    const p = setup();
    await ready("1 Elm Ave");
    await countIs(99);
    seedDecision("old", "like");
    act(() => p.ref.current!.requeue(makeCard({ id: "old", street: "9 Oak St", decision: "like" })));
    void saveDecision("old", null);
    expect(screen.getByText("100 left to review")).toBeTruthy();
    await act(() => settled());
    expect(screen.getByText("100 left to review")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 700));
    await countIs(100);
  });

  it("toggling Include rooms with saves in flight lands on the server's number once they finish", async () => {
    const reviewed = fakeServer();
    const props = {
      searchId: "s1",
      centerLabel: "Fremont, CA",
      active: true,
      likedCount: 0,
      runs: [],
      runsFailed: false,
      reloadRuns: vi.fn(),
      onLeft: vi.fn(),
      onLikedDelta: vi.fn(),
      onToast: vi.fn(),
      announce: vi.fn(),
      onSeeShortlist: vi.fn(),
    };
    const view = render(<ReviewDeck {...props} includeRooms={false} />);
    await ready("1 Elm Ave");
    key("l");
    key("x");
    view.rerender(<ReviewDeck {...props} includeRooms />);
    await act(() => settled());
    await countIs(98);
    expect(reviewed.size).toBe(2);
    // The undo stack doesn't survive the toggle.
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(true),
    );
  });

  it("counts an undo that the server hasn't been told about yet", async () => {
    data.listUnits.mockResolvedValue({ units: cards(12), total: 100, nextCursor: null });
    setup();
    await ready("1 Elm Ave");
    key("x");
    key("x");
    expect(screen.getByText("98 left to review")).toBeTruthy();
    key("u");
    expect(screen.getByText("99 left to review")).toBeTruthy();
  });
});

describe("New today (AGE-28)", () => {
  const run = (over = {}) => ({
    source: "craigslist",
    status: "ok",
    runDate: "2026-12-22",
    startedAt: "2026-12-22T16:00:00Z",
    lastOkStartedAt: "2026-12-22T16:00:00Z",
    counts: null,
    error: null,
    ...over,
  });
  const seen = (iso: string) => {
    data.listUnits.mockResolvedValue({
      units: [makeCard({ id: "n1", street: "7 Pine St", firstSeenAt: iso })],
      total: 1,
      nextCursor: null,
    });
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-22T20:00:00Z") });
  });
  const ready = async (runs: unknown[]) => {
    setup({ runs: runs as never });
    // Fake Date breaks Testing Library's polling, so let the load settle by hand.
    for (let i = 0; i < 5; i++) await act(async () => Promise.resolve());
    expect(screen.getByText("7 Pine St")).toBeTruthy();
  };
  it("shows it for an apartment first seen since the latest ok run began", async () => {
    seen("2026-12-22T16:30:00Z");
    await ready([run()]);
    expect(screen.getByText("New today")).toBeTruthy();
  });
  it("says Found today for one an earlier, interrupted attempt created", async () => {
    seen("2026-12-22T14:00:00Z");
    await ready([run()]);
    expect(screen.queryByText("New today")).toBeNull();
    expect(screen.getByText("Found today")).toBeTruthy();
  });
  it("uses the last ok run even when a newer attempt is running", async () => {
    seen("2026-12-22T16:30:00Z");
    await ready([run({ status: "running", startedAt: "2026-12-22T19:00:00Z" })]);
    expect(screen.getByText("New today")).toBeTruthy();
  });
  it("shows no New today when Craigslist has no ok run at all", async () => {
    seen("2026-12-22T16:30:00Z");
    await ready([run({ status: "failed", lastOkStartedAt: null })]);
    expect(screen.queryByText("New today")).toBeNull();
  });
});

describe("rooms (AGE-27)", () => {
  it("badges rooms and not apartments", async () => {
    data.listUnits.mockResolvedValue({
      units: [
        makeCard({ id: "r1", street: "5 Cedar Ct", kind: "room" }),
        makeCard({ id: "a1", street: "6 Cedar Ct" }),
      ],
      total: 2,
      nextCursor: null,
    });
    setup({ includeRooms: true });
    await screen.findByText("5 Cedar Ct");
    expect(screen.getByText("Room in a shared home")).toBeTruthy();
    key("x");
    await screen.findByText("6 Cedar Ct");
    expect(screen.queryByText("Room in a shared home")).toBeNull();
  });
  it("reloads from the start, without the old cursor, when the toggle changes", async () => {
    const cursor = { sort: "k", id: "u50" };
    data.listUnits.mockResolvedValue({ units: cards(60), total: 200, nextCursor: cursor });
    const props = {
      searchId: "s1",
      centerLabel: "Fremont, CA",
      active: true,
      likedCount: 0,
      runs: [],
      runsFailed: false,
      reloadRuns: vi.fn(),
      onLeft: vi.fn(),
      onLikedDelta: vi.fn(),
      onToast: vi.fn(),
      announce: vi.fn(),
      onSeeShortlist: vi.fn(),
    };
    const view = render(<ReviewDeck {...props} includeRooms={false} />);
    await ready("1 Elm Ave");
    view.rerender(<ReviewDeck {...props} includeRooms />);
    await waitFor(() =>
      expect(data.listUnits).toHaveBeenLastCalledWith(
        "s1",
        { decision: "unreviewed", includeRooms: true },
        { limit: 50 },
      ),
    );
    await ready("1 Elm Ave");
  });
});
