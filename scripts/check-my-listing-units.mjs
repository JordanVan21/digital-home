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
  const up2 = (uid) => a.c.from('listing_reviews').upsert({ unit_id: uid, decision: 'like' }, { onConflict: 'user_id,unit_id' })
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
  r = await call(a, { p_limit: 1 })
  check('paging: first page', names(r).join() === 'u1' && Number(r.data[0].total_count) === 2)
  r = await call(a, { p_limit: 1, p_after_sort: r.data[0].sort_key, p_after_id: r.data[0].id })
  check('paging: cursor gives next', names(r).join() === 'u2', names(r).join())

  const rev = await a.c.from('listing_reviews').insert([{ unit_id: id('u1'), decision: 'like' }])
  check('insert review', !rev.error, rev.error?.message)
  r = await call(a, { p_decision: 'unreviewed' })
  check('unreviewed excludes reviewed', names(r).join() === 'u2', names(r).join())
  r = await call(a, { p_decision: 'like' })
  check('like filter', names(r).join() === 'u1' && r.data[0].decision === 'like', names(r).join())
  r = await call(a, { p_decision: 'pass' })
  check('pass filter empty', names(r).length === 0)
  // upsert path used by setDecision: second upsert replaces the first
  const up = (d) => a.c.from('listing_reviews').upsert({ unit_id: id('u1'), decision: d }, { onConflict: 'user_id,unit_id' })
  check('upsert pass', !(await up('pass')).error)
  const { data: revs } = await a.c.from('listing_reviews').select('decision').eq('unit_id', id('u1'))
  check('upsert leaves one row with new decision', revs?.length === 1 && revs[0].decision === 'pass', JSON.stringify(revs))
  await a.c.from('listing_reviews').delete().eq('unit_id', id('u1'))

  // skip scenario: 5 unreviewed units in a second search; page of 2, Like both, next page by cursor
  const { data: s2 } = await a.c.from('listing_searches').insert({
    label: tag + '-2', center_lat: 47.6, center_lon: -122.3, radius_miles: 10, max_rent_cents: 300000, active: false,
  }).select('id').single()
  const { data: us2, error: e5 } = await admin.from('listing_units').insert([1, 2, 3, 4, 5].map((n) => ({
    fingerprint: `${tag}-k${n}`, street: `k${n} Fixture St`, price_cents: 100000, is_fixture: true,
    first_seen_at: new Date(Date.now() - n * 3600e3).toISOString(),
  }))).select('id, fingerprint')
  if (e5) throw new Error(e5.message)
  unitIds.push(...us2.map((u) => u.id))
  await admin.from('search_matches').insert(us2.map((u) => ({ search_id: s2.id, unit_id: u.id })))
  const call2 = (args) => a.c.rpc('my_listing_units', { p_search_id: s2.id, p_decision: 'unreviewed', ...args })
  const p1 = await call2({ p_limit: 2 })
  check('skip: page 1 is k1,k2', names(p1).join() === 'k1,k2', names(p1).join())
  for (const row of p1.data) await up2(row.id)
  const last = p1.data[1]
  const p2 = await call2({ p_limit: 2, p_after_sort: last.sort_key, p_after_id: last.id })
  check('skip: page 2 after liking both is k3,k4 (none skipped)', names(p2).join() === 'k3,k4', names(p2).join())
  check('skip: total shrinks to 3', Number(p2.data?.[0]?.total_count) === 3)

  // Live criteria (AGE-31): editing a search narrows and widens what it shows, matches and
  // reviews untouched. Center 47.6,-122.3; 0.1 deg of latitude is about 6.9 mi.
  const { data: s3, error: s3e } = await a.c.from('listing_searches').insert({
    label: tag + '-3', center_lat: 47.6, center_lon: -122.3, radius_miles: 10, max_rent_cents: 300000, active: false,
  }).select('id').single()
  if (s3e) throw new Error(s3e.message)
  const mkr = (n, lat, beds, baths, ago) => ({
    fingerprint: `${tag}-${n}`, street: `${n} Fixture St`, lat, lon: lat === null ? null : -122.3,
    beds, baths, price_cents: 100000, is_fixture: true, first_seen_at: new Date(Date.now() - ago * 3600e3).toISOString(),
  })
  const { data: us3, error: e6 } = await admin.from('listing_units').insert([
    mkr('r1', 47.6, 1, 1, 1), // at the center, 1 bed
    mkr('r2', 47.7, 2, 2, 2), // ~6.9 mi out
    mkr('r3', null, null, null, 3), // no pin, no counts: always visible
    mkr('r4', 47.64, null, null, 4), // ~2.8 mi, counts unknown
    mkr('r5', 47.6, 3, 1, 5), // at the center, 3 beds, 1 bath
  ]).select('id, fingerprint')
  if (e6) throw new Error(e6.message)
  unitIds.push(...us3.map((u) => u.id))
  // A stale stored distance: what is returned must be computed from the current center.
  await admin.from('search_matches').insert(us3.map((u) => ({ search_id: s3.id, unit_id: u.id, distance_miles: 99 })))
  const rid = (n) => us3.find((u) => u.fingerprint === `${tag}-${n}`).id
  await a.c.from('listing_reviews').insert([{ unit_id: rid('r1'), decision: 'like' }])
  const call3 = (args = {}) => a.c.rpc('my_listing_units', { p_search_id: s3.id, p_decision: 'all', ...args })
  const edit3 = (patch) => a.c.from('listing_searches').update(patch).eq('id', s3.id)
  const distOf = (res, n) => Number((res.data ?? []).find((x) => x.street.startsWith(n))?.distance_miles)
  r = await call3()
  check('live: all five within the first criteria', names(r).join() === 'r1,r2,r3,r4,r5', names(r).join())
  check('live: distance computed from the center, not the stored one', distOf(r, 'r1') < 0.01 && Math.abs(distOf(r, 'r2') - 6.91) < 0.05, `${distOf(r, 'r1')} ${distOf(r, 'r2')}`)
  check('live: unpinned unit falls back to the stored distance', distOf(r, 'r3') === 99, String(distOf(r, 'r3')))
  // r3's fallback (stored) 99 mi is over 5; r1/r5's stored 99 is not what is compared.
  r = await call3({ p_max_miles: 5 })
  check('live: max miles uses the live distance', names(r).join() === 'r1,r4,r5', names(r).join())
  const narrow = await edit3({ radius_miles: 5, min_beds: 2, min_baths: 2 })
  check('live: narrow the search', !narrow.error, narrow.error?.message)
  r = await call3()
  check('live: narrowed hides out-of-radius and too-few beds/baths; unknowns stay', names(r).join() === 'r3,r4', names(r).join())
  check('live: total_count follows the narrowing', Number(r.data?.[0]?.total_count) === 2)
  r = await call3({ p_decision: 'like' })
  check('live: a hidden Like is hidden from the Like list too', names(r).length === 0, names(r).join())
  const moved = await edit3({ center_lat: 47.7, min_beds: null, min_baths: null })
  check('live: move the center', !moved.error, moved.error?.message)
  r = await call3()
  check('live: moved center: r2 in, r1/r5 now ~6.9 mi out', names(r).join() === 'r2,r3,r4', names(r).join())
  check('live: moved center distance is fresh', distOf(r, 'r2') < 0.01, String(distOf(r, 'r2')))
  const widen = await edit3({ center_lat: 47.6, radius_miles: 25 })
  check('live: widen the search', !widen.error, widen.error?.message)
  r = await call3()
  check('live: widening brings every unit back', names(r).join() === 'r1,r2,r3,r4,r5', names(r).join())
  r = await call3({ p_decision: 'like' })
  check('live: the Like survived narrowing', names(r).join() === 'r1' && r.data[0].decision === 'like', names(r).join())
  const { count: mc } = await admin.from('search_matches').select('*', { count: 'exact', head: true }).eq('search_id', s3.id)
  check('live: no search_matches deleted', mc === 5, String(mc))

  // Photos first: a newer photo-less unit sorts after older units with photos (a unit
  // primary_photo or any posting photo), and paging across the boundary returns each unit once.
  const { data: s4, error: s4e } = await a.c.from('listing_searches').insert({
    label: tag + '-4', center_lat: 47.6, center_lon: -122.3, radius_miles: 10, max_rent_cents: 300000, active: false,
  }).select('id').single()
  if (s4e) throw new Error(s4e.message)
  const mkp = (n, ago, photo) => ({
    fingerprint: `${tag}-${n}`, street: `${n} Fixture St`, price_cents: 100000, is_fixture: true,
    primary_photo: photo, first_seen_at: new Date(Date.now() - ago * 3600e3).toISOString(),
  })
  const { data: us4, error: e7 } = await admin.from('listing_units').insert([
    mkp('n1', 1, null), mkp('n2', 2, ''), mkp('p1', 8, null), mkp('p2', 10, 'https://example.com/p2.jpg'),
    mkp('n3', 20, null), mkp('p3', 30, null),
  ]).select('id, fingerprint')
  if (e7) throw new Error(e7.message)
  unitIds.push(...us4.map((u) => u.id))
  const pid4 = (n) => us4.find((u) => u.fingerprint === `${tag}-${n}`).id
  const { error: pe4 } = await admin.from('listing_postings').insert([
    { unit_id: pid4('p1'), source: 'fixture', source_listing_id: `${tag}-pp1`, url: 'https://example.com/pp1', title: 'p1', price_cents: 100000, photos: ['x.jpg'], flags: [] },
    { unit_id: pid4('p3'), source: 'fixture', source_listing_id: `${tag}-pp3`, url: 'https://example.com/pp3', title: 'p3', price_cents: 100000, photos: ['y.jpg'], flags: [] },
    { unit_id: pid4('n3'), source: 'fixture', source_listing_id: `${tag}-pn3`, url: 'https://example.com/pn3', title: 'n3', price_cents: 100000, photos: [], flags: [] },
  ])
  if (pe4) throw new Error(pe4.message)
  await admin.from('search_matches').insert(us4.map((u) => ({ search_id: s4.id, unit_id: u.id })))
  const call4 = (args = {}) => a.c.rpc('my_listing_units', { p_search_id: s4.id, p_decision: 'all', ...args })
  r = await call4()
  check('photos first: photo units (newest first) then photo-less (newest first)', names(r).join() === 'p1,p2,p3,n1,n2,n3', names(r).join())
  for (const lim of [1, 2, 4]) {
    const seen = []
    let cur = {}
    for (let i = 0; i < 10; i++) {
      const pg = await call4({ p_limit: lim, ...cur })
      if (pg.error) throw new Error(pg.error.message)
      if (!pg.data.length) break
      seen.push(...names(pg))
      const l = pg.data[pg.data.length - 1]
      cur = { p_after_sort: l.sort_key, p_after_id: l.id }
    }
    check(`photos first: paging by ${lim} across the boundary returns every unit once`, seen.join() === 'p1,p2,p3,n1,n2,n3', seen.join())
  }

  // Google place (AGE-47): place_id/place_kind come from listing_place_matches (matched rows
  // only). A building match counts as having photos for the sort; a bare address match and a
  // no_match row do not.
  const { data: s5, error: s5e } = await a.c.from('listing_searches').insert({
    label: tag + '-5', center_lat: 47.6, center_lon: -122.3, radius_miles: 10, max_rent_cents: 300000, active: false,
  }).select('id').single()
  if (s5e) throw new Error(s5e.message)
  const { data: us5, error: e8 } = await admin.from('listing_units').insert([
    mkp('g1', 1, null), // no photos, address match → photo-less
    mkp('g2', 2, null), // no photos, no_match row → photo-less
    mkp('g3', 5, null), // no photos, building match → counts as photos
    mkp('g4', 3, 'https://example.com/g4.jpg'), // listing photo, building match
    mkp('g5', 8, 'https://example.com/g5.jpg'), // listing photo, no match row
    mkp('g6', 4, null), // no photos, no row at all
  ]).select('id, fingerprint')
  if (e8) throw new Error(e8.message)
  unitIds.push(...us5.map((u) => u.id))
  const gid = (n) => us5.find((u) => u.fingerprint === `${tag}-${n}`).id
  const pm = (n, kind, place) => ({
    unit_id: gid(n), status: 'matched', place_id: place, matched_by: 'address', place_kind: kind,
    confidence: 0.9, distance_m: 10,
  })
  const { error: pme } = await admin.from('listing_place_matches').insert([
    pm('g1', 'address', `${tag}-place-g1`),
    { unit_id: gid('g2'), status: 'no_match', reason: 'no_results' },
    pm('g3', 'building', `${tag}-place-g3`),
    pm('g4', 'building', `${tag}-place-g4`),
  ])
  if (pme) throw new Error(pme.message)
  await admin.from('search_matches').insert(us5.map((u) => ({ search_id: s5.id, unit_id: u.id })))
  const call5 = (args = {}) => a.c.rpc('my_listing_units', { p_search_id: s5.id, p_decision: 'all', ...args })
  r = await call5()
  check('place: rpc succeeds', !r.error, r.error?.message)
  const row5 = (n) => (r.data ?? []).find((x) => x.street.startsWith(n))
  check('place: building match returns place_id and kind', row5('g3')?.place_id === `${tag}-place-g3` && row5('g3')?.place_kind === 'building', JSON.stringify(row5('g3')))
  check('place: address match returns kind address', row5('g1')?.place_id === `${tag}-place-g1` && row5('g1')?.place_kind === 'address', JSON.stringify(row5('g1')))
  check('place: no_match row returns nulls', row5('g2') && row5('g2').place_id === null && row5('g2').place_kind === null, JSON.stringify(row5('g2')))
  check('place: no row returns nulls', row5('g6') && row5('g6').place_id === null && row5('g6').place_kind === null, JSON.stringify(row5('g6')))
  check('place: lat/lon still returned', row5('g1') && 'lat' in row5('g1') && 'lon' in row5('g1'))
  check('place: building match sorts with photo units; address/no_match do not', names(r).join() === 'g4,g3,g5,g1,g2,g6', names(r).join())
  {
    const seen = []
    let cur = {}
    for (let i = 0; i < 10; i++) {
      const pg = await call5({ p_limit: 2, ...cur })
      if (pg.error) throw new Error(pg.error.message)
      if (!pg.data.length) break
      seen.push(...names(pg))
      const l = pg.data[pg.data.length - 1]
      cur = { p_after_sort: l.sort_key, p_after_id: l.id }
    }
    check('place: paging by 2 returns every unit once in order', seen.join() === 'g4,g3,g5,g1,g2,g6', seen.join())
  }

  // Rule filters (AGE-52): sources (any ad from a chosen site), cities (any of, case-insensitive),
  // min beds/baths/sqft (unknown passes) and has photos (same test as the photos-first sort).
  // They AND together and with the search's own criteria; null or empty means no filter.
  const { data: s6, error: s6e } = await a.c.from('listing_searches').insert({
    label: tag + '-6', center_lat: 47.6, center_lon: -122.3, radius_miles: 10, max_rent_cents: 300000, active: false,
  }).select('id').single()
  if (s6e) throw new Error(s6e.message)
  const mkf = (n, ago, city, beds, baths, sqft, photo) => ({
    fingerprint: `${tag}-${n}`, street: `${n} Fixture St`, price_cents: 100000, is_fixture: true, city, beds, baths, sqft,
    primary_photo: photo, first_seen_at: new Date(Date.now() - ago * 3600e3).toISOString(),
  })
  const { data: us6, error: e9 } = await admin.from('listing_units').insert([
    mkf('f1', 1, 'San Jose', 2, 1, 900, 'https://example.com/f1.jpg'),
    mkf('f2', 2, 'Fremont', 1, 1, 600, null),
    mkf('f3', 3, 'fremont', null, null, null, null), // photo on an ad; counts unknown
    mkf('f4', 4, null, 3, 2, 1400, null), // building place match counts as photos
    mkf('f5', 5, 'Newark', 0, 1, 400, null),
    mkf('f6', 6, 'Oakland', 2, 2, 2000, 'https://example.com/f6.jpg'), // over max rent below
  ]).select('id, fingerprint')
  if (e9) throw new Error(e9.message)
  unitIds.push(...us6.map((u) => u.id))
  const fid = (n) => us6.find((u) => u.fingerprint === `${tag}-${n}`).id
  await admin.from('listing_units').update({ price_cents: 400000 }).eq('id', fid('f6'))
  const ad = (n, i, source, photos) => ({
    unit_id: fid(n), source, source_listing_id: `${tag}-${n}-${i}`, url: `https://example.com/${n}/${i}`,
    title: n, price_cents: 100000, photos, flags: [],
  })
  const { error: pe6 } = await admin.from('listing_postings').insert([
    ad('f1', 1, 'craigslist', []),
    ad('f2', 1, 'zillow', []),
    ad('f3', 1, 'craigslist', ['f3.jpg']), ad('f3', 2, 'apartments_com', []),
    ad('f4', 1, 'zillow', []),
    ad('f5', 1, 'apartments_com', []),
    ad('f6', 1, 'craigslist', []),
  ])
  if (pe6) throw new Error(pe6.message)
  const { error: pm6 } = await admin.from('listing_place_matches').insert({
    unit_id: fid('f4'), status: 'matched', place_id: `${tag}-place-f4`, matched_by: 'address', place_kind: 'building',
    confidence: 0.9, distance_m: 10,
  })
  if (pm6) throw new Error(pm6.message)
  await admin.from('search_matches').insert(us6.map((u) => ({ search_id: s6.id, unit_id: u.id })))
  const call6 = (args = {}) => a.c.rpc('my_listing_units', { p_search_id: s6.id, p_decision: 'all', ...args })
  const expect6 = async (name, args, want) => {
    const res = await call6(args)
    check(`filters: ${name}`, !res.error && names(res).join() === want && (want === '' || Number(res.data[0].total_count) === want.split(',').length),
      res.error?.message ?? `${names(res).join()} total ${res.data?.[0]?.total_count}`)
  }
  await expect6('none (photos first; over-rent f6 hidden)', {}, 'f1,f3,f4,f2,f5')
  await expect6('empty arrays and false are no filter', { p_sources: [], p_cities: [], p_has_photos: false }, 'f1,f3,f4,f2,f5')
  await expect6('source zillow', { p_sources: ['zillow'] }, 'f4,f2')
  await expect6('source apartments_com matches a unit with any such ad', { p_sources: ['apartments_com'] }, 'f3,f5')
  await expect6('sources craigslist+zillow', { p_sources: ['craigslist', 'zillow'] }, 'f1,f3,f4,f2')
  await expect6('cities case-insensitive; unknown city excluded', { p_cities: ['FREMONT'] }, 'f3,f2')
  await expect6('cities any of', { p_cities: ['San Jose', 'Newark'] }, 'f1,f5')
  await expect6('min beds 2 (unknown passes)', { p_min_beds: 2 }, 'f1,f3,f4')
  await expect6('min baths 2 (unknown passes)', { p_min_baths: 2 }, 'f3,f4')
  await expect6('min sqft 800 (unknown passes)', { p_min_sqft: 800 }, 'f1,f3,f4')
  await expect6('has photos (ad photo, unit photo or building match)', { p_has_photos: true }, 'f1,f3,f4')
  await expect6('combined: craigslist AND min beds 2', { p_sources: ['craigslist'], p_min_beds: 2 }, 'f1,f3')
  await expect6('combined: craigslist AND min beds 2 AND San Jose', { p_sources: ['craigslist'], p_min_beds: 2, p_cities: ['san jose'] }, 'f1')
  await expect6('combined: zillow AND has photos', { p_sources: ['zillow'], p_has_photos: true }, 'f4')
  await expect6('combined: nothing matches', { p_sources: ['zillow'], p_cities: ['Newark'] }, '')
  await expect6('legacy p_city still works', { p_city: 'fremont' }, 'f3,f2')
  await expect6('p_city ANDs with p_sources', { p_city: 'fremont', p_sources: ['zillow'] }, 'f2')
  for (const lim of [1, 2]) {
    const seen = []
    let cur = {}
    for (let i = 0; i < 10; i++) {
      const pg = await call6({ p_limit: lim, p_sources: ['zillow', 'apartments_com'], ...cur })
      if (pg.error) throw new Error(pg.error.message)
      if (!pg.data.length) break
      seen.push(...names(pg))
      const l = pg.data[pg.data.length - 1]
      cur = { p_after_sort: l.sort_key, p_after_id: l.id }
    }
    check(`filters: paging by ${lim} across the photos boundary returns each unit once`, seen.join() === 'f3,f4,f2,f5', seen.join())
  }

  // Filter options: the sites and cities present in the deck (search criteria applied).
  const opt6 = await a.c.rpc('my_listing_filter_options', { p_search_id: s6.id })
  check('options: rpc succeeds', !opt6.error, opt6.error?.message)
  const optOf = (facet) => (opt6.data ?? []).filter((o) => o.facet === facet).map((o) => o.value).sort()
  check('options: sources present', optOf('source').join() === 'apartments_com,craigslist,zillow', optOf('source').join())
  check('options: cities present, one per spelling, none for unknown or over-rent', optOf('city').map((c) => c.toLowerCase()).sort().join() === 'fremont,newark,san jose', optOf('city').join())
  const fremont = (opt6.data ?? []).find((o) => o.facet === 'city' && o.value.toLowerCase() === 'fremont')
  check('options: city count merges spellings', Number(fremont?.units) === 2, JSON.stringify(fremont))
  const optB = await b.c.rpc('my_listing_filter_options', { p_search_id: s6.id })
  check("options: another user's search gives nothing", !optB.error && optB.data.length === 0, optB.error?.message)
  const optAnon = await createClient(SUPABASE_URL, SUPABASE_ANON_KEY, opt).rpc('my_listing_filter_options', { p_search_id: s6.id })
  check('options: anon cannot execute', !!optAnon.error, 'unexpected success')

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
