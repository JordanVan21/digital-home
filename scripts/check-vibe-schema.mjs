// Vibe-search schema check (AGE-49). Run:
//   node --env-file=.env scripts/check-vibe-schema.mjs
// Signs in as the test user and a temporary second user (created and deleted here).
// Every fixture row/object is removed in `finally`.
import { createRequire } from 'node:module'
import { adminClient, findTestUser, TEST_EMAIL } from './listings-fixture.mjs'
const require = createRequire(new URL('../apps/web/package.json', import.meta.url))
const { createClient } = require('@supabase/supabase-js')
const { SUPABASE_URL, SUPABASE_ANON_KEY, LISTINGS_TEST_PASSWORD } = process.env
if (!LISTINGS_TEST_PASSWORD) { console.error('LISTINGS_TEST_PASSWORD must be set'); process.exit(2) }
const opt = { auth: { persistSession: false } }
const admin = adminClient()
const DIM = 768
const vec = (x) => `[${Array.from({ length: DIM }, (_, i) => (i === 0 ? x : 0)).join(',')}]`
const MODEL = '__fixture__'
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
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
let other, owner, photoUrl = 'https://example.invalid/__fixture__/p1.jpg', unitId, postingId
const objects = []
try {
  owner = await findTestUser(admin)
  if (!owner) throw new Error('test user missing: run listings-fixture seed first')
  const { data: posting } = await admin.from('listing_postings').select('id, unit_id').limit(1).single()
  postingId = posting.id; unitId = posting.unit_id

  const email = `vibe-${Date.now()}@example.com`, password = `Vibe-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (created.error) throw new Error(created.error.message)
  other = created.data.user.id
  const a = await signIn(TEST_EMAIL, LISTINGS_TEST_PASSWORD)
  const b = await signIn(email, password)

  // description column
  const d = await admin.from('listing_postings').select('description').limit(1)
  check('listing_postings.description exists', !d.error, d.error?.message)

  // owner CRUD
  const col = await a.from('listing_collections').insert({ name: '__fixture__ vibe', description: 'high rise' }).select().single()
  check('owner creates collection (user_id defaults to auth.uid())', !col.error && col.data?.user_id === owner.id, col.error?.message)
  const colId = col.data?.id
  const it = await a.from('listing_collection_items').insert({ collection_id: colId, unit_id: unitId }).select().single()
  check('owner adds a unit item (status defaults ready)', !it.error && it.data?.status === 'ready', it.error?.message)
  const none = await a.from('listing_collection_items').insert({ collection_id: colId }).select()
  check('item with no source rejected', !!none.error)
  const two = await a.from('listing_collection_items').insert({ collection_id: colId, unit_id: unitId, image_url: 'https://example.invalid/x.jpg' }).select()
  check('item with two sources rejected', !!two.error)
  const badStatus = await a.from('listing_collection_items').insert({ collection_id: colId, image_url: 'https://example.invalid/y.jpg', status: 'bogus' }).select()
  check('item with bad status rejected', !!badStatus.error)
  const urlItem = await a.from('listing_collection_items').insert({ collection_id: colId, image_url: 'https://example.invalid/z.jpg', status: 'pending' }).select().single()
  check('owner adds a pending url item', !urlItem.error, urlItem.error?.message)
  const job = await a.from('style_reference_jobs').insert({ item_id: urlItem.data?.id, url: 'https://example.invalid/z.jpg' }).select().single()
  check('owner creates style_reference_job', !job.error && job.data?.status === 'pending', job.error?.message)
  const stranger = await b.from('listing_collection_items').insert({ collection_id: colId, image_url: 'https://example.invalid/q.jpg' }).select()
  check("other user cannot add item to owner's collection", !!stranger.error)
  const strangerJob = await b.from('style_reference_jobs').insert({ item_id: urlItem.data?.id, url: 'https://example.invalid/q.jpg' }).select()
  check("other user cannot add job for owner's item", !!strangerJob.error)

  // isolation
  for (const t of ['listing_collections', 'listing_collection_items', 'style_reference_jobs']) {
    const r = await b.from(t).select('*')
    check(`other user sees 0 rows of owner's ${t}`, !r.error && r.data.length === 0, r.error?.message ?? `got ${r.data?.length}`)
  }
  const upd = await b.from('listing_collections').update({ name: 'hijack' }).eq('id', colId).select()
  check("other user cannot update owner's collection", !upd.error && upd.data.length === 0)
  const del = await b.from('listing_collections').delete().eq('id', colId).select()
  check("other user cannot delete owner's collection", !del.error && del.data.length === 0)
  const ownRead = await a.from('listing_collections').select('id').eq('id', colId)
  check('owner reads own collection', ownRead.data?.length === 1)

  // embeddings + tags: service role writes, authenticated reads, no client writes
  const pe = await admin.from('listing_photo_embeddings').insert({ photo_url: photoUrl, posting_id: postingId, unit_id: unitId, embedding: vec(1), model: MODEL })
  check('service role writes photo embedding', !pe.error, pe.error?.message)
  const te = await admin.from('listing_text_embeddings').upsert({ unit_id: unitId, embedding: vec(1), model: MODEL, source_hash: 'x' })
  check('service role writes text embedding', !te.error, te.error?.message)
  const tg = await admin.from('listing_photo_tags').insert({ photo_url: photoUrl, room: 'kitchen', tags: ['bright'], caption: 'c', model: MODEL })
  check('service role writes photo tags', !tg.error, tg.error?.message)
  for (const [t, key] of [['listing_photo_embeddings', 'photo_url'], ['listing_text_embeddings', 'unit_id'], ['listing_photo_tags', 'photo_url']]) {
    const r = await a.from(t).select(key).limit(1)
    check(`authenticated reads ${t}`, !r.error && r.data.length >= 1, r.error?.message ?? `got ${r.data?.length}`)
  }
  const w1 = await a.from('listing_photo_embeddings').insert({ photo_url: photoUrl + '2', posting_id: postingId, unit_id: unitId, embedding: vec(1), model: MODEL })
  check('authenticated cannot insert photo embedding', !!w1.error)
  const w2 = await a.from('listing_text_embeddings').insert({ unit_id: unitId, embedding: vec(1), model: MODEL, source_hash: 'y' })
  check('authenticated cannot insert text embedding', !!w2.error)
  const w3 = await a.from('listing_photo_tags').insert({ photo_url: photoUrl + '2', room: 'x', tags: [], caption: '', model: MODEL })
  check('authenticated cannot insert photo tags', !!w3.error)
  const w4 = await a.from('listing_photo_tags').update({ room: 'hack' }).eq('photo_url', photoUrl).select()
  check('authenticated cannot update photo tags', !w4.error ? w4.data.length === 0 : true)

  // storage
  const own = `${owner.id}/${colId}/__fixture__.png`
  const up = await a.storage.from('style-references').upload(own, png, { contentType: 'image/png' })
  if (!up.error) objects.push(own)
  check('user uploads to own style-references path', !up.error, up.error?.message)
  const rd = await a.storage.from('style-references').download(own)
  check('user reads own object', !rd.error, rd.error?.message)
  const foreign = `${other}/${colId}/__fixture__.png`
  const bad = await a.storage.from('style-references').upload(foreign, png, { contentType: 'image/png' })
  if (!bad.error) objects.push(foreign)
  check("user cannot upload to another user's path", !!bad.error)
  const rb = await b.storage.from('style-references').download(own)
  check("other user cannot read owner's object", !!rb.error)

  // cascade: deleting the collection removes items and jobs
  const rm = await a.from('listing_collections').delete().eq('id', colId).select()
  check('owner deletes collection', !rm.error && rm.data.length === 1, rm.error?.message)
  const left = await admin.from('listing_collection_items').select('id').eq('collection_id', colId)
  const leftJobs = await admin.from('style_reference_jobs').select('id').eq('item_id', urlItem.data?.id ?? '00000000-0000-0000-0000-000000000000')
  check('delete cascades to items and jobs', left.data?.length === 0 && leftJobs.data?.length === 0)
} catch (e) {
  check('script ran', false, e.message)
} finally {
  if (objects.length) await admin.storage.from('style-references').remove(objects)
  await admin.from('listing_photo_embeddings').delete().eq('model', MODEL)
  await admin.from('listing_text_embeddings').delete().eq('model', MODEL)
  await admin.from('listing_photo_tags').delete().eq('model', MODEL)
  if (owner) await admin.from('listing_collections').delete().eq('user_id', owner.id).like('name', '__fixture__%')
  if (other) await admin.auth.admin.deleteUser(other)
}
console.log(failures ? `${failures} FAILED` : 'ALL PASS')
process.exit(failures ? 1 : 0)
