// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { makeCard } from "../testCards";
import type { VibeCard } from "../data";

const data = vi.hoisted(() => ({
  vibeRank: vi.fn(),
  setDecision: vi.fn(),
  VIBE_KS: [20, 50, 100] as const,
}));
vi.mock("../data", () => data);
const embed = vi.hoisted(() => ({
  embedTextInBrowser: vi.fn(),
  useModelStatus: vi.fn(),
  LOAD_FAILED_MESSAGE: "Vibe search couldn't load. Try again",
}));
vi.mock("./useEmbed", () => embed);

import { VibeView } from "./VibeView";
import { resetSaveQueue, saveDecision, settled } from "../saveQueue";

const vibe = (over: Partial<VibeCard> = {}): VibeCard => ({
  ...makeCard(),
  photos: ["https://img/best.jpg", "https://img/1.jpg"],
  score: 0.9,
  bestPhotoUrl: "https://img/best.jpg",
  matchedTags: ["city_view", "high_rise"],
  rankedOn: "photos",
  ...over,
});

const VEC = new Float32Array([0.6, 0.8]);

function setup(over: Partial<Parameters<typeof VibeView>[0]> = {}) {
  const props = {
    searchId: "s1",
    centerLabel: "Fremont, CA",
    active: true,
    includeRooms: false,
    onIncludeRooms: vi.fn(),
    filters: {},
    onDecided: vi.fn(),
    onLikedDelta: vi.fn(),
    onToast: vi.fn(),
    announce: vi.fn(),
    ...over,
  };
  const r = render(<VibeView {...props} />);
  return { props, ...r };
}

const box = () => screen.getByRole("searchbox", { name: "Describe the place you want" });
async function search(text: string) {
  fireEvent.change(box(), { target: { value: text } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Find matches" }));
  });
}

beforeEach(() => {
  embed.useModelStatus.mockReturnValue({ state: "ready", loaded: 0, total: 0 });
  embed.embedTextInBrowser.mockResolvedValue(VEC);
  data.vibeRank.mockResolvedValue({ units: [vibe()], total: 1 });
  data.setDecision.mockResolvedValue(undefined);
});
afterEach(() => {
  resetSaveQueue();
  cleanup();
  vi.clearAllMocks();
});

describe("VibeView", () => {
  it("does not rank on blank input", async () => {
    setup();
    await search("   ");
    expect(screen.getByText("Describe the place you want, or pick a collection")).toBeTruthy();
    expect(embed.embedTextInBrowser).not.toHaveBeenCalled();
    expect(data.vibeRank).not.toHaveBeenCalled();
  });

  it("shows a model-loading state with download progress on first use", async () => {
    embed.useModelStatus.mockReturnValue({ state: "loading", loaded: 40e6, total: 99e6 });
    embed.embedTextInBrowser.mockReturnValue(new Promise(() => undefined));
    setup();
    await search("high rise");
    expect(screen.getByText("Getting vibe search ready")).toBeTruthy();
    const bar = screen.getByRole("progressbar", { name: "Downloading the search model" });
    expect(bar.getAttribute("aria-valuenow")).toBe("40");
    expect(screen.getByText(/40 of 99 MB/)).toBeTruthy();
    expect(data.vibeRank).not.toHaveBeenCalled();
  });

  it("phases after the download read in plain words", async () => {
    embed.useModelStatus.mockReturnValue({ state: "loading", phase: "loading-runtime", loaded: 99e6, total: 99e6 });
    embed.embedTextInBrowser.mockReturnValue(new Promise(() => undefined));
    setup();
    await search("high rise");
    expect(screen.getByText("Starting the search model…")).toBeTruthy();
  });

  it("with the model already loaded, a new phrase shows the card skeleton, not the model panel", async () => {
    embed.embedTextInBrowser.mockReturnValue(new Promise(() => undefined));
    setup();
    await search("high rise");
    expect(screen.queryByText("Getting vibe search ready")).toBeNull();
    expect(screen.getByLabelText("Finding matches")).toBeTruthy();
  });

  it("a model that fails to load says so and can be tried again", async () => {
    embed.embedTextInBrowser.mockRejectedValueOnce(new Error("Vibe search couldn't load. Try again"));
    setup();
    await search("high rise");
    expect(await screen.findByRole("heading", { name: "Vibe search couldn't load." })).toBeTruthy();
    expect(screen.queryByText("Details")).toBeNull(); // a stall has nothing more to say
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    });
    expect(embed.embedTextInBrowser).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole("article")).toBeTruthy();
  });

  it("ranks with the vibe's vector and relevant tags, and cards lead with the best photo", async () => {
    setup({ filters: { minBeds: 2 }, includeRooms: true });
    await search("high rise, large windows");
    expect(embed.embedTextInBrowser).toHaveBeenCalledWith("high rise, large windows");
    expect(data.vibeRank).toHaveBeenCalledWith(
      "s1",
      { vector: VEC, tags: ["high_rise", "large_windows"], k: 50, showLiked: false, collectionId: null },
      { minBeds: 2, includeRooms: true },
    );
    const card = await screen.findByRole("article");
    expect(within(card).getByRole("img").getAttribute("src")).toBe("https://img/best.jpg");
    expect(within(card).getByText("Matched: city view, high rise")).toBeTruthy();
    expect(within(card).queryByText("Ranked on ad text")).toBeNull();
  });

  it("the K selector offers 20, 50 and 100, and changing it ranks again without re-embedding", async () => {
    setup();
    const k = screen.getByRole("combobox", { name: "How many matches" });
    expect(Array.from(k.querySelectorAll("option")).map((o) => o.value)).toEqual(["20", "50", "100"]);
    expect((k as HTMLSelectElement).value).toBe("50");
    await search("high rise");
    await act(async () => {
      fireEvent.change(k, { target: { value: "100" } });
    });
    expect(data.vibeRank).toHaveBeenLastCalledWith("s1", expect.objectContaining({ k: 100 }), {});
    expect(embed.embedTextInBrowser).toHaveBeenCalledTimes(1);
  });

  it("'Show liked' brings liked apartments back", async () => {
    setup();
    await search("high rise");
    await act(async () => {
      fireEvent.click(screen.getByRole("switch", { name: "Show liked" }));
    });
    expect(data.vibeRank).toHaveBeenLastCalledWith("s1", expect.objectContaining({ showLiked: true }), {});
  });

  it("shows the 'Ranked on ad text' badge for text-only apartments", async () => {
    data.vibeRank.mockResolvedValue({
      units: [vibe({ id: "t", rankedOn: "text", bestPhotoUrl: null, matchedTags: [] })],
      total: 1,
    });
    setup();
    await search("high rise");
    const card = await screen.findByRole("article");
    expect(within(card).getByText("Ranked on ad text")).toBeTruthy();
    expect(within(card).queryByText(/^Matched:/)).toBeNull();
  });

  it("Like saves, counts and takes the card out of the list", async () => {
    data.vibeRank.mockResolvedValue({
      units: [vibe({ id: "a", street: "1 A St" }), vibe({ id: "b", street: "2 B St" })],
      total: 2,
    });
    const { props } = setup();
    await search("high rise");
    const a = await screen.findByRole("article", { name: "1 A St" });
    fireEvent.click(within(a).getByRole("button", { name: "Like" }));
    await waitFor(() => expect(screen.queryByRole("article", { name: "1 A St" })).toBeNull());
    await act(() => settled());
    expect(data.setDecision).toHaveBeenCalledWith("a", "like");
    expect(props.onLikedDelta).toHaveBeenCalledWith(1);
    expect(props.onDecided).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }), "like");
    expect(props.announce).toHaveBeenCalledWith("Liked 1 A St.");
    expect(screen.getByRole("article", { name: "2 B St" })).toBeTruthy();
  });

  it("Pass takes the card out too", async () => {
    const { props } = setup();
    await search("high rise");
    const card = await screen.findByRole("article");
    fireEvent.click(within(card).getByRole("button", { name: "Pass" }));
    await waitFor(() => expect(screen.queryByRole("article")).toBeNull());
    await act(() => settled());
    expect(data.setDecision).toHaveBeenCalledWith("u1", "pass");
    expect(props.onLikedDelta).not.toHaveBeenCalled();
  });

  it("a decision that doesn't save brings the card back in its place", async () => {
    data.setDecision.mockRejectedValueOnce(new Error("offline"));
    data.vibeRank.mockResolvedValue({
      units: [vibe({ id: "a", street: "1 A St" }), vibe({ id: "b", street: "2 B St" })],
      total: 2,
    });
    const { props } = setup();
    await search("high rise");
    fireEvent.click(within(await screen.findByRole("article", { name: "1 A St" })).getByRole("button", { name: "Like" }));
    await act(() => settled());
    await waitFor(() =>
      expect(screen.getAllByRole("article").map((a) => a.getAttribute("aria-label"))).toEqual(["1 A St", "2 B St"]),
    );
    expect(vi.mocked(props.onLikedDelta).mock.calls).toEqual([[1], [-1]]);
    expect(props.onDecided).toHaveBeenLastCalledWith(expect.objectContaining({ id: "a" }), null);
    expect(props.onToast).toHaveBeenCalledWith("Couldn't save that. The apartment is back. Try again.");
  });

  it("a re-rank before the save lands doesn't bring the liked card back or count it twice", async () => {
    let finish!: () => void;
    data.setDecision.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
    // The server hasn't seen the Like yet, so every ranking still returns "a" unreviewed.
    data.vibeRank.mockResolvedValue({
      units: [vibe({ id: "a", street: "1 A St" }), vibe({ id: "b", street: "2 B St" })],
      total: 2,
    });
    const { props } = setup();
    await search("high rise");
    fireEvent.click(within(await screen.findByRole("article", { name: "1 A St" })).getByRole("button", { name: "Like" }));
    await act(async () => {
      fireEvent.change(screen.getByRole("combobox", { name: "How many matches" }), { target: { value: "20" } });
    });
    expect(data.vibeRank).toHaveBeenLastCalledWith("s1", expect.objectContaining({ k: 20 }), {});
    await screen.findByRole("article", { name: "2 B St" });
    expect(screen.queryByRole("article", { name: "1 A St" })).toBeNull();
    expect(screen.getByText(/· 1 of 2 ranked/)).toBeTruthy();
    // Saved now; another re-rank (Show liked on returns it as liked) still leaves it out this session.
    await act(async () => {
      finish();
      await settled();
    });
    data.vibeRank.mockResolvedValue({
      units: [vibe({ id: "a", street: "1 A St", decision: "like" }), vibe({ id: "b", street: "2 B St" })],
      total: 2,
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("switch", { name: "Show liked" }));
    });
    await screen.findByRole("article", { name: "2 B St" });
    expect(screen.queryByRole("article", { name: "1 A St" })).toBeNull();
    expect(vi.mocked(props.onLikedDelta).mock.calls).toEqual([[1]]);
    expect(props.onDecided).toHaveBeenCalledTimes(1);
  });

  it("a card with a save still pending from another tab is left out of a ranking", async () => {
    let finish!: () => void;
    data.setDecision.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
    void saveDecision("a", "pass"); // e.g. passed on Review a moment ago
    data.vibeRank.mockResolvedValue({
      units: [vibe({ id: "a", street: "1 A St" }), vibe({ id: "b", street: "2 B St" })],
      total: 2,
    });
    setup();
    await search("high rise");
    await screen.findByRole("article", { name: "2 B St" });
    expect(screen.queryByRole("article", { name: "1 A St" })).toBeNull();
    await act(async () => {
      finish();
      await settled();
    });
  });

  it("nothing ranked: says so; with filters set, offers to clear them", async () => {
    data.vibeRank.mockResolvedValue({ units: [], total: 0 });
    const onClearFilters = vi.fn();
    setup({ filters: { minBeds: 3 }, onClearFilters });
    await search("high rise");
    expect(await screen.findByText("No apartments match these filters.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(onClearFilters).toHaveBeenCalled();
  });

  it("a ranking error shows Try again", async () => {
    data.vibeRank.mockRejectedValueOnce(new Error("timeout"));
    setup();
    await search("high rise");
    expect(await screen.findByText("Couldn't rank your apartments.")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    });
    expect(await screen.findByRole("article")).toBeTruthy();
    expect(embed.embedTextInBrowser).toHaveBeenCalledTimes(1);
  });

  it("has a slot for the collection picker", () => {
    setup({ collectionPicker: <button>Rank by collection</button> });
    expect(screen.getByRole("button", { name: "Rank by collection" })).toBeTruthy();
  });
});
