import { useCallback, useEffect, useRef, useState } from "react";
import { ListFilter } from "lucide-react";
import { LISTING_SOURCES, type ListingSource } from "@house/contracts";
import { listFilterOptions, type FilterOptions, type UnitFilters } from "./data";
import { sourceLabel } from "./format";

/**
 * Rule filters (AGE-52): sites, cities, minimum beds/baths/size and "has photos". They apply on
 * the server before anything else (my_listing_units / listing_unit_passes_filters). The panel is
 * controlled and knows nothing about Review or Shortlist, so other views can reuse it.
 */
export type RuleFilters = {
  sources: ListingSource[];
  cities: string[];
  minBeds?: number;
  minBaths?: number;
  minSqft?: number;
  hasPhotos: boolean;
};
export const NO_RULE_FILTERS: RuleFilters = { sources: [], cities: [], hasPhotos: false };

const BEDS = [1, 2, 3, 4];
const BATHS = [1, 1.5, 2, 3];
const SQFT = [500, 750, 1000, 1250, 1500];

/** How many kinds of filter are set (two sites count once). */
export function ruleFilterCount(f: RuleFilters): number {
  return (
    Number(f.sources.length > 0) +
    Number(f.cities.length > 0) +
    Number(f.minBeds != null) +
    Number(f.minBaths != null) +
    Number(f.minSqft != null) +
    Number(f.hasPhotos)
  );
}

/** The listUnits filters for these rule filters; anything unset is left out. */
export function ruleUnitFilters(f: RuleFilters): Partial<UnitFilters> {
  return {
    ...(f.sources.length ? { sources: f.sources } : {}),
    ...(f.cities.length ? { cities: f.cities } : {}),
    ...(f.minBeds != null ? { minBeds: f.minBeds } : {}),
    ...(f.minBaths != null ? { minBaths: f.minBaths } : {}),
    ...(f.minSqft != null ? { minSqft: f.minSqft } : {}),
    ...(f.hasPhotos ? { hasPhotos: true } : {}),
  };
}

export const filtersKey = (viewer: string) => `listings.filters.${viewer}`;

const positive = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;

/** A remembered value, checked field by field: anything damaged or unknown is dropped. */
function parse(raw: string | null): RuleFilters {
  if (!raw) return NO_RULE_FILTERS;
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    if (!v || typeof v !== "object") return NO_RULE_FILTERS;
    const list = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []);
    const known = new Set<string>(LISTING_SOURCES);
    const out: RuleFilters = {
      sources: list(v.sources).filter((s): s is ListingSource => known.has(s)),
      cities: list(v.cities).filter((c) => c.trim() !== ""),
      hasPhotos: v.hasPhotos === true,
    };
    const beds = positive(v.minBeds), baths = positive(v.minBaths), sqft = positive(v.minSqft);
    if (beds != null) out.minBeds = beds;
    if (baths != null) out.minBaths = baths;
    if (sqft != null) out.minSqft = sqft;
    return out;
  } catch {
    return NO_RULE_FILTERS;
  }
}

/** The viewer's rule filters, remembered in this browser per account (like "Include rooms"). */
export function useRuleFilters(viewer: string): [RuleFilters, (f: RuleFilters) => void] {
  const [filters, setState] = useState<RuleFilters>(() => {
    try {
      return parse(window.localStorage.getItem(filtersKey(viewer)));
    } catch {
      return NO_RULE_FILTERS;
    }
  });
  const set = useCallback(
    (next: RuleFilters) => {
      setState(next);
      try {
        window.localStorage.setItem(filtersKey(viewer), JSON.stringify(next));
      } catch {
        // Private mode or blocked storage: the filters just aren't remembered.
      }
    },
    [viewer],
  );
  return [filters, set];
}

/**
 * Sites and cities present in the deck, fetched once `wanted` turns true (the panel opened) and
 * again when the search, the rooms switch or `reloadKey` changes. A small RPC, never every unit.
 */
export function useFilterOptions(
  searchId: string,
  includeRooms: boolean,
  wanted: boolean,
  reloadKey = 0,
): { options: FilterOptions | null; failed: boolean; retry: () => void } {
  const key = `${searchId}|${includeRooms}|${reloadKey}`;
  const [state, setState] = useState<{ key: string; options: FilterOptions | null; failed: boolean }>({
    key: "",
    options: null,
    failed: false,
  });
  const [attempt, setAttempt] = useState(0);
  const loaded = useRef<string | null>(null);
  useEffect(() => {
    if (!wanted || loaded.current === key) return;
    let live = true;
    setState({ key, options: null, failed: false });
    listFilterOptions(searchId, includeRooms)
      .then((options) => {
        if (!live) return;
        loaded.current = key;
        setState({ key, options, failed: false });
      })
      .catch(() => live && setState({ key, options: null, failed: true }));
    return () => {
      live = false;
    };
  }, [wanted, key, attempt, searchId, includeRooms]);
  const fresh = state.key === key ? state : null;
  return {
    options: fresh?.options ?? null,
    failed: fresh?.failed ?? false,
    retry: useCallback(() => setAttempt((n) => n + 1), []),
  };
}

/** "Filters" pill that opens and closes the panel; shows how many filters are set. */
export function FiltersButton({
  filters,
  open,
  onToggle,
  controls,
}: {
  filters: RuleFilters;
  open: boolean;
  onToggle: () => void;
  controls: string;
}) {
  const n = ruleFilterCount(filters);
  return (
    <button
      type="button"
      className={`filters-button glass-inset${n ? " active" : ""}`}
      aria-expanded={open}
      aria-controls={controls}
      aria-label={n ? `Filters, ${n} set` : "Filters"}
      title="Filter by site, city, size and photos"
      onClick={onToggle}
    >
      <ListFilter size={15} aria-hidden="true" />
      <span>Filters</span>
      {n > 0 && (
        <span className="filters-count" aria-hidden="true">
          {n}
        </span>
      )}
    </button>
  );
}

function Chips<T extends string>({
  label,
  all,
  chosen,
  name,
  onToggle,
}: {
  label: string;
  all: T[];
  chosen: T[];
  name: (v: T) => string;
  onToggle: (v: T) => void;
}) {
  return (
    <div className="filters-chips">
      {all.map((v) => (
        <button
          key={v}
          type="button"
          className="filters-chip glass-inset"
          aria-pressed={chosen.includes(v)}
          onClick={() => onToggle(v)}
        >
          {name(v)}
        </button>
      ))}
      {all.length === 0 && <p className="muted">No {label.toLowerCase()} yet.</p>}
    </div>
  );
}

const toggle = <T,>(list: T[], v: T): T[] => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
const sameCity = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

function MinSelect({
  label,
  value,
  values,
  text,
  onChange,
}: {
  label: string;
  value: number | undefined;
  values: number[];
  text: (v: number) => string;
  onChange: (v: number | undefined) => void;
}) {
  return (
    <label className="filters-min">
      <span>{label}</span>
      <span className="filter-pill glass-inset">
        <select
          aria-label={label}
          value={value ?? ""}
          onChange={(e) => onChange(e.target.value ? Number(e.target.value) : undefined)}
        >
          <option value="">Any</option>
          {values.map((v) => (
            <option key={v} value={v}>
              {text(v)}
            </option>
          ))}
        </select>
      </span>
    </label>
  );
}

/** The filter panel: sites and cities present in the deck, minimums, has photos, Clear. */
export function FiltersPanel({
  id,
  filters,
  onChange,
  options,
  optionsError = false,
  onRetryOptions,
}: {
  id: string;
  filters: RuleFilters;
  onChange: (f: RuleFilters) => void;
  /** null while loading. */
  options: FilterOptions | null;
  optionsError?: boolean;
  onRetryOptions?: () => void;
}) {
  const set = (patch: Partial<RuleFilters>) => {
    const next = { ...filters, ...patch };
    // An unset minimum is absent, not undefined, so the remembered value stays tidy.
    for (const k of ["minBeds", "minBaths", "minSqft"] as const) if (next[k] == null) delete next[k];
    onChange(next);
  };
  // A chosen site or city that is no longer in the deck stays visible, so it can be turned off.
  const sources = options
    ? LISTING_SOURCES.filter((s) => options.sources.includes(s) || filters.sources.includes(s))
    : [];
  const cities = options
    ? [...options.cities, ...filters.cities.filter((c) => !options.cities.some((o) => sameCity(o, c)))]
    : [];
  const chosenCities = cities.filter((c) => filters.cities.some((f) => sameCity(f, c)));
  return (
    <section id={id} className="filters-panel glass" aria-label="Filters">
      {optionsError && !options ? (
        <div className="filters-error" role="alert">
          <p className="muted">Couldn't load the sites and cities.</p>
          <button type="button" className="text-button" onClick={onRetryOptions}>
            Try again
          </button>
        </div>
      ) : (
        <>
          <div role="group" aria-label="Sites" className="filters-group">
            <h3>Sites</h3>
            {options ? (
              <Chips
                label="Sites"
                all={sources}
                chosen={filters.sources}
                name={sourceLabel}
                onToggle={(s) => set({ sources: toggle(filters.sources, s) })}
              />
            ) : (
              <p className="muted">Loading…</p>
            )}
          </div>
          <div role="group" aria-label="Cities" className="filters-group">
            <h3>Cities</h3>
            {options ? (
              <Chips
                label="Cities"
                all={cities}
                chosen={chosenCities}
                name={(c) => c}
                onToggle={(c) =>
                  set({
                    cities: filters.cities.some((f) => sameCity(f, c))
                      ? filters.cities.filter((f) => !sameCity(f, c))
                      : [...filters.cities, c],
                  })
                }
              />
            ) : (
              <p className="muted">Loading…</p>
            )}
          </div>
        </>
      )}
      <div role="group" aria-label="At least" className="filters-group">
        <h3>At least</h3>
        <div className="filters-mins">
          <MinSelect label="Beds" value={filters.minBeds} values={BEDS} text={(v) => `${v}+ bd`} onChange={(v) => set({ minBeds: v })} />
          <MinSelect label="Baths" value={filters.minBaths} values={BATHS} text={(v) => `${v}+ ba`} onChange={(v) => set({ minBaths: v })} />
          <MinSelect
            label="Size"
            value={filters.minSqft}
            values={SQFT}
            text={(v) => `${v.toLocaleString("en-US")}+ sq ft`}
            onChange={(v) => set({ minSqft: v })}
          />
        </div>
        <p className="filters-note muted">Apartments whose ad doesn't say are kept.</p>
      </div>
      <div className="filters-foot">
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={filters.hasPhotos}
          onClick={() => set({ hasPhotos: !filters.hasPhotos })}
        >
          <span className="switch-track" aria-hidden="true">
            <span className="switch-thumb" />
          </span>
          Has photos
        </button>
        <button
          type="button"
          className="glass-button pill-button"
          disabled={ruleFilterCount(filters) === 0}
          onClick={() => onChange(NO_RULE_FILTERS)}
        >
          Clear filters
        </button>
      </div>
    </section>
  );
}
