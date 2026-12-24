import { MiniMap } from "./MiniMap";
import { cardPhotos, GooglePhotoCredit, GoogleRating, useGooglePlace, useSeenRef } from "./GooglePlace";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, ChevronLeft, ChevronRight, Heart, ImageOff, X } from "lucide-react";
import { listUnits, type Cursor, type UnitCard } from "./data";
import { saveDecision, seedDecision, type SaveResult } from "./saveQueue";
import { ANY_CITY, FIRST_CITY, OTHER_CITIES } from "./cities";
import {
  centerName,
  flagChips,
  formatFacts,
  formatPrice,
  heading,
  sortedAds,
  sourceLabel,
} from "./format";
import { BuildButton, Chips, EmptyPanel, IncludeRoomsSwitch, RoomBadge } from "./ui";

export type Filters = { city: string; maxPriceCents?: number; maxMiles?: number };
const NO_FILTERS: Filters = { city: "" };
const RENTS = [200000, 225000, 250000, 275000, 300000];
const MILES = [5, 10, 15, 20, 25];

type Section = {
  units: UnitCard[];
  total: number;
  cursor: Cursor | null;
  status: "loading" | "ready" | "error" | "more-error";
};

/** Pages one decision ("like" or "pass") with the current filters. */
function useSection(
  searchId: string,
  decision: "like" | "pass",
  filters: Filters,
  enabled: boolean,
  includeRooms: boolean,
) {
  const [s, setS] = useState<Section>({ units: [], total: 0, cursor: null, status: "loading" });
  const busy = useRef(false);
  const gen = useRef(0);
  const f = {
    decision,
    ...(filters.city ? { city: filters.city } : {}),
    ...(filters.maxPriceCents ? { maxPriceCents: filters.maxPriceCents } : {}),
    ...(filters.maxMiles ? { maxMiles: filters.maxMiles } : {}),
    ...(includeRooms ? { includeRooms: true } : {}),
  };
  const key = JSON.stringify(f);
  const load = useCallback(async () => {
    const g = ++gen.current;
    busy.current = true;
    setS({ units: [], total: 0, cursor: null, status: "loading" });
    try {
      const p = await listUnits(searchId, JSON.parse(key), { limit: 50 });
      for (const u of p.units) seedDecision(u.id, u.decision);
      if (g !== gen.current) return;
      setS({ units: p.units, total: p.total, cursor: p.nextCursor, status: "ready" });
    } catch {
      if (g === gen.current) setS((x) => ({ ...x, status: "error" }));
    } finally {
      if (g === gen.current) busy.current = false;
    }
  }, [searchId, key]);
  useEffect(() => {
    if (enabled) void load();
  }, [enabled, load]);
  const more = useCallback(async () => {
    if (busy.current || !s.cursor) return;
    const g = gen.current;
    busy.current = true;
    try {
      const p = await listUnits(searchId, JSON.parse(key), { limit: 50, cursor: s.cursor });
      for (const u of p.units) seedDecision(u.id, u.decision);
      if (g !== gen.current) return;
      setS((x) => {
        const have = new Set(x.units.map((u) => u.id));
        return {
          units: [...x.units, ...p.units.filter((u) => !have.has(u.id))],
          total: p.total,
          cursor: p.nextCursor,
          status: "ready",
        };
      });
    } catch {
      if (g === gen.current) setS((x) => ({ ...x, status: "more-error" }));
    } finally {
      if (g === gen.current) busy.current = false;
    }
  }, [searchId, key, s.cursor]);
  const remove = (id: string) =>
    setS((x) => ({ ...x, units: x.units.filter((u) => u.id !== id) }));
  return { ...s, load, more, remove };
}

/** Calls `onVisible` when the element comes within 600 px of the viewport. */
function Sentinel({ onVisible }: { onVisible: () => void }) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!el.current || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => entries.some((e) => e.isIntersecting) && onVisible(),
      { rootMargin: "0px 0px 600px 0px" },
    );
    io.observe(el.current);
    return () => io.disconnect();
  }, [onVisible]);
  return <div ref={el} className="sentinel" aria-hidden="true" />;
}

function Card({
  card,
  centerLabel,
  center,
  onChange,
  onRevert,
  onReviewAgain,
}: {
  card: UnitCard;
  centerLabel: string;
  center?: { lat: number; lon: number } | null;
  onChange: (card: UnitCard, next: "like" | "pass", prev: "like" | "pass") => Promise<SaveResult>;
  onRevert: (card: UnitCard, from: "like" | "pass", to: "like" | "pass") => void;
  onReviewAgain: (card: UnitCard) => void;
}) {
  const [decision, setLocal] = useState(card.decision ?? "like");
  const [note, setNote] = useState<string | null>(null);
  const [photo, setPhoto] = useState(0);
  const [failed, setFailed] = useState(false);
  const [fading, setFading] = useState(false);
  // Google data is fetched only once the card scrolls into view.
  const [cardRef, seen] = useSeenRef<HTMLElement>();
  const place = useGooglePlace(card, seen);
  const { srcs, google } = cardPhotos(card, place);
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), 1500);
    return () => clearTimeout(t);
  }, [note]);
  const choose = async (next: "like" | "pass") => {
    if (next === decision) return;
    setLocal(next);
    setNote(next === "like" ? "Moved to Liked" : "Moved to Passed");
    const r = await onChange(card, next, decision);
    // Only the last queued save decides; then the card shows what the server has.
    if (r.outcome !== "failed" || !r.final) return;
    const server = r.confirmed;
    // Unreviewed on the server (e.g. after "Review again"): nothing to show here.
    if (server === null || server === next) return;
    onRevert(card, next, server);
    setLocal(server);
    setNote(null);
  };
  const price = formatPrice(card);
  const ads = sortedAds(card);
  const n = srcs.length;
  const city = [
    card.city,
    card.distanceMiles === null
      ? null
      : `${card.distanceMiles.toFixed(1)} mi from ${centerName(centerLabel)}`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <article
      ref={cardRef}
      className={`short-card glass${decision === "pass" ? " passed" : ""}${fading ? " fading" : ""}`}
      aria-label={heading(card)}
    >
      <div className="short-photo">
        {n === 0 || failed ? (
          <div className="photo-missing">
            <ImageOff size={22} />
            <p>{n === 0 ? "No photos in this ad" : "Photo unavailable"}</p>
          </div>
        ) : (
          <img
            src={srcs[photo]}
            alt={`Photo ${photo + 1} of ${heading(card)}`}
            loading="lazy"
            onClick={() => setPhoto((photo + 1) % n)}
            onError={() => setFailed(true)}
          />
        )}
        {card.kind === "room" && <RoomBadge />}
        {card.status === "possibly_gone" && (
          <span className="gone-badge" title="None of its ads have been seen for 3 days.">
            Possibly no longer listed
          </span>
        )}
        {n >= 2 && !failed && (
          <>
            <button
              className="photo-arrow prev"
              aria-label="Previous photo"
              title="Previous photo"
              disabled={photo === 0}
              onClick={() => setPhoto(photo - 1)}
            >
              <ChevronLeft size={18} />
            </button>
            <button
              className="photo-arrow next"
              aria-label="Next photo"
              title="Next photo"
              disabled={photo === n - 1}
              onClick={() => setPhoto(photo + 1)}
            >
              <ChevronRight size={18} />
            </button>
          </>
        )}
      </div>
      {google && !failed && <GooglePhotoCredit photo={google[photo]} />}
      <div className="short-body">
        <p className={`short-price${price.known ? "" : " unknown"}`}>
          {price.text}
          {price.known && price.monthly && <small> /mo</small>}
        </p>
        <p className="short-facts">{formatFacts(card)}</p>
        <p className="short-heading" title={heading(card)}>
          {heading(card)}
        </p>
        {city && <p className="short-city muted">{city}</p>}
        <GoogleRating place={place} className="short-rating" />
        <MiniMap
          point={card.lat !== null && card.lon !== null ? { lat: card.lat, lon: card.lon } : null}
          center={center}
          centerLabel={centerLabel}
          city={card.city}
        />
        <Chips labels={flagChips(card)} />
        <div className="segmented" role="group" aria-label="Your decision">
          <button aria-pressed={decision === "like"} onClick={() => void choose("like")}>
            <Heart size={14} /> {decision === "like" ? "Liked" : "Like"}
          </button>
          <button aria-pressed={decision === "pass"} onClick={() => void choose("pass")}>
            <X size={14} /> {decision === "pass" ? "Passed" : "Pass"}
          </button>
        </div>
        <p className="short-note muted" aria-live="polite">
          {note ?? ""}
        </p>
        <div className="short-foot">
          <button
            className="text-button"
            onClick={() => {
              setFading(true);
              // Pass along the decision it has now (it may have been flipped here).
              setTimeout(() => onReviewAgain({ ...card, decision }), 180);
            }}
          >
            Review again
          </button>
          <span className="spacer" />
          {ads[0] && (
            <a
              className="short-source"
              href={ads[0].url}
              target="_blank"
              rel="noopener noreferrer"
              title={ads.map((a) => a.title || sourceLabel(a.source)).join("\n")}
            >
              {sourceLabel(ads[0].source)}
              {ads.length > 1 ? ` +${ads.length - 1}` : ""} <ArrowUpRight size={13} />
            </a>
          )}
          <BuildButton compact />
        </div>
      </div>
    </article>
  );
}

function Grid({
  section,
  centerLabel,
  center,
  onChange,
  onRevert,
  onReviewAgain,
  endText,
}: {
  section: ReturnType<typeof useSection>;
  centerLabel: string;
  center?: { lat: number; lon: number } | null;
  onChange: (card: UnitCard, next: "like" | "pass", prev: "like" | "pass") => Promise<SaveResult>;
  onRevert: (card: UnitCard, from: "like" | "pass", to: "like" | "pass") => void;
  onReviewAgain: (card: UnitCard) => void;
  endText: string;
}) {
  if (section.status === "loading")
    return (
      <div className="short-grid" aria-busy="true" aria-label="Loading apartments">
        {Array.from({ length: 8 }, (_, i) => (
          <div key={i} className="short-card glass skeleton-card">
            <div className="short-photo skeleton" />
            <div className="short-body">
              <span className="skeleton-bar wide" />
              <span className="skeleton-bar" />
            </div>
          </div>
        ))}
      </div>
    );
  if (section.status === "error")
    return (
      <div className="short-inline">
        Couldn't load your apartments.{" "}
        <button className="glass-button pill-button" onClick={() => void section.load()}>
          Try again
        </button>
      </div>
    );
  return (
    <>
      <div className="short-grid">
        {section.units.map((u) => (
          <Card
            key={u.id}
            card={u}
            centerLabel={centerLabel}
            center={center}
            onChange={onChange}
            onRevert={onRevert}
            onReviewAgain={(c) => {
              section.remove(c.id);
              onReviewAgain(c);
            }}
          />
        ))}
      </div>
      {section.status === "more-error" ? (
        <div className="short-inline">
          Couldn't load more apartments.{" "}
          <button className="glass-button pill-button" onClick={() => void section.more()}>
            Try again
          </button>
        </div>
      ) : section.cursor ? (
        <Sentinel onVisible={() => void section.more()} />
      ) : (
        section.units.length > 0 && <p className="short-end muted">{endText}</p>
      )}
    </>
  );
}

/** Liked apartments, filters and (optionally) the passed ones. */
export function Shortlist({
  searchId,
  centerLabel,
  center,
  likedTotal,
  includeRooms,
  onIncludeRooms,
  onToast,
  onLikedDelta,
  onReviewAgain,
  onStartReviewing,
}: {
  searchId: string;
  centerLabel: string;
  center?: { lat: number; lon: number } | null;
  likedTotal: number | null;
  includeRooms: boolean;
  onIncludeRooms: (on: boolean) => void;
  onToast: (msg: string) => void;
  onLikedDelta: (d: number) => void;
  onReviewAgain: (card: UnitCard) => void;
  onStartReviewing: () => void;
}) {
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [showPassed, setShowPassed] = useState(false);
  const liked = useSection(searchId, "like", filters, true, includeRooms);
  const passed = useSection(searchId, "pass", filters, showPassed, includeRooms);
  const filtered = Boolean(filters.city || filters.maxPriceCents || filters.maxMiles);
  const change = useCallback(
    async (card: UnitCard, next: "like" | "pass", prev: "like" | "pass") => {
      // The header's liked count follows the flip; the sections update on reload.
      if (prev !== next) onLikedDelta(next === "like" ? 1 : -1);
      const r = await saveDecision(card.id, next);
      if (r.outcome === "failed" && r.final && r.confirmed !== null && r.confirmed !== next)
        onToast("Couldn't change that. Try again.");
      return r;
    },
    [onToast, onLikedDelta],
  );
  const revert = useCallback(
    (_card: UnitCard, from: "like" | "pass", to: "like" | "pass") => {
      if (from !== to) onLikedDelta(to === "like" ? 1 : -1);
    },
    [onLikedDelta],
  );
  const all = likedTotal ?? liked.total;
  const countText =
    liked.status !== "ready"
      ? ""
      : filtered
        ? `${liked.total.toLocaleString("en-US")} of ${all.toLocaleString("en-US")} liked`
        : `${all.toLocaleString("en-US")} liked`;

  return (
    <div className="shortlist">
      <div className="short-filters">
        <div className="filter-row">
          <label className="filter-pill glass-inset">
            <span className="visually-hidden">City</span>
            <select
              aria-label="City"
              value={filters.city}
              onChange={(e) => setFilters({ ...filters, city: e.target.value })}
            >
              <option value="">{ANY_CITY}</option>
              <option value={FIRST_CITY}>{FIRST_CITY}</option>
              <option disabled>──────────</option>
              {OTHER_CITIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
          <label className="filter-pill glass-inset">
            <select
              aria-label="Max rent"
              value={filters.maxPriceCents ?? ""}
              onChange={(e) =>
                setFilters({
                  ...filters,
                  maxPriceCents: e.target.value ? Number(e.target.value) : undefined,
                })
              }
            >
              <option value="">Max rent: Any</option>
              {RENTS.map((r) => (
                <option key={r} value={r}>
                  Max rent: ${(r / 100).toLocaleString("en-US")}
                </option>
              ))}
            </select>
          </label>
          <label className="filter-pill glass-inset">
            <select
              aria-label="Within"
              value={filters.maxMiles ?? ""}
              onChange={(e) =>
                setFilters({
                  ...filters,
                  maxMiles: e.target.value ? Number(e.target.value) : undefined,
                })
              }
            >
              <option value="">Within: Any distance</option>
              {MILES.map((m) => (
                <option key={m} value={m}>
                  Within: {m} mi
                </option>
              ))}
            </select>
          </label>
        </div>
        <button
          className="switch"
          role="switch"
          aria-checked={showPassed}
          onClick={() => setShowPassed(!showPassed)}
        >
          <span className="switch-track" aria-hidden="true">
            <span className="switch-thumb" />
          </span>
          Show passed
        </button>
        <IncludeRoomsSwitch on={includeRooms} onChange={onIncludeRooms} />
        <span className="short-count muted">{countText}</span>
      </div>

      {liked.status === "ready" && liked.units.length === 0 && !liked.cursor ? (
        filtered ? (
          <EmptyPanel title="No liked apartments match these filters.">
            <button className="glass-button pill-button" onClick={() => setFilters(NO_FILTERS)}>
              Clear filters
            </button>
          </EmptyPanel>
        ) : (
          <EmptyPanel title="No liked apartments yet">
            <p>Press L or Like on an apartment you'd want to see in person.</p>
            <button className="glass-button pill-button" onClick={onStartReviewing}>
              Start reviewing
            </button>
          </EmptyPanel>
        )
      ) : (
        <Grid
          section={liked}
          centerLabel={centerLabel}
          center={center}
          onChange={change}
          onRevert={revert}
          onReviewAgain={onReviewAgain}
          endText={
            filtered
              ? `That's all ${liked.total.toLocaleString("en-US")} that match.`
              : `That's all ${liked.total.toLocaleString("en-US")}.`
          }
        />
      )}

      {showPassed && (
        <section className="passed-section" aria-label="Passed">
          <h2>
            Passed
            {passed.status === "ready" ? ` · ${passed.total.toLocaleString("en-US")}` : ""}
          </h2>
          {passed.status === "ready" && passed.units.length === 0 && !passed.cursor ? (
            <p className="muted">
              {filtered ? "No passed apartments match these filters." : "Nothing passed yet."}
            </p>
          ) : (
            <Grid
              section={passed}
              centerLabel={centerLabel}
              center={center}
              onChange={change}
              onRevert={revert}
              onReviewAgain={onReviewAgain}
              endText={
                filtered
                  ? `That's all ${passed.total.toLocaleString("en-US")} that match.`
                  : `That's all ${passed.total.toLocaleString("en-US")}.`
              }
            />
          )}
        </section>
      )}
    </div>
  );
}
