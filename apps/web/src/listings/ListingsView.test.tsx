// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { makeCard, makeRun } from "./testCards";

const h = vi.hoisted(() => ({
  session: null as null | { user: { id: string; email: string } },
  listMySearches: vi.fn(),
  listUnits: vi.fn(),
  setDecision: vi.fn(),
  latestRuns: vi.fn(),
  saveSearch: vi.fn(),
  listFilterOptions: vi.fn(),
  authListeners: [] as ((event: string, session: unknown) => void)[],
}));
vi.mock("../state/cloud", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: h.session } }),
      onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
        h.authListeners.push(cb);
        return { data: { subscription: { unsubscribe() {} } } };
      },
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
  listFilterOptions: h.listFilterOptions,
}));

import ListingsView from "./ListingsView";
import { confirmedDecision, seedDecision } from "./saveQueue";

const search = {
  id: "s1",
  label: "Fremont 25 mi under $3,000",
  center: { label: "Fremont, CA", lat: 37.5485, lon: -121.9886 },
  radiusMiles: 25,
  maxRentCents: 300000,
};

/** jsdom here has no usable localStorage; a small in-memory one stands in. */
function stubStorage() {
  const m = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
      clear: () => m.clear(),
    },
  });
}

beforeEach(() => {
  stubStorage();
  history.replaceState(null, "", "/?listings");
  h.session = { user: { id: "me", email: "me@example.com" } };
  h.listMySearches.mockResolvedValue([search]);
  h.latestRuns.mockResolvedValue([makeRun()]);
  h.setDecision.mockResolvedValue(undefined);
  h.listFilterOptions.mockResolvedValue({ sources: ["craigslist", "zillow"], cities: ["Fremont", "San Jose"] });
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
    expect(await screen.findByText("Search saved. Your apartments are updated; new ones arrive with the next daily check.")).toBeTruthy();
  });
  it("reloads the deck, shortlist and counts from the first page after saving a search (AGE-36)", async () => {
    h.saveSearch.mockResolvedValue("s1");
    render(<ListingsView />);
    await screen.findByText("1234 N 1st St");
    await waitFor(() => expect(screen.getAllByRole("tab")[0].textContent).toBe("Review37"));
    // After the save the server has narrowed the results.
    h.listUnits.mockImplementation(async (_s: string, f: { decision: string }) =>
      f.decision === "unreviewed"
        ? { units: [makeCard({ id: "near", street: "5 Near St" })], total: 4, nextCursor: null }
        : f.decision === "like"
          ? { units: [], total: 2, nextCursor: null }
          : { units: [], total: 0, nextCursor: null },
    );
    fireEvent.click(screen.getByRole("button", { name: /^Edit search/ }));
    fireEvent.change(screen.getByLabelText("Within"), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("5 Near St")).toBeTruthy();
    expect(screen.queryByText("1234 N 1st St")).toBeNull();
    await waitFor(() => {
      const tabs = screen.getAllByRole("tab");
      expect(tabs[0].textContent).toBe("Review4");
      expect(tabs[1].textContent).toBe("Shortlist2");
    });
    // Every list restarts from the top, with no cursor from before the save.
    const last = h.listUnits.mock.calls.filter((c) => c[1].decision === "unreviewed").at(-1)!;
    expect(last[2].cursor).toBeUndefined();
  });
  it("shows the error panel, not an 'updated' toast, when the reload after a search save fails", async () => {
    h.saveSearch.mockResolvedValue("s1");
    render(<ListingsView />);
    await screen.findByText("1234 N 1st St");
    fireEvent.click(screen.getByRole("button", { name: /^Edit search/ }));
    h.listMySearches.mockRejectedValue(new Error("boom"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/boom/)).toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/Your apartments are updated/)).toBeNull();
  });
  it("waits for pending decision saves before reloading after a search save (AGE-36)", async () => {
    h.saveSearch.mockResolvedValue("s1");
    let release!: () => void;
    h.setDecision.mockImplementation(() => new Promise<void>((r) => (release = r)));
    render(<ListingsView />);
    await screen.findByText("1234 N 1st St");
    fireEvent.keyDown(window, { key: "l" });
    await waitFor(() => expect(h.setDecision).toHaveBeenCalled());
    const before = h.listUnits.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: /^Edit search/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.saveSearch).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.queryByText("Search saved. Your apartments are updated; new ones arrive with the next daily check.")).toBeNull();
    expect(h.listUnits.mock.calls.length).toBe(before);
    release();
    expect(await screen.findByText("Search saved. Your apartments are updated; new ones arrive with the next daily check.")).toBeTruthy();
    expect(h.setDecision).toHaveBeenCalledTimes(1);
  });
  it("forgets the previous account's confirmed decisions when the signed-in user changes (review minor 6)", async () => {
    render(<ListingsView />);
    await screen.findByText("1234 N 1st St");
    seedDecision("unit-from-me", "like");
    expect(confirmedDecision("unit-from-me")).toBe("like");
    const other = { user: { id: "someone-else", email: "x@example.com" } };
    act(() => h.authListeners.forEach((cb) => cb("SIGNED_IN", other)));
    await waitFor(() => expect(confirmedDecision("unit-from-me")).toBeNull());
  });
  it("tells the truth about when search changes apply (AGE-28, AGE-31)", async () => {
    render(<ListingsView />);
    await screen.findByText("1234 N 1st St");
    fireEvent.click(screen.getByRole("button", { name: /^Edit search/ }));
    expect(
      screen.getByText(
        "Changes apply right away to apartments already found. A wider search finds new apartments at the next daily check.",
      ),
    ).toBeTruthy();
  });
  it("Include rooms: off by default, remembered, reloads the deck and shortlist from the start (AGE-27)", async () => {
    window.localStorage.removeItem("listings.includeRooms");
    render(<ListingsView />);
    await screen.findByText("1234 N 1st St");
    const sw = () => screen.getAllByRole("switch", { name: "Include rooms" })[0];
    expect(sw().getAttribute("aria-checked")).toBe("false");
    expect(h.listUnits).not.toHaveBeenCalledWith("s1", expect.objectContaining({ includeRooms: true }), expect.anything());
    h.listUnits.mockClear();
    fireEvent.click(sw());
    await waitFor(() =>
      expect(h.listUnits).toHaveBeenCalledWith(
        "s1",
        { decision: "unreviewed", includeRooms: true },
        { limit: 50 },
      ),
    );
    expect(window.localStorage.getItem("listings.includeRooms")).toBe("1");
    // The shortlist asks for rooms too.
    fireEvent.click(screen.getByRole("tab", { name: /Shortlist/ }));
    await waitFor(() =>
      expect(h.listUnits).toHaveBeenCalledWith("s1", { decision: "like", includeRooms: true }, { limit: 50 }),
    );
    cleanup();
    // A new visit remembers it.
    render(<ListingsView />);
    await screen.findByText("1234 N 1st St");
    expect(sw().getAttribute("aria-checked")).toBe("true");
    window.localStorage.removeItem("listings.includeRooms");
  });
  it("still works when browser storage is blocked", async () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: { getItem: blocked, setItem: blocked, removeItem: blocked },
    });
    render(<ListingsView />);
    await screen.findByText("1234 N 1st St");
    const sw = screen.getAllByRole("switch", { name: "Include rooms" })[0];
    expect(sw.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(sw);
    expect(sw.getAttribute("aria-checked")).toBe("true");
  });

  it("Filters (AGE-52): sites from the deck, applied to the deck and shortlist, remembered per account", async () => {
    render(<ListingsView />);
    await screen.findByText("1234 N 1st St");
    expect(h.listFilterOptions).not.toHaveBeenCalled(); // loaded when the panel first opens
    fireEvent.click(screen.getAllByRole("button", { name: "Filters" })[0]);
    await waitFor(() => expect(h.listFilterOptions).toHaveBeenCalledWith("s1", false));
    const sites = await screen.findByRole("group", { name: "Sites" });
    expect(sites.textContent).toContain("Zillow");
    expect(sites.textContent).not.toContain("Apartments.com");
    h.listUnits.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Zillow" }));
    await waitFor(() =>
      expect(h.listUnits).toHaveBeenCalledWith("s1", { decision: "unreviewed", sources: ["zillow"] }, { limit: 50 }),
    );
    expect(JSON.parse(window.localStorage.getItem("listings.filters.me")!).sources).toEqual(["zillow"]);
    // The liked count in the tab stays unfiltered; the shortlist itself is filtered.
    expect(h.listUnits).not.toHaveBeenCalledWith("s1", { decision: "like", sources: ["zillow"] }, { limit: 1 });
    fireEvent.click(screen.getByRole("tab", { name: /Shortlist/ }));
    await waitFor(() =>
      expect(h.listUnits).toHaveBeenCalledWith("s1", { decision: "like", sources: ["zillow"] }, { limit: 50 }),
    );
    expect(screen.getByRole("button", { name: "Filters, 1 set" })).toBeTruthy();
    cleanup();
    render(<ListingsView />);
    await screen.findByText("1234 N 1st St");
    expect(screen.getByRole("button", { name: "Filters, 1 set" })).toBeTruthy();
  });
  it("Review with filters that match nothing offers Clear filters", async () => {
    window.localStorage.setItem("listings.filters.me", JSON.stringify({ sources: ["zillow"], cities: [], hasPhotos: false }));
    h.listUnits.mockImplementation(async (_s: string, f: { decision: string; sources?: string[] }) =>
      f.sources ? { units: [], total: 0, nextCursor: null } : { units: [makeCard()], total: 37, nextCursor: null },
    );
    render(<ListingsView />);
    expect(await screen.findByText("No apartments match these filters.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("1234 N 1st St")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Filters" }).length).toBeGreaterThan(0);
  });
});
