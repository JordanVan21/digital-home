# Apartment Hunting MVP: Design

**Date:** 2026-12-22
**Executive:** Jeffrey (project owner; approves work as Done, merges PRs to `main`)
**Orchestrator:** Claude (task decomposition, Linear tickets, agent team management)
**Status:** Draft for approval

## 1. Intent

Digital Home becomes a tool for moving: find apartments that fit your needs, decide which ones are good for you, tour the ones you like in 3D, and get an AI interior designer's take on how you would live there.

The first user is the executive. They are apartment hunting for a **move around June 2027**. Their search: rentals **within a 25-mile radius of Fremont, CA**, **under $3,000/month**. They expect the places they want to be mostly in **San Jose**, so city is shown prominently and filterable, but nothing in the radius is excluded for being outside San Jose. That real search is the MVP's acceptance test. If the tool helps them make that decision, the MVP works.

Timeline: months, not weeks, so components are built in order (§7.3). The scraper should be in daily use well before spring 2027 so it accumulates listing history ahead of peak search time.

Metrics and optimization are explicitly out of scope. The goal is a working end-to-end MVP.

## 2. The MVP journey

1. **Search.** The user sets criteria: center point (default Fremont), radius in miles (default 25), max rent (default $3,000), optional beds/baths. Saved as a search.
2. **Scrape daily.** A scheduled job runs once a day and collects *every* listing on the supported sources that satisfies the criteria, deduplicated across sources and across days.
3. **Review.** The user goes through new listings one at a time (photos, price, address, city, beds/baths, sqft, distance from Fremont, source link) and marks each **Like** or **Pass**. Liked listings form a shortlist. Decisions can be changed.
4. **Reconstruct.** On any listing (liked or not) the user can click **Build 3D home**. A background job rebuilds the apartment's layout.
5. **Tour.** The reconstructed apartment opens as a whole-apartment overhead ("dollhouse") view; clicking a room goes into that room in the existing editor. No first-person walking.
6. **Design.** The style explorer furnishes the whole apartment in a chosen style, explains its choices, and the user revises by chatting. The user's own furniture (optional list) is placed first.

## 3. Goals, non-goals, anti-goals

**Goals**
- Steps 1–6 work end to end on real listings from the executive's search.
- Each component works and is testable on its own.
- Built by a role-based agent team, tracked in Linear, verified by testing agents driving the real app.

**Non-goals (MVP)**
- Look-alike reconstruction (photoreal copy of the real unit). See Backlog.
- First-person walkthrough.
- Commute *time* (traffic-aware routing). Straight-line distance is the MVP filter.
- Budget/purchase timeline.
- App-side ranking/recommendation of listings. The user decides.
- Success metrics or optimization.

**Anti-goals (failure even if it "works")**
- Silently missing matching listings from a supported source, or showing listings that violate the criteria, without saying so.
- Showing the same apartment several times because it was reposted or appears on several sites.
- Presenting an estimated layout as if it came from a real floor plan.
- A designer that ignores the user's own pieces or places furniture that does not exist.
- Breaking the existing LiDAR scan → sandbox flow, or Jordan's live data in the shared database.

## 4. Constraints

- **Repo:** `JordanVan21/digital-home`, shared with collaborator Jordan. pnpm monorepo, TypeScript strict, Vite/React/R3F web app, Supabase backend, existing worker and planner server. Build on these.
- **Git:** feature branches, pushed; one PR per Linear issue (or tight group). The executive merges to `main`. `AGENTS.md` is rewritten for this workflow; its old merge-era rules ("never push") no longer apply.
- **Database:** full freedom in the shared Supabase project `digital-home` (`synyznfvklhsosnaivno`): new tables, columns, indexes, functions, extensions. Every change ships as a migration file in `supabase/migrations/` and is applied with `supabase db push --linked` (CLI is linked and authenticated; no password needed). RLS on every user-facing table.
  - **Existing drift:** the live DB has four migrations not in the repo (2026-10-19 → 10-22: budget plans, milestones, scan appearance). First DB task: `supabase migration fetch` them into the repo so pushes don't conflict. Do not drop or rewrite those objects.
  - Test data written by testing agents is tagged (dedicated test account) so it can be wiped.
- **Processes:** scraping and listing reconstruction run in a **new process** (`apps/listings-worker` or similar), separate from Jordan's scan worker, which must remain "one instance at a time".
- **Secrets:** `.env` stays untracked. Never ship keys to the browser bundle.
- **AI spend:** in-app AI (photo/floor-plan reading, layout estimation, designer) uses the existing DeepSeek key (`deepseek-flash` handles images). Browser-based scraping uses the executive's Claude subscription. No new paid services without approval.
- **Scraping ethics:** traditional (no AI) wherever it works; polite rate limits; no CAPTCHA solving; no scraping behind logins other than the executive's own browser session.
- `CONTRACTS.md` stays authoritative for data shapes (`RoomShell`, `SceneSpec`, `AssetSpec`). The scene-engine purity rule holds.

## 5. Approaches considered

| | Approach | Trade-off | |
|---|---|---|---|
| **A** | **Extend the existing monorepo.** New listings worker writes to new Supabase tables; reconstruction emits the existing house/room format; web app gets Listings/Review screens and a house view. | Most reuse (engine, auth, catalog, planner). Touches the shared DB. | **Chosen** |
| B | Separate local Python scraper with SQLite, file export into the app. | Isolated, but splits the product; the listing → tour → design path needs the bridge anyway. | Rejected |
| C | Claude does everything each time (browse, extract, rebuild). | Flexible but slow, non-deterministic, hard to test, costly in usage. | Rejected |

## 6. Design

### 6.1 Listing scraper (priority 1)

**Sources and methods**

| Source | Method |
|---|---|
| Craigslist (SF Bay: South Bay + East Bay subareas covering the radius) | Traditional HTTP + HTML/JSON parsing; Playwright fallback. First source. |
| Zillow rentals | Spike traditional methods first. If blocked: Claude in Chrome. |
| Apartments.com | Same rule. |

Each source is an **adapter** returning `RawListing`s; one normaliser maps them to `Listing`. The spike outcome for each blocked source is recorded on its Linear issue.

**Daily schedule.** One scheduled run per day for every active search:
- Traditional adapters run from the listings worker on a daily schedule.
- Claude-in-Chrome adapters need the executive's Mac awake, Chrome open, and the Claude in Chrome extension connected. A macOS `launchd` job (plus a scheduled wake) runs `claude -p --chrome` with a checked-in scrape prompt/skill; it writes JSON the normaliser ingests. This draws on the subscription's Agent SDK credit. If Chrome or the Mac isn't available, the run is recorded as skipped with a reason, not silently missed. A manual `/scrape` command does the same on demand.
- Each run records per-source counts: found, new, updated, duplicates merged, filtered out by reason, parse failures.

**Location and distance.** Coordinates come from the listing itself where available (Craigslist and most sites embed lat/lon); otherwise a keyless geocoder (US Census Geocoder, Nominatim fallback, cached, rate-limited). Distance is straight-line (haversine) miles from the search center. Listings with no resolvable location are kept and flagged "location unknown", never dropped. City is derived from the address/geocode and shown on every card.

**Filtering.** Price, beds/baths and area are applied at the source where possible (to keep runs small) and re-checked after normalisation. Price must be monthly rent; listings with unparseable price are flagged, not dropped.

**Dedup (must be efficient; listings repost constantly).** Two layers:
1. **Same source, same post:** upsert on `(source, source_listing_id)`. Reposts with new IDs fall through to layer 2.
2. **Same unit across posts/sites:** a deterministic **fingerprint** (normalised street address + unit, or rounded lat/lon + beds + baths when no unit) stored with a unique index, so most matches are one index lookup at insert time. Near-misses (no address, slightly different price/sqft) go through a cheap candidate query (same beds/baths, within ~100 m via a geo index, price within ~10%) plus a perceptual hash of the first photos. Matches merge into one **unit** with several **postings**. Reviews attach to the unit, so a Pass survives reposts.

The builder chooses exact thresholds and indexes (e.g. PostGIS or `earthdistance`, `pg_trgm`). Dedup is tested with real repost samples.

**Freshness.** Each run updates seen postings, marks postings not seen for N days as "possibly gone" (never deleted), and surfaces new units as unreviewed. Price changes are kept as history.

### 6.2 Review UI

A Listings area in the web app:
- saved searches with editable criteria;
- last-run summary per source (including skipped runs);
- review mode: one unit at a time, photos, key facts, city, distance, all postings/sources, Like/Pass with keyboard shortcuts;
- shortlist of liked units; filter by city (San Jose prominent), price, distance; "show passed";
- "Build 3D home" on every unit.

Visual design follows the existing translucent, minimal look.

### 6.3 Reconstruction (layout tour)

Input: a listing's floor-plan image if present, plus photos, beds/baths and sqft.

- **Floor-plan path:** detect a floor-plan image among the photos; extract walls, doors, windows and room labels (open-source floor-plan model such as a CubiCasa5k-based pipeline, or a vision LLM; builder's call after a spike); scale from listed sqft or labelled dimensions.
- **Estimate path:** no floor plan → a vision LLM reads photos and facts and produces a room program (rooms, approximate sizes, adjacency); a deterministic layout generator turns it into geometry.
- **Output:** one `houses` row with `rooms` (valid `RoomShell`, empty `SceneSpec`, `placement` set so rooms fit together in house space), linked to the listing unit, with provenance (`floor_plan` | `estimated`) and confidence. The UI labels estimated layouts clearly.
- Runs as a job in the listings worker; status visible in the UI.

### 6.4 3D tour

New in the web app:
- **House view:** all rooms of a house assembled via `rooms.placement` in one overhead/dollhouse scene with orbit camera, room labels and dimensions.
- **Click a room** → opens that room in the existing single-room editor; a back control returns to the house view.

Changes to the existing editor must be additive. Jordan's scanned rooms must still open and edit as before.

### 6.5 Style explorer: furnish the whole apartment

Built on the existing aesthetic planner loop (brief → composition → deterministic placement → validation → rendered views → critique → bounded repair), extended from one room to all rooms of a house.

- **Input:** chosen or described style, household notes, and the optional **"furniture I own"** list (name, category, dimensions). Owned pieces are placed first and never replaced. Each uses the closest catalog model scaled to the given dimensions; if nothing is close, a labelled box at those dimensions.
- **Output:** every room furnished with real catalog models, a plain-language explanation per room, a change list.
- **Revise by chat:** natural-language instructions re-run the planner on the current proposal.
- **Accept** saves one named **house design** spanning all rooms (a grouping over per-room designs or a new table; DB agent's call). The reconstructed original stays intact.

### 6.6 Data (names are the DB agent's call)

- `listing_searches`: owner, criteria (center lat/lon + label, radius miles, max rent, beds/baths), active flag.
- `listing_units`: the deduplicated apartment: fingerprint (unique), address, city, lat/lon (geo-indexed), beds, baths, sqft, current price, status, first/last seen.
- `listing_postings`: one per source post: source, source_listing_id (unique per source), unit_id, url, title, price, photos, raw payload, first/last seen.
- `listing_price_history`.
- `listing_reviews`: owner × unit → like / pass, timestamp.
- `scrape_runs`: per search × source × day: status (ok / skipped / failed), counts, errors.
- Link `listing_units` → reconstructed `houses`, with provenance + confidence.
- `owned_furniture`: owner's pieces with dimensions.
- House-level design grouping (§6.5).

## 7. How we work

### 7.1 Agent team

Each role is a Claude Code subagent in `.claude/agents/<role>.md` with its own system prompt (scope, files it owns, definition of done, required checks, what it must never do). Prompts are versioned and improved when an agent underperforms.

| Role | Owns |
|---|---|
| **backend** | listings worker, source adapters, normaliser, dedup logic, geocoding, scheduling, reconstruction jobs, planner-server changes |
| **frontend** | web app screens, state, house view, editor integration |
| **design** | visual and interaction design of new screens, consistency with existing UI, UX review of frontend work |
| **db** | migrations (including fetching drift), indexes, RLS, typed access layer, data integrity, test-data hygiene |
| **testing** | drives the real running app and real data as a user (browser automation), checks acceptance criteria, writes repro steps, files bugs; never fixes the code it tests |

The orchestrator does not write product code. It decomposes, tickets, dispatches, reviews results, and runs the loop.

### 7.2 Linear workflow

Team **Agents** (AGE), one project for this MVP with milestones M1–M5. Linear is the source of truth. Check existing issues before creating; break features into independently actionable issues with acceptance criteria and dependencies; In Progress before implementation; record significant decisions on the issue; unrelated bugs get their own issues; run relevant tests before review; attach PR link and verification results; move finished work to **In Review**. **Done is reserved for the executive's approval.**

### 7.3 Loop

For each milestone: decompose → issues → implement (role agents, in parallel where independent, each in an isolated worktree/branch) → automated checks (typecheck, lint, unit, browser tests) → testing agents drive the running app against acceptance criteria → bugs become issues → fix → In Review with evidence → executive review. Worktrees are removed when their branch is merged or abandoned.

**Milestones (in order):**
- **M1 Scraper:** DB foundation (drift fetch, listing tables), Craigslist adapter, dedup, geocoding/distance, daily schedule, Review UI. Then Zillow/Apartments.com (traditional spike → Claude in Chrome).
- **M2 Reconstruction.**
- **M3 House tour.**
- **M4 Whole-apartment style explorer.**
- **M5 End-to-end hardening** on the executive's real search.

**Check-ins:** end of each milestone, and whenever a decision is the executive's (spend, scope, external accounts).

## 8. Left to the builder

Exact table/column names, geo extension choice, dedup thresholds, geocoder fallback order, floor-plan extraction method (after spike), layout generator details, UI layout within the existing visual language, test tooling.

## 9. Calls the orchestrator made (check these)

- Claude-in-Chrome sources run daily via `launchd` + `claude -p --chrome` on the executive's Mac; skipped runs are recorded.
- Owned furniture without a catalog match: closest model scaled, else labelled box.
- Listing jobs run in a new process separate from Jordan's scan worker.
- Reviews attach to the deduplicated unit, not the posting.
- Executive merges PRs to `main`; agents push branches only.

## 10. Backlog

- **Look-alike tour:** reconstruct a listing so it looks like the real unit (finishes, kitchen, light) from listing photos. Research-grade; revisit after MVP.
- Commute time with traffic (needs a maps key).
- Notifications for new matching listings.
- First-person walkthrough.
- Budget/purchase timeline for a design.
