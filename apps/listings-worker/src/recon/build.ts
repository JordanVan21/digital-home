// Build reconstructed apartments into the editor (Apartment List -> 3D POC, Task 4).
//   pnpm recon build [<unitId|planId> ...] [--all] [--model claude|codex] [--user <email>] [--dry-run] [--delete]
// For each floor plan in .cache/recon/truth.json (or the ones named), picks the best cached
// structure reading (a passing Claude reading, then a passing Codex one, else the better one
// that still builds; --model forces one), runs packages/reconstruct with the unit's id as the
// id seed, and writes one `houses` row plus its `rooms` rows, stored exactly like a scanned
// room (shell, original_scene, scene, revision; see apps/worker), so the editor opens them
// unchanged. Each house also gets a "Whole apartment" room: every room's walls on one floor.
// Fixtures read off the plan (fridge, tub, ...) go in as placeholder boxes; furniture is Task 5.
// The executive's unit (saved_listing_units) is linked through house_id + inputs_hash, so a
// rerun updates the same house: same inputs -> left alone; new inputs -> rebuilt in place.
// --user builds a copy into another account (no unit link; found again by name).
// --delete removes the houses (and their rooms) this command built for that user.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HouseLayout, PlanIR, RoomShell, SceneObject, SceneSpec } from "@house/contracts";
import { buildHouse, stableUuid, wholeApartmentShell } from "@house/reconstruct";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { CACHE_DIR } from "./chromeRun";
import { COMPARE_DIR, resolveSqft, scorePlan, TruthSchema, type ModelName, type Score, type SqftInfo, type TruthPlan } from "./compare";
import type { ModelRun } from "./models";
import { STRUCTURE_PROMPT_VERSION } from "./structurePrompt";

/** Bump when the rows this writes change shape, so every house rebuilds. */
export const BUILD_VERSION = "b1";
const EXECUTIVE_EMAIL = "jeffrey.guo00703@gmail.com";
const WHOLE = "Whole apartment";

export const houseName = (building: string, unitLabel: string) => `${building} · ${unitLabel} (from floor plan)`;
const roomPrefix = (building: string, unitLabel: string) => `${building} · ${unitLabel}`;

// ---------- choosing a reading ----------

export type Choice =
  | { ok: true; model: ModelName; reading: PlanIR; score: Score; passed: boolean; why: string }
  | { ok: false; reason: string };

/** A passing Claude reading, then a passing Codex one, else the better non-passing reading that builds. */
export function chooseReading(truth: TruthPlan, sqft: number, readings: Partial<Record<ModelName, PlanIR | null>>, force?: ModelName): Choice {
  const order: ModelName[] = force ? [force] : ["claude", "codex"];
  const scored = order.map((model) => {
    const reading = readings[model] ?? null;
    return { model, reading, score: scorePlan(truth, sqft, reading, `${truth.id}:${model}`) };
  });
  const pass = scored.find((s) => s.score.pass && s.reading);
  if (pass) return { ok: true, model: pass.model, reading: pass.reading!, score: pass.score, passed: true, why: `${pass.model} passes` };
  const builds = scored
    .filter((s) => s.score.ok && s.reading)
    .sort((a, b) => Math.abs(a.score.roomDelta) - Math.abs(b.score.roomDelta) || b.score.typeRecall - a.score.typeRecall || b.score.adjacencyFound - a.score.adjacencyFound);
  if (builds[0]) {
    const s = builds[0];
    return { ok: true, model: s.model, reading: s.reading!, score: s.score, passed: false, why: `no reading passes; ${s.model} builds with ${s.score.rooms}/${s.score.truthRooms} rooms` };
  }
  return { ok: false, reason: scored.map((s) => `${s.model}: ${s.score.reason ?? "fails"}`).join("; ") };
}

// ---------- rows ----------

export type HouseRow = { id: string; user_id: string; name: string; status: "ready"; layout: HouseLayout };
export type RoomRow = {
  id: string;
  user_id: string;
  house_id: string;
  name: string;
  placement: HouseLayout["rooms"][number]["placement"];
  shell: RoomShell;
  original_scene: SceneSpec;
  scene: SceneSpec;
  revision: number;
  status: "ready";
  render_report: { source: "floor_plan"; planId: string; model: ModelName; warnings: string[] };
  /** Orders the room list (newest first): the whole-apartment view, then the rooms in plan order. */
  created_at?: string;
};

type Fixture = HouseLayout["fixtures"][number];
/** Placeholder footprint (x, z) and height per fixture kind, metres. */
const FIXTURES: Record<string, { category: string; name: string; size: [number, number]; h: number }> = {
  fridge: { category: "refrigerator", name: "Fridge", size: [0.76, 0.76], h: 1.78 },
  refrigerator: { category: "refrigerator", name: "Fridge", size: [0.76, 0.76], h: 1.78 },
  stove: { category: "stove", name: "Stove", size: [0.76, 0.66], h: 0.92 },
  range: { category: "stove", name: "Stove", size: [0.76, 0.66], h: 0.92 },
  oven: { category: "oven", name: "Oven", size: [0.76, 0.66], h: 0.92 },
  dishwasher: { category: "dishwasher", name: "Dishwasher", size: [0.6, 0.6], h: 0.86 },
  sink: { category: "sink", name: "Sink", size: [0.6, 0.55], h: 0.9 },
  counter: { category: "storage", name: "Counter", size: [1.2, 0.6], h: 0.9 },
  island: { category: "storage", name: "Island", size: [1.2, 0.9], h: 0.9 },
  vanity: { category: "sink", name: "Vanity", size: [0.75, 0.5], h: 0.85 },
  toilet: { category: "toilet", name: "Toilet", size: [0.4, 0.7], h: 0.76 },
  tub: { category: "bathtub", name: "Tub", size: [1.5, 0.76], h: 0.55 },
  bathtub: { category: "bathtub", name: "Tub", size: [1.5, 0.76], h: 0.55 },
  shower: { category: "shower", name: "Shower", size: [0.9, 0.9], h: 2.0 },
  washer_dryer: { category: "washerDryer", name: "Washer/dryer", size: [0.69, 0.7], h: 0.9 },
  washer: { category: "washerDryer", name: "Washer", size: [0.69, 0.7], h: 0.9 },
  dryer: { category: "washerDryer", name: "Dryer", size: [0.69, 0.7], h: 0.9 },
  fireplace: { category: "fireplace", name: "Fireplace", size: [1.2, 0.4], h: 1.0 },
};

/** Plan fixtures as placeholder objects (no model; the editor draws a box), standing on the floor. */
export function fixtureObjects(fixtures: Fixture[], seed: string, roomId: string, offset: [number, number] = [0, 0]): SceneObject[] {
  return fixtures
    .filter((f) => f.roomId === roomId)
    .map((f, k) => {
      const spec = FIXTURES[f.kind.toLowerCase()] ?? { category: f.kind.toLowerCase(), name: f.kind.replace(/_/g, " "), size: [0.6, 0.6] as [number, number], h: 0.9 };
      const [w, d] = f.sizeM ?? spec.size;
      const name = spec.name.charAt(0).toUpperCase() + spec.name.slice(1);
      return {
        id: stableUuid(seed, "fixture", roomId, offset.join(), k),
        assetId: null,
        category: spec.category,
        transform: { position: [f.positionXZ[0] + offset[0], 0, f.positionXZ[1] + offset[1]], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        dimensionsM: [w, spec.h, d],
        locked: false,
        source: "roomplan_approximation",
        displayName: `${name} (from plan)`,
      } satisfies SceneObject;
    });
}

export type BuildInput = {
  planId: string;
  unit: { id: string; label: string };
  building: string;
  reading: PlanIR;
  model: ModelName;
  promptVersion: string;
  sqft: number;
};

const sceneFor = (seed: string, roomId: string, shellId: string, objects: SceneObject[], revision: number, at: string): SceneSpec => ({
  schemaVersion: 1,
  id: stableUuid(seed, "scene", roomId),
  roomId,
  shellId,
  revision,
  objects,
  lightingPreset: "daylight",
  updatedAt: at,
});

export function inputsHash(input: BuildInput, seed: string): string {
  const { planId, unit, building, reading, model, promptVersion, sqft } = input;
  return createHash("sha256").update(JSON.stringify({ v: BUILD_VERSION, seed, planId, unit, building, reading, model, promptVersion, sqft })).digest("hex");
}

// ---------- storage ----------

export interface BuildStore {
  unitLink(unitId: string): Promise<{ houseId: string | null; inputsHash: string | null } | null>;
  houseOwned(userId: string, houseId: string): Promise<boolean>;
  houseByName(userId: string, name: string): Promise<string | null>;
  roomRevisions(houseId: string): Promise<Map<string, number>>;
  upsertHouse(row: HouseRow): Promise<void>;
  upsertRooms(rows: RoomRow[]): Promise<void>;
  deleteRoomsExcept(houseId: string, keep: string[]): Promise<void>;
  linkUnit(unitId: string, houseId: string, inputsHash: string): Promise<void>;
  deleteHouse(houseId: string): Promise<void>;
  setRoomCreatedAt(roomId: string, at: string): Promise<void>;
}

export class MemoryBuildStore implements BuildStore {
  houses: HouseRow[] = [];
  rooms: RoomRow[] = [];
  units = new Map<string, { houseId: string | null; inputsHash: string | null }>();
  async unitLink(id: string) {
    return this.units.get(id) ?? null;
  }
  async houseOwned(userId: string, id: string) {
    return this.houses.some((h) => h.id === id && h.user_id === userId);
  }
  async houseByName(userId: string, name: string) {
    return this.houses.find((h) => h.user_id === userId && h.name === name)?.id ?? null;
  }
  async roomRevisions(houseId: string) {
    return new Map(this.rooms.filter((r) => r.house_id === houseId).map((r) => [r.id, r.revision]));
  }
  async upsertHouse(row: HouseRow) {
    this.houses = [...this.houses.filter((h) => h.id !== row.id), row];
  }
  async upsertRooms(rows: RoomRow[]) {
    const ids = new Set(rows.map((r) => r.id));
    this.rooms = [...this.rooms.filter((r) => !ids.has(r.id)), ...rows];
  }
  async deleteRoomsExcept(houseId: string, keep: string[]) {
    this.rooms = this.rooms.filter((r) => r.house_id !== houseId || keep.includes(r.id));
  }
  async linkUnit(unitId: string, houseId: string, hash: string) {
    this.units.set(unitId, { houseId, inputsHash: hash });
  }
  async setRoomCreatedAt(id: string, at: string) {
    this.rooms = this.rooms.map((r) => (r.id === id ? { ...r, created_at: at } : r));
  }
  async deleteHouse(id: string) {
    this.houses = this.houses.filter((h) => h.id !== id);
    this.rooms = this.rooms.filter((r) => r.house_id !== id);
    for (const [k, v] of this.units) if (v.houseId === id) this.units.set(k, { houseId: null, inputsHash: null });
  }
}

export class SupabaseBuildStore implements BuildStore {
  constructor(private db: SupabaseClient) {}
  private must<T>(r: { data: T; error: { message: string } | null }, what: string): T {
    if (r.error) throw new Error(`${what}: ${r.error.message}`);
    return r.data;
  }
  async unitLink(id: string) {
    const row = this.must(await this.db.from("saved_listing_units").select("house_id, inputs_hash").eq("id", id).maybeSingle(), "read unit");
    return row ? { houseId: (row.house_id as string | null) ?? null, inputsHash: (row.inputs_hash as string | null) ?? null } : null;
  }
  async houseOwned(userId: string, id: string) {
    return !!this.must(await this.db.from("houses").select("id").eq("id", id).eq("user_id", userId).maybeSingle(), "read house");
  }
  async houseByName(userId: string, name: string) {
    const rows = this.must(await this.db.from("houses").select("id").eq("user_id", userId).eq("name", name).order("created_at").limit(1), "find house");
    return (rows?.[0]?.id as string | undefined) ?? null;
  }
  async roomRevisions(houseId: string) {
    const rows = this.must(await this.db.from("rooms").select("id, revision").eq("house_id", houseId), "read rooms") ?? [];
    return new Map(rows.map((r) => [r.id as string, r.revision as number]));
  }
  async upsertHouse(row: HouseRow) {
    this.must(await this.db.from("houses").upsert(row, { onConflict: "id" }), "write house");
  }
  async upsertRooms(rows: RoomRow[]) {
    this.must(await this.db.from("rooms").upsert(rows, { onConflict: "id" }), "write rooms");
  }
  async deleteRoomsExcept(houseId: string, keep: string[]) {
    this.must(await this.db.from("rooms").delete().eq("house_id", houseId).not("id", "in", `(${keep.join(",")})`), "delete old rooms");
  }
  async linkUnit(unitId: string, houseId: string, hash: string) {
    this.must(await this.db.from("saved_listing_units").update({ house_id: houseId, inputs_hash: hash }).eq("id", unitId), "link unit");
  }
  async deleteHouse(id: string) {
    this.must(await this.db.from("houses").delete().eq("id", id), "delete house");
  }
  async setRoomCreatedAt(id: string, at: string) {
    this.must(await this.db.from("rooms").update({ created_at: at }).eq("id", id), "order room");
  }
}

// ---------- building one unit ----------

export type BuildOutcome =
  | { status: "created" | "updated" | "unchanged"; houseId: string; inputsHash: string; rooms: number; warnings: string[]; wholeRoomId?: string }
  | { status: "failed"; reason: string };

/**
 * Builds (or rebuilds in place) one unit's house. `linkUnit` (the executive's own unit)
 * seeds ids with the unit id and links saved_listing_units; a copy for another user seeds
 * with unit id + user id, since room ids are global.
 */
export async function buildUnitHouse(store: BuildStore, input: BuildInput, opts: { userId: string; linkUnit: boolean; now?: Date }): Promise<BuildOutcome> {
  const seed = opts.linkUnit ? input.unit.id : `${input.unit.id}:${opts.userId}`;
  const hash = inputsHash(input, seed);
  const name = houseName(input.building, input.unit.label);
  const link = opts.linkUnit ? await store.unitLink(input.unit.id) : null;
  if (opts.linkUnit && !link) return { status: "failed", reason: `unit ${input.unit.id} not found` };
  let houseId = link?.houseId && (await store.houseOwned(opts.userId, link.houseId)) ? link.houseId : null;
  houseId ??= await store.houseByName(opts.userId, name);
  if (houseId && link?.houseId === houseId && link.inputsHash === hash) {
    const rooms = (await store.roomRevisions(houseId)).size;
    return { status: "unchanged", houseId, inputsHash: hash, rooms, warnings: [] };
  }

  const built = buildHouse(input.reading, { sqft: input.sqft, idSeed: seed });
  if (!built.ok) return { status: "failed", reason: built.reason };
  const existed = !!houseId;
  houseId ??= stableUuid(seed, "house");
  const revisions = existed ? await store.roomRevisions(houseId) : new Map<string, number>();
  const now = opts.now ?? new Date();
  const at = now.toISOString();
  const prefix = roomPrefix(input.building, input.unit.label);
  const report = { source: "floor_plan" as const, planId: input.planId, model: input.model, warnings: built.warnings };
  const { layout } = built;

  const wholeId = stableUuid(seed, "whole");
  let whole: ReturnType<typeof wholeApartmentShell> | null = null;
  try {
    whole = wholeApartmentShell(built, { id: wholeId });
  } catch (e) {
    built.warnings.push(`No whole-apartment view: ${e instanceof Error ? e.message : String(e)}`);
  }
  const wholeObjects = layout.rooms.flatMap((r) => fixtureObjects(layout.fixtures, seed, r.roomId, [r.placement.position[0], r.placement.position[2]]));
  const origin = { position: [0, 0, 0] as [number, number, number], rotation: [0, 0, 0, 1] as [number, number, number, number] };
  const specs = [
    ...(whole ? [{ id: wholeId, name: `${prefix} · ${WHOLE}`, placement: origin, shell: whole.shell, objects: wholeObjects, notes: whole.notes }] : []),
    ...layout.rooms.map((r) => ({
      id: r.roomId,
      name: `${prefix} · ${r.name}`,
      placement: r.placement,
      shell: built.shells.find((s) => s.id === r.roomId)!,
      objects: fixtureObjects(layout.fixtures, seed, r.roomId),
      notes: [] as string[],
    })),
  ];
  const rows: RoomRow[] = specs.map((s, i) => {
    const revision = revisions.has(s.id) ? revisions.get(s.id)! + 1 : 0;
    const scene = sceneFor(seed, s.id, s.shell.id, s.objects, revision, at);
    return {
      id: s.id,
      user_id: opts.userId,
      house_id: houseId!,
      name: s.name,
      placement: s.placement,
      shell: s.shell,
      original_scene: scene,
      scene,
      revision,
      status: "ready",
      render_report: { ...report, warnings: [...s.notes, ...report.warnings] },
      created_at: new Date(now.getTime() + (specs.length - i)).toISOString(),
    };
  });

  await store.upsertHouse({ id: houseId, user_id: opts.userId, name, status: "ready", layout });
  await store.upsertRooms(rows);
  await store.deleteRoomsExcept(houseId, rows.map((r) => r.id));
  if (opts.linkUnit) await store.linkUnit(input.unit.id, houseId, hash);
  return { status: existed ? "updated" : "created", houseId, inputsHash: hash, rooms: rows.length, warnings: built.warnings, ...(whole ? { wholeRoomId: wholeId } : {}) };
}

/**
 * The editor's room list is newest first and doesn't scroll on older builds, so after a
 * run the whole-apartment rooms are stamped last: the apartments head the list, in plan order.
 */
export async function listWholeViewsFirst(store: BuildStore, outcomes: BuildOutcome[], now = new Date()) {
  const ids = outcomes.flatMap((o) => ("wholeRoomId" in o && o.wholeRoomId ? [o.wholeRoomId] : []));
  for (const [i, id] of ids.entries()) await store.setRoomCreatedAt(id, new Date(now.getTime() + (ids.length - i)).toISOString());
}

// ---------- CLI ----------

type UnitRow = { id: string; label: string; beds: number | null; sqft_min: number | null; sqft_max: number | null; plan_images: string[]; saved_listings: { name: string } };

/** Of the units sharing a drawing: the one the sqft came from (label and sqft), else any listed one. */
export function pickUnit(units: UnitRow[], sqft: SqftInfo): UnitRow | null {
  const small = units.filter((u) => u.beds === null || u.beds <= 1);
  const rank = (u: UnitRow) =>
    (u.sqft_min !== null && u.sqft_min <= sqft.sqft && sqft.sqft <= (u.sqft_max ?? u.sqft_min) ? 4 : 0) +
    (u.label === sqft.units[0] ? 2 : 0) +
    (sqft.units.includes(u.label) ? 1 : 0);
  return [...small].sort((a, b) => rank(b) - rank(a) || a.label.localeCompare(b.label))[0] ?? null;
}

async function userIdFor(db: SupabaseClient, email: string): Promise<string> {
  const { data, error } = await db.auth.admin.listUsers({ perPage: 1000 });
  if (error) throw error;
  const user = data.users.find((u) => u.email?.toLowerCase() === email.toLowerCase());
  if (!user) throw new Error(`no auth user with email ${email}`);
  return user.id;
}

const readingOf = (planId: string, model: ModelName): PlanIR | null => {
  const path = join(COMPARE_DIR, "results", `${planId}.${model}.${STRUCTURE_PROMPT_VERSION}.json`);
  if (!existsSync(path)) return null;
  const run = JSON.parse(readFileSync(path, "utf8")) as ModelRun;
  return run.ok ? run.plan : null;
};

export async function runBuildCli(argv: string[]): Promise<number> {
  const flag = (n: string) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const force = flag("--model") as ModelName | undefined;
  if (force && force !== "claude" && force !== "codex") throw new Error("--model is claude or codex");
  const email = flag("--user") ?? EXECUTIVE_EMAIL;
  const dryRun = argv.includes("--dry-run");
  const del = argv.includes("--delete");
  const valued = new Set([flag("--model"), flag("--user")]);
  const names = argv.filter((a) => !a.startsWith("--") && !valued.has(a));
  const truth = TruthSchema.parse(JSON.parse(readFileSync(join(CACHE_DIR, "truth.json"), "utf8"))).plans;
  const coverage = JSON.parse(readFileSync(join(CACHE_DIR, "coverage.json"), "utf8")) as unknown;

  const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const execId = await userIdFor(db, EXECUTIVE_EMAIL);
  const userId = email === EXECUTIVE_EMAIL ? execId : await userIdFor(db, email);
  const isExec = userId === execId;
  const { data, error } = await db
    .from("saved_listing_units")
    .select("id, label, beds, sqft_min, sqft_max, plan_images, saved_listings!inner(name)")
    .eq("user_id", execId)
    .is("removed_at", null)
    .neq("plan_images", "{}");
  if (error) throw error;
  const units = data as unknown as UnitRow[];
  const unitsFor = (t: TruthPlan) => {
    const hash = t.file.split("/").pop()!.split(".")[0].slice(0, 16);
    return units.filter((u) => u.plan_images.some((p) => p.includes(hash)));
  };

  // Targets: every truth plan (--all or nothing named), or the named plan ids / unit ids.
  const targets: { truth: TruthPlan; unit?: UnitRow }[] = [];
  if (argv.includes("--all") || !names.length) targets.push(...truth.map((t) => ({ truth: t })));
  for (const n of names) {
    const t = truth.find((p) => p.id === n);
    if (t) targets.push({ truth: t });
    else {
      const unit = units.find((u) => u.id === n);
      const owner = unit && truth.find((p) => unitsFor(p).includes(unit));
      if (!owner) throw new Error(`${n} is neither a plan in truth.json nor a unit with one of its drawings`);
      targets.push({ truth: owner, unit });
    }
  }

  const store = new SupabaseBuildStore(db);
  const lines: string[] = [];
  const results: unknown[] = [];
  const built: BuildOutcome[] = [];
  for (const { truth: t, unit: named } of targets) {
    const sqft = resolveSqft(coverage, t.file);
    const unit = named ?? pickUnit(unitsFor(t), sqft);
    if (!unit) {
      lines.push(`| ${t.id} | – | skipped: no saved studio/1-bed unit uses this drawing | | |`);
      continue;
    }
    const building = unit.saved_listings.name;
    if (del) {
      const id = isExec ? (await store.unitLink(unit.id))?.houseId : await store.houseByName(userId, houseName(building, unit.label));
      if (id && !dryRun) await store.deleteHouse(id);
      lines.push(`| ${t.id} | ${building} · ${unit.label} | ${id ? (dryRun ? "would delete" : "deleted") : "nothing to delete"} | ${id ?? ""} | |`);
      continue;
    }
    const choice = chooseReading(t, sqft.sqft, { claude: readingOf(t.id, "claude"), codex: readingOf(t.id, "codex") }, force);
    if (!choice.ok) {
      lines.push(`| ${t.id} | ${building} · ${unit.label} | skipped: ${choice.reason.replace(/\|/g, "/")} | | |`);
      results.push({ plan: t.id, unit: unit.id, skipped: choice.reason });
      continue;
    }
    const input: BuildInput = { planId: t.id, unit: { id: unit.id, label: unit.label }, building, reading: choice.reading, model: choice.model, promptVersion: STRUCTURE_PROMPT_VERSION, sqft: sqft.sqft };
    if (dryRun) {
      lines.push(`| ${t.id} | ${building} · ${unit.label} | would build (${choice.why}) | | ${choice.model} |`);
      continue;
    }
    const out = await buildUnitHouse(store, input, { userId, linkUnit: isExec });
    if (out.status === "created" || out.status === "updated") built.push(out);
    if (out.status === "failed") lines.push(`| ${t.id} | ${building} · ${unit.label} | failed: ${out.reason} | | ${choice.model} |`);
    else lines.push(`| ${t.id} | ${building} · ${unit.label} | ${out.status}, ${out.rooms} rooms (${choice.why}) | ${out.houseId} | ${choice.model} |`);
    results.push({ plan: t.id, unit: unit.id, unitLabel: unit.label, building, model: choice.model, passed: choice.passed, ...out });
  }
  await listWholeViewsFirst(store, built);
  const md = [`Built for ${email}${dryRun ? " (dry run)" : ""}:`, ``, `| plan | unit | result | house | model |`, `|---|---|---|---|---|`, ...lines].join("\n");
  console.log(md);
  if (!dryRun && !del) writeFileSync(join(CACHE_DIR, `build.${isExec ? "executive" : "copy"}.json`), JSON.stringify({ at: new Date().toISOString(), email, results }, null, 2));
  return lines.some((l) => /\| failed:/.test(l)) ? 1 : 0;
}
