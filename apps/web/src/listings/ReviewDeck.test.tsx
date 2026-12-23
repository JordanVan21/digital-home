// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { makeCard } from "./testCards";
import type { UnitCard } from "./data";

const data = vi.hoisted(() => ({
  listUnits: vi.fn(),
  setDecision: vi.fn(),
  latestRuns: vi.fn(),
}));
vi.mock("./data", () => data);

import { createRef } from "react";
import { ReviewDeck, type DeckHandle } from "./ReviewDeck";
import { settled } from "./saveQueue";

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
  vi.useRealTimers();
  cleanup();
  vi.clearAllMocks();
});

describe("Like / Pass / Undo", () => {
  it("L likes the shown apartment and advances to the next", async () => {
    const p = setup();
    await screen.findByText("1 Elm Ave");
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
    await screen.findByText("1 Elm Ave");
    const like = screen.getByRole("button", { name: "Like" });
    like.focus();
    fireEvent.click(like);
    expect(data.setDecision).toHaveBeenCalledWith("u1", "like");
    expect(showing()).toBe("2 Elm Ave");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Like" }));
  });
  it("X passes (case-insensitive, Shift allowed)", async () => {
    setup();
    await screen.findByText("1 Elm Ave");
    key("X", { shiftKey: true });
    expect(data.setDecision).toHaveBeenCalledWith("u1", "pass");
    expect(showing()).toBe("2 Elm Ave");
  });
  it("U brings back the previous apartment and clears its decision", async () => {
    const p = setup();
    await screen.findByText("1 Elm Ave");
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
    await screen.findByText("1 Elm Ave");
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
    await screen.findByText("1 Elm Ave");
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
    await screen.findByText("1 Elm Ave");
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
    await screen.findByText("1 Elm Ave");
    key("l", { metaKey: true });
    key("x", { ctrlKey: true });
    key("l", { repeat: true });
    expect(data.setDecision).not.toHaveBeenCalled();
    cleanup();
    setup({ active: false });
    await screen.findByText("1 Elm Ave");
    key("l");
    expect(data.setDecision).not.toHaveBeenCalled();
  });
  it("while a dialog (popover or account menu) is open", async () => {
    setup();
    await screen.findByText("1 Elm Ave");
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
    await screen.findByText("1 Elm Ave");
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
    expect(screen.getByText("Hasn't run yet. First check: tomorrow at 8 AM.", { exact: false })).toBeTruthy();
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
  it("reviewing the last one shows all caught up, and U brings it back", async () => {
    data.listUnits.mockResolvedValue({ units: cards(1), total: 1, nextCursor: null });
    setup();
    await screen.findByText("1 Elm Ave");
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
    await screen.findByText("1 Elm Ave");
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
    await screen.findByText("1 Elm Ave");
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
    await screen.findByText("1 Elm Ave");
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
    await screen.findByText("1 Elm Ave");
    key("l");
    expect(showing()).toBe("2 Elm Ave");
    act(() => p.ref.current!.requeue(makeCard({ id: "u1", street: "1 Elm Ave", decision: "like" })));
    expect(showing()).toBe("1 Elm Ave");
    expect(screen.getByText("3 left to review")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(true);
    let removed = false;
    act(() => {
      removed = p.ref.current!.unqueue("u1");
    });
    expect(removed).toBe(true);
    expect(showing()).toBe("2 Elm Ave");
  });
});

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
