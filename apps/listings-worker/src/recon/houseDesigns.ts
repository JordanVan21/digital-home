// House view designs (AGE-63). A "· Claude design" or "· Codex design" room is
// one whole-apartment scene (house coordinates, one finish for everything).
// The house view opens every room on its own, so each design is split into one
// `designs` row per room: that room's pieces in its own coordinates and its own
// finishes (render_report.realism.roomFinishes). No model calls; idempotent by
// an inputs hash; status "proposed", so the editor's list of accepted planner
// designs never shows them.
//   pnpm recon house-designs [--user <email>] [--dry-run] [--delete]
import { createHash } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { type HouseLayout, type RoomAppearance, type SceneSpec } from "@house/contracts";
import { composeHouseShell, splitHouseScene, stableUuid } from "@house/reconstruct";
import type { ModelName } from "./compare";
import { MODEL_LABEL, type StoredRoom } from "./realism";

export const HOUSE_DESIGN_VERSION = "h1";
export const HOUSE_DESIGN_KIND = "house-room-design";
const EXECUTIVE_EMAIL = "jeffrey.guo00703@gmail.com";
const DESIGN_SUFFIX = /· (Claude|Codex) design$/;

export type DesignRow = {
  id: string;
  user_id: string;
  house_id: string;
  room_id: string;
  name: string;
  status: "proposed" | "accepted" | "draft" | "rejected";
  brief: Record<string, unknown>;
  scene: SceneSpec;
};
type RoomFinish = { room: string; floorMaterial?: string; wallColor?: string; trimColor?: string };
type Realism = { model?: ModelName; roomFinishes?: RoomFinish[] };

const realismOf = (r: StoredRoom) => (r.render_report as { realism?: Realism } | null)?.realism;
const modelOf = (r: StoredRoom): ModelName | null => {
  const m = realismOf(r)?.model ?? r.name.match(DESIGN_SUFFIX)?.[1]?.toLowerCase();
  return m === "claude" || m === "codex" ? m : null;
};

/** Per-room design rows for every design room of one house; rows whose inputs are unchanged are left out. */
export function houseRoomDesigns(input: { houseId: string; layout: HouseLayout; rooms: StoredRoom[]; existing: DesignRow[]; now?: Date }): {
  rows: DesignRow[];
  unchanged: number;
  notes: string[];
} {
  const { layout, rooms } = input;
  const notes: string[] = [];
  const shells = layout.rooms.flatMap((r) => rooms.find((x) => x.id === r.roomId)?.shell ?? []);
  if (shells.length !== layout.rooms.length) return { rows: [], unchanged: 0, notes: ["rooms missing from the house"] };
  const house = composeHouseShell(layout, shells, { id: stableUuid(input.houseId, "house-shell") });
  const designs = rooms.filter((r) => DESIGN_SUFFIX.test(r.name) && modelOf(r) && r.scene);
  const rows: DesignRow[] = [];
  let unchanged = 0;
  const at = (input.now ?? new Date()).toISOString();
  for (const design of designs) {
    const model = modelOf(design)!;
    const pos = design.placement?.position ?? [0, 0, 0];
    if (pos.some((v) => Math.abs(v) > 1e-9)) notes.push(`${design.name} is not at the house origin; its pieces are read as house coordinates anyway.`);
    const split = splitHouseScene({ scene: design.scene, house, objectRoom: {} });
    const finishes = new Map((realismOf(design)?.roomFinishes ?? []).map((f) => [f.room, f]));
    const main = design.scene.appearance ?? {};
    for (const r of layout.rooms) {
      const part = split.get(r.roomId)!;
      const f = finishes.get(r.planRoomId);
      const appearance: RoomAppearance = f
        ? { floorMaterial: f.floorMaterial, wallColor: f.wallColor, trimColor: f.trimColor ?? main.trimColor }
        : { floorMaterial: main.floorMaterial, wallColor: main.wallColor, trimColor: main.trimColor };
      for (const k of Object.keys(appearance) as (keyof RoomAppearance)[]) if (appearance[k] === undefined) delete appearance[k];
      const id = stableUuid(design.id, "house-room", r.roomId);
      const hash = createHash("sha256")
        .update(JSON.stringify({ v: HOUSE_DESIGN_VERSION, objects: part.objects, appearance, placement: r.placement, shell: shells.find((s) => s.id === r.roomId) }))
        .digest("hex");
      const existing = input.existing.find((e) => e.id === id);
      if ((existing?.brief as { inputsHash?: string } | undefined)?.inputsHash === hash) {
        unchanged++;
        continue;
      }
      rows.push({
        id,
        user_id: design.user_id,
        house_id: input.houseId,
        room_id: r.roomId,
        name: `${r.name} · ${MODEL_LABEL[model]} design`,
        status: "proposed",
        brief: { kind: HOUSE_DESIGN_KIND, model, designRoomId: design.id, version: HOUSE_DESIGN_VERSION, inputsHash: hash },
        scene: {
          schemaVersion: 1,
          id,
          roomId: id,
          shellId: r.roomId,
          revision: existing ? existing.scene.revision + 1 : 0,
          objects: part.objects,
          lightingPreset: design.scene.lightingPreset,
          appearance,
          updatedAt: at,
        },
      });
    }
  }
  return { rows, unchanged, notes };
}

// ---------- storage ----------

export interface HouseDesignStore {
  houses(userId: string): Promise<{ id: string; name: string; layout: HouseLayout | null }[]>;
  rooms(houseId: string): Promise<StoredRoom[]>;
  designs(houseId: string): Promise<DesignRow[]>;
  upsertDesigns(rows: DesignRow[]): Promise<void>;
  deleteDesigns(ids: string[]): Promise<void>;
}

export class MemoryHouseDesignStore implements HouseDesignStore {
  /** Every design row, for tests to inspect. */
  all: DesignRow[];
  roomWrites = 0;
  constructor(
    private houseRows: { id: string; name: string; layout: HouseLayout | null }[],
    private roomRows: StoredRoom[],
    designs: DesignRow[] = [],
  ) {
    this.all = structuredClone(designs);
  }
  async houses() {
    return this.houseRows;
  }
  async rooms(houseId: string) {
    return structuredClone(this.roomRows.filter((r) => r.house_id === houseId));
  }
  async designs(houseId: string) {
    return structuredClone(this.all.filter((d) => d.house_id === houseId));
  }
  async upsertDesigns(rows: DesignRow[]) {
    for (const r of rows) {
      const i = this.all.findIndex((d) => d.id === r.id);
      if (i >= 0) this.all[i] = structuredClone(r);
      else this.all.push(structuredClone(r));
    }
  }
  async deleteDesigns(ids: string[]) {
    this.all = this.all.filter((d) => !ids.includes(d.id));
  }
}

export class SupabaseHouseDesignStore implements HouseDesignStore {
  constructor(private db: SupabaseClient) {}
  private must<T>(r: { data: T; error: { message: string } | null }, what: string): T {
    if (r.error) throw new Error(`${what}: ${r.error.message}`);
    return r.data;
  }
  async houses(userId: string) {
    return (this.must(await this.db.from("houses").select("id, name, layout").eq("user_id", userId).not("layout", "is", null), "read houses") ?? []) as {
      id: string;
      name: string;
      layout: HouseLayout | null;
    }[];
  }
  async rooms(houseId: string) {
    return (this.must(await this.db.from("rooms").select("id, name, placement, shell, scene, revision, house_id, user_id, render_report").eq("house_id", houseId), "read rooms") ?? []) as StoredRoom[];
  }
  async designs(houseId: string) {
    return (this.must(await this.db.from("designs").select("id, user_id, house_id, room_id, name, status, brief, scene").eq("house_id", houseId), "read designs") ?? []) as DesignRow[];
  }
  async upsertDesigns(rows: DesignRow[]) {
    if (rows.length) this.must(await this.db.from("designs").upsert(rows, { onConflict: "id" }), "write designs");
  }
  async deleteDesigns(ids: string[]) {
    if (ids.length) this.must(await this.db.from("designs").delete().in("id", ids), "delete designs");
  }
}

const isHouseDesign = (d: DesignRow) => (d.brief as { kind?: string } | null)?.kind === HOUSE_DESIGN_KIND;

/** Every reconstructed house of the user: write (or, with `delete`, remove) its per-room design rows. */
export async function runHouseDesigns(
  store: HouseDesignStore,
  userId: string,
  opts: { dryRun: boolean; delete?: boolean; log?: (line: string) => void },
): Promise<{ written: number; unchanged: number; deleted: number; houses: number }> {
  const log = opts.log ?? (() => {});
  let written = 0,
    unchanged = 0,
    deleted = 0,
    houses = 0;
  for (const h of await store.houses(userId)) {
    if (!h.layout || h.layout.rooms.length < 2) continue;
    const existing = (await store.designs(h.id)).filter(isHouseDesign);
    if (opts.delete) {
      if (!opts.dryRun) await store.deleteDesigns(existing.map((d) => d.id));
      deleted += existing.length;
      log(`${h.name}: ${opts.dryRun ? "would delete" : "deleted"} ${existing.length}`);
      continue;
    }
    const rooms = await store.rooms(h.id);
    const out = houseRoomDesigns({ houseId: h.id, layout: h.layout, rooms, existing });
    if (!out.rows.length && !out.unchanged) continue;
    houses++;
    if (!opts.dryRun) await store.upsertDesigns(out.rows);
    written += opts.dryRun ? 0 : out.rows.length;
    unchanged += out.unchanged;
    log(`${h.name}: ${opts.dryRun ? "would write" : "wrote"} ${out.rows.length}, unchanged ${out.unchanged}${out.notes.length ? ` (${out.notes.join("; ")})` : ""}`);
  }
  return { written, unchanged, deleted, houses };
}

export async function runHouseDesignsCli(argv: string[]): Promise<number> {
  const flag = (n: string) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const email = flag("--user") ?? EXECUTIVE_EMAIL;
  const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const { data, error } = await db.auth.admin.listUsers({ perPage: 1000 });
  if (error) throw error;
  const user = data.users.find((u) => u.email?.toLowerCase() === email.toLowerCase());
  if (!user) throw new Error(`no auth user with email ${email}`);
  const r = await runHouseDesigns(new SupabaseHouseDesignStore(db), user.id, {
    dryRun: argv.includes("--dry-run"),
    delete: argv.includes("--delete"),
    log: (l) => console.log(l),
  });
  console.log(JSON.stringify({ email, ...r }));
  return 0;
}
