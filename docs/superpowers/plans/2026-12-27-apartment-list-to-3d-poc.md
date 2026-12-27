# Apartment List → 3D Proof of Concept: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Find out what's feasible. Import the executive's Apartment List shortlist, fetch studio and 1-bed floor plans automatically from each building's own website, read them into 2D plans with Claude and with Codex, build 3D apartments in the existing editor, then dress them with finishes and furniture. Report coverage and quality numbers at each step.

**Architecture:**
- **Feasibility first.** Scripts and worker code produce measurable results before any polished UI.
- **Floor plans:** Apartment List supplies facts, units and photos. Each building's own website supplies the floor plans, via plain HTTP first and then the signed-in Chrome sandbox with an exact-snippet guard.
- **Reading plans:** two model roles (structure, then realism) run on the executive's Claude and Codex subscriptions.
- **Geometry:** deterministic code turns the 2D plan into RoomShells, which are stored as normal houses and rooms.

**Tech Stack:** TypeScript strict, Zod, Vitest, Supabase, headless `claude -p` (with `--chrome` for browsing), Codex CLI (the hardened runner from `apps/listings-worker/src/tagMain.ts`), and the existing three.js editor.

**Spec:** `docs/superpowers/specs/2026-12-26-apartment-list-to-3d-design.md`. Approved 2026-12-27 as a **proof of concept**. The executive's priority is the **automatic floor-plan path**, and they've given free rein.

## Global Constraints

- Treat this as a proof of concept. Optimise for learning and measurable results. Polish comes only where it's needed to judge feasibility.
- **Chrome sandbox:**
  - Read-only. No clicks, no typing, no logins.
  - JavaScript runs only as byte-exact reviewed snippets enforced by a PreToolUse guard.
  - Navigation is allowed only to https hosts on an explicit allowlist, per run: `apartmentlist.com` and its subdomains, plus the single building-site host currently being fetched.
  - The guard self-test must pass before Claude starts.
  - Copy the proven exploration pattern from the spike (`al-guard2.mjs` style, which checks the exact text, `action === "javascript_exec"` and that no extra keys are present).
- **Model roles run on subscriptions only:**
  - Claude via `claude -p`, with Read limited to a fresh temp dir and `Bash`, `WebFetch`, `WebSearch`, `Edit` and `Write` disallowed.
  - Codex via the hardened argv in `tagMain.ts`: `--ignore-user-config`, disabled tools, read-only, own-session log cleanup.
  - Never paid APIs, never DeepSeek.
- **Images** are fetched only through `safeFetchImage` (https, public IPs, ≤10 MB, image/*). They are stored in the private Storage bucket `listing-media/<user_id>/…` and cached locally in git-ignored `.cache/recon/`. They are never committed.
- **Database:** additive migrations only. RLS is per user. The service role is used only in the worker. Built units are ordinary `houses` + `rooms` rows for the executive's account.
- **Room shapes:** RoomShells must follow `agent_docs/CONTRACTS.md`: meters, X right / Y up / Z forward, a centred origin, 0.12 m walls.
- **Units built:** studio and 1-bed only (beds ≤ 1).
- **Commits** end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Push branch `age-recon`. The executive allows merging.

## Review Focus

1. **A building site that fetches but holds no plan images, or only marketing images.** The sweep records "no plans found" and never ingests a non-plan image as a plan. Test: Task 1 `classifies non-plan images out`.
2. **Several unit types sharing one image**, as with Legacy Fountain Plaza, where Loft A3 reuses Loft_A1.jpg. Deduplicate by URL and hash, and record the shared use. Test: Task 1 `dedupes shared plan images`.
3. **A model returns overlapping or non-closed rooms.** Clean-up repairs it or marks it unreadable, and never produces an invalid shell. Test: Task 2 `rejects or repairs bad polygons`.
4. **Dimension labels conflict with the listed sqft.** Labels win when present, and the conflict is noted. Test: Task 2 `prefers printed dimensions`.
5. **Codex or Claude hits a usage limit mid-comparison.** The harness records which plans were scored and resumes without re-running finished ones. Test: Task 3 `resumes after limit`.

---

### Task 1: Shortlist import and floor-plan coverage sweep

**Files:**
- Create:
  - `apps/listings-worker/src/recon/shortlist.ts`: Chrome run over `/shortlist` and each `/shortlist/p<id>`, returning buildings with facts, units, the website URL and photo URLs (snippet on res.cloudinary.com).
  - `apps/listings-worker/src/recon/siteFloorplans.ts`: given a building website, find floor-plan images and match them to unit types. Plain HTTP first, then the Chrome fallback.
  - `apps/listings-worker/src/recon/guard.mjs` and `apps/listings-worker/scripts/recon-snippets/*.js`: the exact-snippet guard with a per-run host allowlist.
  - `apps/listings-worker/src/recon/sweep.ts`, exposed as `pnpm recon sweep`.
- Migration: `saved_listings` and `saved_listing_units`, as described in spec §4.8.6.
- Tests: alongside each file.

**Interfaces:**
- Produces:
  - `type SavedBuilding = { alId: string; name: string; address: string; website: string | null; photos: string[]; units: UnitType[] }`
  - `type UnitType = { label: string; beds: number; baths: number; sqftMin: number | null; sqftMax: number | null; rentMin: number | null; planImages: string[]; planSource: "site" | "manual" | null }`
  - `sweep(): Promise<CoverageReport>`, which writes the report to `.cache/recon/coverage.json` and to the Supabase tables.

- [ ] **Step 1: Failing tests for `siteFloorplans` parsing.** Run it on saved HTML fixtures. Use a fixture copied from Legacy Fountain Plaza's home page (scrubbed down to the floor-plan section; store only the HTML, not images) and a synthetic RentCafe-like page. Cover:
  - the Fountain Plaza page yields 6 one-bed plans whose image URLs end `/A1.jpg`, `/A2.jpg`, …;
  - `dedupes shared plan images`;
  - `classifies non-plan images out` (logos and hero images are excluded via alt text, filename and URL path heuristics).
- [ ] **Step 2: Implement it, generic across common leasing site patterns.** Handle custom sites like Fountain Plaza, plus RealPage, Entrata and RentCafe markup if they're reachable. Match plans to Apartment List units by beds, then sqft within 5%, then label.
- [ ] **Step 3: Implement `shortlist.ts` with the spike's guard pattern.** Read-only. A compact snippet returns `__NEXT_DATA__`-derived units and photos, keeping the result under 2,000 characters per call. If units don't fit, page them over multiple calls using fixed snippet variants. Each variant is a separate reviewed file.
- [ ] **Step 4: Run it live.** Run `pnpm recon sweep` for the executive's account (Mac on AC power). Report a table with:
  - each building's name, website, number of studio and 1-bed units, and plans found;
  - the source used (HTTP, Chrome or none) and the failure reason.
  Download the found plans to the cache and to Storage.
- [ ] **Step 5: Commit, and update Linear with the coverage table.**

### Task 2: PlanIR and geometry (`packages/reconstruct`, pure)

**Files:**
- Create:
  - `packages/contracts/src/house.ts`, with `PlanIR` and `HouseLayout`, extended with fixtures and furniture slots.
  - `packages/reconstruct/src/{clean,scale,shells,assemble}.ts`, with tests.

**Interfaces:**
- `PlanIR = { units: "plan_px"; scale?: { metersPerPx: number; source: "dimension_labels" | "sqft" }; rooms: { id; type; label?; polygon: [number, number][]; dims?: { w_ft: number; h_ft: number } }[]; openings: { kind: "door" | "window" | "slider"; roomIds: string[]; at: [number, number]; width_px: number; swing?: "in" | "out" }[]; fixtures: { kind: string; roomId: string; at: [number, number]; size_px?: [number, number] }[]; furniture?: …; confidence: number; notes: string[] }`
- `buildHouse(plan: PlanIR, hints: { sqft?: number }): { ok: true; layout: HouseLayout; shells: RoomShell[]; warnings: string[] } | { ok: false; reason: string }`

- [ ] **Step 1: Failing tests on synthetic plans.** Cover these cases:
  - a 1-bed shaped like Fountain Plaza A1, scaled from labels so the bedroom is about 2.95 × 3.58 m;
  - `prefers printed dimensions`;
  - `rejects or repairs bad polygons`, covering overlaps, gaps under 5 px, and self-intersection;
  - shared walls are exactly 0.12 m;
  - every room is reachable through openings;
  - the area is within 15% of the sqft hint, or a warning is raised.
- [ ] **Step 2: Implement it.** Snap polygons to an axis-aligned grid where they're near 90°. Derive scale from `dims`, using the median across rooms. Build shells per CONTRACTS.md. Mirror each door onto both adjoining rooms.
- [ ] **Step 3: Run the tests and commit.**

### Task 3: Structure pass, Claude vs Codex comparison

**Files:**
- Create:
  - `apps/listings-worker/src/recon/models.ts`, with runners `runClaude(images, prompt)` and `runCodex(images, prompt)` that share Zod validation and one retry.
  - `apps/listings-worker/src/recon/structurePrompt.ts`.
  - `apps/listings-worker/src/recon/compare.ts`, exposed as `pnpm recon compare`, with ground truth in `.cache/recon/truth.json` (labelled by the orchestrator).
- Tests: runners with stubbed CLIs, the scorer, and `resumes after limit`.

- [ ] **Step 1: Ground truth.** The orchestrator labels each plan: room count and types, adjacency pairs, door and window counts, and the area from the listing.
- [ ] **Step 2: Failing tests for the scorer and runners.** The scorer checks room count, type matches, adjacency recall, area within 15% after `buildHouse`, door and window counts within ±1, and `buildHouse.ok`.
- [ ] **Step 3: Implement the runners.** For Claude:
  - `claude -p --model <pinned> --allowedTools Read(<tmp>/**) --disallowedTools Bash WebFetch WebSearch Edit Write`
  - the working directory is the temp dir, and the reply is JSON only.
  For Codex, reuse the hardened argv. Record usage per call: tokens for Codex, and cost/turns from Claude's `--output-format json`.
- [ ] **Step 4: Run it live on every studio and 1-bed plan Task 1 found** (target at least 10). Produce `.cache/recon/compare.md` with per-plan scores, totals, usage, and an overlay render of each model's PlanIR on the image.
- [ ] **Step 5: Commit, and pick the structure model by score.** The bar is 8 or more of 10 valid with the right room count and area. If neither model clears it, stop and report.

### Task 4: Build and open in the editor

**Files:**
- Create: `apps/listings-worker/src/recon/build.ts`, exposed as `pnpm recon build <unitId> [--model claude|codex]`. It writes a `houses` + `rooms` row set for the executive and links `saved_listing_units.house_id`.
- Modify: the web app's house list or editor entry, only if needed so that the built houses are listed and open.

- [ ] **Step 1: Failing test.** On the memory or fixture path, `build` writes one house with N rooms, and re-running it updates the same house, keyed on `inputs_hash`.
- [ ] **Step 2: Implement it, then build all units that passed Task 3 with the winning model.**
- [ ] **Step 3: Live check.** Open 3 built apartments in the editor (on the preview server) and take a screenshot of each next to its floor-plan image.
- [ ] **Step 4: Commit.**

### Task 5: Realism pass and furniture

**Files:**
- Create:
  - `apps/listings-worker/src/recon/realismPrompt.ts`
  - `apps/listings-worker/src/recon/realism.ts`, which returns finishes per room and a furniture list with sources.
  - `apps/listings-worker/src/recon/place.ts`, which maps furniture to `packages/contracts/src/catalog.json` by category and nearest size, then places it through `packages/scene-engine` `applyOp`/`validateOp`, nudging items within 0.5 m or dropping them with a note.
  - Procedural fixtures (counters, tub, toilet, sink, fridge) built from PlanIR fixtures.
- Tests: placement on a synthetic room (no collisions, doors kept clear, no item outside the room), the catalog mapping, and procedural fixture sizes.

- [ ] **Step 1: Failing tests, then implement.**
- [ ] **Step 2: Run both models on 3 units.** Render the results side by side (A/B) into `.cache/recon/realism/` for the executive to pick.
- [ ] **Step 3: Commit.**

### Task 6: Minimal "My space" page

- [ ] **Build a basic page.** List imported buildings and their units with each unit's status: plan found, plan missing ("Add floor plan" upload), built, or failed with the reason. Include an "Open 3D" link, a "Rebuild" button that queues a job, and an "Import shortlist" button that queues a sweep. Make it functional rather than polished, run Playwright on fixtures, and commit.

### Task 7: Feasibility report

- [ ] **Write `docs/recon-feasibility-2026-12.md` and publish it to the executive.** Include:
  - coverage of the automatic path (buildings and plans found, and why the rest failed);
  - structure-pass quality per model, with usage;
  - the realism and furniture A/B result;
  - screenshots;
  - what's feasible, what isn't, and the recommended next direction.
