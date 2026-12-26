// Live check for public.vibe_rank (AGE-53, vibe search Task 6). Run:
//   node --env-file=.env scripts/check-vibe-rank.mjs [--no-timing]
// Signs in as the test user (agents-test@example.com) and a temporary second user (created and
// deleted here). Every ranking call runs as a signed-in user (RLS), never the service role.
// Fixture units are is_fixture = true with hand-set vectors; their tags are keyed under
// https://example.invalid/__fixture__/vibe-rank/<stamp>/. Everything is removed in `finally`.
// Timing: a temporary search of the test user that mirrors the live search (same criteria and
// matched units) is ranked with a random query vector; its search_matches rows go with it.
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import { adminClient, findTestUser, TEST_EMAIL } from './listings-fixture.mjs'
const require = createRequire(new URL('../apps/web/package.json', import.meta.url))
const { createClient } = require('@supabase/supabase-js')
const { SUPABASE_URL, SUPABASE_ANON_KEY, LISTINGS_TEST_PASSWORD } = process.env
if (!LISTINGS_TEST_PASSWORD) { console.error('LISTINGS_TEST_PASSWORD must be set'); process.exit(2) }
const opt = { auth: { persistSession: false } }
const admin = adminClient()
const DIM = 768
const PHOTO_MODEL = 'Xenova/siglip-base-patch16-224' // EMBED_MODEL
const TEXT_MODEL = `${PHOTO_MODEL}@chunked-v2` // textModelId(): EMBED_MODEL@TEXT_EMBED_VERSION
const TAG_MODEL = '__fixture__'
const LIVE_SEARCH_LABEL_SKIP = '__fixture__'
// A unit vector whose cosine with the query e0 is exactly c (the rest goes into dimension `rest`).
const vecCos = (c, rest = 1) => {
  const v = new Array(DIM).fill(0)
  v[0] = c
  v[rest] = Math.sqrt(Math.max(0, 1 - c * c))
  return `[${v.join(',')}]`
}
const QUERY = vecCos(1)
const randomVec = () => {
  const v = Array.from({ length: DIM }, () => Math.random() * 2 - 1)
  const n = Math.hypot(...v)
  return `[${v.map((x) => x / n).join(',')}]`
}
let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ` -- ${detail}` : ''}`)
  if (!ok) failures++
}
const signIn = async (email, password) => {
  const c = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, opt)
  const { error } = await c.auth.signInWithPassword({ email, password })
  if (error) throw new Error(`sign in ${email}: ${error.message}`)
  return c
}
const must = (r, what) => {
  if (r.error) throw new Error(`${what}: ${r.error.message}`)
  return r.data
}
const STAMP = Date.now()
const BASE = `https://example.invalid/__fixture__/vibe-rank/${STAMP}`
const P_TAGS = ['high_rise', 'city_view']

// Fixture design. photos: cosines of embedded photos; text: cosine of the current text vector;
// tags: per posting photo (index) -> { tags, owned }; extra: posting photos that are not embedded.
const SPEC = [
  { key: 'P1', photos: [0.9, 0.2], text: 0.1, tags: { 0: { tags: ['high_rise'] } } },
  { key: 'P2', photos: [0.7], text: 0.9, tags: { 0: { tags: ['high_rise', 'city_view', 'modern'] } } },
  { key: 'P3', photos: [0.5, 0.6], text: 0.5, lat: 37.05 }, // pinned ~3.5 mi from the centre
  // photo 1's tag is a collection image's (owned): it never counts for a listing unit.
  { key: 'P4', photos: [0.3, 0.1], beds: 1, tags: { 0: { tags: ['city_view', 'balcony'] }, 1: { tags: ['high_rise'], owned: true } } },
  { key: 'T1', text: 0.8, extra: 1, tags: { 0: { tags: ['high_rise'] } } },
  { key: 'T2', text: 0.2, craigslist: true },
  { key: 'N', extra: 1, tags: { 0: { tags: ['high_rise', 'city_view'] } } }, // no vectors at all
  { key: 'OLD', oldText: 0.99, oldPhoto: 0.99 }, // only stale-model vectors: no vectors
  { key: 'L', photos: [0.95], text: 0.3, decision: 'like' },
  { key: 'X', photos: [0.99], text: 0.95, decision: 'pass' },
  { key: 'C', photos: [0.8], text: 0.4 }, // in the caller's collection
  { key: 'NC', photos: [0.85], city: null }, // no city: fails any cities filter
  ...Array.from({ length: 18 }, (_, i) => ({ key: `F${i + 1}`, photos: [0.05 + 0.01 * i] })),
].map((s) => ({
  ...s,
  ...(s.key === 'F3' ? { craigslist: true } : {}),
  ...(s.key === 'F5' ? { lat: 38.0, far: true } : {}), // ~69 mi out: outside the search radius
  ...(s.key === 'F6' ? { price: 1000000, pricey: true } : {}), // over the search's max rent
}))
const photoUrl = (key, i) => `${BASE}/${key}-${i}.jpg`
const postingPhotos = (s) => {
  const n = (s.photos?.length ?? 0) + (s.oldPhoto ? 1 : 0) + (s.extra ?? 0)
  return Array.from({ length: n }, (_, i) => photoUrl(s.key, i))
}

// The formula, mirrored in JS. Normalisation runs over the rule-filtered units that have vectors,
// whatever the caller's decisions or collection, so a Like never rescales the others.
function expected({ cities = null, showLiked = false, excludeCollection = true } = {}) {
  const pool = SPEC.filter((s) => !s.far && !s.pricey)
    .filter((s) => (cities ? s.city !== null && cities.includes('Fixtureville') : true))
    .filter((s) => s.photos?.length || s.text !== undefined)
  const rows = pool.map((s) => {
    const matched = new Set()
    for (const t of Object.values(s.tags ?? {})) if (!t.owned) for (const g of t.tags) if (P_TAGS.includes(g)) matched.add(g)
    const pcos = s.photos?.length ? Math.max(...s.photos) : null
    return {
      key: s.key, s, pcos, tcos: s.text ?? null, g: matched.size / P_TAGS.length, matched: [...matched].sort(),
      best: s.photos?.length ? photoUrl(s.key, s.photos.indexOf(pcos)) : null,
    }
  })
  const mm = (vals) => { const v = vals.filter((x) => x !== null); return [Math.min(...v), Math.max(...v)] }
  const n = (x, [lo, hi]) => (x === null || !(hi > lo) ? 0 : (x - lo) / (hi - lo))
  const P = mm(rows.map((r) => r.pcos)), T = mm(rows.map((r) => r.tcos)), G = mm(rows.map((r) => r.g))
  for (const r of rows) {
    const pn = n(r.pcos, P), tn = n(r.tcos, T), gn = n(r.g, G)
    r.score = r.pcos !== null ? 0.6 * pn + 0.25 * tn + 0.15 * gn : 0.625 * tn + 0.375 * gn
    r.rankedOn = r.pcos !== null ? 'photos' : 'text'
  }
  return rows
    .filter((r) => r.s.decision !== 'pass' && (r.s.decision !== 'like' || showLiked) && !(excludeCollection && r.key === 'C'))
    .sort((a, b) => b.score - a.score)
}

let owner, other, searchId, search2Id, timingSearchId, colA
const unitIds = new Map()
const bigIds = []
const medianMs = async (n, fn) => {
  const t = []
  for (let i = 0; i < n; i++) { const t0 = performance.now(); const r = await fn(); t.push(performance.now() - t0); if (r?.error) throw new Error(r.error.message) }
  t.sort((x, y) => x - y)
  return t[Math.floor(t.length / 2)]
}
let perPhotoMs = null
try {
  owner = await findTestUser(admin)
  if (!owner) throw new Error('test user missing: run listings-fixture seed first')
  const a = await signIn(TEST_EMAIL, LISTINGS_TEST_PASSWORD)
  const email = `vibe-rank-${STAMP}@example.com`, password = `Vibe-${STAMP}-${Math.random().toString(36).slice(2)}`
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (created.error) throw new Error(created.error.message)
  other = created.data.user.id
  const b = await signIn(email, password)

  // Fixtures (service role writes only fixture rows).
  searchId = must(await a.from('listing_searches').insert({
    label: `__fixture__ vibe-rank ${STAMP}`, center_lat: 37.0, center_lon: -122.0, radius_miles: 25,
    max_rent_cents: 900000, active: false,
  }).select('id').single(), 'fixture search').id
  const units = must(await admin.from('listing_units').insert(SPEC.map((s, i) => ({
    fingerprint: `vibe-rank-check-${STAMP}-${s.key}`, street: `${s.key} Vibe Rank St`,
    city: s.city === null ? null : 'Fixtureville', region: 'CA', is_fixture: true,
    lat: s.lat ?? null, lon: s.lat ? -122.0 : null, price_cents: s.price ?? null, beds: s.beds ?? null,
    first_seen_at: new Date(Date.now() - i * 60e3).toISOString(),
  }))).select('id, fingerprint'), 'fixture units')
  for (const u of units) unitIds.set(u.fingerprint.split('-').pop(), u.id)
  const id = (k) => unitIds.get(k)
  const keyOf = new Map([...unitIds].map(([k, v]) => [v, k]))
  const posts = must(await admin.from('listing_postings').insert(SPEC.map((s) => ({
    unit_id: id(s.key), source: 'fixture', source_listing_id: `vibe-rank-check-${STAMP}-${s.key}`,
    title: `${s.key} vibe rank`, photos: postingPhotos(s), flags: [],
  }))).select('id, unit_id'), 'fixture postings')
  const postingOf = new Map(posts.map((p) => [p.unit_id, p.id]))
  must(await admin.from('listing_postings').insert(SPEC.filter((s) => s.craigslist).map((s) => ({
    unit_id: id(s.key), source: 'craigslist', source_listing_id: `vibe-rank-check-${STAMP}-${s.key}-cl`,
    title: `${s.key} vibe rank (cl)`, photos: [], flags: [],
  }))), 'craigslist postings')
  must(await admin.from('search_matches').insert(SPEC.map((s) => ({ search_id: searchId, unit_id: id(s.key) }))), 'matches')
  const photoRows = SPEC.flatMap((s) => [
    ...(s.photos ?? []).map((c, i) => ({ photo_url: photoUrl(s.key, i), posting_id: postingOf.get(id(s.key)), unit_id: id(s.key), embedding: vecCos(c, 1 + i), model: PHOTO_MODEL })),
    ...(s.oldPhoto ? [{ photo_url: photoUrl(s.key, 0), posting_id: postingOf.get(id(s.key)), unit_id: id(s.key), embedding: vecCos(s.oldPhoto), model: '__old_model__' }] : []),
  ])
  must(await admin.from('listing_photo_embeddings').insert(photoRows), 'photo embeddings')
  const textRows = SPEC.flatMap((s) => [
    ...(s.text !== undefined ? [{ unit_id: id(s.key), embedding: vecCos(s.text, 5), model: TEXT_MODEL, source_hash: 'fixture' }] : []),
    ...(s.oldText ? [{ unit_id: id(s.key), embedding: vecCos(s.oldText, 5), model: `${PHOTO_MODEL}@chunked-v1`, source_hash: 'fixture' }] : []),
  ])
  must(await admin.from('listing_text_embeddings').insert(textRows), 'text embeddings')
  const tagRows = SPEC.flatMap((s) => Object.entries(s.tags ?? {}).map(([i, t]) => ({
    photo_url: photoUrl(s.key, Number(i)), room: 'living', tags: t.tags, caption: 'fixture', model: TAG_MODEL,
    owner_user_id: t.owned ? owner.id : null,
  })))
  must(await admin.from('listing_photo_tags').insert(tagRows), 'photo tags')
  for (const s of SPEC.filter((x) => x.decision))
    must(await a.from('listing_reviews').upsert({ unit_id: id(s.key), decision: s.decision }, { onConflict: 'user_id,unit_id' }), 'review')
  colA = must(await a.from('listing_collections').insert({ name: '__fixture__ vibe-rank' }).select('id').single(), 'collection a').id
  must(await a.from('listing_collection_items').insert({ collection_id: colA, unit_id: id('C') }), 'collection a item')
  const colB = must(await b.from('listing_collections').insert({ name: '__fixture__ vibe-rank b' }).select('id').single(), 'collection b').id
  must(await b.from('listing_collection_items').insert({ collection_id: colB, unit_id: id('C') }), 'collection b item')

  const rank = (who, args = {}) => who.rpc('vibe_rank', {
    p_search_id: searchId, p_query: QUERY, p_tags: P_TAGS, p_k: 50, p_show_liked: false, p_collection_id: colA, ...args,
  })
  const keys = (r) => (r.data ?? []).map((x) => keyOf.get(x.id))
  const near = (x, y) => Math.abs(Number(x) - y) < 1e-4

  // order follows the formula
  let r = await rank(a)
  check('vibe_rank succeeds as the signed-in user', !r.error, r.error?.message)
  let exp = expected()
  const gaps = exp.slice(1).map((e, i) => exp[i].score - e.score)
  check('fixture design has no near-ties (gap > 1e-3)', Math.min(...gaps) > 1e-3, String(Math.min(...gaps)))
  check('order follows the normalised 0.6/0.25/0.15 formula', keys(r).join() === exp.map((e) => e.key).join(),
    `got ${keys(r).join()} want ${exp.map((e) => e.key).join()}`)
  check('scores match the formula', r.data?.length === exp.length && r.data.every((x, i) => near(x.score, exp[i]?.score)),
    JSON.stringify((r.data ?? []).slice(0, 6).map((x, i) => [keyOf.get(x.id), x.score, exp[i]?.score])))
  check('blend is not plain photo order (P2 outranks P1 on text+tags)', keys(r).indexOf('P2') < keys(r).indexOf('P1'), keys(r).join())
  const scoresDesc = r.data?.length > 1 && r.data.every((x, i, all) => i === 0 || all[i - 1].score >= x.score)
  check('rows are ordered by score descending', scoresDesc)
  check('total_count counts every ranked unit', Number(r.data?.[0]?.total_count) === exp.length, `${r.data?.[0]?.total_count} vs ${exp.length}`)
  const row = (k) => r.data?.find((x) => x.id === id(k))
  check('returns my_listing_units columns', ['street', 'postings', 'decision', 'sort_key', 'kind', 'lat', 'place_id', 'price_min_cents']
    .every((c) => row('P1') && c in row('P1')), Object.keys(row('P1') ?? {}).join())
  check('postings aggregated', row('P1')?.postings?.length === 1 && row('P1').postings[0].photos.length === 2)

  // exclusions
  check('excludes Passed units', r.data?.length > 0 && !keys(r).includes('X'))
  check('excludes Liked units by default', r.data?.length > 0 && !keys(r).includes('L'))
  check('excludes units in the chosen collection', r.data?.length > 0 && !keys(r).includes('C'))
  check('vibe_rank excludes units with no vectors', r.data?.length > 0 && !keys(r).includes('N'))
  check('stale-model vectors are ignored (unit with only old vectors excluded)', r.data?.length > 0 && !keys(r).includes('OLD'))
  r = await rank(a, { p_show_liked: true })
  check('p_show_liked brings Liked units back (still no Passed)', keys(r).includes('L') && !keys(r).includes('X')
    && keys(r).join() === expected({ showLiked: true }).map((e) => e.key).join(), keys(r).join())
  check('a liked row carries decision = like', r.data?.find((x) => x.id === id('L'))?.decision === 'like')
  r = await rank(a, { p_collection_id: null })
  check('no collection: its unit is ranked', keys(r).join() === expected({ excludeCollection: false }).map((e) => e.key).join(), keys(r).join())
  r = await rank(a, { p_collection_id: colB })
  check("another user's collection excludes nothing and is not an error", !r.error
    && keys(r).join() === expected({ excludeCollection: false }).map((e) => e.key).join(), r.error?.message ?? keys(r).join())
  r = await rank(a, { p_collection_id: '00000000-0000-0000-0000-000000000000' })
  check('unknown collection excludes nothing and is not an error', !r.error && keys(r).includes('C'), r.error?.message)

  // best photo, matched tags, ranked_on
  r = await rank(a)
  check('best_photo_url is the argmax photo', ['P1', 'P3', 'P4'].every((k) => row('P1') && r.data.find((x) => x.id === id(k))?.best_photo_url
    === exp.find((e) => e.key === k).best), JSON.stringify(['P1', 'P3', 'P4'].map((k) => r.data?.find((x) => x.id === id(k))?.best_photo_url)))
  const tagsOf = (k) => [...(r.data?.find((x) => x.id === id(k))?.matched_tags ?? [])].sort().join()
  check('matched_tags is p_tags ∩ the unit photo tags', tagsOf('P2') === 'city_view,high_rise' && tagsOf('P1') === 'high_rise' && tagsOf('P3') === '',
    `P2=${tagsOf('P2')} P1=${tagsOf('P1')} P3=${tagsOf('P3')}`)
  check("owned (collection-image) tags never count for a unit", tagsOf('P4') === 'city_view', tagsOf('P4'))
  check('text-only units have ranked_on = text', ['T1', 'T2'].every((k) => r.data?.find((x) => x.id === id(k))?.ranked_on === 'text')
    && ['P1', 'P4', 'F1'].every((k) => r.data?.find((x) => x.id === id(k))?.ranked_on === 'photos'))
  check('text-only units still get tags from their ad photos', tagsOf('T1') === 'high_rise', tagsOf('T1'))
  check('text-only units have no best_photo_url', r.data?.find((x) => x.id === id('T1'))?.best_photo_url === null)
  r = await rank(a, { p_tags: [] })
  check('no tags: tag component is 0 for all, matched_tags empty', !r.error && r.data.length > 0 && r.data.every((x) => (x.matched_tags ?? []).length === 0), r.error?.message)

  const padded = await rank(a, { p_tags: [' high_rise ', 'city_view', 'city_view', '  '] })
  const plain = await rank(a)
  check('p_tags are trimmed and deduplicated (same ranking and tags as the clean list)', !padded.error
    && JSON.stringify(padded.data?.map((x) => [x.id, x.score, x.matched_tags])) === JSON.stringify(plain.data?.map((x) => [x.id, x.score, x.matched_tags])),
    padded.error?.message ?? 'differs')

  // p_k
  r = await rank(a, { p_k: 20 })
  check('p_k = 20 returns the top 20', r.data?.length === 20 && keys(r).join() === exp.slice(0, 20).map((e) => e.key).join(), `${r.data?.length} ${r.error?.message ?? ''}`)
  check('p_k = 20 keeps total_count of all ranked units', Number(r.data?.[0]?.total_count) === exp.length)
  r = await rank(a, { p_k: 100 })
  check('p_k = 100 accepted', !r.error && r.data.length === exp.length, r.error?.message)
  for (const k of [30, 0, -1, 1000]) {
    r = await rank(a, { p_k: k })
    check(`p_k = ${k} is rejected`, !!r.error && r.error.code === '22023', r.error ? `${r.error.code} ${r.error.message}` : 'accepted')
  }
  r = await rank(a, { p_query: null })
  check('null query vector is rejected', !!r.error)

  // filters reuse listing_unit_passes_filters
  r = await rank(a, { p_cities: ['fixtureville'] })
  check('cities filter: unit with no city excluded, order per formula over the filtered set',
    !keys(r).includes('NC') && keys(r).join() === expected({ cities: ['Fixtureville'] }).map((e) => e.key).join(), keys(r).join())
  check('no cities filter: unit with no city ranked', keys(await rank(a)).includes('NC'))
  r = await rank(a, { p_sources: ['craigslist'] })
  check('sources filter applies (only T2 and F3 have a craigslist ad)', !r.error && [...keys(r)].sort().join() === 'F3,T2', r.error?.message ?? keys(r).join())
  check('radius and max rent apply (far F5, pricey F6 not ranked; pinned-in P3 ranked)',
    !keys(await rank(a)).some((k) => k === 'F5' || k === 'F6') && keys(await rank(a)).includes('P3'))
  const ncRow = must(await admin.from('listing_units').select('*').eq('id', id('NC')).single(), 'nc row')
  const pf = await a.rpc('listing_unit_passes_filters', { p_unit: ncRow, p_cities: ['Fixtureville'] })
  check('listing_unit_passes_filters: no city + cities filter is false, not NULL', !pf.error && pf.data === false,
    pf.error?.message ?? JSON.stringify(pf.data))
  const pf2 = await a.rpc('listing_unit_passes_filters', { p_unit: ncRow })
  check('listing_unit_passes_filters: no filters is true', !pf2.error && pf2.data === true, pf2.error?.message ?? JSON.stringify(pf2.data))

  // Spec acceptance: liking a unit never changes the order (or scores) of the others.
  const before = await rank(a, { p_k: 100 })
  const scoreOf = new Map(before.data.map((x) => [x.id, x.score]))
  for (const k of ['P2', 'P1', 'F1']) { // P2 holds the text max, P1 the photo max among unreviewed
    must(await a.from('listing_reviews').upsert({ unit_id: id(k), decision: 'like' }, { onConflict: 'user_id,unit_id' }), 'like')
    const after = await rank(a, { p_k: 100 })
    const others = before.data.map((x) => x.id).filter((x) => x !== id(k))
    check(`liking ${k} does not change other units' order`, after.data.map((x) => x.id).join() === others.join(),
      after.data.map((x) => keyOf.get(x.id)).join())
    check(`liking ${k} does not change other units' scores`, after.data.every((x) => x.score === scoreOf.get(x.id)))
    must(await a.from('listing_reviews').delete().eq('unit_id', id(k)), 'unlike')
  }

  // RLS: runs as the caller, no service role.
  r = await createClient(SUPABASE_URL, SUPABASE_ANON_KEY, opt).rpc('vibe_rank', { p_search_id: searchId, p_query: QUERY, p_tags: P_TAGS, p_k: 50 })
  check('anon cannot call vibe_rank', !!r.error, r.error ? '' : `got ${r.data?.length}`)
  r = await rank(b, { p_collection_id: null })
  check("another user ranking the owner's search sees nothing", !r.error && r.data.length === 0, r.error?.message ?? `got ${r.data?.length}`)
  r = await rank(b, { p_collection_id: null, p_show_liked: true })
  check("another user's view does not see the owner's decisions", !r.error && r.data.length === 0)

  // Deck parity (review Important 2): vibe_rank (K=100, show liked, no collection) returns exactly
  // my_listing_units' deck for the same search and filters, less Passed units and units without
  // vectors.
  const hasVec = new Set(SPEC.filter((x) => x.photos?.length || x.text !== undefined).map((x) => id(x.key)))
  const passed = new Set(SPEC.filter((x) => x.decision === 'pass').map((x) => id(x.key)))
  const parity = async (label, f) => {
    const v = await rank(a, { p_k: 100, p_show_liked: true, p_collection_id: null, ...f })
    const m = await a.rpc('my_listing_units', { p_search_id: searchId, p_decision: 'all', p_limit: 1000, ...f })
    const vs = (v.data ?? []).map((x) => keyOf.get(x.id)).sort().join()
    const ms = (m.data ?? []).filter((x) => hasVec.has(x.id) && !passed.has(x.id)).map((x) => keyOf.get(x.id)).sort().join()
    check(`deck parity with my_listing_units: ${label} (${v.data?.length ?? 0} units)`, !v.error && !m.error && vs === ms,
      v.error?.message ?? m.error?.message ?? `vibe ${vs} | mlu ${ms}`)
    return v
  }
  await parity('no filters', {})
  await parity('cities', { p_cities: ['FIXTUREVILLE'] })
  await parity('sources', { p_sources: ['craigslist'] })
  await parity('sources + cities', { p_sources: ['fixture', 'craigslist'], p_cities: ['fixtureville'] })
  await parity('min beds', { p_min_beds: 2 })
  await parity('min baths + min sqft', { p_min_baths: 1, p_min_sqft: 500 })
  await parity('has photos', { p_has_photos: true })
  await parity('rooms included', { p_include_rooms: true })
  must(await a.from('listing_searches').update({ radius_miles: 2 }).eq('id', searchId), 'shrink radius')
  const small = await parity('radius 2 mi', {})
  check('radius 2 mi drops the pinned P3 (~3.5 mi)', !(small.data ?? []).some((x) => x.id === id('P3')))
  await parity('radius 2 mi + cities', { p_cities: ['Fixtureville'] })
  must(await a.from('listing_searches').update({ radius_miles: 25 }).eq('id', searchId), 'restore radius')

  // Exact scoring at scale (review Important 1): 2,100 filler photos (300 units x 7) all nearer the
  // query than TT's best photo. TT has the best text and every tag, so it must still be ranked
  // (an HNSW pool of 2,000 photos would have dropped it).
  search2Id = must(await a.from('listing_searches').insert({
    label: `__fixture__ vibe-rank big ${STAMP}`, center_lat: 37.0, center_lon: -122.0, radius_miles: 25,
    max_rent_cents: 900000, active: false,
  }).select('id').single(), 'big search').id
  const BIG = [{ key: 'TT', photos: [0.3], text: 0.95 }, { key: 'ANCHOR', photos: [0.9] },
    ...Array.from({ length: 300 }, (_, j) => ({ key: `B${j}`, photos: Array.from({ length: 7 }, (_, i) => 0.31 + 0.00005 * (j * 7 + i)), text: j < 10 ? 0.1 : undefined }))]
  const bigUnits = must(await admin.from('listing_units').insert(BIG.map((x) => ({
    fingerprint: `vibe-rank-check-${STAMP}-big-${x.key}`, street: `${x.key} Vibe Big St`, city: 'Fixtureville', region: 'CA', is_fixture: true,
  }))).select('id, fingerprint'), 'big units')
  const bigId = new Map(bigUnits.map((u) => [u.fingerprint.split('-').pop(), u.id]))
  bigIds.push(...bigId.values())
  const bigPosts = must(await admin.from('listing_postings').insert(BIG.map((x) => ({
    unit_id: bigId.get(x.key), source: 'fixture', source_listing_id: `vibe-rank-check-${STAMP}-big-${x.key}`,
    title: `${x.key} vibe big`, photos: x.photos.map((_, i) => `${BASE}/big-${x.key}-${i}.jpg`), flags: [],
  }))).select('id, unit_id'), 'big postings')
  const bigPost = new Map(bigPosts.map((p) => [p.unit_id, p.id]))
  must(await admin.from('search_matches').insert(BIG.map((x) => ({ search_id: search2Id, unit_id: bigId.get(x.key) }))), 'big matches')
  const bigPhotos = BIG.flatMap((x) => x.photos.map((c, i) => ({
    photo_url: `${BASE}/big-${x.key}-${i}.jpg`, posting_id: bigPost.get(bigId.get(x.key)), unit_id: bigId.get(x.key),
    embedding: vecCos(c, 1 + i), model: PHOTO_MODEL,
  })))
  for (let o = 0; o < bigPhotos.length; o += 300) must(await admin.from('listing_photo_embeddings').insert(bigPhotos.slice(o, o + 300)), 'big photos')
  must(await admin.from('listing_text_embeddings').insert(BIG.filter((x) => x.text !== undefined).map((x) => ({
    unit_id: bigId.get(x.key), embedding: vecCos(x.text, 9), model: TEXT_MODEL, source_hash: 'fixture' }))), 'big texts')
  must(await admin.from('listing_photo_tags').insert({ photo_url: `${BASE}/big-TT-0.jpg`, room: 'living', tags: P_TAGS, caption: 'fixture', model: TAG_MODEL }), 'big tag')
  const fillerNearer = bigPhotos.filter((x) => !x.photo_url.includes('big-TT-')).length
  const big = await a.rpc('vibe_rank', { p_search_id: search2Id, p_query: QUERY, p_tags: P_TAGS, p_k: 20 })
  const ttAt = (big.data ?? []).findIndex((x) => x.id === bigId.get('TT'))
  check(`unit behind ${fillerNearer} nearer photos, with best text + every tag, is ranked (top 20)`, !big.error && ttAt >= 0,
    big.error?.message ?? `TT not in top 20`)
  check('...and ranks 2nd, right after the 0.9 anchor (0.40 vs <= 0.25 for fillers)', ttAt === 1 && big.data[0].id === bigId.get('ANCHOR'), `TT at ${ttAt}`)
  check('every filtered unit with a vector is counted (302)', Number(big.data?.[0]?.total_count) === BIG.length, String(big.data?.[0]?.total_count))
  // Per-photo cost: the big deck (2,101 photos) against the small one (~40 photos).
  const smallPhotos = photoRows.filter((x) => x.model === PHOTO_MODEL).length
  const tSmall = await medianMs(7, () => rank(a, { p_k: 100 }))
  const tBig = await medianMs(7, () => a.rpc('vibe_rank', { p_search_id: search2Id, p_query: QUERY, p_tags: P_TAGS, p_k: 100 }))
  // Same 302 units with 1 photo each: the difference is the cost of the 1,800 extra photos alone.
  const extra = bigPhotos.filter((x) => /-[1-6]\.jpg$/.test(x.photo_url)).map((x) => x.photo_url)
  for (let o = 0; o < extra.length; o += 200) must(await admin.from('listing_photo_embeddings').delete().in('photo_url', extra.slice(o, o + 200)), 'drop extra photos')
  const tBig1 = await medianMs(7, () => a.rpc('vibe_rank', { p_search_id: search2Id, p_query: QUERY, p_tags: P_TAGS, p_k: 100 }))
  perPhotoMs = Math.max(0, (tBig - tBig1) / extra.length)
  console.log(`INFO  scale: small deck ${smallPhotos} photos ${tSmall.toFixed(0)} ms; big deck ${BIG.length} units with ${bigPhotos.length} photos`
    + ` ${tBig.toFixed(0)} ms, with ${bigPhotos.length - extra.length} photos ${tBig1.toFixed(0)} ms;`
    + ` ${(perPhotoMs * 1000).toFixed(1)} us per extra photo; ${((tBig1 - tSmall) / (BIG.length - 30) * 1000).toFixed(0)} us per extra unit`)

  // Timing on live data.
  if (!process.argv.includes('--no-timing')) {
    const live = must(await admin.from('listing_searches').select('*').eq('active', true).neq('label', LIVE_SEARCH_LABEL_SKIP)
      .order('created_at', { ascending: true }).limit(1), 'live search')[0]
    if (!live) console.log('SKIP  timing: no live search')
    else {
      timingSearchId = must(await a.from('listing_searches').insert({
        label: `__fixture__ vibe-rank timing ${STAMP}`, center_label: live.center_label, center_lat: live.center_lat,
        center_lon: live.center_lon, radius_miles: live.radius_miles, max_rent_cents: live.max_rent_cents,
        min_beds: live.min_beds, min_baths: live.min_baths, active: false,
      }).select('id').single(), 'timing search').id
      const matched = []
      for (let o = 0; ; o += 1000) {
        const page = must(await admin.from('search_matches').select('unit_id, distance_miles').eq('search_id', live.id).order('unit_id').range(o, o + 999), 'live matches')
        matched.push(...page)
        if (page.length < 1000) break
      }
      for (let o = 0; o < matched.length; o += 500)
        must(await admin.from('search_matches').insert(matched.slice(o, o + 500).map((m) => ({ ...m, search_id: timingSearchId }))), 'timing matches')
      const times = []
      let last
      for (let i = 0; i < 6; i++) {
        const q = randomVec(), t0 = performance.now()
        last = await a.rpc('vibe_rank', { p_search_id: timingSearchId, p_query: q, p_tags: ['high_rise', 'large_windows', 'city_view'], p_k: i % 2 ? 100 : 50 })
        times.push(performance.now() - t0)
        if (last.error) break
      }
      const pings = []
      for (let i = 0; i < 3; i++) {
        const t1 = performance.now()
        await a.from('listing_searches').select('id').eq('id', timingSearchId)
        pings.push(performance.now() - t1)
      }
      const rtt = Math.min(...pings)
      const warm = times.slice(1).sort((x, y) => x - y)
      const median = warm[Math.floor(warm.length / 2)]
      const by = (last.data ?? []).reduce((m, x) => ((m[x.ranked_on] = (m[x.ranked_on] ?? 0) + 1), m), {})
      console.log(`INFO  timing: ${matched.length} matched units; ranked ${last.data?.[0]?.total_count ?? 0}; returned ${JSON.stringify(by)};`
        + ` calls ms ${times.map((x) => x.toFixed(0)).join(', ')}; network round trip (1-row select) ${rtt.toFixed(0)} ms`)
      const liveIds = matched.map((m) => m.unit_id)
      let livePhotos = 0
      for (let o = 0; o < liveIds.length; o += 200) {
        const c = await admin.from('listing_photo_embeddings').select('photo_url', { count: 'exact', head: true }).eq('model', PHOTO_MODEL).in('unit_id', liveIds.slice(o, o + 200))
        livePhotos += c.count ?? 0
      }
      if (perPhotoMs !== null) {
        const est = median + perPhotoMs * (17600 - livePhotos)
        console.log(`INFO  live deck has ${livePhotos} photo vectors; estimate at 17,600: ${median.toFixed(0)} + ${(perPhotoMs * 1000).toFixed(1)} us x ${17600 - livePhotos} = ${est.toFixed(0)} ms`)
      }
      check('vibe_rank on live data succeeds', !last.error, last.error?.message)
      check('vibe_rank on live data under 1 s (warm median, incl. network)', median < 1000, `${median?.toFixed(0)} ms`)
    }
  }
} catch (e) {
  console.error('ERROR', e.message)
  failures++
} finally {
  if (timingSearchId) await admin.from('listing_searches').delete().eq('id', timingSearchId)
  if (searchId) await admin.from('listing_searches').delete().eq('id', searchId)
  if (search2Id) await admin.from('listing_searches').delete().eq('id', search2Id)
  for (let o = 0; o < bigIds.length; o += 100) await admin.from('listing_units').delete().in('id', bigIds.slice(o, o + 100)).eq('is_fixture', true)
  if (colA) await admin.from('listing_collections').delete().eq('id', colA)
  if (owner && unitIds.size) await admin.from('listing_reviews').delete().eq('user_id', owner.id).in('unit_id', [...unitIds.values()])
  if (unitIds.size) await admin.from('listing_units').delete().in('id', [...unitIds.values()]).eq('is_fixture', true)
  await admin.from('listing_photo_tags').delete().like('photo_url', `${BASE}/%`)
  if (other) await admin.auth.admin.deleteUser(other)
  const left = await admin.from('listing_units').select('id', { count: 'exact', head: true }).like('fingerprint', `vibe-rank-check-${STAMP}-%`)
  const leftCols = owner ? await admin.from('listing_collections').select('id', { count: 'exact', head: true }).like('name', '__fixture__ vibe-rank%') : { count: 0 }
  const leftTags = await admin.from('listing_photo_tags').select('photo_url', { count: 'exact', head: true }).like('photo_url', `${BASE}/%`)
  console.log(`cleanup: ${left.count ?? '?'} fixture units, ${leftTags.count ?? '?'} fixture tags, ${leftCols.count ?? '?'} fixture collections left`)
}
console.log(failures ? `\n${failures} FAILED` : '\nall passed')
process.exit(failures ? 1 : 0)
