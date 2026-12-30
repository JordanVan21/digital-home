/**
 * CC0 PBR textures for floor finishes and the cabinet backsplash (Poly Haven, ambientCG):
 * the 1K colour, roughness and OpenGL normal maps, re-encoded as 1024 px webp into
 * apps/web/public/textures/<dir>/{diff,rough,nor}.webp with a meta.json (source, licence,
 * author, real tile size), and a section in public/textures/SOURCE.md.
 *   node scripts/import-finish-textures.mjs [dir ...]
 * Downloads go to a fresh temp directory (untrusted; nothing there is run).
 */
import sharp from "sharp";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const sources = JSON.parse(await fs.readFile(path.join(root, "scripts/finish-texture-sources.json"), "utf8"));
const only = process.argv.slice(2);
const date = new Date().toISOString().slice(0, 10);
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "house-finish-tex-"));
const UA = "HouseSandboxAssetImporter/1.0 (Digital Home finish textures)";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastHit = new Map();
async function get(url) {
  const host = new URL(url).host;
  const wait = (lastHit.get(host) ?? 0) + 1500 - Date.now();
  if (wait > 0) await sleep(wait);
  lastHit.set(host, Date.now());
  const r = await fetch(url, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r;
}
const md5 = (b) => createHash("md5").update(b).digest("hex");

async function polyhaven(s) {
  const files = await (await get(`https://api.polyhaven.com/files/${s.asset}`)).json();
  const info = await (await get(`https://api.polyhaven.com/info/${s.asset}`)).json();
  const out = {};
  for (const [key, name] of [["Diffuse", "diff"], ["Rough", "rough"], ["nor_gl", "nor"]]) {
    const f = files[key]?.["1k"]?.jpg;
    if (!f) throw new Error(`${s.asset}: no 1K ${key}`);
    const url = new URL(f.url);
    if (url.hostname !== "dl.polyhaven.org") throw new Error("unexpected host");
    const bytes = Buffer.from(await (await get(url.href)).arrayBuffer());
    if (md5(bytes) !== f.md5) throw new Error(`${s.asset} ${key}: checksum mismatch`);
    out[name] = bytes;
  }
  return {
    maps: out,
    tileSizeM: +(info.dimensions[0] / 1000).toFixed(3),
    author: Object.keys(info.authors).join(", "),
    sourceUrl: `https://polyhaven.com/a/${s.asset}`,
    license: "CC0-1.0",
  };
}
async function ambientcg(s, dir) {
  const j = await (await get(`https://ambientcg.com/api/v2/full_json?id=${s.asset}&include=downloadData`)).json();
  const a = j.foundAssets?.[0];
  const dl = a?.downloadFolders?.default?.downloadFiletypeCategories?.zip?.downloads?.find((d) => d.attribute === "1K-JPG");
  if (!dl) throw new Error(`${s.asset}: no 1K-JPG download`);
  const url = new URL(dl.fullDownloadPath);
  if (url.hostname !== "ambientcg.com") throw new Error("unexpected host");
  const zip = path.join(dir, "src.zip");
  await fs.writeFile(zip, Buffer.from(await (await get(url.href)).arrayBuffer()));
  execFileSync("unzip", ["-q", "-o", zip, "-d", path.join(dir, "x")]);
  const names = await fs.readdir(path.join(dir, "x"));
  const pick = (suffix) => {
    const n = names.find((f) => f.endsWith(`_${suffix}.jpg`));
    if (!n) throw new Error(`${s.asset}: no ${suffix} map in the zip`);
    return fs.readFile(path.join(dir, "x", n));
  };
  return {
    maps: { diff: await pick("Color"), rough: await pick("Roughness"), nor: await pick("NormalGL") },
    // ambientCG gives the physical size in cm; fall back to 2 m.
    tileSizeM: s.tileM ?? (a.dimensionX ? +(a.dimensionX / 100).toFixed(3) : 2),
    author: "ambientCG (Lennart Demes)",
    sourceUrl: `https://ambientcg.com/view?id=${s.asset}`,
    license: "CC0-1.0",
  };
}

const done = [];
for (const s of sources) {
  if (only.length && !only.includes(s.dir)) continue;
  const work = path.join(tmp, s.dir);
  await fs.mkdir(work, { recursive: true });
  const got = s.provider === "polyhaven" ? await polyhaven(s) : await ambientcg(s, work);
  const dest = path.join(root, "apps/web/public/textures", s.dir);
  await fs.mkdir(dest, { recursive: true });
  let bytes = 0;
  for (const [name, buf] of Object.entries(got.maps)) {
    const out = path.join(dest, `${name}.webp`);
    await sharp(buf).resize(1024, 1024, { fit: "fill" }).webp({ quality: name === "nor" ? 90 : 82 }).toFile(out);
    bytes += (await fs.stat(out)).size;
  }
  const meta = { source: got.sourceUrl, license: got.license, author: got.author, tileSizeM: s.tileM ?? got.tileSizeM, downloaded: date };
  await fs.writeFile(path.join(dest, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  done.push({ ...s, ...meta });
  console.log(`${s.dir}: ${s.asset} (${got.author}), tile ${meta.tileSizeM} m, ${Math.round(bytes / 1024)} KB`);
}

const sourcePath = path.join(root, "apps/web/public/textures/SOURCE.md");
const HEAD = "\n## Floor and wall finishes\n";
const current = await fs.readFile(sourcePath, "utf8");
const prior = current.includes(HEAD) ? current.split(HEAD)[1].split("\n").filter((l) => l.startsWith("- `")) : [];
const rows = new Map(prior.map((l) => [l.slice(3, l.indexOf("`", 3)), l]));
for (const d of done) rows.set(`${d.dir}/`, `- \`${d.dir}/\`: "${d.asset}" (${d.label}) from ${d.source} by ${d.author}, ${d.license}, downloaded ${d.downloaded} (tile ${d.tileSizeM} m).`);
const section = `${HEAD}\n1K colour, roughness and OpenGL normal maps re-encoded as webp; real tile size in each meta.json.\n\n${[...rows.values()].sort().join("\n")}\n`;
await fs.writeFile(sourcePath, current.split(HEAD)[0].replace(/\n+$/, "\n") + section);
await fs.rm(tmp, { recursive: true, force: true });
