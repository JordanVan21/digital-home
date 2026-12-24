// Live check for public.listing_place_matches (AGE-47). Run:
//   node --env-file=.env scripts/check-listing-place-matches.mjs
// Creates a temporary user + one is_fixture unit, always removes them.
import { createRequire } from 'node:module'
const require = createRequire(new URL('../apps/web/package.json', import.meta.url))
const { createClient } = require('@supabase/supabase-js')
const { SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY } = process.env
const opt = { auth: { persistSession: false } }
const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, opt)
let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : detail ? ` -- ${detail}` : ''}`)
  if (!ok) failures++
}
const tag = `fixture-lpm-${Date.now()}`
let userId = null
let unitId = null
try {
  const { data: us, error: ue } = await admin.from('listing_units')
    .insert({ fingerprint: tag, street: '1 Fixture St', city: 'Fremont', is_fixture: true }).select('id').single()
  if (ue) throw new Error(ue.message)
  unitId = us.id
  const row = { unit_id: unitId, status: 'matched', place_id: 'fixture-place', matched_by: 'address', place_kind: 'building', confidence: 0.95, distance_m: 3, query: '1 Fixture St, Fremont, CA' }
  let r = await admin.from('listing_place_matches').upsert(row, { onConflict: 'unit_id' })
  check('service role can write a match', !r.error, r.error?.message)
  r = await admin.from('listing_place_matches').upsert({ unit_id: unitId, status: 'matched', place_id: null }, { onConflict: 'unit_id' })
  check('a matched row needs a place_id', !!r.error)
  r = await admin.from('listing_place_matches').upsert({ unit_id: unitId, status: 'no_match' }, { onConflict: 'unit_id' })
  check('a no_match row needs a reason', !!r.error)
  r = await admin.from('listing_place_matches').upsert({ ...row, matched_by: 'guess' }, { onConflict: 'unit_id' })
  check('matched_by is checked', !!r.error)
  // Fix round 1: Google's display name is never stored (Maps Platform terms).
  r = await admin.from('listing_place_matches').upsert({ ...row, display_name: 'Some Google Name' }, { onConflict: 'unit_id' })
  check('display_name is refused (must stay null)', /listing_place_matches_no_google_name_check/.test(r.error?.message ?? ''), r.error?.message ?? 'accepted')
  const noMatch = { unit_id: unitId, status: 'no_match', place_id: null, display_name: null, matched_by: null, place_kind: null, confidence: null, distance_m: null, reason: 'no_results', query: 'q' }
  r = await admin.from('listing_place_matches').upsert(noMatch, { onConflict: 'unit_id' })
  check('a valid no_match row is accepted', !r.error, r.error?.message)
  r = await admin.from('listing_place_matches').upsert({ ...noMatch, reason: 'guess' }, { onConflict: 'unit_id' })
  check('reason is checked', /listing_place_matches_reason_check/.test(r.error?.message ?? ''), r.error?.message ?? 'accepted')
  r = await admin.from('listing_place_matches').upsert({ ...noMatch, matched_by: 'address' }, { onConflict: 'unit_id' })
  check('a no_match row carries no match fields', /listing_place_matches_no_match_fields_check/.test(r.error?.message ?? ''), r.error?.message ?? 'accepted')
  r = await admin.from('listing_place_matches').select('unit_id').not('display_name', 'is', null).limit(1)
  check('no stored row has a display_name', !r.error && r.data.length === 0, r.error?.message ?? `${r.data?.length} row(s)`)
  r = await admin.from('listing_place_matches').upsert(row, { onConflict: 'unit_id' })
  check('the fixture match is (still) written', !r.error, r.error?.message)

  const anon = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, opt)
  r = await anon.from('listing_place_matches').select('unit_id').eq('unit_id', unitId)
  check('anon reads nothing', !!r.error || (r.data ?? []).length === 0, JSON.stringify(r.data))

  const email = `${tag}@example.com`, password = `Pw-${tag}`
  const { data: u, error: cue } = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (cue) throw new Error(cue.message)
  userId = u.user.id
  const c = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, opt)
  const { error: se } = await c.auth.signInWithPassword({ email, password })
  if (se) throw new Error(se.message)
  r = await c.from('listing_place_matches').select('place_id').eq('unit_id', unitId)
  check('a signed-in user reads matches', !r.error && r.data?.[0]?.place_id === 'fixture-place', r.error?.message)
  r = await c.from('listing_place_matches').update({ place_id: 'hacked' }).eq('unit_id', unitId).select()
  check('a signed-in user cannot write', !!r.error || (r.data ?? []).length === 0)

  await admin.from('listing_units').delete().eq('id', unitId)
  r = await admin.from('listing_place_matches').select('unit_id').eq('unit_id', unitId)
  check('deleting the unit deletes its match', !r.error && r.data.length === 0, r.error?.message)
  unitId = null
} catch (e) {
  check('setup', false, e.message)
} finally {
  if (unitId) await admin.from('listing_units').delete().eq('id', unitId)
  if (userId) await admin.auth.admin.deleteUser(userId)
}
console.log(failures ? `${failures} failure(s)` : 'all passed')
process.exit(failures ? 1 : 0)
