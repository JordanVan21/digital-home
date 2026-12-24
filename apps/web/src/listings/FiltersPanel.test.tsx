// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { FilterOptions } from "./data";
import {
  FiltersButton,
  FiltersPanel,
  NO_RULE_FILTERS,
  filtersKey,
  ruleFilterCount,
  ruleUnitFilters,
  useRuleFilters,
  type RuleFilters,
} from "./FiltersPanel";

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

const OPTIONS: FilterOptions = { sources: ["craigslist", "zillow"], cities: ["Fremont", "San Jose"] };

/** The hook and the panel together, as ListingsView wires them. */
function Harness({ viewer = "me", options = OPTIONS }: { viewer?: string; options?: FilterOptions | null }) {
  const [filters, setFilters] = useRuleFilters(viewer);
  return (
    <>
      <FiltersButton filters={filters} open onToggle={() => undefined} controls="fp" />
      <FiltersPanel id="fp" filters={filters} onChange={setFilters} options={options} />
    </>
  );
}

const pressed = (name: string) => screen.getByRole("button", { name }).getAttribute("aria-pressed");

beforeEach(stubStorage);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("FiltersPanel", () => {
  it("renders only the sites present in the deck, by their display names", () => {
    render(<Harness options={{ sources: ["craigslist", "apartments_com"], cities: ["Fremont"] }} />);
    const sites = screen.getByRole("group", { name: "Sites" });
    expect(sites.textContent).toContain("Craigslist");
    expect(sites.textContent).toContain("Apartments.com");
    expect(sites.textContent).not.toContain("Zillow");
    expect(screen.getByRole("group", { name: "Cities" }).textContent).toContain("Fremont");
  });

  it("shows a loading line until the sites and cities arrive", () => {
    render(<Harness options={null} />);
    expect(screen.getAllByText("Loading…").length).toBe(2);
  });

  it("shows an error with Try again when the sites and cities can't load", () => {
    const retry = vi.fn();
    render(
      <FiltersPanel id="fp" filters={NO_RULE_FILTERS} onChange={vi.fn()} options={null} optionsError onRetryOptions={retry} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalled();
  });

  it("toggles sites, cities, minimums and has photos, and remembers them per viewer", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Zillow" }));
    fireEvent.click(screen.getByRole("button", { name: "San Jose" }));
    fireEvent.change(screen.getByLabelText("Beds"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Baths"), { target: { value: "1.5" } });
    fireEvent.change(screen.getByLabelText("Size"), { target: { value: "750" } });
    fireEvent.click(screen.getByRole("switch", { name: "Has photos" }));
    expect(pressed("Zillow")).toBe("true");
    expect(pressed("Craigslist")).toBe("false");
    expect(screen.getByRole("button", { name: /^Filters/ }).textContent).toContain("6");
    const saved = JSON.parse(window.localStorage.getItem(filtersKey("me"))!);
    expect(saved).toEqual({
      sources: ["zillow"],
      cities: ["San Jose"],
      minBeds: 2,
      minBaths: 1.5,
      minSqft: 750,
      hasPhotos: true,
    });
    cleanup();
    // A new visit by the same viewer gets them back; another viewer does not.
    render(<Harness />);
    expect(pressed("Zillow")).toBe("true");
    expect((screen.getByLabelText("Beds") as HTMLSelectElement).value).toBe("2");
    expect(screen.getByRole("switch", { name: "Has photos" }).getAttribute("aria-checked")).toBe("true");
    cleanup();
    render(<Harness viewer="someone-else" />);
    expect(pressed("Zillow")).toBe("false");
  });

  it("Clear filters resets everything and is off when nothing is set", () => {
    render(<Harness />);
    const clear = () => screen.getByRole("button", { name: "Clear filters" }) as HTMLButtonElement;
    expect(clear().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Craigslist" }));
    fireEvent.change(screen.getByLabelText("Size"), { target: { value: "1000" } });
    expect(clear().disabled).toBe(false);
    fireEvent.click(clear());
    expect(pressed("Craigslist")).toBe("false");
    expect((screen.getByLabelText("Size") as HTMLSelectElement).value).toBe("");
    expect(JSON.parse(window.localStorage.getItem(filtersKey("me"))!)).toEqual(NO_RULE_FILTERS);
    expect(clear().disabled).toBe(true);
  });

  it("keeps a remembered city that left the deck visible, so it can be turned off", () => {
    window.localStorage.setItem(filtersKey("me"), JSON.stringify({ ...NO_RULE_FILTERS, cities: ["Oakland"] }));
    render(<Harness />);
    expect(pressed("Oakland")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Oakland" }));
    expect(screen.queryByRole("button", { name: "Oakland" })).toBeNull();
  });

  it("ignores damaged or unknown remembered values", () => {
    window.localStorage.setItem(
      filtersKey("me"),
      JSON.stringify({ sources: ["zillow", "myspace"], cities: [3, "Fremont"], minBeds: "lots", hasPhotos: "yes" }),
    );
    render(<Harness />);
    expect(pressed("Zillow")).toBe("true");
    expect(pressed("Fremont")).toBe("true");
    expect((screen.getByLabelText("Beds") as HTMLSelectElement).value).toBe("");
    expect(screen.getByRole("switch", { name: "Has photos" }).getAttribute("aria-checked")).toBe("false");
    cleanup();
    window.localStorage.setItem(filtersKey("me"), "{not json");
    render(<Harness />);
    expect(pressed("Zillow")).toBe("false");
  });

  it("still works when browser storage is blocked", () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: { getItem: blocked, setItem: blocked, removeItem: blocked },
    });
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Zillow" }));
    expect(pressed("Zillow")).toBe("true");
  });

  it("the button shows the number of filters set and says whether the panel is open", () => {
    const f: RuleFilters = { ...NO_RULE_FILTERS, sources: ["zillow", "craigslist"], minSqft: 500 };
    const toggle = vi.fn();
    render(<FiltersButton filters={f} open={false} onToggle={toggle} controls="fp" />);
    const b = screen.getByRole("button", { name: "Filters, 2 set" });
    expect(b.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(b);
    expect(toggle).toHaveBeenCalled();
  });
});

describe("rule filter helpers", () => {
  it("count one per kind of filter set", () => {
    expect(ruleFilterCount(NO_RULE_FILTERS)).toBe(0);
    expect(ruleFilterCount({ ...NO_RULE_FILTERS, sources: ["zillow", "craigslist"], cities: ["A"], hasPhotos: true })).toBe(3);
  });
  it("turn into listUnits filters, leaving out what is unset", () => {
    expect(ruleUnitFilters(NO_RULE_FILTERS)).toEqual({});
    expect(ruleUnitFilters({ ...NO_RULE_FILTERS, sources: ["zillow"], minBaths: 2, hasPhotos: true })).toEqual({
      sources: ["zillow"],
      minBaths: 2,
      hasPhotos: true,
    });
  });
});
