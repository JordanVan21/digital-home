// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MiniMap } from "./MiniMap";

afterEach(cleanup);

describe("MiniMap", () => {
  it("with coordinates draws a map, a key, the OpenStreetMap attribution and a link out", async () => {
    const { container } = render(
      <MiniMap
        point={{ lat: 37.3382, lon: -121.8863 }}
        center={{ lat: 37.5485, lon: -121.9886 }}
        centerLabel="Fremont, CA"
        city="San Jose"
      />,
    );
    expect(screen.getByTestId("minimap")).toBeTruthy();
    expect(screen.queryByText(/Location not listed/)).toBeNull();
    await waitFor(() => expect(container.querySelector(".leaflet-container")).not.toBeNull());
    await waitFor(() => expect(container.querySelectorAll(".map-pin").length).toBeGreaterThanOrEqual(2));
    expect(container.querySelector(".leaflet-control-attribution a")?.textContent).toBe("OpenStreetMap");
    expect(screen.getByText("Apartment")).toBeTruthy();
    expect(screen.getByText("Fremont")).toBeTruthy();
    const link = screen.getByRole("link", { name: /Open this location in OpenStreetMap/ });
    expect(link.getAttribute("href")).toContain("mlat=37.3382&mlon=-121.8863");
    expect(link.getAttribute("target")).toBe("_blank");
    // Not interactive by default.
    expect(container.querySelector(".leaflet-control-zoom")).toBeNull();
  });

  it("without coordinates says the location is not listed, with the city, and loads no map", () => {
    const { container } = render(
      <MiniMap point={null} center={{ lat: 37.5, lon: -122 }} centerLabel="Fremont, CA" city="Milpitas" />,
    );
    expect(screen.getByText("Location not listed · Milpitas")).toBeTruthy();
    expect(container.querySelector(".leaflet-container")).toBeNull();
    expect(screen.queryByTestId("minimap")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("without coordinates or a city still says so", () => {
    render(<MiniMap point={null} centerLabel="Fremont, CA" city={null} />);
    expect(screen.getByText("Location not listed")).toBeTruthy();
  });
});
