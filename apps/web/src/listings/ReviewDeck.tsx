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
import { saveDecision } from "./saveQueue";
import {
  listUnits,
  type Cursor,
  type RunSummary as Run,
  type UnitCard,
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
import { RunList } from "./RunSummary";
import { BuildButton, Chips, EmptyPanel, ErrorPanel } from "./ui";

export const PAGE = 50;
export const REFILL_AT = 10;

type Decision = "like" | "pass";
/** `token` is the action that made this decision (see `bump`). */
type UndoEntry = { card: UnitCard; decision: Decision; token: number };
export type DeckHandle = {
  /** Puts an apartment back at the front (Shortlist "Review again"). */
  requeue: (card: UnitCard) => void;
  /** Takes it out again if that save failed; true if it was still waiting. */
  unqueue: (id: string) => boolean;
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
  index,
  setIndex,
  upcoming,
  leaving,
  className = "",
}: {
  className?: string;
  card: UnitCard;
  index: number;
  setIndex: (i: number) => void;
  upcoming: UnitCard[];
  leaving: { card: UnitCard; dir: "left" | "right" } | null;
}) {
  const [failed, setFailed] = useState<Set<string>>(new Set());
  const swipe = useRef<number | null>(null);
  const photos = card.photos;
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

function Facts({
  card,
  centerLabel,
}: {
  card: UnitCard;
  centerLabel: string;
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
      <p className="deck-distance">
        <MapPin size={14} />
        {formatDistance(card, centerLabel)}
      </p>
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
      <p className="deck-found muted">{formatFound(card.firstSeenAt, new Date())}</p>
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
  active,
  likedCount,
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
  active: boolean;
  likedCount: number | null;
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
  const [status, setStatus] = useState<"loading" | "error" | "ready">("loading");
  const [error, setError] = useState("");
  const [queue, setQueueState] = useState<UnitCard[]>([]);
  const queueRef = useRef<UnitCard[]>([]);
  const setQueue = (q: UnitCard[]) => {
    queueRef.current = q;
    setQueueState(q);
  };
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const [pageTotal, setPageTotal] = useState(0);
  const [delta, setDelta] = useState(0);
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
  // The latest action per apartment; a failed save only rolls back if it's still the latest.
  const actions = useRef(new Map<string, number>());
  const actionSeq = useRef(0);
  const bump = (id: string) => {
    const t = ++actionSeq.current;
    actions.current.set(id, t);
    return t;
  };
  const isLatest = (id: string, t: number) => actions.current.get(id) === t;
  const phone = usePhone();
  const [moreFailed, setMoreFailed] = useState(false);
  const [probe, setProbe] = useState<"pending" | "none" | "some" | null>(null);
  const [photo, setPhoto] = useState(0);
  const [enter, setEnter] = useState<"up" | "from-left" | "from-right">("up");
  const [leaving, setLeaving] = useState<{ card: UnitCard; dir: "left" | "right" } | null>(null);

  const first = useCallback(async () => {
    setStatus("loading");
    fetching.current = true;
    try {
      const page = await listUnits(searchId, { decision: "unreviewed" }, { limit: PAGE });
      setQueue(page.units);
      setCursor(page.nextCursor);
      setPageTotal(page.total);
      setDelta(0);
      setStatus("ready");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus("error");
    } finally {
      fetching.current = false;
    }
  }, [searchId]);
  useEffect(() => {
    void first();
  }, [first]);

  const more = useCallback(
    async (retry: boolean) => {
      if (fetching.current || !cursor) return;
      fetching.current = true;
      setLoadingMore(true);
      try {
        const page = await listUnits(
          searchId,
          { decision: "unreviewed" },
          { limit: PAGE, cursor },
        );
        const have = new Set(queueRef.current.map((c) => c.id));
        setQueue([
          ...queueRef.current,
          ...page.units.filter((c) => !have.has(c.id) && !decided.current.has(c.id)),
        ]);
        setCursor(page.nextCursor);
        setPageTotal(page.total);
        setDelta(0);
        setMoreFailed(false);
        fetching.current = false;
        setLoadingMore(false);
      } catch {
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
    [cursor, searchId],
  );
  useEffect(() => {
    if (status === "ready" && queue.length <= REFILL_AT && cursor && !moreFailed)
      void more(true);
  }, [status, queue.length, cursor, moreFailed, more]);

  const left = status === "ready" ? Math.max(0, pageTotal - delta, queue.length) : null;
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
    listUnits(searchId, { decision: "all" }, { limit: 1 })
      .then((p) => live && setProbe(p.total > 0 ? "some" : "none"))
      .catch(() => live && setProbe("some"));
    return () => {
      live = false;
    };
  }, [empty, searchId]);

  useEffect(() => {
    if (!leaving) return;
    const t = setTimeout(() => setLeaving(null), 180);
    return () => clearTimeout(t);
  }, [leaving]);

  const decide = useCallback(
    (decision: Decision) => {
      const [card, ...rest] = queueRef.current;
      if (!card) return;
      setQueue(rest);
      decided.current.add(card.id);
      const token = bump(card.id);
      setUndo([...undoRef.current, { card, decision, token }]);
      setDelta((d) => d + 1);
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
      saveDecision(card.id, decision).catch(() => {
        // A newer action on this apartment (undo, another decision) supersedes this one.
        if (!isLatest(card.id, token)) return;
        decided.current.delete(card.id);
        setUndo(undoRef.current.filter((u) => u.token !== token));
        if (!queueRef.current.some((c) => c.id === card.id))
          setQueue([card, ...queueRef.current]);
        setDelta((d) => d - 1);
        if (decision === "like") onLikedDelta(-1);
        setPhoto(0);
        onToast("Couldn't save that. The apartment is back. Try again.");
      });
    },
    [announce, onLikedDelta, onToast],
  );

  const undoLast = useCallback(() => {
    const entry = undoRef.current.at(-1);
    if (!entry) return;
    const { card, decision } = entry;
    const token = bump(card.id);
    setUndo(undoRef.current.slice(0, -1));
    decided.current.delete(card.id);
    setQueue([card, ...queueRef.current.filter((c) => c.id !== card.id)]);
    setDelta((d) => d - 1);
    if (decision === "like") onLikedDelta(-1);
    setPhoto(0);
    setEnter(decision === "like" ? "from-right" : "from-left");
    announce(`Undid ${decision === "like" ? "Like" : "Pass"} on ${heading(card)}.`);
    saveDecision(card.id, null).catch(() => {
      if (!isLatest(card.id, token)) return;
      // Back to the decision that was saved; the undo entry is kept.
      actions.current.set(card.id, entry.token);
      decided.current.add(card.id);
      setQueue(queueRef.current.filter((c) => c.id !== card.id));
      setUndo([...undoRef.current, entry]);
      setDelta((d) => d + 1);
      if (decision === "like") onLikedDelta(1);
      onToast("Couldn't undo. Try again.");
    });
  }, [announce, onLikedDelta, onToast]);

  useImperativeHandle(
    ref,
    () => ({
      requeue: (card) => {
        bump(card.id);
        decided.current.delete(card.id);
        // A deck decision on it is no longer undoable here; undoing it would count it twice.
        setUndo(undoRef.current.filter((u) => u.card.id !== card.id));
        if (queueRef.current.some((c) => c.id === card.id)) return;
        setQueue([{ ...card, decision: null }, ...queueRef.current]);
        setDelta((d) => d - 1);
        setPhoto(0);
      },
      unqueue: (id) => {
        if (!queueRef.current.some((c) => c.id === id)) return false;
        decided.current.add(id);
        setQueue(queueRef.current.filter((c) => c.id !== id));
        setDelta((d) => d + 1);
        return true;
      },
    }),
    [],
  );

  const current = queue[0];
  const photos = current?.photos.length ?? 0;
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
    if (probe === "none")
      return (
        <EmptyPanel title="No apartments yet">
          <p>
            The scraper checks Craigslist every morning at 8 and new apartments
            will show up here.
          </p>
          <RunList runs={runs} failed={runsFailed} onRetry={reloadRuns} now={now} />
        </EmptyPanel>
      );
    return (
      <EmptyPanel title="You're all caught up">
        <p>
          You've been through every apartment. New ones arrive after the next
          daily check, {nextCheck(now)}.
        </p>
        <div className="caught-actions">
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
          index={Math.min(photo, Math.max(photos - 1, 0))}
          setIndex={setPhoto}
          upcoming={queue.slice(1, 3)}
          leaving={leaving}
        />
        <div className="deck-facts glass">
          <div className={`deck-facts-scroll enter-${enter}`} key={`${current.id}-${enter}`}>
            <Facts card={current} centerLabel={centerLabel} />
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
