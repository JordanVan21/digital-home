// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { makeCard } from "./testCards";

const data = vi.hoisted(() => ({ listUnits: vi.fn(), setDecision: vi.fn() }));
vi.mock("./data", () => data);

import { Shortlist } from "./Shortlist";
import { resetSaveQueue, settled } from "./saveQueue";

function setup(over: { includeRooms?: boolean } = {}) {
  const props = {
    searchId: "s1",
    centerLabel: "Fremont, CA",
    likedTotal: 1,
    includeRooms: false,
    onIncludeRooms: vi.fn(),
    ...over,
    onToast: vi.fn(),
    onLikedDelta: vi.fn(),
    onReviewAgain: vi.fn(),
    onStartReviewing: vi.fn(),
  };
  render(<Shortlist {...props} />);
  return props;
}

beforeEach(() => {
  data.setDecision.mockResolvedValue(undefined);
  data.listUnits.mockResolvedValue({
    units: [makeCard({ id: "a", street: "9 Oak St", decision: "like" })],
    total: 1,
    nextCursor: null,
  });
});
afterEach(() => {
  resetSaveQueue();
  vi.useRealTimers();
  cleanup();
  vi.clearAllMocks();
});

describe("Shortlist decisions", () => {
  it("Like → Pass → Like writes in order and ends on like", async () => {
    let finish!: () => void;
    data.setDecision.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
    const p = setup();
    await screen.findByText("9 Oak St");
    fireEvent.click(screen.getByRole("button", { name: /^Pass$/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Like$/ }));
    expect(data.setDecision.mock.calls).toEqual([["a", "pass"]]);
    await act(async () => {
      finish();
      await settled();
    });
    expect(data.setDecision.mock.calls).toEqual([
      ["a", "pass"],
      ["a", "like"],
    ]);
    expect(p.onLikedDelta.mock.calls).toEqual([[-1], [1]]);
    expect(screen.getByRole("button", { name: /Liked/ }).getAttribute("aria-pressed")).toBe("true");
  });
  it("(A) Pass saves, then Like fails: the card shows pass, as the server has", async () => {
    data.setDecision.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"));
    const p = setup();
    await screen.findByText("9 Oak St");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Pass$/ }));
      await settled();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Like$/ }));
      await settled();
    });
    expect(data.setDecision.mock.calls).toEqual([
      ["a", "pass"],
      ["a", "like"],
    ]);
    expect(screen.getByRole("button", { name: /Passed/ }).getAttribute("aria-pressed")).toBe("true");
    expect(p.onToast).toHaveBeenCalledWith("Couldn't change that. Try again.");
    // −1 (to pass), +1 (to like), −1 (back to the server's pass): one fewer like overall.
    expect(p.onLikedDelta.mock.calls).toEqual([[-1], [1], [-1]]);
  });
  it("an earlier flip failing while a newer one is queued changes nothing", async () => {
    let fail!: (e: Error) => void;
    data.setDecision
      .mockImplementationOnce(() => new Promise<void>((_r, rej) => (fail = rej)))
      .mockResolvedValue(undefined);
    const p = setup();
    await screen.findByText("9 Oak St");
    fireEvent.click(screen.getByRole("button", { name: /^Pass$/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Like$/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Pass$/ }));
    await act(async () => {
      fail(new Error("offline"));
      await settled();
    });
    expect(data.setDecision.mock.calls).toEqual([
      ["a", "pass"],
      ["a", "pass"],
    ]);
    expect(p.onToast).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Passed/ }).getAttribute("aria-pressed")).toBe("true");
  });
  it("a failed change goes back to the saved decision and the count follows", async () => {
    data.setDecision.mockRejectedValueOnce(new Error("offline"));
    const p = setup();
    await screen.findByText("9 Oak St");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Pass$/ }));
      await settled();
    });
    expect(p.onToast).toHaveBeenCalledWith("Couldn't change that. Try again.");
    expect(screen.getByRole("button", { name: /Liked/ }).getAttribute("aria-pressed")).toBe("true");
    expect(p.onLikedDelta.mock.calls).toEqual([[-1], [1]]);
  });
  it("Review again hands over the decision the card shows now", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const p = setup();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Pass$/ }));
      await settled();
    });
    fireEvent.click(screen.getByRole("button", { name: "Review again" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(p.onReviewAgain).toHaveBeenCalledWith(expect.objectContaining({ id: "a", decision: "pass" }));
    expect(screen.queryByText("9 Oak St")).toBeNull();
  });
});

describe("Minimap (AGE-46)", () => {
  it("shows a map for an apartment with coordinates and a note for one without", async () => {
    data.listUnits.mockResolvedValue({
      units: [
        makeCard({ id: "a", street: "9 Oak St", decision: "like" }),
        makeCard({ id: "b", street: "4 Elm St", city: "Milpitas", lat: null, lon: null, decision: "like" }),
      ],
      total: 2,
      nextCursor: null,
    });
    setup();
    expect(await screen.findByText("Location not listed · Milpitas")).toBeTruthy();
    expect(screen.getAllByTestId("minimap")).toHaveLength(1);
  });
});

describe("Include rooms (AGE-27)", () => {
  it("lists rooms with a badge only when the switch is on, and says so to the server", async () => {
    data.listUnits.mockResolvedValue({
      units: [
        makeCard({ id: "r", street: "3 Bay Rd", decision: "like", kind: "room" }),
        makeCard({ id: "a", street: "9 Oak St", decision: "like" }),
      ],
      total: 2,
      nextCursor: null,
    });
    const p = setup({ includeRooms: true });
    await screen.findByText("3 Bay Rd");
    expect(screen.getAllByText("Room in a shared home")).toHaveLength(1);
    expect(data.listUnits).toHaveBeenCalledWith(
      "s1",
      { decision: "like", includeRooms: true },
      { limit: 50 },
    );
    const sw = screen.getByRole("switch", { name: "Include rooms" });
    expect(sw.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(sw);
    expect(p.onIncludeRooms).toHaveBeenCalledWith(false);
  });
  it("is off by default and asks for apartments only", async () => {
    setup();
    await screen.findByText("9 Oak St");
    expect(screen.getByRole("switch", { name: "Include rooms" }).getAttribute("aria-checked")).toBe("false");
    expect(data.listUnits.mock.calls[0][1]).toEqual({ decision: "like" });
  });
});
