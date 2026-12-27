# Apartment List → 3D: Design

Status: draft for executive approval (2026-12-26)
Supersedes the input side of `docs/superpowers/plans/2026-12-23-m2-reconstruction.md` (M2). Its PlanIR → geometry back end is reused.

## 1. Intent

The executive is pivoting Digital Home away from running its own listing search, which was the scraper plus vibe search (now shelved, with idea AGE-61 parked). The new flow:

1. The executive finds apartments on **Apartment List** themselves.
2. They paste a listing link into Digital Home, and it lands in their **space**.
3. Digital Home rebuilds that building's **studio and 1-bed floor plans** as 3D apartments: walls, doors, windows, fixtures, finishes, and **furniture placed the way the listing's isometric renders show it**.
4. They tour and edit the apartments in the existing 3D editor.

**Why:** 3D visualization is the part of the project that's worth building. Searching is better done on Apartment List.

**Success:** a pasted link becomes, within a few minutes, one 3D apartment per studio or 1-bed plan. The rooms are the right shape and roughly the right size. The finishes look like the listing photos and the furniture is placed sensibly. The executive can walk through each apartment and rearrange it.

**Anti-goals:**
- Presenting a guess as a floor plan. Every apartment shows its provenance and a confidence.
- Building our own search, and scraping beyond the single pasted page.
- Spending API money. Both AI roles run on the executive's existing subscriptions.
- Changing or breaking the existing room-scanner flow or the editor.

## 2. Scope

**In scope:**
- Link intake.
- A "space" listing saved buildings.
- Plan selection (studio and 1-bed only).
- The structure pass.
- Deterministic geometry.
- The realism pass, covering finishes, fixtures and furniture.
- Placement through the scene engine.
- Opening the result in the editor.
- A Claude-vs-Codex comparison that picks the model for each role.

**Out of scope:**
- Other sites. Apartment List only for now; the intake design leaves room for more later.
- 2-bed and larger plans. They're listed, but not built.
- The style explorer and AI interior designer, which is a later milestone.
- Photo-only estimates for buildings without a floor plan. The listing is saved and marked "No floor plan to rebuild".
- Mobile app changes.

## 3. Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| **M2 pipeline + model chosen by a Claude-vs-Codex test, split into a structure role and a realism role** | A small evaluation step up front. Each role gets the model that's best at it, and both are paid by existing subscriptions. | **Chosen** (executive) |
| M2 with DeepSeek only | Fastest to start, but untested on Apartment List plans, and earlier prototypes needed heavy clean-up. The executive expects it can't compete. | Rejected |
| A commercial floor-plan-to-3D service | Possibly the best geometry, but paid, sends listings to a third party, and is awkward to map into our RoomShell/SceneSpec. | Rejected |
| Intake through a third-party Apartment List API (Anysite/Apify) | Paid, and in a grey area of Apartment List's terms. There's no official API. | Rejected |
| Intake through a browser extension button | Smoothest flow, but more to build and needs careful extension permissions. | Later |

**Intake: import the executive's Apartment List shortlist** (executive, 2026-12-26; replaces paste-a-link). The executive already saves buildings to their Apartment List shortlist (`/shortlist`, 13 saved at the time). The locked-down Chrome scraper reads that page in the executive's signed-in Chrome, then each saved building's page (`/shortlist/p<id>`, the site's own paths). It is read-only: no clicks, no typing, and JavaScript only as a reviewed fixed snippet.

## 4. Design

### 4.1 Intake

> **Updated 2026-12-26 (executive): import the shortlist instead of pasting links.**
> - An "Import my Apartment List shortlist" action, or a sync, reads `/shortlist` and the `/shortlist/p<id>` building pages in the executive's signed-in Chrome.
> - Each saved building becomes a saved listing in the space. Re-syncing adds new saves and marks removed ones.
> - Exploration found that the read tools never expose image URLs and that floor plans appear only after clicking a unit. Whether floor-plan URLs can be read without clicks, from the page's embedded data via a fixed read-only snippet, is being tested.
> - If they can't, the fallback is that the executive drags floor-plan images in by hand.
> - The paste-a-link text below stays only as the per-page fetch mechanics.

- The app gets an "Add from Apartment List" box. The executive pastes a link.
- Validation: only `https://www.apartmentlist.com/…` listing URLs are accepted. Anything else gets a clear error.
- A row is created in `saved_listings` (new table, per user) with status `queued`.
- **Fetch.** A worker job on the Mac runs the existing Chrome sandbox (`claude -p --chrome`, from daily-scrape's scrape-listings infrastructure) with:
  - a new allowlisted host, `www.apartmentlist.com`;
  - a new skill section, "read one Apartment List listing", plus a fixed read-only snippet enforced byte for byte by the guard. This is the same mechanism as AGE-58. The snippet returns the page's embedded listing JSON, or the photo and floor-plan URLs on Apartment List's image hosts. Build it from the AGE-58 snippet pattern.
- **What it collects:**
  - building name and address;
  - every unit type: label, beds, baths, sqft range, rent range, and its floor-plan image URLs (2D and/or isometric render);
  - listing photos.
- The images are downloaded through `safeFetchImage` (https, public hosts, ≤10 MB) and stored in a private Storage bucket, `listing-media/<user_id>/<saved_listing_id>/…`, so later passes read local, stable copies.
- **How often:** one page per save, only when the executive asks. No crawling, and nothing is re-fetched unless they press "Refresh".
- **On a block:** a CAPTCHA or block page stops the job and shows "Apartment List blocked the page. Try again later or open it in Chrome once." Nothing is retried in a loop.


### 4.1a Exploration results (2026-12-26) and the floor-plan source (executive: option A)
- **Apartment List pages (signed-in Chrome, read-only):**
  - Your link is the match swiper. The shortlist is `/shortlist`, with 13 saved buildings. Building pages are `/shortlist/p<id>`.
  - The read tools expose facts and unit types, but never image URLs.
  - A fixed snippet found photos on `res.cloudinary.com/apartmentlist/…`.
  - The page data (`__NEXT_DATA__`, 78–94 KB) holds **no floor-plan images**, only disclaimers and feature flags. Plans load in a click-to-open modal. Some listings have none: Arioso shows only Apartment List's placeholder.
  - Each building lists its **own website**.
- **Floor plans come from the building's own website (option A).**
  - Legacy Fountain Plaza (`fountainplazaapartments.com`) publishes every plan publicly, fetchable with plain HTTP: six 1-bed plans as clean 2D drawings with room labels, dimensions, door swings, closets and labelled fixtures.
  - The Laura's RentCafe/SecureCafe site returns 403 to plain HTTP, and in Chrome it never finished loading, which looks like a hidden bot check.
- **Order of attempts:** plain HTTP via `safeFetchImage` and the page fetch, then the signed-in Chrome sandbox (read-only, exact-snippet guard, allowlist limited to the building's site host), then **manual**. On a manual building, the card shows "Add floor plan" and the executive drags the image in.
- **Photos, facts and unit types** always come from Apartment List.
- **Task 1 sweeps all 13 shortlisted buildings** to measure how many get floor plans automatically. Their studio and 1-bed plans form the model-comparison test set.

### 4.2 The space

- A new top-level page, "My space", lists the saved buildings as cards: name, address, rent range, a photo, and the unit types with their build status.
- Studio and 1-bed unit types (beds ≤ 1) are queued for building automatically. Larger ones show "Not built (2+ bedrooms)".
- Each built unit opens in the 3D editor.

### 4.3 Structure pass (agent role 1)

- **Input:** one unit type's floor-plan image(s), plus its listed beds, baths and sqft as hints.
- **Output:** PlanIR, the M2 contract defined in M2 Task 1 (`packages/contracts/src/house.ts`):
  - rooms (type, polygon in plan coordinates);
  - doors and windows (position on the wall, width);
  - closets;
  - fixed fixtures: kitchen counter runs, sink, stove, fridge position, tub/shower, toilet, vanity;
  - a scale estimate (from printed dimensions if present, else from sqft);
  - a confidence and notes.
- **Geometry is deterministic** (M2 Tasks 2–4, pure `packages/reconstruct`):
  - clean-up (no overlaps or gaps, rooms connected, one 0.12 m wall between neighbours);
  - scale to sqft within ±15%;
  - RoomShells plus a HouseLayout.
- **Invalid output:** if the plan can't be made valid, the unit is marked "Couldn't read this floor plan" with the reason. Never an invalid shell.
- **Isometric renders** count as floor plans. If both a 2D plan and a render exist, the 2D plan is preferred for structure.

### 4.4 Realism pass (agent role 2)

- **Input:** the built rooms, given as a room list with sizes, door and window positions, and fixture positions; the floor-plan render; and the listing photos.
- **Output:**
  - **Finishes per room:** floor material (wood-look, carpet, tile, …), wall color, cabinet and counter style for kitchen and bath.
  - **Photo assignment:** which photo shows which room, when it can tell.
  - **Furniture list per room:** category, approximate position (in that room's coordinates or relative to walls), facing, and approximate size. Sources, in priority order: (1) furniture drawn in the render, (2) staged furniture visible in photos, (3) defaults by room type (bedroom: bed, nightstand, dresser; living room: sofa, coffee table, rug, TV stand; dining: table and chairs).
  - Each item records its source.
- The realism pass **never changes structure**: no walls, rooms or doors.

### 4.5 Placement and assets

- **Furniture** is mapped to the existing catalog (`packages/contracts/src/catalog.json`, 117 items) by category and closest size, then placed through `packages/scene-engine` (`applyOp`/`validateOp`: in bounds, no collisions, doors kept clear).
  - An item that can't be placed validly is nudged within a small search radius. Failing that, it's dropped and noted.
- **Catalog gaps:** the catalog has only 1 bed and **no fixtures** (no tub, toilet, sink, fridge or counters). The builder decides how to fill them:
  - fixed fixtures (counters, tub, toilet, sink, fridge, vanity) render as procedural geometry from the PlanIR fixture positions, with materials from the realism pass;
  - add a few free CC0/FurniMesh models for beds and nightstands if needed, following the catalog's licensing rules (`apps/web/public/models/LICENSES.md`).
- **Finishes** map to the editor's existing material settings for floors, walls and cabinets.

### 4.6 Model choice: Claude vs Codex comparison (first task)

- **Both run on subscriptions:**
  - Claude through headless `claude -p` on the executive's Claude plan, with images read via the Read tool from a temp directory.
  - Codex through the hardened `codex exec` argv from vibe T4: `--ignore-user-config`, shell/exec/plugins/browser disabled, read-only, a fresh temp directory, minimal env.
- **Sandbox, both models:** read-only access to that unit's images only, no shell, no web, strict Zod validation of the output, and session logs cleaned up (Codex logs are deleted as in T4).
- **Test set:** about 10 real Apartment List studio and 1-bed plans the executive picks or approves, mixing 2D drawings and isometric renders.
- **Structure scoring (objective):**
  - correct room count and types;
  - correct adjacency;
  - total area within 15% of the listing;
  - valid geometry after clean-up without heavy repair;
  - door and window count within ±1.
- **Realism scoring:** the executive picks between side-by-side renders for 3 units.
- **Each role keeps its winner;** they may differ.
- **Usage:** report usage per unit on each plan. If a role's winner would use more than about 5% of a usage window per unit, flag it before going live.

### 4.7 Jobs and status

- Builds run on the Mac (the listings worker) as an on-demand queue: `reconstruction_jobs`, one per unit type, with status `queued` → `structure` → `realism` → `placed` → `ready` | `failed`. A small watcher command runs while the app is in use.
- The executive starts it with `pnpm recon:watch`, or later through a launchd job the executive explicitly enables. The daily scrape job stays paused.
- The UI shows a per-unit progress chip and a plain-language error on failure, with "Try again".
- **Re-runs:** building the same unit type again updates the same house, keyed by saved listing, unit type and inputs hash. It never duplicates.

### 4.8 Resolved during the builder check (orchestrator's calls unless marked)

1. **The fetch spike comes first and gates everything.**
   - Task 1 runs the locked-down Chrome scraper on the executive's example links. It confirms what the page exposes: embedded JSON or image URLs, image hosts, floor-plan modal behaviour, block pages.
   - From that it writes the fixed snippet and the host allowlist.
   - If the data isn't reachable without clicks or logins, the fallback is that the executive drags the floor-plan and photo images into the saved listing by hand. Everything downstream works the same.
2. **The fixed-snippet guard is ported from AGE-58.** It lives on branch `age-chrome-galleries`, reviewed but unmerged and untested live. This project cherry-picks that guard mechanism and generalises it to an Apartment List snippet, then re-reviews it. Merging AGE-58's gallery phase isn't required.
3. **The M2 back end is built here.** Only its plan exists. This project includes M2 Tasks 1–4 (PlanIR contract, `packages/reconstruct`: clean-up, shells, assembly), extended with fixture and furniture fields. M2's DeepSeek front end and the photo-only estimate path are dropped from scope (anti-goal: no paid APIs; no plan means no build).
4. **Model harness.**
   - The hardened Codex runner is on main (vibe T4 / PR #6, `apps/listings-worker/src/tagMain.ts`, `codexLimits.ts`); reuse it.
   - Claude runs as `claude -p` with `--allowedTools Read(<tmpdir>/**)` only, `--disallowedTools Bash,WebFetch,WebSearch,Edit,Write`, cwd set to the temp dir and a JSON-only reply. The spike verifies that Read returns images in this mode.
   - **If neither model reaches the structure bar** (≥ 8 of 10 plans valid after clean-up with the right room count and area within 15%), the build stops after the comparison and the orchestrator reports to the executive before building the rest. No manual-correction UI in v1.
5. **The test set comes from the executive's example links.** Each building usually has several studio and 1-bed plans, so 3–4 buildings give about 10 plans.
   - The orchestrator labels ground truth by eye (room count and types, adjacency, door and window counts) and the executive spot-checks it.
   - The images stay out of git, in the private Storage bucket plus a git-ignored local cache. Unit tests use small synthetic plans.
6. **Data model.**
   - "My space" is a new concept that sits beside the shelved listings tables, which stay untouched.
   - New tables (additive):
     - `saved_listings` (user, source URL, building facts, status);
     - `saved_listing_units` (unit type, beds/baths/sqft/rent, plan image paths, `house_id`, `inputs_hash`);
     - `reconstruction_jobs`.
   - A built unit is an **existing `houses` + `rooms` row set** (`houses.user_id` = the executive). The existing editor-open path works unchanged.
   - `saved_listing_units.house_id` plus `inputs_hash` is the re-run key: same inputs, same house, updated in place.
7. **Furniture fidelity in v1:**
   - generic catalog furniture, matched by category and size;
   - procedural fixtures (counters, tub, toilet, sink, fridge, vanity) from PlanIR positions;
   - up to 6 added free models (e.g. a second and third bed style, nightstand, TV stand, dining set), licensed per `LICENSES.md`.
   - No runtime model generation. A poor match falls back to the closest catalog item, with a note.
8. **The builder runs in `apps/listings-worker`, never `apps/worker`.**
   - The UI shows "Builder isn't running. Start it with `pnpm recon:watch`" when queued jobs are older than 2 minutes with no heartbeat.
   - Usage limits are shared with the executive's own Claude/Codex sessions. A limit pauses the job as "Waiting for usage to reset" and it resumes automatically. The 5%-per-unit check stays.
9. **Tests.** Playwright runs on recorded page fixtures plus stubbed model replies. Real runs happen only in the manual 3-link acceptance.

## 5. Constraints

- **Additive migrations only.** RLS: users see only their own saved listings, jobs, media and houses. The service role is used only in the worker.
- **Data shapes:** RoomShell, SceneSpec and AssetSpec per `agent_docs/CONTRACTS.md` (meters, X right / Y up / Z forward, quaternions `[x,y,z,w]`, centred origin). Reconstructed rooms must render and edit like scanned ones.
- **The Chrome sandbox:**
  - `www.apartmentlist.com` is added to the URL guard's allowlist.
  - The JavaScript tool is allowed only with the reviewed fixed snippet (the AGE-58 mechanism).
  - Every existing safety rule stays.
  - One page per save.
- **AI roles:** subscription only (Claude and Codex), never paid APIs, never DeepSeek. Sandboxes as in §4.6.
- **Images:** never Google Places photos (terms). Only images from the pasted listing.
- **Provenance:** every unit shows "From the floor plan" with a confidence and per-room notes on where finishes and furniture came from.
- **Existing flows:** the scan flow, the editor and existing houses are unchanged.

## 6. Left to the builder

- Whether intake extends daily-scrape's Chrome infrastructure or gets a slimmer one-page runner (it must keep the same guard and sandbox).
- The exact PlanIR additions for fixtures and furniture (the M2 contract task decides them).
- Procedural fixture geometry and the specific extra free models.
- The comparison harness's layout and report format.
- The UI layout of "My space", per DESIGN.md conventions.

## 7. Acceptance

- Pasting 3 real Apartment List links yields their studio and 1-bed unit types, each built as a 3D apartment that opens in the editor.
- Spot-checked against the listing: room count, layout and approximate size match. Finishes resemble the photos. Furniture is placed without collisions and in sensible rooms.
- The Claude-vs-Codex comparison report shows scores for both roles, the executive's realism picks, the chosen models and usage per unit.
- Failures are clear and retryable: a block page, an unreadable plan, a usage limit.
- Typecheck, lint and tests pass, the Playwright flow covers paste → space → build → editor, and the phone layout works.
