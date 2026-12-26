import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { House } from "lucide-react";
import { supabase } from "../state/cloud";
import { usePanelTheme } from "../uiTheme";
import { CloudAccount, CloudSignInForm } from "../components/CloudAccount";
import { listMySearches, listUnits, type SavedSearch, type UnitCard } from "./data";
import { ReviewDeck, type DeckHandle } from "./ReviewDeck";
import { resetSaveQueue, saveDecision, settled } from "./saveQueue";
import { Shortlist } from "./Shortlist";
import { SearchEditor, SearchForm } from "./SearchEditor";
import { RunStatus, useRuns } from "./RunSummary";
import { ErrorPanel, IncludeRoomsSwitch, Toast } from "./ui";
import { useIncludeRooms } from "./useIncludeRooms";
import { VibeView } from "./vibe/VibeView";
import {
  FiltersButton,
  FiltersPanel,
  NO_RULE_FILTERS,
  ruleUnitFilters,
  useFilterOptions,
  useRuleFilters,
} from "./FiltersPanel";
import "./listings.css";

type Tab = "review" | "shortlist" | "vibe";
const readTab = (): Tab => {
  const t = new URLSearchParams(window.location.search).get("listings");
  return t === "shortlist" || t === "vibe" ? t : "review";
};
const writeTab = (tab: Tab) => {
  const url = new URL(window.location.href);
  url.search = tab === "review" ? "?listings" : `?listings=${tab}`;
  history.replaceState(null, "", url);
};

function Brand() {
  return (
    <a className="brand" href="/" aria-label="House: back to your room">
      <House size={22} strokeWidth={1.8} />
      <span>House</span>
    </a>
  );
}

/** Signed in: one search, its deck, shortlist, editor and daily-check status. */
function SignedIn({ viewer }: { viewer: string }) {
  const [searches, setSearches] = useState<SavedSearch[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  // Bumped when the saved search changes: the deck and shortlist start over from the server.
  const [reloadKey, setReloadKey] = useState(0);
  const load = useCallback(async (): Promise<boolean> => {
    setError(null);
    try {
      setSearches(await listMySearches());
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  const dismiss = useCallback(() => setToast(null), []);

  const header = (extra?: React.ReactNode) => (
    <header className="listings-header glass">
      <Brand />
      {extra ?? <span className="spacer" />}
      <CloudAccount purpose="listings" />
    </header>
  );

  if (error)
    return (
      <>
        {header()}
        <main className="listings-content">
          <ErrorPanel message={error} onRetry={() => void load()} />
        </main>
      </>
    );
  if (!searches)
    return (
      <>
        {header()}
        <main className="listings-content">
          <p className="listings-loading muted">Loading…</p>
        </main>
      </>
    );
  if (searches.length === 0)
    return (
      <>
        {header()}
        <main className="listings-content">
          <div className="listings-panel glass setup-panel">
            <h2>Set up your apartment search</h2>
            <p>
              Pick where you're moving and your budget. We'll look for apartments
              that fit.
            </p>
            <SearchForm
              search={null}
              submitLabel="Save search"
              onSaved={() => void load()}
            />
          </div>
        </main>
        <Toast message={toast} onDismiss={dismiss} />
      </>
    );
  return (
    <Main
      viewer={viewer}
      search={searches[0]}
      header={header}
      onSearchSaved={async () => {
        const ok = await load();
        // Decisions still being saved finish first, so the reload sees them.
        await settled();
        // A failed reload shows the error panel (with Retry); no "updated" toast.
        if (!ok) return;
        setReloadKey((k) => k + 1);
        setToast("Search saved. Your apartments are updated; new ones arrive with the next daily check.");
      }}
      reloadKey={reloadKey}
      toast={toast}
      setToast={setToast}
      dismiss={dismiss}
      message={message}
      setMessage={setMessage}
    />
  );
}

function Main({
  viewer,
  search,
  header,
  onSearchSaved,
  reloadKey,
  toast,
  setToast,
  dismiss,
  message,
  setMessage,
}: {
  viewer: string;
  search: SavedSearch;
  header: (extra?: React.ReactNode) => React.ReactNode;
  onSearchSaved: () => Promise<void>;
  reloadKey: number;
  toast: string | null;
  setToast: (t: string | null) => void;
  dismiss: () => void;
  message: string;
  setMessage: (m: string) => void;
}) {
  const [tab, setTabState] = useState<Tab>(readTab);
  // The Vibe tab stays mounted once opened, so its matches survive a look at another tab.
  const [vibeOpened, setVibeOpened] = useState(tab === "vibe");
  const setTab = (t: Tab) => {
    setTabState(t);
    writeTab(t);
    if (t === "vibe") setVibeOpened(true);
  };
  const [left, setLeft] = useState<number | null>(null);
  const [liked, setLiked] = useState<number | null>(null);
  const [includeRooms, setIncludeRooms] = useIncludeRooms();
  // Rule filters (AGE-52): one value shared by Review and Shortlist, remembered per account.
  const [ruleFilters, setRuleFilters] = useRuleFilters(viewer);
  const rule = useMemo(() => ruleUnitFilters(ruleFilters), [ruleFilters]);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filterOptions = useFilterOptions(search.id, includeRooms, filtersOpen, reloadKey);
  const clearRuleFilters = useCallback(() => setRuleFilters(NO_RULE_FILTERS), [setRuleFilters]);
  const filtersButton = (id: string) => (
    <FiltersButton
      filters={ruleFilters}
      open={filtersOpen}
      onToggle={() => setFiltersOpen((o) => !o)}
      controls={id}
    />
  );
  const filtersPanel = (id: string) =>
    filtersOpen && (
      <FiltersPanel
        id={id}
        filters={ruleFilters}
        onChange={setRuleFilters}
        options={filterOptions.options}
        optionsError={filterOptions.failed}
        onRetryOptions={filterOptions.retry}
      />
    );
  const deck = useRef<DeckHandle>(null);
  const { runs, failed, reload, refreshIfOld } = useRuns(search.id);
  useEffect(() => {
    let live = true;
    listUnits(search.id, { decision: "like", ...(includeRooms ? { includeRooms } : {}) }, { limit: 1 })
      .then((p) => live && setLiked(p.total))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [search.id, includeRooms, reloadKey]);
  const likedDelta = useCallback(
    (d: number) => setLiked((n) => (n === null ? n : Math.max(0, n + d))),
    [],
  );
  const reviewAgain = useCallback(
    (card: UnitCard) => {
      // `card.decision` is what the card showed when "Review again" was pressed.
      const wasLiked = card.decision === "like";
      deck.current?.requeue(card);
      if (wasLiked) likedDelta(-1);
      void saveDecision(card.id, null).then((r) => {
        // Only the last save for it decides; the deck then matches the server.
        if (r.outcome === "failed" && r.final)
          deck.current?.reconcile(card, r.confirmed, "Couldn't change that. Try again.");
      });
    },
    [likedDelta],
  );

  return (
    <>
      {header(
        <>
          <div className="listings-tabs" role="tablist" aria-label="Apartments">
            <button
              role="tab"
              aria-selected={tab === "review"}
              onClick={() => setTab("review")}
            >
              Review
              {left ? <span className="tab-count">{left.toLocaleString("en-US")}</span> : null}
            </button>
            <button
              role="tab"
              aria-selected={tab === "shortlist"}
              onClick={() => setTab("shortlist")}
            >
              Shortlist
              {liked !== null && <span className="tab-count">{liked.toLocaleString("en-US")}</span>}
            </button>
            <button
              role="tab"
              aria-selected={tab === "vibe"}
              onClick={() => setTab("vibe")}
            >
              Vibe
            </button>
          </div>
          <span className="spacer" />
          <SearchEditor
            search={search}
            onSaved={() => void onSearchSaved()}
          />
          <RunStatus
            runs={runs}
            failed={failed}
            onRetry={() => void reload()}
            onOpen={refreshIfOld}
          />
        </>,
      )}
      <main className="listings-content">
        <div hidden={tab !== "review"} role="tabpanel" aria-label="Review">
          <div className="deck-filters">
            {filtersButton("filters-review")}
            <IncludeRoomsSwitch on={includeRooms} onChange={setIncludeRooms} />
          </div>
          {filtersPanel("filters-review")}
          <ReviewDeck
            key={reloadKey}
            ref={deck}
            searchId={search.id}
            centerLabel={search.center.label}
            center={search.center}
            active={tab === "review"}
            likedCount={liked}
            includeRooms={includeRooms}
            filters={rule}
            onClearFilters={clearRuleFilters}
            runs={runs}
            runsFailed={failed}
            reloadRuns={() => void reload()}
            onLeft={setLeft}
            onLikedDelta={likedDelta}
            onToast={setToast}
            announce={setMessage}
            onSeeShortlist={() => setTab("shortlist")}
          />
        </div>
        {tab === "shortlist" && (
          <div role="tabpanel" aria-label="Shortlist">
            <Shortlist
              key={reloadKey}
              searchId={search.id}
              centerLabel={search.center.label}
              center={search.center}
              likedTotal={liked}
              includeRooms={includeRooms}
              onIncludeRooms={setIncludeRooms}
              ruleFilters={rule}
              filtersButton={filtersButton("filters-shortlist")}
              filtersPanel={filtersPanel("filters-shortlist")}
              onClearRuleFilters={clearRuleFilters}
              onToast={setToast}
              onLikedDelta={likedDelta}
              onReviewAgain={reviewAgain}
              onStartReviewing={() => setTab("review")}
            />
          </div>
        )}
        {vibeOpened && (
          <div hidden={tab !== "vibe"} role="tabpanel" aria-label="Vibe">
            <VibeView
              key={reloadKey}
              searchId={search.id}
              centerLabel={search.center.label}
              center={search.center}
              active={tab === "vibe"}
              includeRooms={includeRooms}
              onIncludeRooms={setIncludeRooms}
              filters={rule}
              filtersButton={filtersButton("filters-vibe")}
              filtersPanel={filtersPanel("filters-vibe")}
              onClearFilters={clearRuleFilters}
              // Task 8: collectionPicker={<CollectionPicker …/>} collection={chosen}
              onDecided={(card, d) => deck.current?.decidedElsewhere(card, d)}
              onLikedDelta={likedDelta}
              onToast={setToast}
              announce={setMessage}
            />
          </div>
        )}
      </main>
      <p className="visually-hidden" aria-live="polite">
        {message}
      </p>
      <Toast message={toast} onDismiss={dismiss} />
    </>
  );
}

/** Route root for `/?listings`: sign-in gate, then the signed-in view. */
export default function ListingsView() {
  const theme = usePanelTheme((s) => s.theme);
  useEffect(() => {
    document.documentElement.dataset.uiTheme = theme;
  }, [theme]);
  const [user, setUser] = useState<string | null | undefined>(undefined);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 400);
    void supabase.auth
      .getSession()
      .then(({ data }) => setUser(data.session?.user.id ?? null))
      .catch(() => setUser(null));
    const { data } = supabase.auth.onAuthStateChange((_e, session) =>
      setUser(session?.user.id ?? null),
    );
    return () => {
      clearTimeout(t);
      data.subscription.unsubscribe();
    };
  }, []);

  // Confirmed decisions belong to one account: signing out or switching forgets them, so a
  // failed save never reconciles to the previous user's Like/Pass (review minor 6).
  const lastUser = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (user === undefined) return;
    if (lastUser.current !== undefined && lastUser.current !== user) resetSaveQueue();
    lastUser.current = user;
  }, [user]);

  return (
    <div className="listings">
      {user === undefined ? (
        <>
          <header className="listings-header glass">
            <Brand />
          </header>
          <main className="listings-content">
            {slow && <p className="listings-loading muted">Loading…</p>}
          </main>
        </>
      ) : user === null ? (
        <>
          <header className="listings-header glass">
            <Brand />
            <span className="spacer" />
            <CloudAccount purpose="listings" />
          </header>
          <main className="listings-content">
            <div className="listings-panel glass signin-panel">
              <h2>Sign in to see your apartments</h2>
              <p>Your search, likes and passes are saved to your account.</p>
              <CloudSignInForm
                purpose="listings"
                showIntro={false}
                onSignedIn={() => undefined}
              />
            </div>
          </main>
        </>
      ) : (
        <SignedIn key={user} viewer={user} />
      )}
    </div>
  );
}
