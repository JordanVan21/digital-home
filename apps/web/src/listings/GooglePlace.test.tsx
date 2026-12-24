// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { makeCard } from "./testCards";
import type { UnitCard } from "./data";

const auth = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("../state/cloud", () => ({ supabase: { auth } }));
const data = vi.hoisted(() => ({ listUnits: vi.fn(), setDecision: vi.fn(), latestRuns: vi.fn() }));
vi.mock("./data", () => data);

import { cardPhotos, GooglePhotoCredit, GoogleRating, useGooglePlace } from "./GooglePlace";
import { PLACES_TIMEOUT_MS, resetPlacesCache } from "./places";
import { ReviewDeck } from "./ReviewDeck";
import { Shortlist } from "./Shortlist";
import { resetSaveQueue } from "./saveQueue";

const DETAILS = {
  placeId: "ChIJb",
  rating: 4,
  userRatingCount: 127,
  googleMapsUri: "https://maps.google.com/?cid=1",
  photos: [
    { name: "places/ChIJb/photos/p1", widthPx: 800, heightPx: 600, authorAttributions: [{ displayName: "Ana Ruiz", uri: "https://maps.google.com/contrib/1" }] },
    { name: "places/ChIJb/photos/p2", widthPx: 800, heightPx: 600, authorAttributions: [{ displayName: "Tempo Fremont", uri: null }] },
  ],
};

type Reply = { status?: number; body?: unknown } | "hang";
let reply: (url: string) => Reply;
const fetchMock = vi.fn((url: string, init?: RequestInit) => {
  const r = reply(url);
  if (r === "hang")
    return new Promise<Response>((_, rej) =>
      init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))),
    );
  return Promise.resolve(new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 }));
});
const okReplies = (url: string): Reply =>
  url.includes("/details?")
    ? { body: DETAILS }
    : { body: { photoUri: `https://lh3.googleusercontent.com/${new URL(url, "http://x").searchParams.get("name")!.split("/").pop()}` } };

const building = (over: Partial<UnitCard> = {}) =>
  makeCard({ placeId: "ChIJb", placeKind: "building", photos: [], ...over });

function Harness({ card, visible = true }: { card: UnitCard; visible?: boolean }) {
  const place = useGooglePlace(card, visible);
  const { srcs, google } = cardPhotos(card, place);
  return (
    <div>
      <GoogleRating place={place} />
      {srcs.map((s) => (
        <img key={s} src={s} alt="" />
      ))}
      {google && <GooglePhotoCredit photo={google[0]} />}
    </div>
  );
}

beforeEach(() => {
  resetPlacesCache();
  fetchMock.mockClear();
  reply = okReplies;
  auth.getSession.mockResolvedValue({ data: { session: { access_token: "user-jwt" } } });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetSaveQueue();
});

const imgs = (c: HTMLElement) => [...c.querySelectorAll("img")].map((i) => i.getAttribute("src"));

describe("Google place on a card", () => {
  it("a building with no listing photos: rating linked to Google Maps, Google photos, credits", async () => {
    const { container } = render(<Harness card={building()} />);
    const link = await screen.findByRole("link", { name: /Rated 4\.0 out of 5 from 127 reviews on Google/ });
    expect(link.textContent).toBe("4.0 ★ (127) on Google");
    expect(link.getAttribute("href")).toBe(DETAILS.googleMapsUri);
    expect(link.getAttribute("target")).toBe("_blank");
    await waitFor(() =>
      expect(imgs(container)).toEqual(["https://lh3.googleusercontent.com/p1", "https://lh3.googleusercontent.com/p2"]),
    );
    // Photo URLs come from the JSON photo route; every call carries the user's token.
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.filter((u) => u.includes("/photo?")).every((u) => u.includes("format=json"))).toBe(true);
    for (const c of fetchMock.mock.calls)
      expect((c[1]?.headers as Record<string, string>).authorization).toBe("Bearer user-jwt");
  });

  it("renders the attribution Google requires: label, linked author and Google Maps", async () => {
    render(<Harness card={building()} />);
    const credit = await screen.findByTestId("google-credit");
    expect(credit.textContent).toContain("Photos from Google");
    expect(credit.textContent).toContain("Google Maps");
    const author = screen.getByRole("link", { name: "Ana Ruiz" });
    expect(author.getAttribute("href")).toBe("https://maps.google.com/contrib/1");
  });

  it("a building whose listing has photos: rating only, no Google photo requests", async () => {
    const { container } = render(<Harness card={building({ photos: ["https://img/own.jpg"] })} />);
    await screen.findByText("4.0 ★ (127) on Google");
    expect(imgs(container)).toEqual(["https://img/own.jpg"]);
    expect(screen.queryByTestId("google-credit")).toBeNull();
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/photo?"))).toBe(false);
  });

  it("an address match shows nothing and makes no request", async () => {
    const { container } = render(<Harness card={building({ placeKind: "address" })} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");
  });

  it("a function error shows nothing", async () => {
    reply = () => ({ status: 502, body: { error: "google 500" } });
    const { container } = render(<Harness card={building()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(container.textContent).toBe("");
    expect(container.querySelector("img")).toBeNull();
  });

  it("a timeout shows nothing (the request is aborted, nothing waits forever)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    reply = () => "hang";
    const { container } = render(<Harness card={building()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(PLACES_TIMEOUT_MS + 10);
    expect(container.textContent).toBe("");
  });

  it("a failed photo is dropped and the rest still show", async () => {
    reply = (url) => (url.includes("p1") && url.includes("/photo?") ? { status: 502 } : okReplies(url));
    const { container } = render(<Harness card={building()} />);
    await waitFor(() => expect(imgs(container)).toEqual(["https://lh3.googleusercontent.com/p2"]));
    expect(screen.getByTestId("google-credit").textContent).toContain("Tempo Fremont");
  });

  it("waits until the card is visible, and caches for the session", async () => {
    const { rerender } = render(<Harness card={building()} visible={false} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    rerender(<Harness card={building()} visible />);
    await screen.findByText("4.0 ★ (127) on Google");
    const calls = fetchMock.mock.calls.length;
    cleanup();
    render(<Harness card={building({ id: "other" })} />);
    expect(screen.getByText("4.0 ★ (127) on Google")).toBeTruthy();
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it("signed out: no request, nothing shown", async () => {
    auth.getSession.mockResolvedValue({ data: { session: null } });
    const { container } = render(<Harness card={building()} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");
  });

  it("never writes Google data to localStorage", async () => {
    const spy = vi.spyOn(Storage.prototype, "setItem");
    render(<Harness card={building()} />);
    await screen.findByTestId("google-credit");
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("Google place in the deck and the shortlist", () => {
  const deckProps = {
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

  it("deck: a photo-less building fills the carousel with Google photos, ←/→ step through them", async () => {
    data.listUnits.mockResolvedValue({ units: [building({ id: "d1" })], total: 1, nextCursor: null });
    render(<ReviewDeck {...deckProps} />);
    await screen.findByText("4.0 ★ (127) on Google");
    const img = await screen.findByAltText(/Photo 1 of/);
    expect(img.getAttribute("src")).toBe("https://lh3.googleusercontent.com/p1");
    expect(screen.getByText("1 / 2")).toBeTruthy();
    expect(screen.getByTestId("google-credit").textContent).toContain("Ana Ruiz");
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect((await screen.findByAltText(/Photo 2 of/)).getAttribute("src")).toBe("https://lh3.googleusercontent.com/p2");
    expect(screen.getByTestId("google-credit").textContent).toContain("Tempo Fremont");
  });

  it("deck: listing photos come first; Google adds only the rating", async () => {
    data.listUnits.mockResolvedValue({
      units: [building({ id: "d2", photos: ["https://img/own1.jpg", "https://img/own2.jpg"] })],
      total: 1,
      nextCursor: null,
    });
    render(<ReviewDeck {...deckProps} />);
    await screen.findByText("4.0 ★ (127) on Google");
    expect((await screen.findByAltText(/Photo 1 of/)).getAttribute("src")).toBe("https://img/own1.jpg");
    expect(screen.getByText("1 / 2")).toBeTruthy();
    expect(screen.queryByTestId("google-credit")).toBeNull();
  });

  it("shortlist: a card in view shows its rating and Google photo", async () => {
    data.listUnits.mockResolvedValue({ units: [building({ id: "s1c", decision: "like" })], total: 1, nextCursor: null });
    render(
      <Shortlist
        searchId="s1"
        centerLabel="Fremont, CA"
        likedTotal={1}
        includeRooms={false}
        onIncludeRooms={vi.fn()}
        onToast={vi.fn()}
        onLikedDelta={vi.fn()}
        onReviewAgain={vi.fn()}
        onStartReviewing={vi.fn()}
      />,
    );
    await screen.findByText("4.0 ★ (127) on Google");
    expect((await screen.findByAltText(/Photo 1 of/)).getAttribute("src")).toBe("https://lh3.googleusercontent.com/p1");
    expect(screen.getByTestId("google-credit").textContent).toContain("Photos from Google");
  });
});
