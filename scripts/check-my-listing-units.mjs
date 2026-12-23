// Live check for public.my_listing_units. Run:
//   node --env-file=.env scripts/check-my-listing-units.mjs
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
const tag = `fixture-mlu-${Date.now()}`
const users = []
let unitIds = []
try {
  const mkUser = async (n) => {
    const email = `${tag}-${n}@example.com`, password = `Pw-${tag}-${n}`
    const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true })
    if (error) throw new Error(error.message)
    users.push(data.user.id)
    const c = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, opt)
    const { error: e2 } = await c.auth.signInWithPassword({ email, password })
    if (e2) throw new Error(e2.message)
    return { id: data.user.id, c }
  }
  const a = await mkUser('a'), b = await mkUser('b')
  const { data: s, error: se } = await a.c.from('listing_searches').insert({
    label: tag, center_lat: 47.6, center_lon: -122.3, radius_miles: 10, max_rent_cents: 300000, active: false,
  }).select('id').single()
  if (se) throw new Error(se.message)
  const mk = (n, price, city, ago) => ({
    fingerprint: `${tag}-${n}`, street: `${n} Fixture St`, city, beds: 1, baths: 1, price_cents: price,
    is_fixture: true, first_seen_at: new Date(Date.now() - ago * 3600e3).toISOString(),
  })
  const { data: us, error: ue } = await admin.from('listing_units').insert([
    mk('u1', 200000, 'Fremont', 1), mk('u2', 250000, 'Newark', 2), mk('u3', 400000, 'Fremont', 3),
  ]).select('id, fingerprint')
  if (ue) throw new Error(ue.message)
  unitIds = us.map((u) => u.id)
  const id = (n) => us.find((u) => u.fingerprint === `${tag}-${n}`).id
  const { error: pe } = await admin.from('listing_postings').insert([
    { unit_id: id('u1'), source: 'fixture', source_listing_id: `${tag}-p1`, url: 'https://example.com/1', title: 'one', price_cents: 200000, photos: ['a.jpg'], flags: [] },
    { unit_id: id('u1'), source: 'fixture', source_listing_id: `${tag}-p1b`, url: 'https://example.com/1b', title: 'one b', price_cents: 210000, photos: ['b.jpg'], flags: ['price_from'] },
    { unit_id: id('u2'), source: 'fixture', source_listing_id: `${tag}-p2`, url: 'https://example.com/2', title: 'two', price_cents: 250000, photos: [], flags: [] },
  ])
  if (pe) throw new Error(pe.message)
  const { error: me } = await admin.from('search_matches').insert(
    ['u1', 'u2', 'u3'].map((n, i) => ({ search_id: s.id, unit_id: id(n), distance_miles: i + 1 })))
  if (me) throw new Error(me.message)

  const call = (who, args) => who.c.rpc('my_listing_units', { p_search_id: s.id, p_decision: 'all', ...args })
  const names = (r) => (r.data ?? []).map((x) => x.street.split(' ')[0])
  let r = await call(a, {})
  check('rpc succeeds', !r.error, r.error?.message)
  check('price over max_rent excluded (u3), newest first', names(r).join() === 'u1,u2', names(r).join())
  check('total_count is 2', r.data?.[0]?.total_count === 2 || Number(r.data?.[0]?.total_count) === 2)
  const u1 = r.data?.find((x) => x.street.startsWith('u1'))
  check('price range across postings', u1?.price_min_cents === 200000 && u1?.price_max_cents === 210000, JSON.stringify(u1))
  check('postings aggregated', u1?.postings?.length === 2 && u1.postings[0].url, JSON.stringify(u1?.postings))
  check('distance returned', Number(u1?.distance_miles) === 1)
  r = await call(a, { p_city: 'NEWARK' })
  check('city filter case-insensitive', names(r).join() === 'u2', names(r).join())
  r = await call(a, { p_max_price_cents: 220000 })
  check('max price filter', names(r).join() === 'u1', names(r).join())
  r = await call(a, { p_max_miles: 1.5 })
  check('max miles filter', names(r).join() === 'u1', names(r).join())
  r = await call(a, { p_limit: 1, p_offset: 1 })
  check('paging keeps total', names(r).join() === 'u2' && Number(r.data[0].total_count) === 2)

  const rev = await a.c.from('listing_reviews').insert([{ unit_id: id('u1'), decision: 'like' }])
  check('insert review', !rev.error, rev.error?.message)
  r = await call(a, { p_decision: 'unreviewed' })
  check('unreviewed excludes reviewed', names(r).join() === 'u2', names(r).join())
  r = await call(a, { p_decision: 'like' })
  check('like filter', names(r).join() === 'u1' && r.data[0].decision === 'like', names(r).join())
  r = await call(a, { p_decision: 'pass' })
  check('pass filter empty', names(r).length === 0)
  r = await call(b, {})
  check("another user's search returns nothing", !r.error && r.data.length === 0, r.error?.message)
  r = await call(b, { p_decision: 'like' })
  check("another user sees none of a's decisions", !r.error && r.data.length === 0)
  const anon = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, opt)
  r = await anon.rpc('my_listing_units', { p_search_id: s.id, p_decision: 'all' })
  check('anon cannot execute', !!r.error, 'unexpected success')
} catch (e) {
  check('script ran without exception', false, e.message)
} finally {
  if (unitIds.length) await admin.from('listing_units').delete().in('id', unitIds).eq('is_fixture', true)
  for (const uid of users) await admin.auth.admin.deleteUser(uid) // cascades searches/reviews/matches
  const { count } = await admin.from('listing_units').select('*', { count: 'exact', head: true }).like('fingerprint', `${tag}%`)
  check('fixtures cleaned up', count === 0)
}
process.exit(failures ? 1 : 0)
