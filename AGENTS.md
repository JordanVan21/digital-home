# Digital Home: agent guide

Digital Home is a tool for moving. It scrapes rental listings that match a search, the user reviews them Like/Pass, any listing can be rebuilt as a 3D apartment, and an AI interior designer furnishes it. The original room-scanner (LiDAR iPhone → worker → 3D sandbox) still exists and must keep working.

**Start here:** `docs/superpowers/specs/2026-12-22-apartment-mvp-design.md` (the MVP design) and the current milestone plan in `docs/superpowers/plans/`. Older material in `agent_docs/` describes the room-scanner product; `agent_docs/CONTRACTS.md` is still authoritative for data shapes.

## How the team works

- **Linear** (team *Agents*, project *Apartment MVP*) is the source of truth. Check existing issues before creating new ones; one issue per independently actionable piece, with acceptance criteria and dependencies; In Progress before implementation; significant decisions recorded on the issue; unrelated bugs get their own issues; run all relevant tests before review; attach PR links and verification results; finished work goes to **In Review**. **Done is reserved for the executive's approval.**
- **Roles** are defined in `.claude/agents/`: backend, frontend, design, db, testing. Testing agents never fix the code they test.
- **Git:** work on feature branches and push them; open PRs into `main`. Never push to `main` and never merge; the executive merges.
- Test first. Before review: `pnpm typecheck`, `pnpm lint`, `pnpm test`, plus `pnpm test:browser <spec>` for UI flows.

## Repository

```text
apps/web/              Vite + React + R3F web app (3D sandbox, planner lab, listings)
apps/worker/           scan worker (collaborator's; do not modify for listings work; one instance at a time)
apps/listings-worker/  listing scraper, geocoding, ingest, daily schedule
apps/planner-server/   server-side AI calls for the aesthetic planner
apps/ios/              LiDAR scanner app
packages/contracts/    Zod schemas + types (rooms, scenes, assets, listings)
packages/scene-engine/ pure scene ops, geometry, collision
packages/listings/     pure listing logic (normalise, filter, dedup)
packages/aesthetic-planner, asset-service, render-agent, scan-import
supabase/migrations/   every schema change, applied with `supabase db push --linked`
```

- **Purity:** `packages/scene-engine` and `packages/listings` import no React, Three.js, DOM, network or Supabase code.
- **Conventions** (CONTRACTS.md §1): meters; X right, Y up, Z forward; quaternions `[x,y,z,w]`; UUIDs; money in integer cents.
- **Secrets:** repo-root `.env` (untracked; see `.env.example`). The service-role key is used only by workers and scripts, never by `apps/web`.
- **Database:** the Supabase project is live and shared. Additive migrations only; never drop or rewrite existing tables.

## Running

See `RUNNING.md` for the sandbox, scan worker, iPhone app and planner. Listings: `pnpm listings:once` (see `apps/listings-worker/README.md` once it exists).

## Hard-won gotchas

- three.js `Ry(θ)` maps local +X → world `(cosθ, −sinθ)` and local +Z → world `(sinθ, cosθ)` in XZ. Check new yaw math against this.
- Restart Vite before browser diagnostics that import Zustand stores; HMR can create a second store instance.
- Playwright uses `HOUSE_E2E_PORT` so several checkouts can run dev servers side by side.
