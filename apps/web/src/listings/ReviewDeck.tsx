import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
} from "react";
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Heart,
  ImageOff,
  MapPin,
  Undo2,
  X,
} from "lucide-react";
import { confirmedDecision, isIdle, onIdle, saveDecision, seedDecision } from "./saveQueue";
import {
  listUnits,
  type Cursor,
  type RunSummary as Run,
  type UnitCard,
  type UnitFilters,
} from "./data";
import {
  flagChips,
  formatDistance,
  formatFacts,
  formatFound,
  formatPrice,
  heading,
  money,
  nextCheck,
  sortedAds,
  sourceLabel,
} from "./format";
import { RunList, schedulePromised } from "./RunSummary";
import { MiniMap } from "./MiniMap";
import { cardPhotos, GooglePhotoCredit, GoogleRating, useGooglePlace } from "./GooglePlace";
import type { PlaceInfo, PlacePhoto } from "./places";
import { BuildButton, Chips, EmptyPanel, ErrorPanel, RoomBadge } from "./ui";

export const PAGE = 50;
export const REFILL_AT = 10;

type Decision = "like" | "pass";
type UndoEntry = { card: UnitCard; decision: Decision };
export type DeckHandle = {
  /** Puts an apartment back at the front (Shortlist "Review again"). */
  requeue: (card: UnitCard) => void;
  /** Makes an apartment match the server after a save failed for good. */
  reconcile: (card: UnitCard, server: Decision | null, message: string) => void;
  /** The decision the deck shows for an apartment (null: waiting to be reviewed). */
  decisionOf: (id: string) => Decision | null;
  /** An apartment was decided on another tab (Vibe): it leaves the queue (null: it comes back). */
  decidedElsewhere: (card: UnitCard, decision: Decision | null) => void;
};

const PHONE = "(max-width: 760px)";
/** True at phone width (the decision bar's order changes there). */
const phoneQuery = () =>
  typeof window !== "undefined" && window.matchMedia ? window.matchMedia(PHONE) : null;
function usePhone(): boolean {
  const [phone, setPhone] = useState(() => phoneQuery()?.matches ?? false);
  useEffect(() => {
    const query = phoneQuery();
    if (!query) return;
    const update = () => setPhone(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return phone;
}

/** True when a key press belongs to a text field, so shortcuts must ignore it. */
export function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return (
    ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) ||
    el.isContentEditable ||
    el.closest?.("[contenteditable]:not([contenteditable='false'])") !== null
  );
}

function PhotoPanel({
  card,
  srcs,
  google,
  index,
  setIndex,
  upcoming,
  leaving,
  className = "",
}: {
  className?: string;
  card: UnitCard;
  /** What the carousel shows: the apartment's photos, or Google's when it has none. */
  srcs: string[];
  google: PlacePhoto[] | null;
  index: number;
  setIndex: (i: number) => void;
  upcoming: UnitCard[];
  leaving: { card: UnitCard; dir: "left" | "right" } | null;
}) {
  const [failed, setFailed] = useState<Set<string>>(new Set());
  const swipe = useRef<number | null>(null);
  const photos = srcs;
  const n = photos.length;
  // Preload the next photo here and the first photo of the next two apartments.
  useEffect(() => {
    const urls = [photos[index + 1], ...upcoming.slice(0, 2).map((c) => c.photos[0])];
    for (const u of urls) if (u) new Image().src = u;
  }, [photos, index, upcoming]);
  const firstAd = sortedAds(card)[0];
  const src = photos[index];
  return (
    <div className={`deck-photo-wrap ${className}`}>
      <div
        className="deck-photo glass"
        onPointerDown={(e) => (swipe.current = e.clientX)}
        onPointerUp={(e) => {
          if (swipe.current === null) return;
          const dx = e.clientX - swipe.current;
          swipe.current = null;
          if (Math.abs(dx) < 40) return;
          if (dx < 0 && index < n - 1) setIndex(index + 1);
          if (dx > 0 && index > 0) setIndex(index - 1);
        }}
      >
        <div className="photo-frame">
          {n === 0 ? (
            <div className="photo-missing">
              <ImageOff size={28} />
              <p>No photos in this ad</p>
              {firstAd && (
                <a href={firstAd.url} target="_blank" rel="noopener noreferrer">
                  Open the ad ↗
                </a>
              )}
            </div>
          ) : failed.has(src) ? (
            <div className="photo-missing">
              <ImageOff size={28} />
              <p>Photo unavailable</p>
            </div>
          ) : (
            <img
              key={src}
              src={src}
              alt={`Photo ${index + 1} of ${heading(card)}`}
              draggable={false}
              onError={() => setFailed((f) => new Set(f).add(src))}
            />
          )}
          {leaving && leaving.card.photos[0] && (
            <img
              key={`leaving-${leaving.card.id}`}
              className={`photo-leaving ${leaving.dir}`}
              src={leaving.card.photos[0]}
              alt=""
              aria-hidden="true"
            />
          )}
          {card.kind === "room" && <RoomBadge />}
          {card.status === "possibly_gone" && (
            <span
              className="gone-badge"
              title="None of its ads have been seen for 3 days."
            >
              Possibly no longer listed
            </span>
          )}
          {n >= 2 && (
            <>
              <button
                className="photo-arrow prev"
                aria-label="Previous photo"
                title="Previous photo (←)"
                disabled={index === 0}
                onClick={() => setIndex(index - 1)}
              >
                <ChevronLeft size={20} />
              </button>
              <button
                className="photo-arrow next"
                aria-label="Next photo"
                title="Next photo (→)"
                disabled={index === n - 1}
                onClick={() => setIndex(index + 1)}
              >
                <ChevronRight size={20} />
              </button>
              <span className="photo-counter">
                {index + 1} / {n}
              </span>
              {n <= 7 && (
                <span className="photo-dots" aria-hidden="true">
                  {photos.map((p, i) => (
                    <span key={p} className={i === index ? "on" : ""} />
                  ))}
                </span>
              )}
            </>
          )}
        </div>
      </div>
      {google && <GooglePhotoCredit photo={google[index]} />}
      {n >= 2 && (
        <div
          className="thumb-strip"
          role="group"
          aria-label="Photos"
          onKeyDown={(e) => {
            const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
            if (!step) return;
            e.preventDefault();
            const next = Math.min(Math.max(index + step, 0), n - 1);
            setIndex(next);
            const buttons = e.currentTarget.querySelectorAll("button");
            buttons[Math.min(next, buttons.length - 1)]?.focus();
          }}
        >
          {photos.slice(0, 10).map((p, i) => (
            <button
              key={p}
              className={i === index ? "on" : ""}
              tabIndex={i === Math.min(index, 9) ? 0 : -1}
              aria-label={`Photo ${i + 1}`}
              aria-current={i === index}
              onClick={() => setIndex(i)}
            >
              <img src={p} alt="" loading="lazy" />
            </button>
          ))}
          {n > 10 && <span className="thumb-more">+{n - 10}</span>}
        </div>
      )}
    </div>
  );
}

/** When the latest successful Craigslist check began: apartments first seen after it are "New today". */
export function newSinceOf(runs: Run[] | null): string | null {
  return runs?.find((r) => r.source === "craigslist")?.lastOkStartedAt ?? null;
}

function Facts({
  card,
  centerLabel,
  center,
  newSince,
  place,
}: {
  card: UnitCard;
  centerLabel: string;
  center?: { lat: number; lon: number } | null;
  newSince: string | null;
  place: PlaceInfo | null;
}) {
  const price = formatPrice(card);
  const ads = sortedAds(card);
  return (
    <div className="deck-facts-body">
      <p className={`deck-price${price.known ? "" : " unknown"}`}>
        {price.text}
        {price.known && price.monthly && <small> /mo</small>}
      </p>
      <p className="deck-size">{formatFacts(card)}</p>
      <h2 className="deck-heading">{heading(card)}</h2>
      {card.city && <p className="deck-city">{card.city}</p>}
      <GoogleRating place={place} className="deck-rating" />
      <p className="deck-distance">
        <MapPin size={14} />
        {formatDistance(card, centerLabel)}
      </p>
      <MiniMap
        point={card.lat !== null && card.lon !== null ? { lat: card.lat, lon: card.lon } : null}
        center={center}
        centerLabel={centerLabel}
        city={card.city}
      />
      <Chips labels={flagChips(card)} />
      <div className="deck-ads">
        <h3>{ads.length === 1 ? "In 1 ad" : `In ${ads.length} ads`}</h3>
        {ads.map((ad) => (
          <a
            key={ad.url}
            href={ad.url}
            target="_blank"
            rel="noopener noreferrer"
            title={ad.title}
          >
            <span>
              {sourceLabel(ad.source)} ·{" "}
              {ad.priceCents === null ? "Price not listed" : money(ad.priceCents)}
            </span>
            <ArrowUpRight size={14} />
          </a>
        ))}
      </div>
      <p className="deck-found muted">{formatFound(card.firstSeenAt, new Date(), newSince)}</p>
      <BuildButton />
    </div>
  );
}

function DeckSkeleton() {
  return (
    <div className="deck-layout" aria-busy="true" aria-label="Loading apartments">
      <div className="deck-photo-wrap">
        <div className="deck-photo glass">
          <div className="photo-frame skeleton" />
        </div>
      </div>
      <div className="deck-facts glass">
        <div className="deck-facts-body">
          <span className="skeleton-bar wide" />
          <span className="skeleton-bar" />
          <span className="skeleton-bar short" />
        </div>
        <div className="deck-actions">
          <button className="glass-button pass-button" disabled>
            <X size={17} /> <span>Pass</span>
          </button>
          <button className="like-button" disabled>
            <Heart size={17} /> <span>Like</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/** One apartment at a time: Like / Pass / Undo, with keyboard shortcuts. */
export function ReviewDeck({
  searchId,
  centerLabel,
  center,
  active,
  likedCount,
  includeRooms = false,
  filters,
  onClearFilters,
  runs,
  runsFailed,
  reloadRuns,
  onLeft,
  onLikedDelta,
  onToast,
  announce,
  onSeeShortlist,
  ref,
}: {
  searchId: string;
  centerLabel: string;
  /** The search centre, shown as the second map marker. */
  center?: { lat: number; lon: number } | null;
  active: boolean;
  likedCount: number | null;
  /** Also deal rooms in shared homes (AGE-27); changing it reloads the deck from the start. */
  includeRooms?: boolean;
  /** Rule filters (AGE-52), as listUnits takes them; changing them reloads the deck from the start. */
  filters?: Partial<UnitFilters>;
  onClearFilters?: () => void;
  runs: Run[] | null;
  runsFailed: boolean;
  reloadRuns: () => void;
  onLeft: (n: number | null) => void;
  onLikedDelta: (d: number) => void;
  onToast: (msg: string) => void;
  announce: (msg: string) => void;
  onSeeShortlist: () => void;
  ref?: Ref<DeckHandle>;
}) {
  // Everything but the decision that listUnits is asked for, as one stable value for deps.
  const extraKey = JSON.stringify({ ...(includeRooms ? { includeRooms } : {}), ...filters });
  const filtered = Object.keys(filters ?? {}).length > 0;
  const [status, setStatus] = useState<"loading" | "error" | "ready">("loading");
  const [error, setError] = useState("");
  const [queue, setQueueState] = useState<UnitCard[]>([]);
  const queueRef = useRef<UnitCard[]>([]);
  const setQueue = (q: UnitCard[]) => {
    queueRef.current = q;
    setQueueState(q);
  };
  const [cursor, setCursor] = useState<Cursor | null>(null);
  // "Left to review" = the server's unreviewed total, less what was decided here that the
  // total doesn't reflect yet (plus what was put back). `since` holds each apartment changed
  // here since the total was last synced: whether the total counts it as reviewed (`base`)
  // and whether the deck shows it as reviewed (`intent`). The total is re-fetched with
  // nothing saving, and then those entries are dropped.
  const [total, setTotal] = useState(0);
  const since = useRef(new Map<string, { base: boolean; intent: boolean; v: number }>());
  const [, setTick] = useState(0);
  const bump = () => setTick((t) => t + 1);
  const touch = (id: string, reviewed: boolean) => {
    const e = since.current.get(id);
    if (e) {
      e.intent = reviewed;
      e.v++;
    } else {
      since.current.set(id, { base: confirmedDecision(id) !== null, intent: reviewed, v: 0 });
    }
    bump();
  };
  /** Takes a fresh server total; entries unchanged since `snap` was taken are now in it. */
  const applyTotal = (t: number, snap: Map<string, { v: number; reviewed: boolean }>) => {
    for (const [id, s0] of snap) {
      const e = since.current.get(id);
      if (!e) continue;
      if (e.v === s0.v) since.current.delete(id);
      else e.base = s0.reviewed;
    }
    setTotal(t);
  };
  const snapshot = () =>
    new Map(
      [...since.current].map(([id, e]) => [
        id,
        { v: e.v, reviewed: confirmedDecision(id) !== null },
      ]),
    );
  const syncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestSync = useCallback(() => {
    if (syncTimer.current) clearTimeout(syncTimer.current);
    syncTimer.current = setTimeout(() => {
      syncTimer.current = null;
      // Saves still running: the queue draining asks again.
      if (!isIdle()) return;
      const g = gen.current;
      const snap = snapshot();
      listUnits(searchId, { decision: "unreviewed", ...JSON.parse(extraKey) }, { limit: 1 })
        .then((p) => {
          if (g === gen.current && isIdle()) applyTotal(p.total, snap);
          else if (g === gen.current) requestSync();
        })
        .catch(() => undefined);
    }, 500);
  }, [searchId, extraKey]);
  useEffect(() => onIdle(requestSync), [requestSync]);
  useEffect(
    () => () => {
      if (syncTimer.current) clearTimeout(syncTimer.current);
    },
    [],
  );
  const gen = useRef(0);
  const [undo, setUndoState] = useState<UndoEntry[]>([]);
  const undoRef = useRef<UndoEntry[]>([]);
  const setUndo = (u: UndoEntry[]) => {
    undoRef.current = u;
    setUndoState(u);
  };
  const decided = useRef(new Set<string>());
  const fetching = useRef(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (retryTimer.current) clearTimeout(retryTimer.current);
  }, []);
  // What the deck shows for each apartment it has touched (null: in the deck).
  const shown = useRef(new Map<string, Decision | null>());
  const phone = usePhone();
  const [moreFailed, setMoreFailed] = useState(false);
  const [probe, setProbe] = useState<"pending" | "none" | "some" | null>(null);
  const [photo, setPhoto] = useState(0);
  const [enter, setEnter] = useState<"up" | "from-left" | "from-right">("up");
  const [leaving, setLeaving] = useState<{ card: UnitCard; dir: "left" | "right" } | null>(null);

  const first = useCallback(async () => {
    const g = ++gen.current;
    setStatus("loading");
    setMoreFailed(false);
    setLoadingMore(false);
    if (retryTimer.current) {
      clearTimeout(retryTimer.current);
      retryTimer.current = null;
    }
    fetching.current = true;
    setUndo([]);
    const snap = snapshot();
    const wasIdle = isIdle();
    try {
      const page = await listUnits(
        searchId,
        { decision: "unreviewed", ...JSON.parse(extraKey) },
        { limit: PAGE },
      );
      if (g !== gen.current) return;
      for (const c of page.units) seedDecision(c.id, null);
      setQueue(page.units.filter((c) => !decided.current.has(c.id)));
      setCursor(page.nextCursor);
      if (wasIdle && isIdle()) applyTotal(page.total, snap);
      else {
        setTotal(page.total);
        requestSync();
      }
      setStatus("ready");
    } catch (e) {
      if (g !== gen.current) return;
      setError(e instanceof Error ? e.message : String(e));
      setStatus("error");
    } finally {
      if (g === gen.current) fetching.current = false;
    }
  }, [searchId, extraKey]);
  useEffect(() => {
    void first();
  }, [first]);

  const more = useCallback(
    async (retry: boolean) => {
      // One fetch at a time, and none while the quiet retry is waiting.
      if (fetching.current || retryTimer.current || !cursor) return;
      fetching.current = true;
      setLoadingMore(true);
      const g = gen.current;
      try {
        const page = await listUnits(
          searchId,
          { decision: "unreviewed", ...JSON.parse(extraKey) },
          { limit: PAGE, cursor },
        );
        if (g !== gen.current) return;
        for (const c of page.units) seedDecision(c.id, null);
        const have = new Set(queueRef.current.map((c) => c.id));
        setQueue([
          ...queueRef.current,
          ...page.units.filter((c) => !have.has(c.id) && !decided.current.has(c.id)),
        ]);
        setCursor(page.nextCursor);
        // The total comes from its own refresh, taken once nothing is saving.
        requestSync();
        setMoreFailed(false);
        fetching.current = false;
        setLoadingMore(false);
      } catch {
        if (g !== gen.current) return;
        fetching.current = false;
        if (retry) {
          // Retry once quietly before showing anything.
          retryTimer.current = setTimeout(() => {
            retryTimer.current = null;
            void more(false);
          }, 3000);
        } else {
          setLoadingMore(false);
          setMoreFailed(true);
        }
      }
    },
    [cursor, searchId, extraKey],
  );
  useEffect(() => {
    if (status === "ready" && queue.length <= REFILL_AT && cursor && !moreFailed)
      void more(true);
  }, [status, queue.length, cursor, moreFailed, more]);

  // The server's total, less what was decided here that it did not yet know about
  // (plus what was undone here that it did).
  let delta = 0;
  for (const e of since.current.values()) delta += Number(e.intent) - Number(e.base);
  const left = status === "ready" ? Math.max(0, total - delta, queue.length) : null;
  useEffect(() => onLeft(left), [left, onLeft]);

  // An empty deck: "No apartments yet" or "All caught up"?
  const empty = status === "ready" && queue.length === 0 && !cursor;
  useEffect(() => {
    if (!empty) {
      setProbe(null);
      return;
    }
    if (decided.current.size > 0) {
      setProbe("some");
      return;
    }
    let live = true;
    setProbe("pending");
    listUnits(searchId, { decision: "all", ...JSON.parse(extraKey) }, { limit: 1 })
      .then((p) => live && setProbe(p.total > 0 ? "some" : "none"))
      .catch(() => live && setProbe("some"));
    return () => {
      live = false;
    };
  }, [empty, searchId, extraKey]);

  useEffect(() => {
    if (!leaving) return;
    const t = setTimeout(() => setLeaving(null), 180);
    return () => clearTimeout(t);
  }, [leaving]);

  /**
   * After a save fails for good, make this apartment match what the server has:
   * its place (unreviewed in the deck, decided out of it), undo entry and liked count.
   */
  const reconcile = useCallback(
    (card: UnitCard, server: Decision | null, message: string) => {
      const ui = shown.current.get(card.id) ?? null;
      if (ui === server) return;
      shown.current.set(card.id, server);
      touch(card.id, server !== null);
      const likes = (server === "like" ? 1 : 0) - (ui === "like" ? 1 : 0);
      if (likes) onLikedDelta(likes);
      const inQueue = queueRef.current.some((c) => c.id === card.id);
      if (server === null) {
        decided.current.delete(card.id);
        setUndo(undoRef.current.filter((u) => u.card.id !== card.id));
        if (!inQueue) {
          setQueue([{ ...card, decision: null }, ...queueRef.current]);
          setPhoto(0);
        }
      } else {
        decided.current.add(card.id);
        const has = undoRef.current.some((u) => u.card.id === card.id);
        setUndo(
          has
            ? undoRef.current.map((u) =>
                u.card.id === card.id ? { ...u, decision: server } : u,
              )
            : [...undoRef.current, { card, decision: server }],
        );
        if (inQueue) {
          setQueue(queueRef.current.filter((c) => c.id !== card.id));
        }
      }
      onToast(message);
    },
    [onLikedDelta, onToast],
  );
  /** Saves in order; only the last queued save's failure reconciles (earlier ones are settled by it). */
  const save = useCallback(
    (card: UnitCard, decision: Decision | null, message: (server: Decision | null) => string) => {
      void saveDecision(card.id, decision).then((r) => {
        if (r.outcome === "failed" && r.final)
          reconcile(card, r.confirmed, message(r.confirmed));
      });
    },
    [reconcile],
  );

  const decide = useCallback(
    (decision: Decision) => {
      const [card, ...rest] = queueRef.current;
      if (!card) return;
      setQueue(rest);
      decided.current.add(card.id);
      shown.current.set(card.id, decision);
      setUndo([...undoRef.current, { card, decision }]);
      touch(card.id, true);
      if (decision === "like") onLikedDelta(1);
      setPhoto(0);
      setEnter("up");
      setLeaving({ card, dir: decision === "like" ? "right" : "left" });
      const next = rest[0];
      const verb = decision === "like" ? "Liked" : "Passed";
      announce(
        next
          ? `${verb} ${heading(card)}. Next: ${heading(next)}, ${formatPrice(next).text}.`
          : `${verb} ${heading(card)}. You're all caught up.`,
      );
      save(card, decision, (server) =>
        server === null
          ? "Couldn't save that. The apartment is back. Try again."
          : "Couldn't save that. Try again.",
      );
    },
    [announce, onLikedDelta, save],
  );

  const undoLast = useCallback(() => {
    const entry = undoRef.current.at(-1);
    if (!entry) return;
    const { card, decision } = entry;
    setUndo(undoRef.current.slice(0, -1));
    decided.current.delete(card.id);
    shown.current.set(card.id, null);
    setQueue([card, ...queueRef.current.filter((c) => c.id !== card.id)]);
    touch(card.id, false);
    if (decision === "like") onLikedDelta(-1);
    setPhoto(0);
    setEnter(decision === "like" ? "from-right" : "from-left");
    announce(`Undid ${decision === "like" ? "Like" : "Pass"} on ${heading(card)}.`);
    save(card, null, () => "Couldn't undo. Try again.");
  }, [announce, onLikedDelta, save]);

  useImperativeHandle(
    ref,
    () => ({
      requeue: (card) => {
        decided.current.delete(card.id);
        shown.current.set(card.id, null);
        touch(card.id, false);
        // A deck decision on it is no longer undoable here; undoing it would count it twice.
        setUndo(undoRef.current.filter((u) => u.card.id !== card.id));
        if (queueRef.current.some((c) => c.id === card.id)) return;
        setQueue([{ ...card, decision: null }, ...queueRef.current]);
        setPhoto(0);
      },
      reconcile,
      decisionOf: (id) => shown.current.get(id) ?? null,
      decidedElsewhere: (card, decision) => {
        if (decision === null) {
          if (!decided.current.has(card.id)) return;
          decided.current.delete(card.id);
          shown.current.set(card.id, null);
          touch(card.id, false);
          if (!queueRef.current.some((c) => c.id === card.id))
            setQueue([...queueRef.current, { ...card, decision: null }]);
          return;
        }
        decided.current.add(card.id);
        shown.current.set(card.id, decision);
        touch(card.id, true);
        // Its deck decision (if any) can't be undone here any more; undoing would undo the other tab's.
        setUndo(undoRef.current.filter((u) => u.card.id !== card.id));
        if (queueRef.current.some((c) => c.id === card.id)) {
          if (queueRef.current[0]?.id === card.id) setPhoto(0);
          setQueue(queueRef.current.filter((c) => c.id !== card.id));
        }
      },
    }),
    [reconcile],
  );

  const current = queue[0];
  // The deck shows one apartment at a time, so only the current one is looked up on Google.
  const place = useGooglePlace(current, true);
  const shownPhotos = current ? cardPhotos(current, place) : { srcs: [], google: null };
  const photos = shownPhotos.srcs.length;
  useEffect(() => {
    if (!active || status !== "ready") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTyping(e.target)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (document.querySelector(".listings [role='dialog']")) return;
      const key = e.key.toLowerCase();
      if (key === "u") {
        if (e.repeat) return;
        e.preventDefault();
        undoLast();
        return;
      }
      if (!queueRef.current[0]) return;
      if (key === "l" || key === "x") {
        if (e.repeat) return;
        e.preventDefault();
        decide(key === "l" ? "like" : "pass");
      } else if (key === "arrowleft") {
        e.preventDefault();
        setPhoto((i) => Math.max(0, i - 1));
      } else if (key === "arrowright") {
        e.preventDefault();
        setPhoto((i) => Math.min(Math.max(photos - 1, 0), i + 1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, status, decide, undoLast, photos]);

  if (status === "loading") return <DeckSkeleton />;
  if (status === "error") return <ErrorPanel message={error} onRetry={() => void first()} />;

  if (!current) {
    if (moreFailed)
      return (
        <EmptyPanel title="Couldn't load more apartments.">
          <button
            className="glass-button pill-button"
            onClick={() => {
              setMoreFailed(false);
              void more(false);
            }}
          >
            Try again
          </button>
        </EmptyPanel>
      );
    if (cursor || loadingMore) return <DeckSkeleton />;
    if (probe === null || probe === "pending") return <DeckSkeleton />;
    const now = new Date();
    if (probe === "none" && filtered)
      return (
        <EmptyPanel title="No apartments match these filters.">
          <button className="glass-button pill-button" onClick={onClearFilters}>
            Clear filters
          </button>
        </EmptyPanel>
      );
    if (probe === "none")
      return (
        <EmptyPanel title="No apartments yet">
          <p>
            New apartments will show up here as they are found.
          </p>
          <RunList runs={runs} failed={runsFailed} onRetry={reloadRuns} now={now} />
        </EmptyPanel>
      );
    return (
      <EmptyPanel title="You're all caught up">
        <p>
          {schedulePromised(runs, now)
            ? `You've been through every apartment. New ones arrive after the next daily check, ${nextCheck(now)}.`
            : "You've been through every apartment. New ones appear after the next check."}
        </p>
        {filtered && <p className="muted">Only apartments that match your filters were shown.</p>}
        <div className="caught-actions">
          {filtered && (
            <button className="glass-button pill-button" onClick={onClearFilters}>
              Clear filters
            </button>
          )}
          <button className="glass-button pill-button" onClick={onSeeShortlist}>
            See shortlist{likedCount === null ? "" : ` (${likedCount})`}
          </button>
          {undo.length > 0 && (
            <button className="text-button" onClick={undoLast}>
              <Undo2 size={15} /> Undo last
            </button>
          )}
        </div>
        <RunList runs={runs} failed={runsFailed} onRetry={reloadRuns} now={now} compact />
      </EmptyPanel>
    );
  }

  // On phones Undo comes first in the sticky bar, so its DOM (focus) order matches.
  const undoButton = (
    <button
      className="undo-button"
      aria-label="Undo"
      title="Undo last decision (U)"
      disabled={undo.length === 0}
      onClick={undoLast}
    >
      <Undo2 size={15} /> <span>Undo</span>
      <kbd>U</kbd>
    </button>
  );
  return (
    <div className="deck">
      {/* Only the apartment's content re-mounts per card, so focused buttons keep focus. */}
      <div className="deck-layout">
        <PhotoPanel
          key={`${current.id}-${enter}`}
          className={`enter-${enter}`}
          card={current}
          srcs={shownPhotos.srcs}
          google={shownPhotos.google}
          index={Math.min(photo, Math.max(photos - 1, 0))}
          setIndex={setPhoto}
          upcoming={queue.slice(1, 3)}
          leaving={leaving}
        />
        <div className="deck-facts glass">
          <div className={`deck-facts-scroll enter-${enter}`} key={`${current.id}-${enter}`}>
            <Facts card={current} centerLabel={centerLabel} center={center} newSince={newSinceOf(runs)} place={place} />
          </div>
          <div className="deck-actions">
            {phone && undoButton}
            <button
              className="glass-button pass-button"
              aria-label="Pass"
              title="Pass (X)"
              onClick={() => decide("pass")}
            >
              <X size={17} /> <span>Pass</span>
              <kbd>X</kbd>
            </button>
            <button
              className="like-button"
              aria-label="Like"
              title="Like (L)"
              onClick={() => decide("like")}
            >
              <Heart size={17} /> <span>Like</span>
              <kbd>L</kbd>
            </button>
            {!phone && undoButton}
            <p className="deck-left">
              {left === 1 ? "1 left to review" : `${(left ?? 0).toLocaleString("en-US")} left to review`}
            </p>
          </div>
        </div>
      </div>
      <p className="shortcut-hint">←/→ photos · L like · X pass · U undo</p>
    </div>
  );
}
