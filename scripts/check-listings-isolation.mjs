// Owner-isolation check. Run after `listings-fixture.mjs seed`:
//   LISTINGS_TEST_PASSWORD=... node --env-file=.env scripts/check-listings-isolation.mjs
// Signs in as the test user, then as a temporary second user (created and deleted here).
import { createRequire } from 'node:module'
import { adminClient, findTestUser, TEST_EMAIL, FIXTURE_LABEL } from './listings-fixture.mjs'
const require = createRequire(new URL('../apps/web/package.json', import.meta.url))
const { createClient } = require('@supabase/supabase-js')
const { SUPABASE_URL, SUPABASE_ANON_KEY, LISTINGS_TEST_PASSWORD } = process.env
if (!LISTINGS_TEST_PASSWORD) { console.error('LISTINGS_TEST_PASSWORD must be set'); process.exit(2) }
const opt = { auth: { persistSession: false } }
const admin = adminClient()
let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` -- ${detail}` : ''}`)
  if (!ok) failures++
}
const signIn = async (email, password) => {
  const c = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, opt)
  const { error } = await c.auth.signInWithPassword({ email, password })
  if (error) throw new Error(`sign in ${email}: ${error.message}`)
  return c
}
let other
try {
  const owner = await findTestUser(admin)
  if (!owner) throw new Error('test user missing: run seed first')
  const { data: ownedSearch } = await admin.from('listing_searches').select('id').eq('user_id', owner.id).eq('label', FIXTURE_LABEL).single()
  const { data: someUnit } = await admin.from('listing_units').select('id').eq('is_fixture', true).limit(1).single()
  // The owner has a review so "0 rows" for the other user is meaningful.
  await admin.from('listing_reviews').delete().eq('user_id', owner.id) // known starting state
  await admin.from('listing_reviews').upsert({ user_id: owner.id, unit_id: someUnit.id, decision: 'like' })

  const a = await signIn(TEST_EMAIL, LISTINGS_TEST_PASSWORD)
  const rpc = await a.rpc('my_listing_units', { p_search_id: ownedSearch.id, p_decision: 'all', p_limit: 50 })
  check('owner sees 6 units via my_listing_units', !rpc.error && rpc.data.length === 6, rpc.error?.message ?? `got ${rpc.data?.length}`)
  const ownRev = await a.from('listing_reviews').select('unit_id')
  check('owner sees own review', (ownRev.data?.length ?? 0) === 1, `got ${ownRev.data?.length}`)

  const email = `isolation-${Date.now()}@example.com`, password = `Iso-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (created.error) throw new Error(created.error.message)
  other = created.data.user.id
  const b = await signIn(email, password)
  const s = await b.from('listing_searches').select('id')
  check("other user sees 0 of owner's searches", !s.error && s.data.length === 0, s.error?.message ?? `got ${s.data?.length}`)
  const m = await b.from('search_matches').select('unit_id')
  check("other user sees 0 of owner's search_matches", !m.error && m.data.length === 0, m.error?.message ?? `got ${m.data?.length}`)
  const r = await b.from('listing_reviews').select('unit_id')
  check("other user sees 0 of owner's reviews", !r.error && r.data.length === 0, r.error?.message ?? `got ${r.data?.length}`)
  const runs = await b.from('scrape_runs').select('id')
  check('other user sees 0 scrape_runs', !runs.error && runs.data.length === 0, runs.error?.message ?? `got ${runs.data?.length}`)
  const rp = await b.rpc('my_listing_units', { p_search_id: ownedSearch.id, p_decision: 'all', p_limit: 50 })
  check("other user's my_listing_units on owner's search returns 0", !rp.error && rp.data.length === 0, rp.error?.message ?? `got ${rp.data?.length}`)
  const ins = await b.from('listing_reviews').insert({ user_id: owner.id, unit_id: someUnit.id, decision: 'pass' })
  check("other user cannot insert a review as the owner", !!ins.error, ins.error ? ins.error.message : 'insert succeeded')
  const upd = await b.from('listing_reviews').update({ decision: 'pass' }).eq('user_id', owner.id).select()
  check("other user cannot update the owner's review", !upd.error && upd.data.length === 0, upd.error?.message ?? `updated ${upd.data?.length}`)
  const { data: after } = await admin.from('listing_reviews').select('decision').eq('user_id', owner.id).eq('unit_id', someUnit.id).single()
  check("owner's review unchanged ('like')", after?.decision === 'like', after?.decision)
} catch (e) {
  check('script ran', false, e.message)
} finally {
  if (other) await admin.auth.admin.deleteUser(other)
  const o = await findTestUser(admin)
  if (o) await admin.from('listing_reviews').delete().eq('user_id', o.id)
}
console.log(failures ? `${failures} FAILED` : 'ALL PASS')
process.exit(failures ? 1 : 0)
