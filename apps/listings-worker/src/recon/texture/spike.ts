// AGE-64 spike runner. Photos come from fetch.ts (.cache/recon/tex/photos, never committed).
//   tsx --env-file=../../.env src/recon/texture/spike.ts call [plan/photo-N ...]   one Claude call per photo (cached; never re-called)
//   tsx src/recon/texture/spike.ts build                                            tiles + contact sheets from the cached replies
// Output: .superpowers/sdd/2026-12-27-apartment-list-to-3d-poc/t7-tex/ (git-excluded).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp, { type OutputInfo, type OverlayOptions } from "sharp";
import { REPO_ROOT } from "../chromeRun";
import { runClaude, type ModelRun } from "../models";
import { parseSurfaceReply, SEND_PX, texturePrompt, TEX_PROMPT_VERSION, type SurfaceReply, type SurfaceType } from "./extract";
import { TEX_DIR } from "./fetch";
import { applyH, foreshortening, homography, rectSize, sampleBilinear, warpQuad, type Pt } from "./homography";
import { flattenLighting, grainAngle, mirrorCrossfade, normaliseColour, offsetBlend, rotateCrop, rotatedSquareSide, seamError, type Img } from "./tile";

export const PHOTOS = [
  "lincoln-1b1b/photo-1",
  "lincoln-1b1b/photo-4",
  "lincoln-1b1b/photo-5",
  "lincoln-1b1b/photo-8",
  "parkside-studio/photo-2",
  "parkside-studio/photo-4",
  "parkside-studio/photo-6",
  "parkside-studio/photo-7",
  "lex-b/photo-7",
  "terra-studio/photo-3",
];
const OUT = join(REPO_ROOT, ".superpowers/sdd/2026-12-27-apartment-list-to-3d-poc/t7-tex");
const REPLIES = join(TEX_DIR, "replies");
const TILE = 512;
const replyPath = (id: string, ver = TEX_PROMPT_VERSION) => join(REPLIES, `${id.replace("/", ".")}.${ver}.json`);
const VERSIONS = ["t1", "t2"];
const photoPath = (id: string) => join(TEX_DIR, "photos", `${id}.jpg`);

type Cached = { id: string; sent: { w: number; h: number }; full: { w: number; h: number }; run: ModelRun<SurfaceReply> };

async function call(ids: string[]) {
  mkdirSync(REPLIES, { recursive: true });
  for (const id of ids) {
    if (existsSync(replyPath(id))) {
      console.log(`${id}: cached`);
      continue;
    }
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "dh-tex-src-")));
    try {
      const full = await sharp(photoPath(id)).metadata();
      const file = join(tmp, `${id.split("/")[1]}.jpg`);
      const info = await sharp(photoPath(id)).resize(SEND_PX, SEND_PX, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 88 }).toFile(file);
      const sent = { w: info.width, h: info.height };
      const run = await runClaude([file], texturePrompt(`${id.split("/")[1]}.jpg`, sent.w, sent.h), {
        imagesAre: "listing photo",
        parse: (t) => parseSurfaceReply(t, sent),
      });
      const cached: Cached = { id, sent, full: { w: full.width!, h: full.height! }, run };
      writeFileSync(replyPath(id), JSON.stringify(cached, null, 2));
      const u = run.attempts.map((a) => `${a.usage.tokens ?? "?"} tok $${a.usage.costUsd?.toFixed(3) ?? "?"} ${(a.usage.durationMs / 1000).toFixed(0)}s`).join(" + ");
      console.log(`${id}: ${run.ok ? `${run.plan.surfaces.length} surface(s) [${run.plan.surfaces.map((s) => s.type).join(", ")}], rejected ${run.plan.rejected.length}` : `FAILED ${run.stop}: ${run.why}`} | ${u}`);
      if (!run.ok && (run.stop === "usage_limit" || run.stop === "not_logged_in")) break;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
}

async function loadImg(path: string): Promise<Img> {
  const { data, info } = await sharp(path).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const f = new Float32Array(info.width * info.height * 3);
  for (let i = 0; i < f.length; i++) f[i] = data[i] / 255;
  return { w: info.width, h: info.height, data: f };
}
const toSharp = (img: Img) => {
  const b = Buffer.alloc(img.data.length);
  for (let i = 0; i < b.length; i++) b[i] = Math.round(Math.min(Math.max(img.data[i], 0), 1) * 255);
  return sharp(b, { raw: { width: img.w, height: img.h, channels: 3 } });
};
const resizeImg = async (img: Img, w: number, h: number) => loadRaw(await toSharp(img).resize(w, h, { fit: "fill", kernel: "lanczos3" }).raw().toBuffer({ resolveWithObject: true }));
function loadRaw({ data, info }: { data: Buffer; info: OutputInfo }): Img {
  const f = new Float32Array(info.width * info.height * 3);
  for (let i = 0; i < f.length; i++) f[i] = data[i] / 255;
  return { w: info.width, h: info.height, data: f };
}

const COLOURS: Record<SurfaceType, string> = { floor: "#ff3b30", wall: "#34c759", cabinet_front: "#007aff", countertop: "#ff9500", backsplash: "#af52de", tile_wall: "#00c7be" };
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export type TileRecord = {
  id: string;
  ver: string;
  type: SurfaceType;
  confidence: number;
  material: string;
  sizeM?: [number, number];
  /** Native source pixels along the square tile's side before resizing to 512. */
  nativePx: number;
  /** Floors: the plank direction found in the rectified patch (it was rotated onto the nearest axis). */
  grainDeg?: number;
  foreshortening: number;
  seam: { raw: number; offset: number; mirror: number };
  files: { raw: string; offset: string; mirror: string };
};

async function tile3x3(png: Buffer, cell: number): Promise<Buffer> {
  const m = await sharp(png).metadata();
  const aspect = m.width! / m.height!;
  const cw = aspect <= 1 ? Math.round(cell * aspect) : cell,
    ch = aspect <= 1 ? cell : Math.round(cell / aspect);
  const small = await sharp(png).resize(cw, ch, { fit: "fill" }).toBuffer();
  const comps = [];
  for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) comps.push({ input: small, left: x * cw, top: y * ch });
  return sharp({ create: { width: cw * 3, height: ch * 3, channels: 3, background: "#000" } }).composite(comps).png().toBuffer();
}

async function build() {
  mkdirSync(join(OUT, "tiles"), { recursive: true });
  const records: TileRecord[] = [];
  const usage: { id: string; ver: string; ok: boolean; attempts: number; tokens: number | null; costUsd: number | null; seconds: number; surfaces: number; rejected: { type: string; why: string }[] }[] = [];
  for (const id of PHOTOS) for (const ver of VERSIONS) {
    if (!existsSync(replyPath(id, ver))) continue;
    const c = JSON.parse(readFileSync(replyPath(id, ver), "utf8")) as Cached;
    const tok = c.run.attempts.reduce((s, a) => s + (a.usage.tokens ?? 0), 0);
    const cost = c.run.attempts.reduce((s, a) => s + (a.usage.costUsd ?? 0), 0);
    usage.push({
      id,
      ver,
      ok: c.run.ok,
      attempts: c.run.attempts.length,
      tokens: tok || null,
      costUsd: cost || null,
      seconds: Math.round(c.run.attempts.reduce((s, a) => s + a.usage.durationMs, 0) / 1000),
      surfaces: c.run.ok ? c.run.plan.surfaces.length : 0,
      rejected: c.run.ok ? c.run.plan.rejected : [],
    });
    if (!c.run.ok) continue;
    const src = await loadImg(photoPath(id));
    const photoMeans = [0, 0, 0];
    for (let i = 0; i < src.data.length; i++) photoMeans[i % 3] += src.data[i] / (src.w * src.h);
    const k = c.full.w / c.sent.w;
    const rows: { rec: TileRecord; raw: Buffer; off: Buffer; mir: Buffer }[] = [];
    const slug = `${id.replace("/", ".")}.${ver}`;
    for (const s of c.run.plan.surfaces) {
      const q = s.quad.map(([x, y]) => [x * k, y * k] as Pt);
      // Native rectangle: width from the quad's mean horizontal edges; height from the
      // model's real-world aspect when given (perspective squashes depth), else the quad.
      const r = rectSize(q);
      const aspect = s.sizeM ? s.sizeM[0] / s.sizeM[1] : r.w / r.h;
      const w = Math.max(8, Math.min(2048, r.w));
      const h = Math.max(8, Math.min(2048, Math.round(w / aspect)));
      const rect = warpQuad(src, q, w, h);
      let base: Img, off: Img, mir: Img;
      let side: number;
      let grainDeg: number | undefined;
      if (s.type === "cabinet_front") {
        // One whole door: a door texture (not tiled), 512 px on its long side, colour-normalised only.
        side = Math.min(w, h);
        const k2 = TILE / Math.max(w, h);
        base = normaliseColour(await resizeImg(rect, Math.max(8, Math.round(w * k2)), Math.max(8, Math.round(h * k2))), photoMeans);
        off = base;
        mir = base;
      } else {
        // Largest centred square (the tile keeps the material's true aspect). Floors: turn the
        // plank grain onto the nearest axis first, since the model's corners rarely follow the seams.
        let rot = 0;
        if (s.type === "floor") {
          const g = grainAngle(await resizeImg(rect, Math.min(w, 512), Math.min(h, Math.round((512 * h) / w))));
          if (g.coherence > 0.15) {
            grainDeg = Math.round(g.deg);
            rot = Math.abs(g.deg) <= 45 ? -g.deg : -(g.deg - Math.sign(g.deg) * 90);
          }
        }
        side = rotatedSquareSide(w, h, rot);
        const sq = rotateCrop(rect, rot, side);
        base = normaliseColour(flattenLighting(await resizeImg(sq, TILE, TILE)), photoMeans);
        off = offsetBlend(base);
        mir = mirrorCrossfade(base);
      }
      const files = { raw: join(OUT, "tiles", `${slug}.${s.type}.raw.png`), offset: join(OUT, "tiles", `${slug}.${s.type}.offset.png`), mirror: join(OUT, "tiles", `${slug}.${s.type}.mirror.png`) };
      const rawBuf = await toSharp(base).png().toBuffer();
      const offBuf = await toSharp(off).png().toBuffer();
      const mirBuf = await toSharp(mir).png().toBuffer();
      writeFileSync(files.raw, rawBuf);
      writeFileSync(files.offset, offBuf);
      writeFileSync(files.mirror, mirBuf);
      const rec: TileRecord = {
        id,
        ver,
        type: s.type,
        confidence: s.confidence,
        material: s.material,
        sizeM: s.sizeM,
        nativePx: side,
        grainDeg,
        foreshortening: Math.round(foreshortening(q) * 100) / 100,
        seam: { raw: +seamError(base).toFixed(3), offset: +seamError(off).toFixed(3), mirror: +seamError(mir).toFixed(3) },
        files,
      };
      records.push(rec);
      rows.push({ rec, raw: rawBuf, off: offBuf, mir: mirBuf });
    }
    // Contact sheet: source with quads, then per surface: tile | raw 3x3 | offset 3x3 | mirror 3x3.
    const W = 1800;
    const sh = Math.round((W / c.full.w) * c.full.h);
    const sk = W / c.full.w;
    const polys = c.run.plan.surfaces
      .map((s) => {
        const pts = s.quad.map(([x, y]) => [x * k * sk, y * k * sk]);
        return `<polygon points="${pts.map((p) => p.join(",")).join(" ")}" fill="${COLOURS[s.type]}" fill-opacity="0.18" stroke="${COLOURS[s.type]}" stroke-width="4"/><text x="${pts[0][0] + 8}" y="${pts[0][1] + 30}" font-family="Helvetica" font-size="26" font-weight="bold" fill="#fff" stroke="#000" stroke-width="1">${s.type}</text>`;
      })
      .join("");
    const srcPng = await sharp(photoPath(id))
      .resize(W, sh)
      .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${sh}">${polys}</svg>`) }])
      .png()
      .toBuffer();
    const cell = 140,
      rowH = cell * 3 + 70;
    const comps: OverlayOptions[] = [{ input: srcPng, left: 0, top: 0 }];
    let top = sh + 10;
    for (const r of rows) {
      const label = `${r.rec.type}  conf ${r.rec.confidence}  native ${r.rec.nativePx}px${r.rec.grainDeg !== undefined ? `  grain ${r.rec.grainDeg}deg` : ""}${r.rec.type === "cabinet_front" ? "  (door texture, not tiled; 3x3 = a run of doors)" : ""}  persp ${r.rec.foreshortening}:1  ${r.rec.sizeM ? `${r.rec.sizeM[0]}x${r.rec.sizeM[1]} m` : ""}  seam raw/offset/mirror ${r.rec.seam.raw}/${r.rec.seam.offset}/${r.rec.seam.mirror}`;
      comps.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="60"><text x="10" y="26" font-family="Helvetica" font-size="24" font-weight="bold" fill="${COLOURS[r.rec.type]}">${esc(label)}</text><text x="10" y="52" font-family="Helvetica" font-size="20" fill="#ddd">${esc(r.rec.material.slice(0, 150))}</text></svg>`), left: 0, top });
      const y0 = top + 64;
      comps.push({ input: await sharp(r.raw).resize(cell * 3, cell * 3, { fit: "inside" }).toBuffer(), left: 10, top: y0 });
      comps.push({ input: await tile3x3(r.raw, cell), left: 10 + cell * 3 + 20, top: y0 });
      comps.push({ input: await tile3x3(r.off, cell), left: 10 + (cell * 3 + 20) * 2, top: y0 });
      comps.push({ input: await tile3x3(r.mir, cell), left: 10 + (cell * 3 + 20) * 3, top: y0 });
      top += rowH;
    }
    const head = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="40"><text x="10" y="28" font-family="Helvetica" font-size="22" fill="#aaa">columns: processed tile | raw 3x3 (no seam blend) | offset-and-blend 3x3 | mirror-and-crossfade 3x3. ${esc(id)} (${c.run.plan.room})${c.run.plan.rejected.length ? ` rejected: ${esc(c.run.plan.rejected.map((x) => `${x.type} (${x.why})`).join(", "))}` : ""}</text></svg>`;
    comps.push({ input: Buffer.from(head), left: 0, top });
    await sharp({ create: { width: W, height: top + 50, channels: 3, background: "#1c1c1e" } })
      .composite(comps)
      .jpeg({ quality: 85 })
      .toFile(join(OUT, `${slug}.sheet.jpg`));
    console.log(`${id}: ${rows.length} tile(s) -> ${slug}.sheet.jpg`);
  }
  writeFileSync(join(OUT, "tiles.json"), JSON.stringify({ records, usage }, null, 2));
}

/** Paint `tex` (repeated repU x repV times) into the convex quad dst (TL, TR, BR, BL) of canvas, times a shade. */
function paintQuad(canvas: Img, dst: Pt[], tex: Img, repU: number, repV: number, shade: number) {
  const H = homography(dst, [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ]);
  const xs = dst.map((p) => p[0]),
    ys = dst.map((p) => p[1]);
  const px = new Float32Array(3);
  for (let y = Math.max(0, Math.floor(Math.min(...ys))); y < Math.min(canvas.h, Math.ceil(Math.max(...ys))); y++)
    for (let x = Math.max(0, Math.floor(Math.min(...xs))); x < Math.min(canvas.w, Math.ceil(Math.max(...xs))); x++) {
      const [u, v] = applyH(H, [x + 0.5, y + 0.5]);
      if (u < 0 || u > 1 || v < 0 || v > 1) continue;
      const fu = (((u * repU) % 1) + 1) % 1,
        fv = (((v * repV) % 1) + 1) % 1;
      sampleBilinear(tex, fu * (tex.w - 1), fv * (tex.h - 1), px, 0);
      for (let c = 0; c < 3; c++) canvas.data[(y * canvas.w + x) * 3 + c] = px[c] * shade;
    }
}

/** A 2D perspective mock-up of a 4 x 4 x 2.5 m room in Lincoln Glen's own surfaces, beside the source photo. */
async function mockup() {
  const t = (f: string) => loadImg(join(OUT, "tiles", f));
  const floor = await t("lincoln-1b1b.photo-4.t2.floor.offset.png");
  const wall = await t("lincoln-1b1b.photo-8.t2.wall.offset.png");
  const door = await t("lincoln-1b1b.photo-4.t2.cabinet_front.raw.png");
  const counter = await t("lincoln-1b1b.photo-8.t2.countertop.offset.png");
  const W = 1200,
    H = 800;
  const cv: Img = { w: W, h: H, data: new Float32Array(W * H * 3).fill(0.1) };
  // Back wall 4 m wide x 2.5 m; floor 4 m deep. Tile sizes: floor ~1.4 m, wall ~0.9 m, door 0.38 x 0.75 m.
  paintQuad(cv, [[0, 0], [300, 150], [300, 520], [0, 800]], wall, 4.4, 2.8, 0.82);
  paintQuad(cv, [[300, 150], [900, 150], [900, 520], [300, 520]], wall, 4.4, 2.8, 0.95);
  paintQuad(cv, [[900, 150], [1200, 0], [1200, 800], [900, 520]], wall, 4.4, 2.8, 0.78);
  paintQuad(cv, [[300, 520], [900, 520], [1200, 800], [0, 800]], floor, 2.9, 2.9, 1);
  // Base cabinets on the right wall: 0.85 m high, run of doors; a counter band on top.
  const onRight = (along: number, up: number): Pt => {
    const x = 900 + 300 * along;
    const top = 150 - 150 * along,
      bot = 520 + 280 * along;
    return [x, bot - (bot - top) * (up / 2.5)];
  };
  paintQuad(cv, [onRight(0, 0.85), onRight(1, 0.85), onRight(1, 0), onRight(0, 0)], door, 10, 1, 0.85);
  paintQuad(cv, [onRight(0, 0.9), onRight(1, 0.9), onRight(1, 0.85), onRight(0, 0.85)], counter, 10, 1, 0.9);
  const mock = await toSharp(cv).png().toBuffer();
  const photo = await sharp(photoPath("lincoln-1b1b/photo-4")).resize({ height: H }).png().toBuffer();
  const pw = (await sharp(photo).metadata()).width!;
  await sharp({ create: { width: W + pw + 20, height: H, channels: 3, background: "#1c1c1e" } })
    .composite([
      { input: photo, left: 0, top: 0 },
      { input: mock, left: pw + 20, top: 0 },
    ])
    .jpeg({ quality: 88 })
    .toFile(join(OUT, "lincoln-1b1b.mockup.jpg"));
  console.log("lincoln-1b1b.mockup.jpg");
}

const [cmd, ...rest] = process.argv.slice(2);
(cmd === "call" ? call(rest.length ? rest : PHOTOS) : cmd === "build" ? build() : cmd === "mockup" ? mockup() : Promise.reject(new Error("usage: spike.ts call|build"))).catch((e) => {
  console.error(e);
  process.exit(1);
});
