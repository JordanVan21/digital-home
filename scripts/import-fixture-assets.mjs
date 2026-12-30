/**
 * Kitchen and bath fixture models (append-only): FurniMesh (free commercial use, no
 * attribution) and Kenney's Furniture Kit (CC0), processed exactly like the other
 * importers: simplify toward 27k triangles (fixtures set a lower `triangles` target: there
 * are several in every apartment and their shapes are simple), 1K webp textures, +Y up, front +Z (a per-model
 * yaw), uniform scale to a real size on one axis, bottom-centred origin, meshopt. Writes
 * the GLBs, catalog entries with measured dimensions, the asset report, provenance and a
 * "Kitchen and bath fixtures" section in LICENSES.md. Thumbnails: run
 * scripts/render-thumbnails.mjs with the new ids afterwards (model renders, not page images).
 *
 *   node scripts/import-fixture-assets.mjs            # every source in fixture-asset-sources.json
 *   HOUSE_REIMPORT=1 node scripts/import-fixture-assets.mjs   # allow replacing an imported file
 *
 * Raw downloads go to a fresh temp directory each run (untrusted data; nothing there is run).
 */
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { dedup, flatten, getBounds, meshopt, prune, simplify, textureCompress, weld } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from "meshoptimizer";
import draco from "draco3dgltf";
import sharp from "sharp";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const sources = JSON.parse(await fs.readFile(path.join(root, "scripts/fixture-asset-sources.json"), "utf8"));
const only = process.argv.slice(2);
const date = new Date().toISOString().slice(0, 10);
const raw = await fs.mkdtemp(path.join(os.tmpdir(), "house-fixture-raw-"));
const UA = "Mozilla/5.0 (HouseAssetImporter; Digital Home fixture import)";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => createHash("sha256").update(b).digest("hex");

// Polite: at least 2 s between requests to the same host.
const lastHit = new Map();
async function get(url, init = {}) {
  const host = new URL(url).host;
  const wait = (lastHit.get(host) ?? 0) + 2000 - Date.now();
  if (wait > 0) await sleep(wait);
  lastHit.set(host, Date.now());
  const r = await fetch(url, { ...init, headers: { "User-Agent": UA, ...(init.headers ?? {}) } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r;
}
const text = (s) =>
  s
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

// ---------- downloads ----------

const licences = {};
async function furnimesh(source) {
  if (!licences.furnimesh) {
    const lib = text(await (await get("https://furnimesh.com/library/")).text());
    const m = lib.match(/[^.]*free for commercial use without attribution[^.]*\./i);
    if (!m) throw new Error("FurniMesh library page no longer states free commercial use without attribution; stop.");
    licences.furnimesh = m[0].trim();
  }
  const html = await (await get(source.page)).text();
  const glbUrl = html.match(/https:\/\/storage\.googleapis\.com\/furnimesh-3d\/[^\s<>"\\]+\.glb/)?.[0];
  if (!glbUrl) throw new Error(`no public GLB on ${source.page}`);
  const bytes = Buffer.from(await (await get(glbUrl)).arrayBuffer());
  if (bytes.subarray(0, 4).toString() !== "glTF") throw new Error(`not a GLB: ${glbUrl}`);
  const file = path.join(raw, `${source.slug}.glb`);
  await fs.writeFile(file, bytes);
  return { file, downloadUrl: glbUrl, sha256: sha(bytes), licence: licences.furnimesh, author: "FurniMesh / UAB FURNISYSTEMS" };
}

const kits = {};
async function kenneyKit(kit) {
  if (kits[kit]) return kits[kit];
  const page = `https://kenney.nl/assets/${kit}`;
  const first = await get(page);
  const cookie = (first.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  const html = await first.text();
  if (!/creativecommons\.org\/publicdomain\/zero\/1\.0/.test(html)) throw new Error(`${page} no longer links CC0; stop.`);
  const id = Buffer.from(`assets/${kit}`).toString("hex");
  const link = await (await get(`https://kenney.nl/download-link/${id}`, { headers: { cookie, referer: page } })).json();
  const url = new URL(link.url);
  if (url.hostname !== "kenney.nl") throw new Error("unexpected download host");
  const zip = Buffer.from(await (await get(url.href, { headers: { cookie, referer: page } })).arrayBuffer());
  const dir = path.join(raw, `kenney-${kit}`);
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, "kit.zip"), zip);
  execFileSync("unzip", ["-q", "-o", path.join(dir, "kit.zip"), "-d", path.join(dir, "x")]);
  const licence = await fs.readFile(path.join(dir, "x", "License.txt"), "utf8");
  if (!/Creative Commons Zero, CC0/.test(licence)) throw new Error(`${kit}: License.txt is not CC0; stop.`);
  kits[kit] = { dir: path.join(dir, "x"), zipSha256: sha(zip), page, licence: licence.match(/License:[^\n]*/)?.[0].trim() ?? "CC0" };
  return kits[kit];
}
async function kenney(source) {
  const kit = await kenneyKit(source.kit);
  const file = path.resolve(kit.dir, source.member);
  if (!file.startsWith(kit.dir + path.sep)) throw new Error("unsafe member path");
  const bytes = await fs.readFile(file);
  return { file, downloadUrl: `${kit.page} (zip ${source.member})`, sha256: sha(bytes), zipSha256: kit.zipSha256, licence: kit.licence, author: "Kenney (www.kenney.nl)" };
}

// ---------- processing ----------

const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
  "meshopt.decoder": MeshoptDecoder,
  "meshopt.encoder": MeshoptEncoder,
  "draco3d.decoder": await draco.createDecoderModule(),
  "draco3d.encoder": await draco.createEncoderModule(),
});
await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready, MeshoptSimplifier.ready]);
const triangles = (doc) =>
  doc
    .getRoot()
    .listMeshes()
    .reduce((n, m) => n + m.listPrimitives().reduce((s, p) => s + (p.getIndices()?.getCount() || p.getAttribute("POSITION")?.getCount() || 0) / 3, 0), 0);

const catalogPath = path.join(root, "packages/contracts/src/catalog.json");
const catalog = JSON.parse(await fs.readFile(catalogPath, "utf8"));
const reportPath = path.join(root, "scripts/asset-report.json");
const report = JSON.parse(await fs.readFile(reportPath, "utf8"));
const provenancePath = path.join(root, "scripts/fixture-asset-provenance.json");
const provenance = JSON.parse(await fs.readFile(provenancePath, "utf8").catch(() => "[]"));

for (const source of sources) {
  if (only.length && !only.includes(source.slug)) continue;
  const got = source.provider === "furnimesh" ? await furnimesh(source) : await kenney(source);
  const doc = await io.read(got.file);
  await doc.transform(dedup(), flatten(), weld());
  const beforeTriangles = triangles(doc);
  await doc.transform(
    simplify({ simplifier: MeshoptSimplifier, ratio: Math.min(1, (source.triangles ?? 27000) / Math.max(beforeTriangles, 1)), error: source.error ?? 0.01 }),
    prune(),
    textureCompress({ encoder: sharp, resize: [1024, 1024], targetFormat: "webp", quality: 86 }),
  );
  const scene = doc.getRoot().getDefaultScene() || doc.getRoot().listScenes()[0];
  const pivot = doc.createNode(`${source.slug}-normalized`);
  for (const child of scene.listChildren()) pivot.addChild(child);
  scene.addChild(pivot);
  pivot.setRotation([0, Math.sin(source.yaw / 2), 0, Math.cos(source.yaw / 2)]);
  const b = getBounds(scene),
    size = b.max.map((v, k) => v - b.min[k]);
  if (size.some((n) => !(n > 0))) throw new Error(`${source.slug}: degenerate bounds`);
  // Uniform scale so one axis has its real size (the sources publish no physical sizes).
  const along = source.fit.axis === "long" ? Math.max(size[0], size[2]) : size[{ x: 0, y: 1, z: 2 }[source.fit.axis]];
  const s = source.fit.m / along;
  pivot.setScale([s, s, s]);
  pivot.setTranslation([(-(b.min[0] + b.max[0]) / 2) * s, -b.min[1] * s, (-(b.min[2] + b.max[2]) / 2) * s]);
  if (source.provider === "furnimesh")
    for (const m of doc.getRoot().listMaterials()) {
      // As the FurniMesh normalizer: photo textures already carry baked shading.
      m.setMetallicFactor(0);
      m.setRoughnessFactor(source.roughness ?? 0.88);
    }
  await doc.transform(meshopt({ encoder: MeshoptEncoder, level: "high" }));
  const bytes = Buffer.from(await io.writeBinary(doc));
  const hash = sha(bytes);
  const out = getBounds(scene),
    dimensionsM = out.max.map((v, k) => +(v - out.min[k]).toFixed(5));
  if (Math.max(...dimensionsM) > 3) throw new Error(`${source.slug}: implausible size ${dimensionsM}`);
  const prior = catalog.find((a) => a.id === source.catalogId);
  if (prior && prior.contentHash !== hash && process.env.HOUSE_REIMPORT !== "1")
    throw new Error(`Immutable asset changed: ${source.slug}; give it a new id and file name, or HOUSE_REIMPORT=1 while it is unreleased.`);
  await fs.writeFile(path.join(root, "apps/web/public/models", `${source.slug}.glb`), bytes);
  const thumb = path.join(root, "apps/web/public/thumbnails", `${source.slug}.webp`);
  await fs.access(thumb).catch(() =>
    sharp({ create: { width: 320, height: 240, channels: 3, background: "#f4f1eb" } }).webp({ quality: 82 }).toFile(thumb),
  );
  const furni = source.provider === "furnimesh";
  const asset = {
    schemaVersion: 1,
    id: source.catalogId,
    category: source.category,
    title: source.title,
    tags: [furni ? "furnimesh" : "kenney", ...(furni ? [] : ["CC0"]), "fixture", source.category],
    styles: source.styles,
    colors: ["white"],
    materials: source.materials,
    dimensionsM,
    glbStorageKey: `/models/${source.slug}.glb`,
    thumbnailStorageKey: `/thumbnails/${source.slug}.webp`,
    source: furni ? "furnimesh" : "other",
    sourceUrl: furni ? source.page : `https://kenney.nl/assets/${source.kit}`,
    licenseStatus: "verified",
    attribution: furni ? "FurniMesh / UAB FURNISYSTEMS (free commercial use, no attribution required)" : "Kenney, Furniture Kit (CC0)",
    estimatedPrice: { currency: "USD", minor: source.price },
    triangleCount: Math.round(triangles(doc)),
    textureBytes: doc.getRoot().listTextures().reduce((n, t) => n + (t.getImage()?.byteLength || 0), 0),
    contentHash: hash,
    searchableDescription: `${source.title}, ${source.category}, kitchen and bath fixture, ${furni ? "FurniMesh model" : "CC0 model by Kenney"}`,
    mount: "floor",
  };
  if (prior) Object.assign(prior, asset);
  else catalog.push(asset);
  const entry = { file: `${source.slug}.glb`, beforeTriangles, triangles: asset.triangleCount, dimensionsM, bytes: bytes.length, textureBytes: asset.textureBytes };
  const ri = report.findIndex((r) => r.file === entry.file);
  if (ri < 0) report.push(entry);
  else report[ri] = entry;
  const prov = {
    slug: source.slug,
    catalogId: source.catalogId,
    provider: source.provider,
    sourceUrl: asset.sourceUrl,
    downloadUrl: got.downloadUrl,
    author: got.author,
    licence: got.licence,
    downloadDate: date,
    rawSha256: got.sha256,
    ...(got.zipSha256 ? { zipSha256: got.zipSha256 } : {}),
    normalizedSha256: hash,
    dimensionsM,
    priceNote: "Curated physical-item estimate in USD cents, not a source or retailer quotation.",
  };
  const pi = provenance.findIndex((p) => p.slug === source.slug);
  if (pi < 0) provenance.push(prov);
  else provenance[pi] = prov;
  console.log(`${source.slug}: ${dimensionsM.join(" × ")} m, ${asset.triangleCount} triangles (from ${Math.round(beforeTriangles)}), ${Math.round(bytes.length / 1024)} KB`);
}

await fs.writeFile(catalogPath, JSON.stringify(catalog, null, 2) + "\n");
await fs.writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
await fs.writeFile(provenancePath, JSON.stringify(provenance, null, 2) + "\n");
const licensePath = path.join(root, "apps/web/public/models/LICENSES.md");
const HEAD = "\n## Kitchen and bath fixtures\n";
const existing = await fs.readFile(licensePath, "utf8");
// Replace only this section (up to the next heading), kept before the Poly Haven batch
// section, which its importer appends rows to at the end of the file.
const at = existing.indexOf(HEAD);
const next = at < 0 ? -1 : existing.indexOf("\n## ", at + HEAD.length);
const batch = existing.indexOf("\n## Poly Haven (batch import)");
const [head, tail] =
  at >= 0 ? [existing.slice(0, at), next < 0 ? "" : existing.slice(next)] : batch >= 0 ? [existing.slice(0, batch), existing.slice(batch)] : [existing, ""];
const section =
  HEAD +
  "\nFixture models for rebuilt apartments (fridge, toilet, tub, vanity, shower, washer/dryer). FurniMesh models: the public library states that all models are free for commercial use without attribution (checked at download). Kenney Furniture Kit: CC0-1.0 (the kit's License.txt and page, checked at download). Processed like the models above: simplified, 1K webp textures, bottom-centred, meshopt; scaled uniformly to a real size on one axis. Thumbnails are rendered from the models. Provenance with source checksums: `scripts/fixture-asset-provenance.json`.\n\n| File | Source | Author | License | Downloaded |\n|---|---|---|---|---|\n" +
  provenance
    .map((p) => `| ${p.slug}.glb | [Model page](${p.sourceUrl}) | ${p.author} | ${p.provider === "furnimesh" ? "Free commercial use, no attribution required" : "CC0-1.0"} | ${p.downloadDate} |`)
    .join("\n") +
  "\n";
await fs.writeFile(licensePath, head.replace(/\n+$/, "\n") + section + tail);
await fs.rm(raw, { recursive: true, force: true });
