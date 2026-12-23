// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { makeCard } from "./testCards";

const data = vi.hoisted(() => ({ listUnits: vi.fn(), setDecision: vi.fn() }));
vi.mock("./data", () => data);

import { Shortlist } from "./Shortlist";
import { settled } from "./saveQueue";

function setup() {
  const props = {
    searchId: "s1",
    centerLabel: "Fremont, CA",
    likedTotal: 1,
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
