// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { makeCard, makeRun } from "./testCards";

const h = vi.hoisted(() => ({
  session: null as null | { user: { id: string; email: string } },
  listMySearches: vi.fn(),
  listUnits: vi.fn(),
  setDecision: vi.fn(),
  latestRuns: vi.fn(),
  saveSearch: vi.fn(),
}));
vi.mock("../state/cloud", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: h.session } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      signInWithPassword: vi.fn(),
    },
  },
  loadCloudRooms: vi.fn(async () => []),
  signOutCloud: vi.fn(),
}));
vi.mock("./data", () => ({
  listMySearches: h.listMySearches,
  listUnits: h.listUnits,
  setDecision: h.setDecision,
  latestRuns: h.latestRuns,
  saveSearch: h.saveSearch,
}));

import ListingsView from "./ListingsView";

const search = {
  id: "s1",
  label: "Fremont 25 mi under $3,000",
  center: { label: "Fremont, CA", lat: 37.5485, lon: -121.9886 },
  radiusMiles: 25,
  maxRentCents: 300000,
};

beforeEach(() => {
  history.replaceState(null, "", "/?listings");
  h.session = { user: { id: "me", email: "me@example.com" } };
  h.listMySearches.mockResolvedValue([search]);
  h.latestRuns.mockResolvedValue([makeRun()]);
  h.setDecision.mockResolvedValue(undefined);
  h.listUnits.mockImplementation(async (_s: string, f: { decision: string }) =>
    f.decision === "unreviewed"
      ? { units: [makeCard()], total: 37, nextCursor: null }
      : f.decision === "like"
        ? { units: [makeCard({ id: "liked", street: "9 Oak St", decision: "like" })], total: 18, nextCursor: null }
        : { units: [], total: 0, nextCursor: null },
  );
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ListingsView", () => {
  it("signed out shows the sign-in prompt, not an empty list", async () => {
    h.session = null;
    render(<ListingsView />);
    expect(await screen.findByText("Sign in to see your apartments")).toBeTruthy();
    expect(screen.getAllByPlaceholderText("Email").length).toBeGreaterThan(0);
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(h.listMySearches).not.toHaveBeenCalled();
  });
  it("no search: offers the search editor prefilled with Fremont", async () => {
    h.listMySearches.mockResolvedValue([]);
    h.saveSearch.mockResolvedValue("new");
    render(<ListingsView />);
    expect(await screen.findByText("Set up your apartment search")).toBeTruthy();
    expect((screen.getByLabelText("Center") as HTMLInputElement).value).toBe("Fremont, CA");
    fireEvent.click(screen.getByRole("button", { name: "Save search" }));
    await waitFor(() =>
      expect(h.saveSearch).toHaveBeenCalledWith({
        center: { label: "Fremont, CA", lat: 37.5485, lon: -121.9886 },
        radiusMiles: 25,
        maxRentCents: 300000,
        label: "Fremont 25 mi under $3,000",
      }),
    );
  });
  it("signed in: header with counts, search pill and status", async () => {
    render(<ListingsView />);
    expect(await screen.findByText("1234 N 1st St")).toBeTruthy();
    const tabs = screen.getAllByRole("tab");
    await waitFor(() => expect(tabs[0].textContent).toBe("Review37"));
    expect(tabs[1].textContent).toBe("Shortlist18");
    expect(screen.getByRole("button", { name: "Edit search: Fremont · 25 mi · under $3,000" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: /^Daily check: / })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Account|Sign in/ }));
  });
  it("switches to the shortlist and keeps it in the URL", async () => {
    render(<ListingsView />);
    await screen.findByText("1234 N 1st St");
    fireEvent.click(screen.getByRole("tab", { name: /Shortlist/ }));
    expect(window.location.search).toBe("?listings=shortlist");
    expect(await screen.findByText("9 Oak St")).toBeTruthy();
    expect(screen.getByText("18 liked")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Liked/ }).getAttribute("aria-pressed")).toBe("true");
    // Changing the decision flips the control in place.
    fireEvent.click(screen.getByRole("button", { name: /^Pass$/ }));
    expect(h.setDecision).toHaveBeenCalledWith("liked", "pass");
    expect(screen.getByText("Moved to Passed")).toBeTruthy();
  });
  it("Review again lowers the liked count, saves, and puts it first in the deck", async () => {
    render(<ListingsView />);
    await screen.findByText("1234 N 1st St");
    fireEvent.click(screen.getByRole("tab", { name: /Shortlist/ }));
    await screen.findByText("9 Oak St");
    fireEvent.click(screen.getByRole("button", { name: "Review again" }));
    // The card fades for 180 ms before it's handed back.
    await waitFor(() => expect(h.setDecision).toHaveBeenCalledWith("liked", null), {
      timeout: 5000,
    });
    expect(screen.getByRole("tab", { name: /Shortlist/ }).textContent).toBe("Shortlist17");
    fireEvent.click(screen.getByRole("tab", { name: /Review/ }));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("9 Oak St");
  });
  it("search editor validates and saves", async () => {
    h.saveSearch.mockResolvedValue("s1");
    render(<ListingsView />);
    await screen.findByText("1234 N 1st St");
    fireEvent.click(screen.getByRole("button", { name: /^Edit search/ }));
    const dialog = screen.getByRole("dialog", { name: "Search" });
    const rent = screen.getByLabelText("Max rent") as HTMLInputElement;
    expect(rent.value).toBe("3,000");
    fireEvent.change(rent, { target: { value: "0" } });
    expect(screen.getByText("Enter a rent above $0.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(rent, { target: { value: "2,800" } });
    fireEvent.change(screen.getByLabelText("Bedrooms"), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(h.saveSearch).toHaveBeenCalledWith(
        expect.objectContaining({ id: "s1", maxRentCents: 280000, minBeds: 1, label: "Fremont 25 mi under $2,800" }),
      ),
    );
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(await screen.findByText("Search saved. Changes apply from the next daily check.")).toBeTruthy();
  });
});
