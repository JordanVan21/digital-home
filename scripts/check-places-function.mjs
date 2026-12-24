// Live check for the `places` Edge Function (AGE-47). Run:
//   node --env-file=.env scripts/check-places-function.mjs
// Signs in as the agents test user (agents-test@example.com, LISTINGS_TEST_PASSWORD) and
// picks a matched building from listing_place_matches. Prints no keys, tokens or Google
// content (names, ratings, addresses): only status codes and counts.
import { createRequire } from 'node:module'
const require = createRequire(new URL('../apps/web/package.json', import.meta.url))
const { createClient } = require('@supabase/supabase-js')
const { SUPABASE_URL, SUPABASE_ANON_KEY, LISTINGS_TEST_PASSWORD } = process.env
const fn = `${SUPABASE_URL}/functions/v1/places`
let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` -- ${detail}` : ''}`)
  if (!ok) failures++
}
const get = (path, token, extra = {}) =>
  fetch(`${fn}/${path}`, { redirect: 'manual', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra } })

let r = await get('details?place_id=ChIJ49IOlfjBj4ARGd8IEHxSUs8', null)
check('no token: 401', r.status === 401, `got ${r.status}`)
r = await get('details?place_id=ChIJ49IOlfjBj4ARGd8IEHxSUs8', SUPABASE_ANON_KEY, { apikey: SUPABASE_ANON_KEY })
check('anon key only: 401', r.status === 401, `got ${r.status}`)

const c = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false } })
const { data: s, error } = await c.auth.signInWithPassword({ email: 'agents-test@example.com', password: LISTINGS_TEST_PASSWORD })
if (error) { check('sign in', false, error.message); process.exit(1) }
const token = s.session.access_token
const { data: m } = await c.from('listing_place_matches').select('place_id')
  .eq('status', 'matched').eq('place_kind', 'building').limit(1)
const placeId = m?.[0]?.place_id ?? 'ChIJ49IOlfjBj4ARGd8IEHxSUs8'
console.log(m?.[0] ? 'using a matched building place id' : '(no building matched yet; using a fixed id)')

r = await get('details?place_id=not-ours-0123456789', token)
check('signed in, unknown place: 404', r.status === 404, `got ${r.status}`)
r = await get(`details?place_id=${placeId}`, token, { origin: 'http://localhost:5173' })
const body = await r.json().catch(() => null)
if (r.status === 503) check('signed in: details', false, 'GOOGLE_MAPS_API_KEY secret is not set (503)')
else {
  check('signed in: details 200', r.status === 200, `got ${r.status}${body?.error ? ` (${body.error})` : ''}`)
  check('details has rating, count, maps link', body && 'rating' in body && 'userRatingCount' in body && 'googleMapsUri' in body,
    body ? `${body.photos?.length} photos` : '')
  check('CORS for the web origin', r.headers.get('access-control-allow-origin') === 'http://localhost:5173')
  const name = body?.photos?.[0]?.name
  if (name) {
    r = await get(`photo?name=${encodeURIComponent(name)}&maxWidthPx=400`, token)
    check('photo: 302 to googleusercontent', r.status === 302 && /^https:\/\/[^/]*googleusercontent\.com\//.test(r.headers.get('location') ?? ''), `got ${r.status}`)
    r = await get(`photo?name=${encodeURIComponent(name)}&maxWidthPx=400&format=json`, token)
    const j = await r.json().catch(() => null)
    check('photo format=json gives photoUri', r.status === 200 && typeof j?.photoUri === 'string')
  }
}
const pre = await fetch(`${fn}/details`, { method: 'OPTIONS', headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } })
check('CORS preflight', pre.ok && pre.headers.get('access-control-allow-origin') === 'http://localhost:5173', `got ${pre.status}`)
console.log(failures ? `${failures} failure(s)` : 'all passed')
process.exit(failures ? 1 : 0)
