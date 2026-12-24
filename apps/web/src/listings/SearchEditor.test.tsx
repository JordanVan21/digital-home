// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const geocodePlace = vi.fn();
const saveSearch = vi.fn();
vi.mock("./data", () => ({
  geocodePlace: (...a: unknown[]) => geocodePlace(...a),
  saveSearch: (...a: unknown[]) => saveSearch(...a),
}));
import { GEOCODE_DEBOUNCE_MS, SearchForm } from "./SearchEditor";

const FREMONT = {
  id: "s1",
  label: "Fremont · 25 mi · under $3,000",
  center: { label: "Fremont, CA", lat: 37.5485, lon: -121.9886 },
  radiusMiles: 25,
  maxRentCents: 300000,
};
const SAN_JOSE = { label: "San Jose, Santa Clara County, CA", lat: 37.3382, lon: -121.8863, kind: "city" as const };
const SAN_JOSE_CR = { label: "San Jose, Costa Rica", lat: 9.93, lon: -84.08, kind: "city" as const };

const save = () => screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
const center = () => screen.getByLabelText("Center") as HTMLInputElement;
const type = (text: string) => fireEvent.change(center(), { target: { value: text } });
const settle = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(GEOCODE_DEBOUNCE_MS + 10);
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  geocodePlace.mockReset();
  saveSearch.mockReset().mockResolvedValue("s1");
  render(<SearchForm search={FREMONT} onSaved={() => {}} onCancel={() => {}} />);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("SearchForm place lookup", () => {
  it("starts saveable with the saved coordinates and makes no lookup", async () => {
    await settle();
    expect(geocodePlace).not.toHaveBeenCalled();
    expect(save().disabled).toBe(false);
  });

  it("typing a place looks it up after a pause, shows what was found and enables Save with its coordinates", async () => {
    geocodePlace.mockResolvedValue([SAN_JOSE, SAN_JOSE_CR]);
    type("san jose");
    expect(save().disabled).toBe(true);
    expect(screen.getByText("Pick the place you mean")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(GEOCODE_DEBOUNCE_MS - 100);
    });
    expect(geocodePlace).not.toHaveBeenCalled();
    await settle();
    expect(geocodePlace).toHaveBeenCalledTimes(1);
    expect(geocodePlace.mock.calls[0]![0]).toBe("san jose");
    expect(screen.getByText("Found: San Jose, Santa Clara County, CA · 37.34, −121.89")).toBeTruthy();
    expect(screen.getByRole("button", { name: "San Jose, Costa Rica" })).toBeTruthy();
    expect(save().disabled).toBe(false);

    fireEvent.click(save());
    await act(async () => {});
    const arg = saveSearch.mock.calls[0]![0];
    expect(arg.center).toEqual({ label: SAN_JOSE.label, lat: 37.3382, lon: -121.8863 });
  });

  it("picking an alternative sets its coordinates and label", async () => {
    geocodePlace.mockResolvedValue([SAN_JOSE, SAN_JOSE_CR]);
    type("san jose");
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "San Jose, Costa Rica" }));
    expect(screen.getByText(/^Found: San Jose, Costa Rica/)).toBeTruthy();
    fireEvent.click(screen.getByText("Exact location"));
    expect((screen.getByLabelText("Latitude") as HTMLInputElement).value).toBe("9.93");
    fireEvent.click(save());
    await act(async () => {});
    expect(saveSearch.mock.calls[0]![0].center).toEqual({ label: "San Jose, Costa Rica", lat: 9.93, lon: -84.08 });
  });

  it("a place that isn't found says so and keeps Save disabled", async () => {
    geocodePlace.mockResolvedValue([]);
    type("sna josee");
    await settle();
    expect(screen.getByText(/Couldn't find that place/)).toBeTruthy();
    expect(save().disabled).toBe(true);
  });

  it("a lookup failure offers a retry that can succeed", async () => {
    geocodePlace.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce([SAN_JOSE]);
    type("san jose");
    await settle();
    expect(screen.getByText(/Couldn't look that place up right now/)).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.getByText(/^Found: San Jose/)).toBeTruthy();
    expect(save().disabled).toBe(false);
  });

  it("changing the text after a place was found disables Save again until the new text resolves", async () => {
    geocodePlace.mockResolvedValue([SAN_JOSE]);
    type("san jose");
    await settle();
    expect(save().disabled).toBe(false);
    type("san jose ca");
    expect(save().disabled).toBe(true);
    expect(screen.queryByText(/^Found:/)).toBeNull();
    expect(screen.getByText("Pick the place you mean")).toBeTruthy();
    await settle();
    expect(save().disabled).toBe(false);
  });

  it("typing coordinates by hand counts as resolved and ignores a late lookup", async () => {
    geocodePlace.mockResolvedValue([SAN_JOSE]);
    type("my office");
    fireEvent.click(screen.getByText("Exact location"));
    expect(save().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Latitude"), { target: { value: "37.4" } });
    fireEvent.change(screen.getByLabelText("Longitude"), { target: { value: "-122.1" } });
    expect(save().disabled).toBe(false);
    await settle();
    expect(geocodePlace).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Latitude") as HTMLInputElement).value).toBe("37.4");
    fireEvent.click(save());
    await act(async () => {});
    expect(saveSearch.mock.calls[0]![0].center).toEqual({ label: "my office", lat: 37.4, lon: -122.1 });
  });
});
