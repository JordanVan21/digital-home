// Realism pass (Apartment List -> 3D POC, Task 5; spec §4.4-4.5).
//   pnpm recon design [<planId> ...] [--models claude,codex] [--user <email>] [--offline] [--resume] [--dry-run] [--delete]
// --resume (also the default) calls only the (plan, model) pairs not yet cached, e.g. after a usage limit.
// For each apartment built by `recon build`: the floor-plan image, a drawing of the built
// layout (layout.png) and up to 8 of the building's Apartment List photos (downloaded through
// safeFetchImage into a temp dir, deleted afterwards) go to each model ONCE (one retry on an
// invalid reply). The reply (RealismSchema: finishes per room, photo-to-room assignment,
// furniture per room with a source) is cached per (plan, model, prompt version); a usage limit
// stops that model cleanly and the next run resumes. place.ts then furnishes a CLONE of the
// apartment's "Whole apartment" room per model ("… · Whole apartment · Claude design" /
// "… · Codex design"); the original whole-apartment room is never modified. Re-runs update the
// design rooms in place (same id; same inputs -> left alone). Only the executive's run calls
// models; --user (a copy for another account) uses the cached replies.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetById, type HouseLayout, type PlanRoomType, type RoomShell, type SceneSpec } from "@house/contracts";
import { stableUuid } from "@house/reconstruct";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { z } from "zod";
import { safeFetchImage } from "../http";
import { houseName, type RoomRow } from "./build";
import { CACHE_DIR } from "./chromeRun";
import { TruthSchema, type ModelName, type TruthPlan } from "./compare";
import { CLAUDE_STRUCTURE_MODEL, CODEX_STRUCTURE_MODEL, dropNulls, extractJson, runClaude, runCodex, type CallUsage, type ModelRun } from "./models";
import { FIXTURE_ASSETS, fitFixtures } from "./fixtures";
import { designRooms, finishAppearance, furnish, roomFinishes, slidingDoors, type Dropped, type Placed } from "./place";
import { REALISM_PROMPT_VERSION, realismPrompt } from "./realismPrompt";

export const REALISM_DIR = join(CACHE_DIR, "realism");
/** Bump when the design rows this writes change shape (placement rules, finish mapping). */
export const DESIGN_VERSION = "d3";
export const MAX_PHOTOS = 8;
const EXECUTIVE_EMAIL = "jeffrey.guo00703@gmail.com";
const WHOLE_SUFFIX = " · Whole apartment";
export const MODEL_LABEL: Record<ModelName, string> = { claude: "Claude", codex: "Codex" };
export const designName = (wholeName: string, model: ModelName) => `${wholeName} · ${MODEL_LABEL[model]} design`;

// ---------- the model's reply ----------

const hex = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, "a #rrggbb colour")
  .transform((s) => s.toLowerCase());
const finite = z.number().finite();
const positive = finite.positive();
const side = z.enum(["N", "E", "S", "W"]);
export const FLOOR_KINDS = ["wood", "laminate", "vinyl_plank", "carpet", "tile", "concrete", "other"] as const;

export const FinishesSchema = z.object({
  floor: z.enum(FLOOR_KINDS),
  floorTone: z.enum(["light", "medium", "dark"]),
  wallColor: hex,
  trimColor: hex.optional(),
  cabinet: z.object({ style: z.string(), colorHex: hex }).optional(),
  counter: z.object({ material: z.string(), colorHex: hex }).optional(),
});
export const FurnitureSchema = z.object({
  /** Free text, normalised ("Coffee table" -> coffee_table); place.ts maps it to the catalog or drops it with a note. */
  category: z
    .string()
    .min(1)
    .transform((s) => s.trim().toLowerCase().replace(/[\s-]+/g, "_")),
  x: finite,
  z: finite,
  wall: side.optional(),
  facing: side,
  /** [width, depth, height], metres. */
  size: z.tuple([positive, positive, positive]).optional(),
  source: z.enum(["render", "photo", "default"]),
  why: z.string().optional(),
});
export const RealismSchema = z.object({
  rooms: z
    .array(
      z.object({
        room: z.string().min(1),
        finishes: FinishesSchema,
        furniture: z.array(FurnitureSchema).default([]),
      }),
    )
    .min(1),
  photos: z.array(z.object({ photo: z.string(), room: z.string().optional(), shows: z.string().optional() })).default([]),
  notes: z.array(z.string()).default([]),
});
export type Realism = z.infer<typeof RealismSchema>;
export type Finishes = z.infer<typeof FinishesSchema>;
export type FurnitureItem = z.infer<typeof FurnitureSchema>;

export function parseRealismReply(text: string): { ok: true; plan: Realism } | { ok: false; error: string } {
  const json = extractJson(text);
  if (!json) return { ok: false, error: "The reply holds no JSON object." };
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (e) {
    return { ok: false, error: `The reply is not valid JSON: ${(e as Error).message}` };
  }
  const parsed = RealismSchema.safeParse(dropNulls(value));
  if (!parsed.success)
    return { ok: false, error: `The JSON does not match the shape: ${parsed.error.issues.slice(0, 8).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
  return { ok: true, plan: parsed.data };
}

// ---------- the built layout, as the model sees it ----------

export type RoomBrief = {
  key: string;
  name: string;
  type: PlanRoomType;
  widthM: number;
  depthM: number;
  /** Only when the floor isn't a rectangle; room frame (x from west, z from north). */
  polygon?: [number, number][];
  openings: { kind: "door" | "slider" | "window"; wall: "N" | "E" | "S" | "W"; along: number; widthM: number; to?: string }[];
  fixtures: { kind: string; x: number; z: number; w: number; d: number }[];
  openTo: string[];
};

const r2 = (n: number) => Math.round(n * 100) / 100;
const bboxOf = (pts: readonly (readonly [number, number])[]) => ({
  x0: Math.min(...pts.map((p) => p[0])),
  z0: Math.min(...pts.map((p) => p[1])),
  x1: Math.max(...pts.map((p) => p[0])),
  z1: Math.max(...pts.map((p) => p[1])),
});

/** Where an opening's centre sits on its shell wall (shell coordinates). */
export function openingCentre(shell: RoomShell, o: RoomShell["openings"][number]): [number, number] {
  const w = shell.walls.find((x) => x.id === o.wallId)!;
  const len = Math.hypot(w.toXZ[0] - w.fromXZ[0], w.toXZ[1] - w.fromXZ[1]);
  const t = (o.offsetM + o.widthM / 2) / len;
  return [w.fromXZ[0] + (w.toXZ[0] - w.fromXZ[0]) * t, w.fromXZ[1] + (w.toXZ[1] - w.fromXZ[1]) * t];
}

/** Each built room in its own top-left frame (x from the west edge, z from the north edge), for the prompt. */
export function roomBriefs(layout: HouseLayout, shells: RoomShell[]): RoomBrief[] {
  const keyOf = new Map(layout.rooms.map((r) => [r.roomId, r.planRoomId]));
  return layout.rooms.map((r) => {
    const shell = shells.find((s) => s.id === r.roomId)!;
    const poly = shell.floor.polygonXZ;
    const b = bboxOf(poly);
    const w = b.x1 - b.x0,
      d = b.z1 - b.z0;
    const rect = poly.length === 4 && poly.every((p) => (Math.abs(p[0] - b.x0) < 1e-3 || Math.abs(p[0] - b.x1) < 1e-3) && (Math.abs(p[1] - b.z0) < 1e-3 || Math.abs(p[1] - b.z1) < 1e-3));
    const openings = shell.openings.map((o) => {
      const [cx, cz] = openingCentre(shell, o);
      const x = cx - b.x0,
        z = cz - b.z0;
      const dists = { N: z, S: d - z, W: x, E: w - x } as const;
      const wall = (Object.keys(dists) as (keyof typeof dists)[]).reduce((a, k) => (dists[k] < dists[a] ? k : a), "N");
      const conn = layout.connections.find((c) => c.openingA === o.id || c.openingB === o.id);
      const other = conn ? (conn.roomA === r.roomId ? conn.roomB : conn.roomA) : null;
      const kind: "door" | "slider" | "window" = o.kind === "window" ? "window" : o.swing === "none" || conn?.kind === "slider" ? "slider" : "door";
      return {
        kind,
        wall,
        along: r2(wall === "N" || wall === "S" ? x : z),
        widthM: r2(o.widthM),
        ...(o.kind === "door" ? { to: other ? keyOf.get(other)! : "outside" } : {}),
      };
    });
    const fixtures = layout.fixtures
      .filter((f) => f.roomId === r.roomId)
      .map((f) => ({ kind: f.kind, x: r2(f.positionXZ[0] - b.x0), z: r2(f.positionXZ[1] - b.z0), w: r2(f.sizeM?.[0] ?? 0.6), d: r2(f.sizeM?.[1] ?? 0.6) }));
    const openTo = layout.sharedEdges
      .filter((e) => e.kind === "open" && (e.roomA === r.roomId || e.roomB === r.roomId))
      .map((e) => keyOf.get(e.roomA === r.roomId ? e.roomB : e.roomA)!)
      .filter((k, i, all) => all.indexOf(k) === i);
    return {
      key: r.planRoomId,
      name: r.name,
      type: r.type,
      widthM: r2(w),
      depthM: r2(d),
      ...(rect ? {} : { polygon: poly.map((p) => [r2(p[0] - b.x0), r2(p[1] - b.z0)] as [number, number]) }),
      openings,
      fixtures,
      openTo,
    };
  });
}

const TYPE_FILL: Record<string, string> = {
  living: "#dbe7f3",
  dining: "#dff0ee",
  kitchen: "#fde8d3",
  bedroom: "#e0f0dc",
  bathroom: "#efe2ec",
  closet: "#eee6df",
  laundry: "#fbf3d6",
  hall: "#efeeec",
  entry: "#f9dede",
  patio: "#e5f5e1",
  balcony: "#e5f5e1",
  utility: "#e6e4e2",
  other: "#f5e0ea",
};
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** layout.png: the built rooms from above (north up), 1 m grid, doors red, windows blue, fixtures grey. */
export function layoutSvg(layout: HouseLayout, shells: RoomShell[]): string {
  const S = 90;
  const placed = layout.rooms.map((r) => {
    const shell = shells.find((s) => s.id === r.roomId)!;
    const [px, , pz] = r.placement.position;
    return { r, shell, at: (p: readonly [number, number]): [number, number] => [p[0] + px, p[1] + pz] };
  });
  const all = placed.flatMap((p) => p.shell.floor.polygonXZ.map(p.at));
  const b = bboxOf(all);
  const m = 1.2;
  const W = Math.ceil((b.x1 - b.x0 + 2 * m) * S),
    H = Math.ceil((b.z1 - b.z0 + 2 * m) * S);
  const X = (x: number) => (x - b.x0 + m) * S,
    Z = (z: number) => (z - b.z0 + m) * S;
  const parts: string[] = [`<rect width="${W}" height="${H}" fill="#ffffff"/>`];
  for (let gx = Math.floor(b.x0 - m); gx <= b.x1 + m; gx++) parts.push(`<line x1="${X(gx)}" y1="0" x2="${X(gx)}" y2="${H}" stroke="#e4e4e4" stroke-width="1"/>`);
  for (let gz = Math.floor(b.z0 - m); gz <= b.z1 + m; gz++) parts.push(`<line x1="0" y1="${Z(gz)}" x2="${W}" y2="${Z(gz)}" stroke="#e4e4e4" stroke-width="1"/>`);
  const labels: string[] = [];
  for (const { r, shell, at } of placed) {
    const pts = shell.floor.polygonXZ.map(at);
    parts.push(`<polygon points="${pts.map(([x, z]) => `${X(x)},${Z(z)}`).join(" ")}" fill="${TYPE_FILL[r.type] ?? "#eee"}" stroke="#555" stroke-width="2"/>`);
    for (const w of shell.walls) {
      const [a, c] = [at(w.fromXZ), at(w.toXZ)];
      parts.push(`<line x1="${X(a[0])}" y1="${Z(a[1])}" x2="${X(c[0])}" y2="${Z(c[1])}" stroke="#222" stroke-width="5"/>`);
    }
    for (const o of shell.openings) {
      const wall = shell.walls.find((w) => w.id === o.wallId)!;
      const len = Math.hypot(wall.toXZ[0] - wall.fromXZ[0], wall.toXZ[1] - wall.fromXZ[1]);
      const ux = (wall.toXZ[0] - wall.fromXZ[0]) / len,
        uz = (wall.toXZ[1] - wall.fromXZ[1]) / len;
      const a = at([wall.fromXZ[0] + ux * o.offsetM, wall.fromXZ[1] + uz * o.offsetM]);
      const c = at([wall.fromXZ[0] + ux * (o.offsetM + o.widthM), wall.fromXZ[1] + uz * (o.offsetM + o.widthM)]);
      parts.push(`<line x1="${X(a[0])}" y1="${Z(a[1])}" x2="${X(c[0])}" y2="${Z(c[1])}" stroke="${o.kind === "door" ? "#d62728" : "#1f77b4"}" stroke-width="9"/>`);
    }
    for (const f of layout.fixtures.filter((f) => f.roomId === r.roomId)) {
      const [cx, cz] = at(f.positionXZ);
      const [fw, fd] = f.sizeM ?? [0.6, 0.6];
      parts.push(`<rect x="${X(cx - fw / 2)}" y="${Z(cz - fd / 2)}" width="${fw * S}" height="${fd * S}" fill="#9a9a9a" fill-opacity="0.7" stroke="#555"/>`);
      labels.push(`<text x="${X(cx)}" y="${Z(cz) + 5}" font-family="Helvetica, Arial" font-size="14" text-anchor="middle" fill="#111">${esc(f.kind)}</text>`);
    }
    const bb = bboxOf(pts);
    const cx = (bb.x0 + bb.x1) / 2,
      cz = (bb.z0 + bb.z1) / 2;
    labels.push(
      `<text x="${X(cx)}" y="${Z(cz) - 6}" font-family="Helvetica, Arial" font-size="22" font-weight="bold" text-anchor="middle" fill="#111">${esc(r.planRoomId)} ${esc(r.name)}</text>`,
      `<text x="${X(cx)}" y="${Z(cz) + 18}" font-family="Helvetica, Arial" font-size="16" text-anchor="middle" fill="#333">${(bb.x1 - bb.x0).toFixed(1)} x ${(bb.z1 - bb.z0).toFixed(1)} m</text>`,
    );
  }
  parts.push(...labels, `<text x="16" y="34" font-family="Helvetica, Arial" font-size="26" font-weight="bold" fill="#111">N ↑</text>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${parts.join("")}</svg>`;
}

// ---------- design rooms ----------

/** A rooms row as read back (the parts the realism pass uses). */
export type StoredRoom = Pick<RoomRow, "id" | "name" | "placement" | "shell" | "scene" | "revision" | "house_id" | "user_id"> & {
  render_report: (RoomRow["render_report"] & { realism?: { inputsHash: string } }) | null;
};

export type DesignOutcome = {
  status: "created" | "updated" | "unchanged";
  row: RoomRow & { render_report: RoomRow["render_report"] & { realism: Record<string, unknown> } };
  placed: Placed[];
  dropped: Dropped[];
  notes: string[];
};

/**
 * One model's design room: a clone of the whole-apartment room (shell, fixtures) under a
 * new id, with the finishes and the placed furniture. Same inputs as `existing` -> unchanged.
 */
export function designRoom(
  input: { whole: StoredRoom; layout: HouseLayout; shells: RoomShell[]; model: ModelName; realism: Realism; planId: string; promptVersion: string },
  existing: StoredRoom | null,
  now = new Date(),
): DesignOutcome {
  const { whole, layout, shells, model, realism } = input;
  const id = stableUuid(whole.id, "design", model);
  const hash = createHash("sha256")
    // The fixture models' files too: re-importing one re-fits the fixtures that use it.
    .update(JSON.stringify({ v: DESIGN_VERSION, p: input.promptVersion, model, shell: whole.shell, objects: whole.scene.objects, realism, fixtures: Object.values(FIXTURE_ASSETS).map((a) => assetById[a]?.contentHash) }))
    .digest("hex");
  const rooms = designRooms(layout, shells);
  const shell: RoomShell = slidingDoors({ ...whole.shell, id });
  const base: SceneSpec = {
    schemaVersion: 1,
    id: stableUuid(id, "scene"),
    roomId: id,
    shellId: id,
    revision: 0,
    objects: whole.scene.objects.map((o) => ({ ...structuredClone(o), id: stableUuid(id, "object", o.id) })),
    lightingPreset: whole.scene.lightingPreset,
    updatedAt: now.toISOString(),
  };
  const painted = fitFixtures(base, shell, rooms, realism);
  const furnished = furnish(painted.scene, shell, rooms, realism, { seed: `${id}:${input.promptVersion}` });
  const finishes = finishAppearance(rooms, realism);
  const notes = [...finishes.notes, ...painted.notes, ...furnished.notes];
  const revision = existing ? existing.revision + 1 : 0;
  const scene: SceneSpec = { ...furnished.scene, revision, appearance: finishes.appearance, updatedAt: now.toISOString() };
  const report = whole.render_report ?? { source: "floor_plan" as const, planId: input.planId, model: "claude" as const, warnings: [] };
  const row = {
    id,
    user_id: whole.user_id,
    house_id: whole.house_id,
    name: designName(whole.name, model),
    placement: whole.placement,
    shell,
    original_scene: scene,
    scene,
    revision,
    status: "ready" as const,
    render_report: {
      ...report,
      realism: {
        model,
        modelId: model === "claude" ? CLAUDE_STRUCTURE_MODEL : CODEX_STRUCTURE_MODEL,
        promptVersion: input.promptVersion,
        designVersion: DESIGN_VERSION,
        inputsHash: hash,
        wholeRoomId: whole.id,
        finishes: realism.rooms.map((r) => ({ room: r.room, ...r.finishes })),
        roomFinishes: roomFinishes(rooms, realism),
        fixtures: painted.fixtures,
        photos: realism.photos,
        placed: furnished.placed,
        dropped: furnished.dropped,
        notes: [...notes, ...realism.notes.map((n) => `model: ${n}`)],
      },
    },
  };
  if (existing?.render_report?.realism?.inputsHash === hash)
    return { status: "unchanged", row: { ...row, revision: existing.revision, scene: existing.scene, original_scene: existing.scene }, placed: furnished.placed, dropped: furnished.dropped, notes };
  return { status: existing ? "updated" : "created", row, placed: furnished.placed, dropped: furnished.dropped, notes };
}

// ---------- storage ----------

export interface DesignStore {
  houseByName(userId: string, name: string): Promise<{ id: string; layout: HouseLayout } | null>;
  rooms(houseId: string): Promise<StoredRoom[]>;
  upsertRooms(rows: RoomRow[]): Promise<void>;
  deleteRooms(ids: string[]): Promise<void>;
  setRoomCreatedAt(id: string, at: string): Promise<void>;
}

export class SupabaseDesignStore implements DesignStore {
  constructor(private db: SupabaseClient) {}
  private must<T>(r: { data: T; error: { message: string } | null }, what: string): T {
    if (r.error) throw new Error(`${what}: ${r.error.message}`);
    return r.data;
  }
  async houseByName(userId: string, name: string) {
    const rows = this.must(await this.db.from("houses").select("id, layout").eq("user_id", userId).eq("name", name).order("created_at").limit(1), "find house");
    const h = rows?.[0];
    return h ? { id: h.id as string, layout: h.layout as HouseLayout } : null;
  }
  async rooms(houseId: string) {
    return (this.must(await this.db.from("rooms").select("id, name, placement, shell, scene, revision, house_id, user_id, render_report").eq("house_id", houseId), "read rooms") ?? []) as StoredRoom[];
  }
  async upsertRooms(rows: RoomRow[]) {
    this.must(await this.db.from("rooms").upsert(rows, { onConflict: "id" }), "write rooms");
  }
  async deleteRooms(ids: string[]) {
    if (ids.length) this.must(await this.db.from("rooms").delete().in("id", ids), "delete rooms");
  }
  async setRoomCreatedAt(id: string, at: string) {
    this.must(await this.db.from("rooms").update({ created_at: at }).eq("id", id), "order room");
  }
}

/** Newest first in the editor: per apartment (plan order) the Claude design, the Codex design, then the whole apartment. */
export async function listDesignsFirst(store: Pick<DesignStore, "setRoomCreatedAt">, groups: string[][], now = new Date()) {
  const ids = groups.flat();
  for (const [i, id] of ids.entries()) await store.setRoomCreatedAt(id, new Date(now.getTime() + (ids.length - i)).toISOString());
}

// ---------- model calls ----------

export type RealismRun = ModelRun<Realism>;
const HALTS = new Set(["usage_limit", "not_logged_in"]);
const isFinal = (r: RealismRun) => r.ok || r.stop === "invalid";
export const cachePath = (planId: string, model: ModelName, version = REALISM_PROMPT_VERSION) => join(REALISM_DIR, "results", `${planId}.${model}.${version}.json`);

/** First MAX_PHOTOS photos, through safeFetchImage, shrunk to 1024 px JPEGs in `dir`. */
async function fetchPhotos(urls: string[], dir: string, log: (l: string) => void): Promise<string[]> {
  const out: string[] = [];
  for (const url of urls.slice(0, MAX_PHOTOS)) {
    try {
      const res = await safeFetchImage(url);
      if (res.refused || res.status !== 200) {
        log(`photo skipped (${res.refused ?? res.status}): ${url}`);
        continue;
      }
      const path = join(dir, `photo-${out.length + 1}.jpg`);
      await sharp(res.body).rotate().resize(1024, 1024, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 80 }).toFile(path);
      out.push(path);
    } catch (e) {
      log(`photo failed (${e instanceof Error ? e.message : String(e)}): ${url}`);
    }
  }
  return out;
}

const median = (xs: number[]) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// ---------- CLI ----------

async function userIdFor(db: SupabaseClient, email: string): Promise<string> {
  const { data, error } = await db.auth.admin.listUsers({ perPage: 1000 });
  if (error) throw error;
  const user = data.users.find((u) => u.email?.toLowerCase() === email.toLowerCase());
  if (!user) throw new Error(`no auth user with email ${email}`);
  return user.id;
}

type Built = { plan: string; building: string; unitLabel: string };

export async function runDesignCli(argv: string[]): Promise<number> {
  const flag = (n: string) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const models = (flag("--models")?.split(",") ?? ["claude", "codex"]) as ModelName[];
  for (const m of models) if (m !== "claude" && m !== "codex") throw new Error(`unknown model ${m}`);
  const email = flag("--user") ?? EXECUTIVE_EMAIL;
  const dryRun = argv.includes("--dry-run");
  const del = argv.includes("--delete");
  const valued = new Set([flag("--models"), flag("--user")]);
  const names = argv.filter((a) => !a.startsWith("--") && !valued.has(a));
  const truth = TruthSchema.parse(JSON.parse(readFileSync(join(CACHE_DIR, "truth.json"), "utf8"))).plans.filter((p) => !names.length || names.includes(p.id));
  const builtFor = new Map(
    (JSON.parse(readFileSync(join(CACHE_DIR, "build.executive.json"), "utf8")) as { results: Built[] }).results.filter((r) => r.building).map((r) => [r.plan, r]),
  );

  const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const userId = await userIdFor(db, email);
  const isExec = email.toLowerCase() === EXECUTIVE_EMAIL;
  // Only the executive's run calls models (once per apartment and model); copies reuse the cache.
  const offline = argv.includes("--offline") || !isExec;
  const store = new SupabaseDesignStore(db);
  mkdirSync(join(REALISM_DIR, "results"), { recursive: true });
  const log = (l: string) => console.log(l);

  const stopped: Partial<Record<ModelName, string>> = {};
  const lines: string[] = [];
  const summary: unknown[] = [];
  const order: string[][] = [];
  const usage: Record<ModelName, CallUsage[]> = { claude: [], codex: [] };
  let calls = 0;

  for (const t of truth) {
    const b = builtFor.get(t.id);
    if (!b) {
      lines.push(`| ${t.id} | – | skipped: not built by recon build | | |`);
      continue;
    }
    const house = await store.houseByName(userId, houseName(b.building, b.unitLabel));
    if (!house) {
      lines.push(`| ${t.id} | ${b.building} · ${b.unitLabel} | skipped: no house for ${email} | | |`);
      continue;
    }
    const rooms = await store.rooms(house.id);
    const whole = rooms.find((r) => r.name.endsWith(WHOLE_SUFFIX));
    if (!whole) {
      lines.push(`| ${t.id} | ${b.building} · ${b.unitLabel} | skipped: no whole-apartment room | | |`);
      continue;
    }
    if (del) {
      const ids = models.map((m) => stableUuid(whole.id, "design", m)).filter((id) => rooms.some((r) => r.id === id));
      if (!dryRun) await store.deleteRooms(ids);
      lines.push(`| ${t.id} | ${b.building} · ${b.unitLabel} | ${dryRun ? "would delete" : "deleted"} ${ids.length} design room(s) | | |`);
      continue;
    }
    const shells = house.layout.rooms.map((r) => rooms.find((x) => x.id === r.roomId)?.shell).filter((s): s is RoomShell => !!s);
    if (shells.length !== house.layout.rooms.length) {
      lines.push(`| ${t.id} | ${b.building} · ${b.unitLabel} | skipped: rooms missing from the house | | |`);
      continue;
    }

    // Model replies: cached, or one call per model (the executive's run only).
    const results: Partial<Record<ModelName, RealismRun>> = {};
    const need = models.filter((m) => !existsSync(cachePath(t.id, m)));
    for (const m of models) if (existsSync(cachePath(t.id, m))) results[m] = JSON.parse(readFileSync(cachePath(t.id, m), "utf8")) as RealismRun;
    const runnable = need.filter((m) => !offline && !stopped[m] && !dryRun);
    if (dryRun) {
      // What the models would see, minus the photos: layout.png and the prompt, for a look.
      await sharp(Buffer.from(layoutSvg(house.layout, shells))).png().toFile(join(REALISM_DIR, `${t.id}.layout.png`));
      writeFileSync(join(REALISM_DIR, `${t.id}.prompt.txt`), realismPrompt({ briefs: roomBriefs(house.layout, shells), photos: ["photo-1.jpg"], beds: t.beds, style: t.style }));
    }
    if (runnable.length) {
      const tmp = realpathSync(mkdtempSync(join(tmpdir(), "dh-realism-")));
      try {
        const images = await prepareImages(t, house.layout, shells, tmp, db, userId, log);
        const prompt = realismPrompt({ briefs: roomBriefs(house.layout, shells), photos: images.photos.map((p) => p.split("/").pop()!), beds: t.beds, style: t.style });
        writeFileSync(join(REALISM_DIR, `${t.id}.prompt.txt`), prompt);
        const imagesAre = `images (plan.png, layout.png${images.photos.length ? ", and the listing photos" : ""})`;
        const all = [images.plan, images.layout, ...images.photos];
        await Promise.all(
          runnable.map(async (m) => {
            log(`${m} ${t.id}: running (${all.length} images)`);
            const run = m === "claude" ? runClaude(all, prompt, { parse: parseRealismReply, imagesAre }) : runCodex(all, prompt, { parse: parseRealismReply, imagesAre });
            const r = await run;
            calls += r.attempts.length;
            if (isFinal(r)) {
              usage[m].push(...r.attempts.map((a) => a.usage));
              writeFileSync(cachePath(t.id, m), JSON.stringify(r, null, 2));
              results[m] = r;
              log(`${m} ${t.id}: ${r.ok ? "ok" : "invalid"} (${r.attempts.length} attempt(s))`);
            } else if (!r.ok) {
              log(`${m} ${t.id}: ${r.stop}: ${r.why}`);
              if (HALTS.has(r.stop)) stopped[m] = `${r.stop}: ${r.why}`;
            }
          }),
        );
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
    for (const m of models) for (const a of results[m]?.attempts ?? []) if (!need.includes(m)) usage[m].push(a.usage);

    // Design rooms.
    const group: string[] = [];
    for (const m of models) {
      const r = results[m];
      if (!r) {
        lines.push(`| ${t.id} | ${b.building} · ${b.unitLabel} | ${MODEL_LABEL[m]}: ${stopped[m] ? `stopped (${stopped[m]})` : offline ? "pending: not cached (run --resume)" : dryRun ? "would run" : "no reply"} | | |`);
        continue;
      }
      if (!r.ok) {
        lines.push(`| ${t.id} | ${b.building} · ${b.unitLabel} | ${MODEL_LABEL[m]}: invalid reply after retry | | |`);
        summary.push({ plan: t.id, model: m, invalid: r.why, attempts: r.attempts });
        continue;
      }
      const id = stableUuid(whole.id, "design", m);
      const existing = rooms.find((x) => x.id === id) ?? null;
      const out = designRoom({ whole, layout: house.layout, shells, model: m, realism: r.plan, planId: t.id, promptVersion: REALISM_PROMPT_VERSION }, existing);
      if (!dryRun && out.status !== "unchanged") await store.upsertRooms([out.row]);
      group.push(id);
      const bySource = out.placed.reduce<Record<string, number>>((a, p) => ((a[p.source] = (a[p.source] ?? 0) + 1), a), {});
      lines.push(
        `| ${t.id} | ${out.row.name} | ${dryRun ? `would ${out.status === "unchanged" ? "leave" : "write"}` : out.status} | ${out.placed.length} placed (${Object.entries(bySource).map(([k, v]) => `${k} ${v}`).join(", ")}), ${out.dropped.length} dropped | ${id} |`,
      );
      summary.push({ plan: t.id, model: m, roomId: id, name: out.row.name, status: out.status, placed: out.placed, dropped: out.dropped, notes: out.notes, appearance: out.row.scene.appearance, photos: r.plan.photos, attempts: r.attempts });
    }
    if (group.length) order.push([...group, whole.id]);
  }
  if (!dryRun && !del && order.length) await listDesignsFirst(store, order);

  const per = (m: ModelName) => {
    const rows = summary.filter((s): s is { model: ModelName; placed: unknown[]; dropped: unknown[] } => (s as { model?: string }).model === m && Array.isArray((s as { placed?: unknown[] }).placed));
    const u = usage[m];
    return `| ${MODEL_LABEL[m]} | ${rows.length} | ${rows.reduce((a, r) => a + r.placed.length, 0)} | ${rows.reduce((a, r) => a + r.dropped.length, 0)} | ${u.length} | ${median(u.map((x) => x.costUsd ?? NaN))?.toFixed(3) ?? "–"} | ${median(u.map((x) => x.tokens ?? NaN)) ?? "–"} | ${((median(u.map((x) => x.durationMs)) ?? 0) / 1000).toFixed(0)} s |`;
  };
  const md = [
    `Design rooms for ${email}${dryRun ? " (dry run)" : ""}; prompt ${REALISM_PROMPT_VERSION}, design ${DESIGN_VERSION}; ${calls} model call(s) this run.`,
    ...Object.entries(stopped).map(([m, why]) => `**${m} stopped:** ${why} (re-run to resume)`),
    ``,
    `| plan | room | result | furniture | id |`,
    `|---|---|---|---|---|`,
    ...lines,
    ``,
    `| model | apartments | placed | dropped | calls (incl. cached) | median cost (USD list) | median tokens | median duration |`,
    `|---|---|---|---|---|---|---|---|`,
    ...models.map(per),
  ].join("\n");
  console.log(md);
  if (!dryRun && !del) {
    writeFileSync(join(REALISM_DIR, `summary.${isExec ? "executive" : "copy"}.json`), JSON.stringify({ at: new Date().toISOString(), email, promptVersion: REALISM_PROMPT_VERSION, designVersion: DESIGN_VERSION, stopped, rows: summary }, null, 2));
    writeFileSync(join(CACHE_DIR, `realism.${isExec ? "executive" : "copy"}.md`), md);
  }
  return Object.keys(stopped).length ? 1 : 0;
}

/** plan.png (the listing's drawing), layout.png (the built rooms) and the photos, in `dir`. */
async function prepareImages(t: TruthPlan, layout: HouseLayout, shells: RoomShell[], dir: string, db: SupabaseClient, userId: string, log: (l: string) => void) {
  const plan = join(dir, "plan.png");
  await sharp(join(CACHE_DIR, t.file)).flatten({ background: "#ffffff" }).png().toFile(plan);
  const layoutPng = join(dir, "layout.png");
  await sharp(Buffer.from(layoutSvg(layout, shells))).png().toFile(layoutPng);
  // The building's Apartment List photos (saved_listings.photos), by its rental id (the plan's folder).
  const alId = t.file.split("/")[1];
  const { data, error } = await db.from("saved_listings").select("photos").eq("user_id", userId).eq("source_id", alId).limit(1);
  if (error) throw new Error(`read photos: ${error.message}`);
  const urls = ((data?.[0]?.photos as string[] | undefined) ?? []).filter((u) => u.startsWith("https://res.cloudinary.com/apartmentlist/"));
  const photos = await fetchPhotos(urls, dir, log);
  log(`${t.id}: ${photos.length} photo(s) of ${urls.length}`);
  return { plan, layout: layoutPng, photos };
}
