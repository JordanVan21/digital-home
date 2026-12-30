// AGE-64 spike: download the first MAX_PHOTOS Apartment List photos of a few buildings
// (same order as the realism pass, so photo-N matches its notes), full resolution, into
// .cache/recon/tex/photos/<planId>/. Never committed.
//   pnpm --filter @house/listings-worker exec tsx --env-file=../../.env src/recon/texture/fetch.ts
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { safeFetchImage } from "../../http";
import { CACHE_DIR } from "../chromeRun";
import { MAX_PHOTOS } from "../realism";

export const TEX_DIR = join(CACHE_DIR, "tex");
const PLANS: Record<string, string> = { "lincoln-1b1b": "p86673", "parkside-studio": "p12958", "lex-b": "p1117642", "terra-studio": "p34104" };

async function main() {
  const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  for (const [plan, alId] of Object.entries(PLANS)) {
    const { data, error } = await db.from("saved_listings").select("photos").eq("source_id", alId).limit(1);
    if (error) throw new Error(error.message);
    const urls = ((data?.[0]?.photos as string[] | undefined) ?? []).filter((u) => u.startsWith("https://res.cloudinary.com/apartmentlist/"));
    const dir = join(TEX_DIR, "photos", plan);
    mkdirSync(dir, { recursive: true });
    let n = 0;
    const manifest: { photo: string; url: string; w: number; h: number }[] = [];
    for (const url of urls.slice(0, MAX_PHOTOS)) {
      const res = await safeFetchImage(url);
      if (res.refused || res.status !== 200) continue;
      const file = `photo-${++n}.jpg`;
      const img = sharp(res.body).rotate();
      const meta = await img.metadata();
      await img.jpeg({ quality: 95 }).toFile(join(dir, file));
      manifest.push({ photo: file, url, w: meta.width ?? 0, h: meta.height ?? 0 });
    }
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
    console.log(plan, manifest.map((m) => `${m.photo} ${m.w}x${m.h}`).join(", "));
  }
}
if (process.argv[1]?.endsWith("fetch.ts"))
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
