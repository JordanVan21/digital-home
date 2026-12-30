// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ load: vi.fn(), sign: vi.fn() }));
vi.mock("../state/editor", () => ({ editor: { room: {} } }));
vi.mock("zustand", () => ({ useStore: () => "room-1" }));
vi.mock("../listings/roomListing", () => ({
  loadRoomListing: h.load,
  signPlanImage: h.sign,
}));
import { ListingPanel } from "./ListingPanel";

const listing = {
  unitId: "u1",
  building: "The Maple",
  address: "1 Main St",
  sourceUrl: "https://www.apartmentlist.com/x",
  website: "https://maple.example",
  photos: ["https://res.cloudinary.com/apartmentlist/1.jpg", "https://res.cloudinary.com/apartmentlist/2.jpg", "https://res.cloudinary.com/apartmentlist/3.jpg"],
  unitLabel: "A2",
  beds: 2,
  baths: 1.5,
  sqftMin: 900,
  sqftMax: 950,
  rentMinCents: 350000,
  planImages: ["p.png"],
};
beforeEach(() => {
  h.load.mockReset().mockResolvedValue(listing);
  h.sign.mockReset().mockResolvedValue("https://x/signed.png");
});
afterEach(cleanup);

describe("ListingPanel", () => {
  it("shows facts, plan, photos and links for a linked room", async () => {
    render(<ListingPanel roomId="room-1" />);
    expect(await screen.findByText("The Maple")).toBeTruthy();
    expect(screen.getByText(/A2 · 2 bed · 1\.5 bath · 900 sq ft · from \$3,500\/mo/)).toBeTruthy();
    expect(screen.getByAltText("Floor plan, A2").getAttribute("src")).toBe("https://x/signed.png");
    const photo = screen.getByAltText("The Maple, photo 1");
    expect(photo.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(photo.getAttribute("loading")).toBe("lazy");
    const src = screen.getByRole("link", { name: /View on Apartment List/ });
    expect(src.getAttribute("href")).toBe(listing.sourceUrl);
    expect(src.getAttribute("target")).toBe("_blank");
    expect(screen.getByRole("link", { name: /Building website/ }).getAttribute("target")).toBe("_blank");
  });

  it("renders nothing for a room with no linked listing", async () => {
    h.load.mockResolvedValue(null);
    const { container } = render(<ListingPanel roomId="room-1" />);
    await waitFor(() => expect(h.load).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));
    expect(container.innerHTML).toBe("");
  });

  it("says so when the plan image is missing", async () => {
    h.sign.mockResolvedValue(null);
    render(<ListingPanel roomId="room-1" />);
    expect(await screen.findByText("No floor plan image for this home.")).toBeTruthy();
    expect(screen.queryByLabelText("Enlarge floor plan")).toBeNull();
    expect(screen.getByAltText("The Maple, photo 2")).toBeTruthy();
  });

  it("offers a retry when loading fails", async () => {
    h.load.mockRejectedValueOnce(new Error("x"));
    render(<ListingPanel roomId="room-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("The Maple")).toBeTruthy();
  });

  it("collapses and expands", async () => {
    render(<ListingPanel roomId="room-1" />);
    await screen.findByText("The Maple");
    fireEvent.click(screen.getByRole("button", { name: /Listing/ }));
    expect(screen.queryByText("The Maple")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Listing/ }));
    expect(screen.getByText("The Maple")).toBeTruthy();
  });

  it("enlarges the plan in a lightbox and closes it with Escape", async () => {
    render(<ListingPanel roomId="room-1" />);
    fireEvent.click(await screen.findByLabelText("Enlarge floor plan"));
    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector("img")?.getAttribute("src")).toBe("https://x/signed.png");
    expect(screen.queryByRole("button", { name: "Next photo" })).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("steps through photos with buttons and arrow keys", async () => {
    render(<ListingPanel roomId="room-1" />);
    fireEvent.click(await screen.findByLabelText("Enlarge photo 2 of 3"));
    const shown = () => screen.getByRole("dialog").querySelector("img")?.getAttribute("src");
    expect(shown()).toBe(listing.photos[1]);
    fireEvent.click(screen.getByRole("button", { name: "Next photo" }));
    expect(shown()).toBe(listing.photos[2]);
    fireEvent.click(screen.getByRole("button", { name: "Next photo" }));
    expect(shown()).toBe(listing.photos[0]);
    fireEvent.click(screen.getByRole("button", { name: "Previous photo" }));
    expect(shown()).toBe(listing.photos[2]);
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(shown()).toBe(listing.photos[1]);
    expect(screen.getByText("2 of 3")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
