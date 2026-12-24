/**
 * Compare candidate embedding models on real listing photos (AGE-48):
 *   pnpm --filter @house/listings-worker model-sanity [-- --limit 200 --models id,id]
 *
 * Reads Craigslist photo URLs read-only with the service-role key, downloads them
 * politely (one request per 1.1 s, cached under .superpowers/sdd/vibe/photos/ so reruns
 * don't refetch), then for each model writes the top 10 photos per phrase to an HTML
 * contact sheet and a JSON result under .superpowers/sdd/vibe/, and prints embed time
 * per image. Also compares the q8 text model (on node's CPU kernels) against fp32.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { CANDIDATE_MODELS, createEmbedder, type ModelSpec } from "../src/embed/model";
import { USER_AGENT } from "../src/http";

/** The executive's phrases first, then the tag vocabulary. */
export const PHRASES = [
  "high rise",
  "large windows",
  "floor to ceiling windows",
  "city view",
  "low rise apartment building",
  "townhouse",
  "hill view",
  "water view",
  "balcony",
  "natural light",
  "dark room",
  "modern interior",
  "updated kitchen",
  "dated interior",
  "hardwood floors",
  "carpet",
  "tile floor",
  "high ceilings",
  "open plan living room",
  "in-unit washer and dryer",
  "swimming pool",
  "gym",
  "doorman lobby",
  "building exterior",
  "kitchen",
  "bathroom",
  "bedroom",
  "living room",
  "floor plan",
  "small cottage with garden",
] as const;

const argv = process.argv.slice(2);
const arg = (name: string) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 ? argv[at + 1] : undefined;
};
const LIMIT = Number(arg("limit") ?? 200);
const wanted = arg("models")?.split(",");
const models = CANDIDATE_MODELS.filter((m) => !wanted || wanted.includes(m.id));

const ROOT = new URL("../../../", import.meta.url).pathname;
const OUT = join(ROOT, ".superpowers/sdd/vibe");
const PHOTOS = join(OUT, "photos");
mkdirSync(PHOTOS, { recursive: true });

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the repo-root .env");
  process.exit(2);
}
const db = createClient(url, key, { auth: { persistSession: false } });

// ---- Pick photos: the first and middle photo of recent postings, for variety.
const { data, error } = await db
  .from("listing_postings")
  .select("id, photos")
  .eq("source", "craigslist")
  .neq("photos", "[]")
  .order("last_seen_at", { ascending: false })
  .limit(LIMIT);
if (error) throw error;
const urls: string[] = [];
for (const row of data ?? []) {
  const list: unknown = row.photos;
  if (!Array.isArray(list) || list.length === 0 || !list.every((p) => typeof p === "string")) continue;
  const picks = new Set<string>([list[0], list[Math.floor(list.length / 2)]]);
  for (const p of picks) if (urls.length < LIMIT && !urls.includes(p)) urls.push(p);
  if (urls.length >= LIMIT) break;
}

// ---- Download (cached, ≥1 s apart).
interface Photo {
  url: string;
  file: string;
}
const photos: Photo[] = [];
let fetched = 0;
for (const u of urls) {
  const file = `${createHash("sha1").update(u).digest("hex").slice(0, 16)}.jpg`;
  const path = join(PHOTOS, file);
  if (!existsSync(path)) {
    if (fetched++ > 0) await new Promise((r) => setTimeout(r, 1100));
    try {
      const res = await fetch(u, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(15_000) });
      if (res.status === 429 || res.status >= 500) {
        console.error(`stopping downloads: ${res.status} from ${new URL(u).host}`);
        break;
      }
      if (!res.ok) {
        console.error(`skip ${u}: ${res.status}`);
        continue;
      }
      writeFileSync(path, Buffer.from(await res.arrayBuffer()));
    } catch (err) {
      console.error(`skip ${u}: ${(err as Error).message}`);
      continue;
    }
  }
  photos.push({ url: u, file });
}
console.log(`${photos.length} photos (${fetched} downloaded, rest cached)`);
const buffers = photos.map((p) => readFileSync(join(PHOTOS, p.file)));

// ---- Rank per model.
const dot = (a: Float32Array, b: Float32Array) => a.reduce((s, x, i) => s + x * b[i]!, 0);
const slug = (m: ModelSpec) => m.id.split("/")[1]!;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

for (const spec of models) {
  const e = createEmbedder(spec);
  let t = performance.now();
  await e.embedImages(buffers.slice(0, 1)); // load + warm up
  const loadMs = performance.now() - t;
  t = performance.now();
  const imgs = await e.embedImages(buffers);
  const msPerImage = (performance.now() - t) / buffers.length;
  await e.embedTexts(["warm up"]);
  t = performance.now();
  const texts = await e.embedTexts([...PHRASES]);
  const msPerText = (performance.now() - t) / PHRASES.length;

  const top = PHRASES.map((phrase, pi) => ({
    phrase,
    hits: imgs
      .map((v, i) => ({ ...photos[i]!, score: dot(v, texts[pi]!) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 10),
  }));

  // q8 text vs fp32 on node's CPU kernels. The browser's wasm q8 drifts further.
  const q8 = await createEmbedder(spec, "q8").embedTexts([...PHRASES]);
  const q8Cos = q8.map((v, i) => dot(v, texts[i]!));
  const q8Overlap = PHRASES.map((_, pi) => {
    const ids = new Set(top[pi]!.hits.map((h) => h.file));
    const q8Top = imgs
      .map((v, i) => ({ file: photos[i]!.file, s: dot(v, q8[pi]!) }))
      .sort((a, b) => b.s - a.s)
      .slice(0, 10);
    return q8Top.filter((h) => ids.has(h.file)).length;
  });

  const stats = {
    model: spec.id,
    dim: spec.dim,
    photos: photos.length,
    loadAndFirstImageMs: Math.round(loadMs),
    msPerImage: Math.round(msPerImage),
    msPerText: Math.round(msPerText),
    nodeQ8TextCosineMin: Math.min(...q8Cos),
    nodeQ8TextCosineMean: q8Cos.reduce((a, b) => a + b, 0) / q8Cos.length,
    nodeQ8Top10OverlapMean: q8Overlap.reduce((a, b) => a + b, 0) / q8Overlap.length,
  };
  console.log(JSON.stringify(stats));
  writeFileSync(join(OUT, `results-${slug(spec)}.json`), JSON.stringify({ stats, top }, null, 2));

  const rows = top
    .map(
      ({ phrase, hits }, i) => `<section><h2>${i + 1}. ${esc(phrase)}</h2><div class="row">${hits
        .map(
          (h, r) =>
            `<figure><img src="photos/${h.file}" loading="lazy"><figcaption>#${r + 1} ${h.score.toFixed(3)}</figcaption></figure>`,
        )
        .join("")}</div></section>`,
    )
    .join("\n");
  writeFileSync(
    join(OUT, `contact-${slug(spec)}.html`),
    `<!doctype html><meta charset="utf-8"><title>${esc(spec.id)} contact sheet</title>
<style>body{font:13px system-ui;margin:16px;background:#fff;color:#111}h1{font-size:18px}h2{font-size:14px;margin:14px 0 4px}
.row{display:grid;grid-template-columns:repeat(10,1fr);gap:4px}figure{margin:0}img{width:100%;aspect-ratio:4/3;object-fit:cover;display:block}
figcaption{font-size:11px;color:#555}</style>
<h1>${esc(spec.id)} (${spec.dim}d): top 10 of ${photos.length} Craigslist photos per phrase</h1>
<p>${stats.msPerImage} ms/image (CPU, fp32, batch 8) · load ${stats.loadAndFirstImageMs} ms · node q8 text cos mean ${stats.nodeQ8TextCosineMean.toFixed(4)}, top-10 overlap ${stats.nodeQ8Top10OverlapMean.toFixed(1)}/10</p>
${rows}`,
  );
}
