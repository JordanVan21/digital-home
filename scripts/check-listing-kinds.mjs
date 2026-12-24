// Live check for posting/unit kinds and my_listing_units' kind filter (AGE-27). Run:
//   node --env-file=.env scripts/check-listing-kinds.mjs
// Creates a temporary user + is_fixture units, always removes them.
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
const tag = `fixture-kind-${Date.now()}`
let userId = null
let unitIds = []
try {
  const email = `${tag}@example.com`, password = `Pw-${tag}`
  const { data: cu, error: ce } = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (ce) throw new Error(ce.message)
  userId = cu.user.id
  const c = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, opt)
  const { error: se0 } = await c.auth.signInWithPassword({ email, password })
  if (se0) throw new Error(se0.message)
  const { data: s, error: se } = await c.from('listing_searches').insert({
    label: tag, center_lat: 47.6, center_lon: -122.3, radius_miles: 10, max_rent_cents: 300000, active: false,
  }).select('id').single()
  if (se) throw new Error(se.message)
  const now = Date.now()
  const mk = (n, ago) => ({ fingerprint: `${tag}-${n}`, street: `${n} Fixture St`, city: 'Fremont', beds: 1, baths: 1,
    price_cents: 200000, is_fixture: true, first_seen_at: new Date(now - ago * 3600e3).toISOString() })
  const { data: us, error: ue } = await admin.from('listing_units').insert([mk('apt', 1), mk('room', 2), mk('office', 3), mk('mixed', 4)]).select('id, fingerprint')
  if (ue) throw new Error(ue.message)
  unitIds = us.map((u) => u.id)
  const id = (n) => us.find((u) => u.fingerprint === `${tag}-${n}`).id
  const post = (n, key, kind) => ({ unit_id: id(n), source: 'fixture', source_listing_id: `${tag}-${key}`, url: 'https://example.com/x',
    title: key, price_cents: 200000, photos: [], flags: [], kind: kind ?? 'apartment' })
  const { data: ps, error: pe } = await admin.from('listing_postings').insert([
    post('apt', 'a1'), post('room', 'r1', 'room'), post('office', 'o1', 'not_housing'),
    post('mixed', 'm1', 'not_housing'), post('mixed', 'm2', 'room'),
  ]).select('id, source_listing_id')
  if (pe) throw new Error(pe.message)
  const { error: me } = await admin.from('search_matches').insert(
    ['apt', 'room', 'office', 'mixed'].map((n, i) => ({ search_id: s.id, unit_id: id(n), distance_miles: i + 1 })))
  if (me) throw new Error(me.message)

  const kindOf = async (n) => (await admin.from('listing_units').select('kind').eq('id', id(n)).single()).data?.kind
  check('posting kind defaults to apartment and unit follows', (await kindOf('apt')) === 'apartment', await kindOf('apt'))
  check('unit of only room postings is room', (await kindOf('room')) === 'room', await kindOf('room'))
  check('unit of only not_housing postings is not_housing', (await kindOf('office')) === 'not_housing', await kindOf('office'))
  check('room + not_housing unit is room', (await kindOf('mixed')) === 'room', await kindOf('mixed'))
  const m1 = ps.find((p) => p.source_listing_id === `${tag}-m1`).id
  await admin.from('listing_postings').update({ kind: 'apartment' }).eq('id', m1)
  check('one apartment posting makes the unit an apartment', (await kindOf('mixed')) === 'apartment', await kindOf('mixed'))
  await admin.from('listing_postings').update({ unit_id: id('office') }).eq('id', m1)
  check('moving a posting refreshes both units', (await kindOf('mixed')) === 'room' && (await kindOf('office')) === 'apartment',
    `${await kindOf('mixed')} / ${await kindOf('office')}`)
  await admin.from('listing_postings').update({ kind: 'not_housing' }).eq('id', m1)
  check('changing a posting kind back refreshes its unit', (await kindOf('office')) === 'not_housing', await kindOf('office'))
  await admin.from('listing_postings').delete().eq('id', ps.find((p) => p.source_listing_id === `${tag}-m2`).id)
  check('a unit with no postings keeps its kind', (await kindOf('mixed')) === 'room', await kindOf('mixed'))

  const call = (args) => c.rpc('my_listing_units', { p_search_id: s.id, p_decision: 'all', ...args })
  const names = (r) => (r.data ?? []).map((x) => x.street.split(' ')[0]).join()
  let r = await call({})
  check('rpc succeeds', !r.error, r.error?.message)
  check('default hides rooms and not_housing', names(r) === 'apt', names(r))
  check('total_count excludes them too', Number(r.data?.[0]?.total_count) === 1)
  check('rows carry kind', r.data?.[0]?.kind === 'apartment')
  r = await call({ p_include_rooms: true })
  check('include rooms shows rooms (and the room-kind mixed unit) but never not_housing', names(r) === 'apt,room,mixed', names(r))
  check('room rows carry kind room', r.data?.find((x) => x.street.startsWith('room'))?.kind === 'room')
  r = await c.rpc('my_listing_units', { p_search_id: s.id, p_decision: 'all', p_limit: 50, p_after_sort: null, p_after_id: null })
  check('the old argument list still works', !r.error && names(r) === 'apt', r.error?.message)
} catch (e) {
  console.log('FAIL  setup/teardown error:', e.message)
  failures++
} finally {
  if (unitIds.length) await admin.from('listing_units').delete().in('id', unitIds) // cascades postings, matches
  await admin.from('listing_units').delete().like('fingerprint', `${tag}%`)
  if (userId) await admin.auth.admin.deleteUser(userId) // cascades the search
}
console.log(failures ? `${failures} FAILED` : 'ALL PASSED')
process.exit(failures ? 1 : 0)
