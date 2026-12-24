# geocode fix report

Built: Edge Function `geocode` (supabase/functions/geocode, verify_jwt=true, CORS allowlist, 30/min/user, serialised upstream calls >=1.1 s apart, Nominatim with the required User-Agent, cached in geocode_cache). Additive migration 20261225100000 adds `geocode_cache.results jsonb` (applied to the live project). SearchEditor looks up the Center text (500 ms debounce), auto-picks the top match, offers up to 4 alternatives, disables Save until text and coordinates agree; manual lat/lon counts as resolved; saved center_label = the picked match's label.

Tests: vitest 1155 passed (new: 9 for the function, 7 for SearchEditor); typecheck, lint, web build clean; Playwright listings-review 4/4 (new mocked-geocode spec checks the PATCH body coordinates and that the card distance changes to "mi from San Jose").

OPEN PROBLEM: live calls fail. Nominatim answers 403 "Access denied. See operations.osmfoundation.org/policies/nominatim/" to requests from the deployed function; the same request with the same User-Agent from a laptop returns 200. Probably an IP-range block of Supabase's cloud egress (or UA stripped by the runtime). Further debug deploys were refused by the auto-mode classifier, so the cause is unconfirmed. The deployed function returns 502 {error, detail} until resolved.
