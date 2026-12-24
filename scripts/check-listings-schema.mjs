// Checks the listings schema against the live project. Run:
//   node --env-file=.env scripts/check-listings-schema.mjs
// Inserts its own is_fixture units via the service role and always deletes them.
import { createRequire } from 'node:module'

// supabase-js is a dependency of apps/web, not the repo root.
const require = createRequire(new URL('../apps/web/package.json', import.meta.url))
const { createClient } = require('@supabase/supabase-js')

const { SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY } = process.env
const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
const anon = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false } })

let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : detail ? ` -- ${detail}` : ''}`)
  if (!ok) failures++
}

const tables = ['listing_searches', 'listing_units', 'listing_postings', 'listing_price_history',
  'search_matches', 'listing_reviews', 'scrape_runs', 'geocode_cache']

for (const t of tables) {
  const { error } = await admin.from(t).select('*').limit(1)
  check(`table ${t} exists`, !error, error?.message)
}

// RLS on: anon must not read per-user/no-access tables and must not write anything.
for (const t of tables) {
  const { error } = await anon.from(t).insert({})
  // Must be rejected for RLS/privileges (42501), not merely because the table is missing.
  check(`anon cannot insert into ${t}`, error?.code === '42501', error ? `${error.code} ${error.message}` : 'insert unexpectedly succeeded')
}
for (const t of ['listing_searches', 'listing_reviews', 'search_matches', 'scrape_runs', 'geocode_cache', 'listing_units']) {
  const { data, error } = await anon.from(t).select('*').limit(1)
  check(`anon sees no rows in ${t}`, error ? error.code === '42501' : data.length === 0, error?.message)
}

// Candidate lookup: fixture units 50 m and 200 m from a point.
const base = { lat: 47.6, lon: -122.3 }
const dLat = (m) => m / 111320
const mk = (tag, m) => ({
  fingerprint: `fixture-check-${tag}-${Date.now()}`, street: 'Fixture St', lat: base.lat + dLat(m), lon: base.lon,
  beds: 1, baths: 1, price_cents: 200000, is_fixture: true,
})
let ids = []
try {
  const { data, error } = await admin.from('listing_units').insert([mk('near', 50), mk('far', 200)]).select('id, fingerprint')
  if (error) throw new Error(error.message)
  ids = data.map((r) => r.id)
  const near = data.find((r) => r.fingerprint.includes('-near-')).id
  const far = data.find((r) => r.fingerprint.includes('-far-')).id
  const { data: cands, error: rpcErr } = await admin.rpc('listing_unit_candidates', {
    p_lat: base.lat, p_lon: base.lon, p_beds: 1, p_baths: 1, p_price_cents: 205000,
  })
  check('candidate function callable by service role', !rpcErr, rpcErr?.message)
  const got = new Set((cands ?? []).map((r) => r.id))
  check('candidates include unit 50 m away', got.has(near))
  check('candidates exclude unit 200 m away', !got.has(far))
  const { data: c2 } = await admin.rpc('listing_unit_candidates', {
    p_lat: base.lat, p_lon: base.lon, p_beds: 2, p_baths: 1, p_price_cents: 205000,
  })
  check('candidates exclude different beds', !(c2 ?? []).some((r) => r.id === near))
  const { data: c3 } = await admin.rpc('listing_unit_candidates', {
    p_lat: base.lat, p_lon: base.lon, p_beds: 1, p_baths: 1, p_price_cents: 300000,
  })
  check('candidates exclude price outside 10%', !(c3 ?? []).some((r) => r.id === near))
  const { error: anonRpc } = await anon.rpc('listing_unit_candidates', {
    p_lat: base.lat, p_lon: base.lon, p_beds: 1, p_baths: 1, p_price_cents: 205000,
  })
  check('anon cannot call candidate function', !!anonRpc)
} catch (e) {
  check('candidate test setup', false, e.message)
} finally {
  if (ids.length) await admin.from('listing_units').delete().in('id', ids)
  await admin.from('listing_units').delete().like('fingerprint', 'fixture-check-%')
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed')
process.exit(failures ? 1 : 0)
