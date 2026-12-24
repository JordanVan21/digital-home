import { useEffect, useId, useRef, useState } from "react";
import { ChevronRight, SlidersHorizontal } from "lucide-react";
import { DEFAULT_SEARCH, type SearchCriteria } from "@house/contracts";
import { geocodePlace, saveSearch, type GeoMatch, type SavedSearch } from "./data";
import { searchLabel, searchPillLabel } from "./format";
import { Popover } from "./Popover";

type Values = {
  label: string;
  lat: string;
  lon: string;
  radius: string;
  rent: string;
  beds: string;
  baths: string;
};

const BEDS = [
  ["", "Any"],
  ["0", "Studio or more"],
  ["1", "1+"],
  ["2", "2+"],
  ["3", "3+"],
] as const;
const BATHS = [
  ["", "Any"],
  ["1", "1+"],
  ["1.5", "1.5+"],
  ["2", "2+"],
] as const;

const toValues = (s: SearchCriteria): Values => ({
  label: s.center.label,
  lat: String(s.center.lat),
  lon: String(s.center.lon),
  radius: String(s.radiusMiles),
  rent: new Intl.NumberFormat("en-US").format(s.maxRentCents / 100),
  beds: s.minBeds === undefined ? "" : String(s.minBeds),
  baths: s.minBaths === undefined ? "" : String(s.minBaths),
});
const MINUS = "\u2212";
const coord = (n: number) => n.toFixed(2).replace("-", MINUS);
export const GEOCODE_DEBOUNCE_MS = 500;

type Lookup =
  | { state: "idle" }
  | { state: "searching" }
  | { state: "none" }
  | { state: "error" }
  | { state: "found"; matches: GeoMatch[]; picked: number };

const number = (t: string) => {
  const clean = t.replace(/[$,\s]/g, "");
  return clean === "" ? NaN : Number(clean);
};

/** Field errors in plain words; an empty object means the form can be saved. */
export function validate(v: Values): Partial<Record<keyof Values, string>> {
  const e: Partial<Record<keyof Values, string>> = {};
  if (!v.label.trim()) e.label = "Enter a place name.";
  const lat = number(v.lat);
  if (!(lat >= -90 && lat <= 90)) e.lat = "Latitude must be between -90 and 90.";
  const lon = number(v.lon);
  if (!(lon >= -180 && lon <= 180))
    e.lon = "Longitude must be between -180 and 180.";
  if (!(number(v.radius) > 0)) e.radius = "Distance must be more than 0.";
  if (!(Math.round(number(v.rent) * 100) > 0)) e.rent = "Enter a rent above $0.";
  return e;
}

/** The search form; used in the header popover and inline when there's no search. */
export function SearchForm({
  search,
  onSaved,
  onCancel,
  submitLabel = "Save",
  focusOnMount = false,
}: {
  search: SavedSearch | null;
  onSaved: (id: string) => void;
  onCancel?: () => void;
  submitLabel?: string;
  focusOnMount?: boolean;
}) {
  const [v, setV] = useState<Values>(() => toValues(search ?? DEFAULT_SEARCH));
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [exact, setExact] = useState(false);
  const [lookup, setLookup] = useState<Lookup>({ state: "idle" });
  // The text the current coordinates belong to. Typing anything else makes the form
  // unsaveable until a place is found (or the coordinates are typed by hand).
  const [resolvedFor, setResolvedFor] = useState(() => v.label.trim());
  const [pickedLabel, setPickedLabel] = useState<string | null>(null);
  const resolvedRef = useRef(resolvedFor);
  const token = useRef(0);
  const [retry, setRetry] = useState(0);
  const center = useRef<HTMLInputElement>(null);
  const id = useId();
  useEffect(() => {
    if (focusOnMount) center.current?.focus();
    // Only when the form first opens.
  }, []);
  const text0 = v.label.trim();
  const bias = (search ?? DEFAULT_SEARCH).center;
  const biasLat = bias.lat;
  const biasLon = bias.lon;
  useEffect(() => {
    const mine = ++token.current;
    if (text0 === resolvedRef.current || text0.length < 2) {
      setLookup({ state: "idle" });
      return;
    }
    setLookup({ state: "idle" });
    const timer = setTimeout(() => {
      if (token.current !== mine) return;
      setLookup({ state: "searching" });
      geocodePlace(text0, { lat: biasLat, lon: biasLon }).then(
        (matches) => {
          if (token.current !== mine) return;
          const top = matches[0];
          if (!top) return setLookup({ state: "none" });
          resolvedRef.current = text0;
          setResolvedFor(text0);
          setPickedLabel(top.label);
          setV((cur) => ({ ...cur, lat: String(top.lat), lon: String(top.lon) }));
          setLookup({ state: "found", matches: matches.slice(0, 5), picked: 0 });
        },
        () => token.current === mine && setLookup({ state: "error" }),
      );
    }, GEOCODE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text0, retry, biasLat, biasLon]);

  const pick = (i: number) => {
    if (lookup.state !== "found") return;
    const m = lookup.matches[i];
    if (!m) return;
    setPickedLabel(m.label);
    setV({ ...v, lat: String(m.lat), lon: String(m.lon) });
    setLookup({ ...lookup, picked: i });
  };
  // Typing coordinates by hand counts as choosing the place.
  const setCoord = (k: "lat" | "lon") => (e: React.ChangeEvent<HTMLInputElement>) => {
    token.current++;
    resolvedRef.current = text0;
    setResolvedFor(text0);
    setPickedLabel(null);
    setLookup({ state: "idle" });
    setV({ ...v, [k]: e.target.value });
  };
  const resolved = text0 === resolvedFor;
  const errors = validate(v);
  const invalid = Object.keys(errors).length > 0;
  // Location errors are shown even while "Exact location" is closed.
  const showExact = exact || Boolean(errors.lat || errors.lon);
  const set = (k: keyof Values) => (
    e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>,
  ) => setV({ ...v, [k]: e.target.value });

  const submit = async () => {
    if (invalid || !resolved || lookup.state === "searching") return;
    const criteria: SearchCriteria = {
      center: { label: (pickedLabel ?? v.label).trim(), lat: number(v.lat), lon: number(v.lon) },
      radiusMiles: number(v.radius),
      maxRentCents: Math.round(number(v.rent) * 100),
      ...(v.beds === "" ? {} : { minBeds: Number(v.beds) }),
      ...(v.baths === "" ? {} : { minBaths: Number(v.baths) }),
    };
    setBusy(true);
    setSaveError(null);
    try {
      const saved = await saveSearch({
        ...criteria,
        ...(search ? { id: search.id } : {}),
        label: searchLabel(criteria),
      });
      onSaved(saved);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const field = (
    k: keyof Values,
    label: string,
    input: React.ReactNode,
  ) => (
    <div className="form-field">
      <label htmlFor={`${id}-${k}`}>{label}</label>
      {input}
      {errors[k] && (
        <p className="field-error" id={`${id}-${k}-error`}>
          {errors[k]}
        </p>
      )}
    </div>
  );
  const text = (k: keyof Values, extra: React.ComponentProps<"input"> = {}) => (
    <input
      id={`${id}-${k}`}
      className="glass-inset"
      value={v[k]}
      onChange={set(k)}
      aria-invalid={Boolean(errors[k])}
      aria-describedby={errors[k] ? `${id}-${k}-error` : undefined}
      {...extra}
    />
  );

  return (
    <form
      className="search-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {field("label", "Center", text("label", { ref: center, autoComplete: "off" }))}
      <div className="geo-status" role="status" aria-live="polite">
        {lookup.state === "searching" && <p className="muted">Looking up that place…</p>}
        {lookup.state === "none" && <p className="field-error">Couldn't find that place. Check the spelling or add the state.</p>}
        {lookup.state === "error" && (
          <p className="field-error">
            Couldn't look that place up right now.{" "}
            <button type="button" className="link-button" onClick={() => setRetry(retry + 1)}>
              Try again
            </button>
          </p>
        )}
        {lookup.state === "found" && resolved && (
          <>
            <p className="geo-found">
              Found: {lookup.matches[lookup.picked]!.label} ·{" "}
              {coord(lookup.matches[lookup.picked]!.lat)}, {coord(lookup.matches[lookup.picked]!.lon)}
            </p>
            {lookup.matches.length > 1 && (
              <ul className="geo-alternatives" aria-label="Other places">
                {lookup.matches.map((m, i) =>
                  i === lookup.picked ? null : (
                    <li key={`${m.label}-${i}`}>
                      <button type="button" className="glass-inset" onClick={() => pick(i)}>
                        {m.label}
                      </button>
                    </li>
                  ),
                )}
              </ul>
            )}
          </>
        )}
        {!resolved && lookup.state === "idle" && (
          <p className="muted">Pick the place you mean</p>
        )}
      </div>
      <button
        type="button"
        className="disclosure"
        aria-expanded={showExact}
        onClick={() => setExact(!exact)}
      >
        <ChevronRight size={14} className={showExact ? "open" : ""} />
        Exact location
      </button>
      {showExact && (
        <div className="exact-location">
          {field("lat", "Latitude", text("lat", { inputMode: "decimal", onChange: setCoord("lat") }))}
          {field("lon", "Longitude", text("lon", { inputMode: "decimal", onChange: setCoord("lon") }))}
        </div>
      )}
      {field(
        "radius",
        "Within",
        <span className="with-unit">
          {text("radius", { inputMode: "decimal" })}
          <span>miles</span>
        </span>,
      )}
      {field(
        "rent",
        "Max rent",
        <span className="with-unit">
          <span>$</span>
          {text("rent", { inputMode: "decimal" })}
          <span>/month</span>
        </span>,
      )}
      {field(
        "beds",
        "Bedrooms",
        <select id={`${id}-beds`} className="glass-inset" value={v.beds} onChange={set("beds")}>
          {BEDS.map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>,
      )}
      {field(
        "baths",
        "Bathrooms",
        <select id={`${id}-baths`} className="glass-inset" value={v.baths} onChange={set("baths")}>
          {BATHS.map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>,
      )}
      <p className="muted search-note">
        Changes apply right away to apartments already found. A wider search finds new apartments at the next daily check.
      </p>
      <div className="search-actions">
        {onCancel && (
          <button type="button" className="glass-button pill-button" onClick={onCancel}>
            Cancel
          </button>
        )}
        <button
          type="submit"
          className="like-button pill-button"
          disabled={invalid || busy || !resolved || lookup.state === "searching"}
        >
          {busy ? "Saving…" : submitLabel}
        </button>
      </div>
      {saveError && (
        <p className="field-error" role="alert">
          Couldn't save your search. {saveError}
        </p>
      )}
    </form>
  );
}

/** The header search pill with its editor popover. */
export function SearchEditor({
  search,
  onSaved,
  onOpenChange,
}: {
  search: SavedSearch;
  onSaved: (id: string) => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const label = searchPillLabel(search);
  return (
    <Popover
      label="Search"
      className="search-popover"
      onOpenChange={onOpenChange}
      trigger={(props) => (
        <button
          {...props}
          className="search-summary glass-inset"
          aria-label={`Edit search: ${label}`}
          title="Edit search"
        >
          <SlidersHorizontal size={15} />
          <span>{label}</span>
        </button>
      )}
    >
      {(close) => (
        <>
          <h2>Your search</h2>
          <SearchForm
            search={search}
            focusOnMount
            onCancel={close}
            onSaved={(id) => {
              close();
              onSaved(id);
            }}
          />
        </>
      )}
    </Popover>
  );
}
