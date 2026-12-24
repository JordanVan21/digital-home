// Repeatable listings test data. Run:
//   LISTINGS_TEST_PASSWORD=... node --env-file=.env scripts/listings-fixture.mjs seed
//   node --env-file=.env scripts/listings-fixture.mjs wipe [--user]
//   node --env-file=.env scripts/listings-fixture.mjs reset-reviews
// Only touches is_fixture units, the test user's `__fixture__` search and the test user's reviews.
import { createRequire } from 'node:module'
const require = createRequire(new URL('../apps/web/package.json', import.meta.url))
const { createClient } = require('@supabase/supabase-js')

export const TEST_EMAIL = 'agents-test@example.com'
export const FIXTURE_LABEL = '__fixture__'
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, LISTINGS_TEST_PASSWORD } = process.env

export function adminClient() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing (use --env-file=.env)')
  return createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
}
const ok = (r, what) => {
  if (r.error) throw new Error(`${what}: ${r.error.message}`)
  return r.data
}

export async function findTestUser(admin) {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 })
    if (error) throw new Error(`listUsers: ${error.message}`)
    const u = data.users.find((x) => x.email === TEST_EMAIL)
    if (u) return u
    if (data.users.length < 200) return null
  }
  return null
}

const photos = (n) => [1, 2].map((i) => `https://placehold.co/600x400?text=Fixture+${n}+photo+${i}`)
const hoursAgo = (h) => new Date(Date.now() - h * 3600e3).toISOString()
// Newest first: the review deck shows unit 1 first.
const UNITS = [
  { n: 1, street: '101 Fixture Ave', city: 'San Jose', lat: 37.3382, lon: -121.8863, beds: 2, baths: 1, sqft: 850, price: 245000, miles: 14.2, ads: [245000], photos: 2 },
  { n: 2, street: '202 Fixture St', city: 'San Jose', lat: 37.3541, lon: -121.9552, beds: 1, baths: 1, sqft: 640, price: 230000, miles: 12.1, ads: [230000, 250000], photos: 2 },
  { n: 3, street: '303 Fixture Blvd', city: 'Fremont', lat: 37.5485, lon: -121.9886, beds: 0, baths: 1, sqft: 480, price: 195000, miles: 0.4, ads: [195000], photos: 1 },
  { n: 4, street: '404 Fixture Way', city: 'Milpitas', lat: 37.4323, lon: -121.8996, beds: 1, baths: 1, sqft: null, price: null, miles: 8.3, ads: [null], photos: 2, flags: ['price_unknown'] },
  { n: 5, street: '505 Fixture Ct', city: 'Santa Clara', lat: 37.3541, lon: -121.9552, beds: 3, baths: 2, sqft: 1200, price: 299000, miles: 15.8, ads: [299000], photos: 0 },
  { n: 6, street: '606 Fixture Dr', city: 'Newark', lat: 37.5297, lon: -122.0402, beds: 2, baths: 2, sqft: 900, price: 270000, miles: 3.1, ads: [270000], photos: 2 },
]

async function wipeData(admin, user) {
  ok(await admin.from('listing_units').delete().eq('is_fixture', true), 'delete fixture units')
  if (user) {
    // The fixture search is inactive. Saving it in the editor renames it (AGE-36 spec), so match on
    // inactive rather than on the label alone; active (real) searches are never touched.
    ok(await admin.from('listing_searches').delete().eq('user_id', user.id).or(`label.eq.${FIXTURE_LABEL},active.eq.false`), 'delete fixture search')
    ok(await admin.from('listing_reviews').delete().eq('user_id', user.id), 'delete reviews')
  }
}

async function seed() {
  if (!LISTINGS_TEST_PASSWORD) throw new Error('LISTINGS_TEST_PASSWORD must be set (the password for ' + TEST_EMAIL + ')')
  const admin = adminClient()
  let user = await findTestUser(admin)
  if (!user) {
    user = ok(await admin.auth.admin.createUser({ email: TEST_EMAIL, password: LISTINGS_TEST_PASSWORD, email_confirm: true }), 'create user').user
    console.log('created test user')
  } else {
    ok(await admin.auth.admin.updateUserById(user.id, { password: LISTINGS_TEST_PASSWORD, email_confirm: true }), 'sync password')
  }
  await wipeData(admin, user) // idempotent: always rebuild the same 6
  const search = ok(await admin.from('listing_searches').insert({
    user_id: user.id, label: FIXTURE_LABEL, center_label: 'Fremont, CA', center_lat: 37.5485, center_lon: -121.9886,
    radius_miles: 25, max_rent_cents: 300000, active: false,
  }).select('id').single(), 'insert search')
  const stamp = Date.now()
  for (const u of UNITS) {
    const ph = photos(u.n).slice(0, u.photos)
    const unit = ok(await admin.from('listing_units').insert({
      fingerprint: `fixture-${u.n}`, street: u.street, city: u.city, region: 'CA', lat: u.lat, lon: u.lon,
      beds: u.beds, baths: u.baths, sqft: u.sqft, price_cents: u.price, primary_photo: ph[0] ?? null,
      is_fixture: true, first_seen_at: hoursAgo(u.n), last_seen_at: hoursAgo(0),
    }).select('id').single(), `insert unit ${u.n}`)
    ok(await admin.from('listing_postings').insert(u.ads.map((p, i) => ({
      unit_id: unit.id, source: 'fixture', source_listing_id: `fixture-${stamp}-${u.n}-${i}`,
      url: `https://example.com/fixture/${u.n}/${i}`, title: `Fixture apartment ${u.n}${i ? ` (ad ${i + 1})` : ''}`,
      price_cents: p, photos: ph, flags: u.flags ?? [],
      first_seen_at: hoursAgo(u.n + i * 0.1),
    }))), `insert postings ${u.n}`)
    ok(await admin.from('search_matches').insert({ search_id: search.id, unit_id: unit.id, distance_miles: u.miles }), `insert match ${u.n}`)
  }
  console.log(`seeded ${UNITS.length} fixture units for ${TEST_EMAIL}`)
}

async function wipe(withUser) {
  const admin = adminClient()
  const user = await findTestUser(admin)
  await wipeData(admin, user)
  if (withUser && user) {
    ok(await admin.auth.admin.deleteUser(user.id), 'delete user')
    console.log('deleted test user')
  }
  const { count } = await admin.from('listing_units').select('id', { count: 'exact', head: true }).eq('is_fixture', true)
  console.log(`wiped; is_fixture units remaining: ${count}`)
}

async function resetReviews() {
  const admin = adminClient()
  const user = await findTestUser(admin)
  if (user) ok(await admin.from('listing_reviews').delete().eq('user_id', user.id), 'delete reviews')
  console.log('test user reviews cleared')
}

async function listReviews() {
  const admin = adminClient()
  const user = await findTestUser(admin)
  const { data } = await admin.from('listing_reviews').select('decision').eq('user_id', user.id)
  console.log(data.map((r) => r.decision).sort().join())
}

const cmd = process.argv[2]
if (import.meta.url === new URL(process.argv[1], 'file://').href || process.argv[1]?.endsWith('listings-fixture.mjs')) {
  const run = { seed, wipe: () => wipe(process.argv.includes('--user')), 'reset-reviews': resetReviews, 'list-reviews': listReviews }[cmd]
  if (!run) { console.error('usage: listings-fixture.mjs seed|wipe [--user]|reset-reviews|list-reviews'); process.exit(2) }
  run().catch((e) => { console.error('FAILED:', e.message); process.exit(1) })
}
