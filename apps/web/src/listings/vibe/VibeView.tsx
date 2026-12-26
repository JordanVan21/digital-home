import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Heart, Search, X } from "lucide-react";
import { VIBE_KS, vibeRank, type UnitCard, type UnitFilters, type VibeCard, type VibeK } from "../data";
import { CardShell, SourceLink } from "../CardShell";
import { heading } from "../format";
import { pendingDecision, saveDecision, seedDecision } from "../saveQueue";
import { BuildButton, EmptyPanel, IncludeRoomsSwitch } from "../ui";
import { blend } from "./embedProtocol";
import { relevantTags, tagLabel } from "./tags";
import { embedTextInBrowser, LOAD_FAILED_MESSAGE, useModelStatus } from "./useEmbed";

/** A collection to rank by (Task 8 fills this in): its style vector and its photos' tag shares. */
export type RankCollection = { id: string; vector: Float32Array; tagFreq?: Map<string, number> };

type Query = { text: string; vector: Float32Array; tags: string[] };
type Phase =
  | { kind: "idle" }
  | { kind: "prompt" }
  | { kind: "embedding" }
  | { kind: "model-error"; message: string }
  | { kind: "ranking" }
  | { kind: "rank-error"; message: string }
  | { kind: "ready" };

const MB = (bytes: number) => Math.round(bytes / 1e6);

/** The first-use load: the text model is ~99 MB, then it stays in the browser's cache. */
function ModelLoading() {
  const s = useModelStatus("text");
  const downloading = !s.phase || s.phase === "downloading-model";
  const pct = !downloading ? 100 : s.total > 0 ? Math.min(100, Math.round((s.loaded / s.total) * 100)) : 0;
  return (
    <div className="listings-panel glass vibe-model" aria-busy="true">
      <h2>Getting vibe search ready</h2>
      <p>
        {downloading
          ? `The search model runs on this device. The first time, it downloads once${
              s.total > 0 ? `: ${MB(s.loaded)} of ${MB(s.total)} MB.` : "."
            }`
          : s.phase === "loading-runtime"
            ? "Starting the search model…"
            : "Almost ready…"}
      </p>
      <div
        className="vibe-progress"
        role="progressbar"
        aria-label="Downloading the search model"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <span style={{ width: `${downloading && s.total === 0 ? 8 : pct}%` }} />
      </div>
    </div>
  );
}

function VibeResultCard({
  card,
  centerLabel,
  center,
  leaving,
  onDecide,
}: {
  card: VibeCard;
  centerLabel: string;
  center?: { lat: number; lon: number } | null;
  leaving: "like" | "pass" | undefined;
  onDecide: (card: VibeCard, d: "like" | "pass") => void;
}) {
  const liked = card.decision === "like";
  return (
    <CardShell
      card={card}
      centerLabel={centerLabel}
      center={center}
      className={leaving ? `leaving-${leaving}` : ""}
      extra={
        (card.matchedTags.length > 0 || card.rankedOn === "text") && (
          <div className="vibe-why">
            {card.matchedTags.length > 0 && (
              <p className="vibe-matched">Matched: {card.matchedTags.map(tagLabel).join(", ")}</p>
            )}
            {card.rankedOn === "text" && (
              <span
                className="flag-chip glass-inset vibe-text-badge"
                title="Its photos haven't been looked at yet, so it was matched on its ad's words."
              >
                Ranked on ad text
              </span>
            )}
          </div>
        )
      }
    >
      <div className="vibe-decide">
        <button className="glass-button" disabled={Boolean(leaving)} onClick={() => onDecide(card, "pass")}>
          <X size={15} /> Pass
        </button>
        <button
          className="like-button"
          aria-pressed={liked}
          disabled={Boolean(leaving)}
          onClick={() => onDecide(card, "like")}
        >
          <Heart size={15} /> {liked ? "Liked" : "Like"}
        </button>
      </div>
      <div className="short-foot">
        <span className="spacer" />
        <SourceLink card={card} />
        <BuildButton compact />
      </div>
    </CardShell>
  );
}

/**
 * The Vibe tab (AGE-54): describe a place, get the top K apartments by how well their photos,
 * ad text and photo tags fit. Same rule filters as the deck. Like/Pass work as usual and never
 * change the order; a decided card leaves the list.
 */
export function VibeView({
  searchId,
  centerLabel,
  center,
  active,
  includeRooms,
  onIncludeRooms,
  filters,
  filtersButton,
  filtersPanel,
  onClearFilters,
  collectionPicker,
  collection = null,
  onDecided,
  onLikedDelta,
  onToast,
  announce,
}: {
  searchId: string;
  centerLabel: string;
  center?: { lat: number; lon: number } | null;
  /** The tab is showing; coming back re-ranks quietly so decisions made elsewhere drop out. */
  active: boolean;
  includeRooms: boolean;
  onIncludeRooms?: (on: boolean) => void;
  /** The shared rule filters (AGE-52), as listUnits takes them. */
  filters: Partial<UnitFilters>;
  filtersButton?: ReactNode;
  filtersPanel?: ReactNode;
  onClearFilters?: () => void;
  /** Task 8: the "Rank by collection" picker goes here, and its choice comes in as `collection`. */
  collectionPicker?: ReactNode;
  collection?: RankCollection | null;
  /** A card was decided here (null: a failed save put it back), so the deck can match. */
  onDecided: (card: UnitCard, decision: "like" | "pass" | null) => void;
  onLikedDelta: (d: number) => void;
  onToast: (msg: string) => void;
  announce: (msg: string) => void;
}) {
  const model = useModelStatus("text");
  const [text, setText] = useState("");
  const [k, setK] = useState<VibeK>(50);
  const [showLiked, setShowLiked] = useState(false);
  const [query, setQuery] = useState<Query | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [ranked, setRanked] = useState<{ units: VibeCard[]; total: number } | null>(null);
  // Cards decided here: leaving (animating out) or gone. Kept by id so a failed save can put one back in its place.
  const [out, setOut] = useState<Map<string, "like" | "pass" | "gone">>(new Map());
  const filtersKey = JSON.stringify({ ...filters, ...(includeRooms ? { includeRooms: true } : {}) });
  const filtered = Object.keys(filters).length > 0;
  const gen = useRef(0);
  /** Cards Liked or Passed on this tab this session (a failed save takes one back out). */
  const decidedHere = useRef(new Set<string>());

  const rank = useCallback(
    async (q: Query, quiet = false) => {
      const g = ++gen.current;
      if (!quiet) setPhase({ kind: "ranking" });
      try {
        const vector = collection ? blend(q.vector, collection.vector) : q.vector;
        const r = await vibeRank(
          searchId,
          { vector, tags: q.tags, k, showLiked, collectionId: collection?.id ?? null },
          JSON.parse(filtersKey) as Partial<UnitFilters>,
        );
        if (g !== gen.current) return;
        for (const u of r.units) seedDecision(u.id, u.decision);
        setRanked(r);
        // The server may not have a decision yet (its save is still queued), and one made here
        // stays made for this session: neither comes back with a fresh ranking.
        const gone = new Map<string, "gone">();
        for (const id of decidedHere.current) gone.set(id, "gone");
        for (const u of r.units) {
          const pending = pendingDecision(u.id);
          if (pending === "like" || pending === "pass") gone.set(u.id, "gone");
        }
        setOut(gone);
        setPhase({ kind: "ready" });
      } catch (e) {
        if (g !== gen.current) return;
        if (!quiet) setPhase({ kind: "rank-error", message: e instanceof Error ? e.message : String(e) });
      }
    },
    [searchId, k, showLiked, filtersKey, collection],
  );

  // A new query, K, "Show liked", filter or collection ranks again (the vector is kept).
  useEffect(() => {
    if (query) void rank(query);
  }, [query, rank]);
  // Coming back to the tab: re-rank quietly, so apartments decided on Review drop out.
  const wasActive = useRef(active);
  useEffect(() => {
    if (active && !wasActive.current && query) void rank(query, true);
    wasActive.current = active;
  }, [active, query, rank]);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    const t = text.trim();
    if (!t && !collection) {
      setPhase({ kind: "prompt" });
      return;
    }
    const tags = relevantTags(t, collection?.tagFreq);
    if (!t && collection) {
      // Collection only: its style vector is the query (Task 8).
      setQuery({ text: "", vector: collection.vector, tags });
      return;
    }
    if (query && query.text === t) {
      void rank(query);
      return;
    }
    const g = ++gen.current;
    setPhase({ kind: "embedding" });
    try {
      const vector = await embedTextInBrowser(t);
      if (g !== gen.current) return;
      setQuery({ text: t, vector, tags });
    } catch (err) {
      if (g === gen.current) setPhase({ kind: "model-error", message: err instanceof Error ? err.message : String(err) });
    }
  };

  const decide = (card: VibeCard, d: "like" | "pass") => {
    if (card.decision === d || out.has(card.id)) return;
    const was = card.decision;
    const likes = (d === "like" ? 1 : 0) - (was === "like" ? 1 : 0);
    if (likes) onLikedDelta(likes);
    onDecided(card, d);
    announce(`${d === "like" ? "Liked" : "Passed"} ${heading(card)}.`);
    decidedHere.current.add(card.id);
    setOut((m) => new Map(m).set(card.id, d));
    setTimeout(() => setOut((m) => (m.get(card.id) === d ? new Map(m).set(card.id, "gone") : m)), 180);
    void saveDecision(card.id, d).then((r) => {
      if (r.outcome !== "failed" || !r.final || r.confirmed === d) return;
      // Not saved: the card comes back where it was, as the server has it.
      decidedHere.current.delete(card.id);
      setOut((m) => {
        const n = new Map(m);
        n.delete(card.id);
        return n;
      });
      const back = (r.confirmed === "like" ? 1 : 0) - (d === "like" ? 1 : 0);
      if (back) onLikedDelta(back);
      onDecided(card, r.confirmed);
      onToast("Couldn't save that. The apartment is back. Try again.");
    });
  };

  const shown = ranked?.units.filter((u) => out.get(u.id) !== "gone") ?? [];
  const busy = phase.kind === "embedding" || phase.kind === "ranking";

  return (
    <div className="vibe">
      <form className="vibe-bar" role="search" onSubmit={(e) => void submit(e)}>
        <label className="vibe-input glass-inset">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            aria-label="Describe the place you want"
            placeholder="Describe the place you want, e.g. high rise, large windows"
            value={text}
            onChange={(e) => setText(e.target.value)}
            enterKeyHint="search"
          />
        </label>
        <button type="submit" className="glass-button vibe-go" disabled={busy}>
          Find matches
        </button>
      </form>
      <div className="vibe-controls">
        {collectionPicker}
        <label className="filter-pill glass-inset">
          <select
            aria-label="How many matches"
            value={k}
            onChange={(e) => setK(Number(e.target.value) as VibeK)}
          >
            {VIBE_KS.map((n) => (
              <option key={n} value={n}>
                Top {n}
              </option>
            ))}
          </select>
        </label>
        {filtersButton}
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={showLiked}
          onClick={() => setShowLiked(!showLiked)}
        >
          <span className="switch-track" aria-hidden="true">
            <span className="switch-thumb" />
          </span>
          Show liked
        </button>
        {onIncludeRooms && <IncludeRoomsSwitch on={includeRooms} onChange={onIncludeRooms} />}
      </div>
      {filtersPanel}

      {phase.kind === "prompt" && (
        <p className="vibe-prompt" role="alert">
          Describe the place you want, or pick a collection
        </p>
      )}
      {phase.kind === "idle" && (
        <EmptyPanel title="Find apartments by feel">
          <p>
            Describe what you want in a few words, like “high rise, large windows”. The closest
            matches come first, judged from their photos and ads.
          </p>
          <p className="muted">Like and Pass work as usual and never change the order.</p>
        </EmptyPanel>
      )}
      {phase.kind === "embedding" && model.state !== "ready" && <ModelLoading />}
      {phase.kind === "model-error" && (
        <div className="listings-panel glass" role="alert">
          <h2>Vibe search couldn't load.</h2>
          <button className="glass-button pill-button" onClick={() => void submit()}>
            Try again
          </button>
          {/* A stall or timeout has nothing more to say than the heading. */}
          {phase.message !== LOAD_FAILED_MESSAGE && (
            <details className="run-details">
              <summary>Details</summary>
              <p>{phase.message}</p>
            </details>
          )}
        </div>
      )}
      {phase.kind === "rank-error" && (
        <div className="listings-panel glass" role="alert">
          <h2>Couldn't rank your apartments.</h2>
          <p>Check your connection and try again.</p>
          <button className="glass-button pill-button" onClick={() => query && void rank(query)}>
            Try again
          </button>
          <details className="run-details">
            <summary>Details</summary>
            <p>{phase.message}</p>
          </details>
        </div>
      )}
      {(phase.kind === "ranking" || (phase.kind === "embedding" && model.state === "ready")) && (
        <div className="short-grid" aria-busy="true" aria-label="Finding matches">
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
      )}
      {phase.kind === "ready" && ranked && query && (
        <>
          {ranked.units.length === 0 ? (
            filtered ? (
              <EmptyPanel title="No apartments match these filters.">
                <button className="glass-button pill-button" onClick={onClearFilters}>
                  Clear filters
                </button>
              </EmptyPanel>
            ) : (
              <EmptyPanel title="Nothing to rank yet">
                <p>Apartments are ranked once their photos or ads have been looked at. More are added each night.</p>
              </EmptyPanel>
            )
          ) : (
            <>
              <p className="vibe-summary muted">
                {query.text ? `Best matches for “${query.text}”` : "Best matches"} ·{" "}
                {`${shown.length.toLocaleString("en-US")} of ${ranked.total.toLocaleString("en-US")} ranked`}
              </p>
              <div className="short-grid">
                {shown.map((u) => {
                  const o = out.get(u.id);
                  return (
                    <VibeResultCard
                      key={u.id}
                      card={u}
                      centerLabel={centerLabel}
                      center={center}
                      leaving={o === "like" || o === "pass" ? o : undefined}
                      onDecide={decide}
                    />
                  );
                })}
              </div>
              {shown.length === 0 && <p className="short-end muted">You've decided on every match. Try another description.</p>}
            </>
          )}
        </>
      )}
    </div>
  );
}
