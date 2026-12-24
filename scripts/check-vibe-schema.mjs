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
const STAMP = Date.now()
const photoUrl = `https://example.invalid/__fixture__/${STAMP}/p1.jpg`
const denied = (r) => r.error?.code === '42501' // insufficient_privilege / RLS violation
let other, owner, unitId, unit2Id, postingId
const objects = []
try {
  owner = await findTestUser(admin)
  if (!owner) throw new Error('test user missing: run listings-fixture seed first')
  // Own fixture units (is_fixture = true): the script never touches rows tied to a real unit.
  const mkUnit = async (n) => {
    const r = await admin.from('listing_units').insert({
      fingerprint: `vibe-schema-check-${STAMP}-${n}`, street: `${n} Vibe Check St`, city: 'Fixtureville', region: 'CA',
      lat: 37.0, lon: -122.0, is_fixture: true,
    }).select('id').single()
    if (r.error) throw new Error(`fixture unit: ${r.error.message}`)
    return r.data.id
  }
  unitId = await mkUnit(1)
  unit2Id = await mkUnit(2)
  const post = await admin.from('listing_postings').insert({
    unit_id: unitId, source: 'fixture', source_listing_id: `vibe-schema-check-${STAMP}`, title: 'vibe check',
  }).select('id').single()
  if (post.error) throw new Error(`fixture posting: ${post.error.message}`)
  postingId = post.data.id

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
  // Upload paths: only under <own uid>/<this collection id>/ (AGE-51 fix round 2).
  const colB = await b.from('listing_collections').insert({ name: '__fixture__ vibe b' }).select().single()
  check('other user creates own collection', !colB.error, colB.error?.message)
  const pathA = await b.from('listing_collection_items').insert({ collection_id: colB.data.id, image_path: `${owner.id}/${colId}/ref.jpg` }).select()
  check("other user cannot add an item pointing at owner's upload path (42501)", denied(pathA), pathA.error ? `${pathA.error.code} ${pathA.error.message}` : 'insert succeeded')
  const pathOtherCol = await b.from('listing_collection_items').insert({ collection_id: colB.data.id, image_path: `${other}/${colId}/ref.jpg` }).select()
  check("user cannot use own folder of another collection id (42501)", denied(pathOtherCol), pathOtherCol.error ? `${pathOtherCol.error.code}` : 'insert succeeded')
  const pathDots = await b.from('listing_collection_items').insert({ collection_id: colB.data.id, image_path: `${other}/${colB.data.id}/../../${owner.id}/${colId}/ref.jpg` }).select()
  check("user cannot climb out of own folder with '..' (42501)", denied(pathDots), pathDots.error ? `${pathDots.error.code}` : 'insert succeeded')
  const pathOwn = await b.from('listing_collection_items').insert({ collection_id: colB.data.id, image_path: `${other}/${colB.data.id}/ref.jpg` }).select().single()
  check('user adds an item in own collection folder', !pathOwn.error, pathOwn.error?.message)
  const moveA = await b.from('listing_collection_items').update({ image_path: `${owner.id}/${colId}/ref.jpg` }).eq('id', pathOwn.data?.id).select()
  check("user cannot repoint own item at owner's upload path", denied(moveA) || (!moveA.error && moveA.data.length === 0), moveA.error ? `${moveA.error.code}` : `updated ${moveA.data?.length}`)
  const ownRead = await a.from('listing_collections').select('id').eq('id', colId)
  check('owner reads own collection', ownRead.data?.length === 1)

  // embeddings + tags: service role writes, authenticated reads, no client writes
  const pe = await admin.from('listing_photo_embeddings').insert({ photo_url: photoUrl, posting_id: postingId, unit_id: unitId, embedding: vec(1), model: MODEL })
  check('service role writes photo embedding', !pe.error, pe.error?.message)
  const te = await admin.from('listing_text_embeddings').insert({ unit_id: unitId, embedding: vec(1), model: MODEL, source_hash: 'x' })
  check('service role writes text embedding', !te.error, te.error?.message)
  const tg = await admin.from('listing_photo_tags').insert({ photo_url: photoUrl, room: 'kitchen', tags: ['bright'], caption: 'c', model: MODEL })
  check('service role writes photo tags', !tg.error, tg.error?.message)
  for (const [t, key] of [['listing_photo_embeddings', 'photo_url'], ['listing_text_embeddings', 'unit_id'], ['listing_photo_tags', 'photo_url']]) {
    const r = await a.from(t).select(key).limit(1)
    check(`authenticated reads ${t}`, !r.error && r.data.length >= 1, r.error?.message ?? `got ${r.data?.length}`)
  }
  // Collection-image tags are their owner's alone (AGE-51); listing-photo tags (no owner) stay readable by all.
  const ownedUrl = `https://example.invalid/__fixture__/${STAMP}/owned.jpg`
  const og = await admin.from('listing_photo_tags').insert({ photo_url: ownedUrl, room: 'living', tags: ['modern'], caption: 'private', model: MODEL, owner_user_id: owner.id })
  check('service role writes an owned (collection image) tag', !og.error, og.error?.message)
  const aOwn = await a.from('listing_photo_tags').select('photo_url, owner_user_id').eq('photo_url', ownedUrl)
  check("owner reads their collection image's tags", !aOwn.error && aOwn.data.length === 1 && aOwn.data[0].owner_user_id === owner.id, aOwn.error?.message ?? `got ${aOwn.data?.length}`)
  const bOwn = await b.from('listing_photo_tags').select('photo_url').eq('photo_url', ownedUrl)
  check("other user cannot read another user's collection image tags", !bOwn.error && bOwn.data.length === 0, bOwn.error?.message ?? `got ${bOwn.data?.length}`)
  const bAll = await b.from('listing_photo_tags').select('photo_url').like('photo_url', `https://example.invalid/__fixture__/${STAMP}/%`)
  check('other user still reads public listing-photo tags (owner null), and only those', !bAll.error && bAll.data.length === 1 && bAll.data[0].photo_url === photoUrl, bAll.error?.message ?? JSON.stringify(bAll.data))
  const anonTags = await createClient(SUPABASE_URL, SUPABASE_ANON_KEY, opt).from('listing_photo_tags').select('photo_url').eq('photo_url', ownedUrl)
  check('anon reads no tags', !!anonTags.error || anonTags.data.length === 0, anonTags.error?.message)
  // Fresh keys (no collision with the service-role rows), and the exact denial code: a
  // duplicate-key or FK error would not be 42501, so these fail if the denial is removed.
  const w1 = await a.from('listing_photo_embeddings').insert({ photo_url: photoUrl + '-client', posting_id: postingId, unit_id: unitId, embedding: vec(1), model: MODEL })
  check('authenticated cannot insert photo embedding (42501)', denied(w1), w1.error ? `${w1.error.code} ${w1.error.message}` : 'insert succeeded')
  const w2 = await a.from('listing_text_embeddings').insert({ unit_id: unit2Id, embedding: vec(1), model: MODEL, source_hash: 'y' })
  check('authenticated cannot insert text embedding (42501)', denied(w2), w2.error ? `${w2.error.code} ${w2.error.message}` : 'insert succeeded')
  const w3 = await a.from('listing_photo_tags').insert({ photo_url: photoUrl + '-client', room: 'x', tags: [], caption: '', model: MODEL })
  check('authenticated cannot insert photo tags (42501)', denied(w3), w3.error ? `${w3.error.code} ${w3.error.message}` : 'insert succeeded')
  const w4 = await a.from('listing_photo_tags').update({ room: 'hack' }).eq('photo_url', photoUrl).select()
  const tagNow = await admin.from('listing_photo_tags').select('room').eq('photo_url', photoUrl).single()
  check('authenticated cannot update photo tags', (denied(w4) || (!w4.error && w4.data.length === 0)) && tagNow.data?.room === 'kitchen')
  const w5 = await a.from('listing_photo_embeddings').delete().eq('photo_url', photoUrl).select()
  const peNow = await admin.from('listing_photo_embeddings').select('photo_url').eq('photo_url', photoUrl)
  check('authenticated cannot delete photo embedding', (denied(w5) || (!w5.error && w5.data.length === 0)) && peNow.data?.length === 1)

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
  // Everything hangs off the two fixture units (cascade); tags have no FK, so delete by our unique URL prefix.
  await admin.from('listing_photo_tags').delete().like('photo_url', `https://example.invalid/__fixture__/${STAMP}/%`)
  const ids = [unitId, unit2Id].filter(Boolean)
  if (ids.length) {
    await admin.from('listing_photo_embeddings').delete().in('unit_id', ids)
    await admin.from('listing_text_embeddings').delete().in('unit_id', ids)
    await admin.from('listing_units').delete().in('id', ids).eq('is_fixture', true)
  }
  if (owner) await admin.from('listing_collections').delete().eq('user_id', owner.id).like('name', '__fixture__%')
  if (other) await admin.auth.admin.deleteUser(other)
}
console.log(failures ? `${failures} FAILED` : 'ALL PASS')
process.exit(failures ? 1 : 0)
