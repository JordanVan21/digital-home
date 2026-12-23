# M2 Reconstruction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The user clicks "Build 3D home" on any apartment and, within about a minute, gets a multi-room 3D apartment (rooms at roughly the right size and adjacency) that opens in the existing editor, labelled "From the floor plan" or "Estimated layout" with a confidence.

**Architecture:** One pipeline, two front ends, one deterministic back end, all producing a single intermediate representation (`PlanIR`). Front ends: (a) a floor-plan image found among the listing photos → DeepSeek extracts room polygons; (b) no plan → DeepSeek writes a room program from photos and facts → a banded layout generator places rooms. Back end (pure, unit-tested): clean-up → shared walls → mirrored doors → `RoomShell`s + `HouseLayout`. A reconstruction queue in Supabase; the listings worker claims jobs and writes `houses`/`rooms` exactly like the scan worker does.

**Tech Stack:** TypeScript strict, Zod, Vitest, Supabase, DeepSeek `deepseek-flash` (existing key, planner-server adapter pattern), sharp (thumbnails, perceptual hash), React (web trigger/status).

**Spec:** `docs/superpowers/specs/2026-12-22-apartment-mvp-design.md` §6.3 (and §3 anti-goals). **Research (read first):** `.superpowers/sdd/m2-research.md` (measured prevalence, prompts, prototype outputs; scratch artifacts under the session scratchpad `m2-research/`).

## Global Constraints

- Output must be valid `RoomShell`s per `agent_docs/CONTRACTS.md` (meters, X right / Y up / Z forward, interior floor polygon, `inner` wall convention, centred origin) so reconstructed rooms render and edit exactly like scanned rooms.
- Never present an estimate as a floor plan: `provenance` is `floor_plan` only when a plan image produced the geometry and passed validation; otherwise `estimated`. UI shows "Estimated layout" for `estimated` or confidence < 0.5.
- Never leave holes or overlaps; every room reachable from the entry; exactly one wall thickness (0.12 m) between neighbouring interior polygons.
- Listing facts (beds/baths/sqft) are hints, not ground truth; conflicts are recorded in `notes`, never silently resolved.
- DeepSeek: pin model name, Zod-validate every response with one retry, cache by (image URL or inputs hash, prompt version), log token usage. No new paid services. Budget: ≤ $0.01 per reconstruction.
- Do not use CubiCasa5k (CC BY-NC; fails on renders).
- Reconstruction runs in `apps/listings-worker`, never `apps/worker`. Service role only in the worker; `houses.user_id` set explicitly to the requester.
- Additive DB changes only; existing scanned houses/rooms and the editor unchanged.
- Same process rules as M1: Linear issues (milestone M2), test first, reviews per task, In Review with evidence; Done is the executive's.

## Review Focus

1. **Wrong plan chosen** (multi-unit plan sets, duplicates, studio stored as 1BR). Expected: choose by bedroom match, dedup by perceptual hash, record the choice; if still ambiguous, mark low confidence and list alternatives in `notes` (UI pick is a later task). Test in Task 6.
2. **LLM polygons that overlap / leave gaps / self-intersect.** Expected: clean-up yields a valid tiling or the pipeline falls back to the estimate path seeded with the extracted room list — never an invalid shell. Tests in Task 3 using the 8 recorded extractions.
3. **Apartment with no photos.** Expected: lazily fetch the detail page once; if still nothing, estimate from facts alone with low confidence. Test in Task 6.
4. **DeepSeek down / malformed JSON / timeout.** Expected: job fails with a plain-language error and can be retried; no partial house rows left visible. Test in Task 6.
5. **Re-running the same apartment.** Expected: updates the same house (idempotent by unit + inputs hash), never duplicates. Test in Task 6.

---

## File Structure

```text
packages/contracts/src/house.ts                 HouseLayout, PlanIR schemas (Task 1)
packages/reconstruct/                           NEW pure package (no network/DB)
  src/shell.ts          shellFromPolygon (Task 2)
  src/cleanup.ts        snap, rectilinearise, overlap/gap resolution, wall gap (Task 3)
  src/assemble.ts       shared walls, mirrored openings, reachability, emit (Task 4)
  src/layout.ts         banded estimate generator (Task 5)
  src/__fixtures__/     recorded extractions + programs from research (Tasks 3–5)
apps/listings-worker/src/reconstruct/
  deepseek.ts           client + prompts + Zod + cache (Task 6a)
  pipeline.ts           gather → detect → choose → front end → back end (Task 6b)
  job.ts                claim loop, emit houses/rooms, idempotency (Task 7)
supabase/migrations/2026…_reconstructions.sql   queue table + RLS + request RPC (Task 7)
apps/web/src/listings/…                          enable Build 3D home, status, open result (Task 8)
tests/listings-reconstruct.spec.ts               browser test with a fixture job (Task 9)
```

## Linear

Milestone **M2 Reconstruction** in project Apartment MVP. One issue per task; roles: contracts/package = backend; migration = db; UI = design → frontend; Task 9 = testing.

Dependencies: 1 → {2, 5, 6a}; 2 → 3 → 4; {4, 5, 6a} → 6b → 7 → 8 → 9. Task 0 (AGE-24 per-posting facts) is independent.

---

### Task 1: HouseLayout and PlanIR contracts (backend)

**Files:** `packages/contracts/src/house.ts` (+ export), `house.test.ts`.

**Produces:**
```ts
type PlanRoomType = "living" | "kitchen" | "dining" | "bedroom" | "bathroom" | "hall" | "entry" | "closet" | "laundry" | "balcony" | "other";
type PlanIR = { rooms: { id: string; name: string; type: PlanRoomType; polygon: [number, number][] /* m, house XZ */ }[];
  openings: { id: string; roomA: string; roomB: string | "outside"; kind: "door" | "opening"; center: [number, number]; widthM: number }[];
  windows: { roomId: string; center: [number, number]; widthM: number }[];
  entry: { roomId: string } | null;
  provenance: "floor_plan" | "estimated"; confidence: number /* 0..1 */;
  scaleSource: "dimensions" | "plan_sqft" | "listed_sqft" | "estimated"; notes: string[] };
type HouseLayout = { version: 1; rooms: { roomId: string; name: string; type: PlanRoomType }[];
  connections: { roomA: string; openingA: string; roomB: string; openingB: string; kind: "door" | "opening" }[];
  sharedWalls: { roomA: string; wallA: string; roomB: string; wallB: string }[];
  entry: { roomId: string; openingId: string } | null;
  provenance: "floor_plan" | "estimated"; confidence: number; sourceImageUrl: string | null; listingUnitId: string; notes: string[] };
```
- [ ] Tests: fixture 2-room layout parses; confidence outside 0..1 rejected; `sharedWalls` referencing an unknown room rejected (superRefine).
- [ ] Implement, export, commit.

### Task 2: shellFromPolygon (backend)

**Files:** `packages/reconstruct/` package (pure; root vitest include, tsconfig); `src/shell.ts` + test.

**Produces:** `shellFromPolygon(polygon: [number, number][], openings: { center: [number, number]; widthM: number; kind: "door" | "window" | "opening"; heightM?: number; sillM?: number }[], opts: { ceilingM?: number /* 2.44 */; wallM?: number /* 0.12 */; sourceId: string }): { shell: RoomShell; origin: [number, number] }`. Interior polygon → walls offset outward by thickness/2 with corner extension; origin = bounding-box centre (returned so placement can use it); openings snapped to the nearest wall within 0.3 m and clamped; validation (simple, CCW, area ≥ 1 m²).
- [ ] Tests: a 4×3 rectangle with one door produces a shell that passes `RoomShellSchema` and equals (within 1 mm) what `normalizeRoomScan` produces for the equivalent scan fixture; a self-intersecting polygon throws `InvalidPolygon`.
- [ ] Implement (extract the shared half of `packages/scan-import` normalisation if clean; otherwise reimplement and cross-test), commit.

### Task 3: Clean-up (backend)

**Files:** `src/cleanup.ts` + test; `src/__fixtures__/extractions/*.json` (the 8 research extractions + their listed sqft).

**Produces:** `cleanPlan(raw: RawExtraction, target: { areaM2: number | null; beds: number | null }): { plan: PlanIR; corrections: { overlapM2: number; gapM2: number; snapped: number } } | { error: "unrecoverable"; reason: string }`. Scale (printed dimensions → printed sqft → listed sqft × 0.9 excl. balcony/patio), rectilinearise, 5 cm grid snap, overlap resolution by priority bath > closet > kitchen > bedroom > hall > living, gap fill from the neighbour with the longest shared edge, shrink to leave one wall thickness between neighbours.
- [ ] Tests on all 8 fixtures: result polygons simple, pairwise interiors disjoint with ≥ 0.12 m separation on shared edges, total area within ±25% of target; `32796060` room sizes within 15% of printed dimensions; the oblique `fc757379` either passes validation or returns `unrecoverable`.
- [ ] Implement, commit.

### Task 4: Assemble (backend)

**Files:** `src/assemble.ts` + test.

**Produces:** `assemble(plan: PlanIR, ids: { listingUnitId: string; sourceImageUrl: string | null }): { rooms: { roomId: string; name: string; shell: RoomShell; placement: { position: [number, number, number]; rotation: [0, 0, 0, 1] } }[]; layout: HouseLayout }`. Shared walls detected between neighbours; each interior door emitted on both rooms' walls at mirrored offsets; reachability from entry (add an `opening` on the longest shared edge for unreachable rooms, note it); one window per exterior wall of habitable rooms when the plan has none; empty `SceneSpec` per room is created by the job, not here.
- [ ] Tests: 2BR fixture → every room reachable; every connection has openings on both rooms that align in house space within 1 cm; `sharedWalls` count equals shared edges; all shells pass `RoomShellSchema`; placements put room centres at the polygon bbox centres.
- [ ] Implement, commit.

### Task 5: Estimate layout generator (backend)

**Files:** `src/layout.ts` + test; `src/__fixtures__/programs/*.json` (3 research programs).

**Produces:** `layoutFromProgram(p: RoomProgram, target: { areaM2: number | null; beds: number | null; baths: number | null }): PlanIR` (`provenance: "estimated"`). Typed bands (private back band with bedrooms + bath column, hall only when ≥ 2 rooms open onto it, public front band living | kitchen), minimum widths (bedroom 2.6, bath 1.5, hall 0.9, kitchen 1.8, living 3.0), ensuite inside its bedroom footprint, no voids (leftover becomes closet/linen or stretches a neighbour), retries other orders/aspects on failure; studio = one main room + bath + kitchenette.
- [ ] Tests: the 3 research programs + studio + 3BR synthetic → `cleanPlan`-valid tiling, no room below its minimum, total area within ±10% of target, bedroom count = program.
- [ ] Implement, commit.

### Task 6a: DeepSeek client and prompts (backend)

**Files:** `apps/listings-worker/src/reconstruct/deepseek.ts`, `prompts/{classify,extract,program}.md` (from research Appendix C, normalised 0–1000 coords, "count bedrooms first"), tests with recorded responses.

**Produces:** `classifyPhoto(url): Promise<{ isFloorPlan: boolean; kind: "line" | "render_topdown" | "render_oblique" | null; hasDimensions: boolean; hasRoomLabels: boolean }>`, `extractPlan(url): Promise<RawExtraction>`, `writeProgram(photos: string[], facts): Promise<RoomProgram>`; Zod schemas; one retry on invalid JSON; cache table or file cache keyed by (url|inputs hash, prompt version); usage logged.
- [ ] Tests (mocked HTTP with research outputs): valid parses; malformed → one retry → typed error; cache hit makes no call.
- [ ] Implement; one live smoke call per function recorded in the report; commit.

### Task 6b: Pipeline (backend)

**Files:** `reconstruct/pipeline.ts` + test.

**Produces:** `reconstructUnit(unitId, deps): Promise<{ plan: PlanIR; assembled: ReturnType<typeof assemble>; inputsHash: string; chosenPlanUrl: string | null; alternatives: string[] }>`. Gather photos (union of postings, dedup); if none, fetch the detail page once (Craigslist lock, polite) and store photos via the existing posting update; classify all photos (6 in parallel) after the heuristic sort; choose plan (bedroom match → dedup by dHash → line drawing over render), alternatives into notes; floor-plan path → `cleanPlan` → on `unrecoverable` fall back to estimate seeded with extracted room list (lower confidence); estimate path → `writeProgram` → `layoutFromProgram`; confidence per research §5.6; facts conflicts into notes.
- [ ] Tests per Review Focus 1–4 with mocked deps.
- [ ] Implement, commit.

### Task 7: Queue and job (db + backend)

**Files:** migration `reconstructions` (`id, user_id default auth.uid(), unit_id, status queued|processing|ready|failed, house_id, provenance, confidence, inputs_hash, error, created_at, updated_at`; RLS owner read/insert; unique `(user_id, unit_id)`; RPC `request_reconstruction(p_unit_id) returns uuid` upserting to `queued`), `reconstruct/job.ts`, CLI `pnpm listings reconstruct [--once]` (claim loop like `apps/worker`, stale-processing requeue), launchd KeepAlive template for the watcher.

Emit: one `houses` row (`user_id` = requester, `name` = street or title, `layout` = HouseLayout, `status`), `rooms` rows (shell, placement, empty `SceneSpec` for `scene`/`original_scene`, `status: ready`), all written so a failure leaves no visible half-house (write rooms then flip house status to ready); idempotent by `(user_id, unit_id)` + inputs hash (same house id reused, rooms replaced).
- [ ] Tests (memory deps): request → claim → ready with house/rooms; rerun same inputs → same house id, no duplicate rooms; DeepSeek failure → `failed` with plain-language error; two workers can't claim the same job.
- [ ] Live: reconstruct 3 real units (one with a line-drawing plan, one render, one estimate); record outputs + screenshots in the report.
- [ ] Commit.

### Task 8: Build 3D home in the UI (design → frontend)

Design spec addendum in `apps/web/src/listings/DESIGN.md` (button states: idle, queued, building, ready → "Open 3D home", failed → reason + Try again; "Estimated layout" / "From the floor plan" badge with confidence in words; where the 3D home opens). Frontend: enable the button on every card, call `request_reconstruction`, subscribe to the row (realtime) for status, open the result in the existing editor via the existing cloud room loading (first room; the house view is M3).
- [ ] Component tests for every state; editor Playwright specs still pass; screenshots.
- [ ] Commit.

### Task 9: M2 acceptance (testing)

A testing agent drives the real system: from the review deck, build 3D homes for 5 real apartments (≥ 1 with a floor plan), opens each, checks room count vs beds/baths, rough sizes vs sqft, labels/badges honest, rebuild is idempotent, a failure path shows a clear message. Every defect becomes an issue. In Review with evidence.
