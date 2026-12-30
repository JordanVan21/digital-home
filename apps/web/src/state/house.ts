import {
  HouseLayoutSchema,
  RoomShellSchema,
  SceneSpecSchema,
  type HouseLayout,
  type RoomDefinition,
  type RoomShell,
  type SceneObject,
  type SceneSpec,
} from "@house/contracts";
import {
  HOUSE_CEILING_M,
  composeHouseScene,
  composeHouseShell,
  nearestRoom,
  splitHouseScene,
  stableUuid,
  type HouseShell,
} from "@house/reconstruct";
import { stableStringify, type SceneContext } from "@house/scene-engine";
import { rooms } from "./rooms";

/**
 * House view (AGE-63): a reconstructed apartment opened whole. Composed in the
 * browser from the house's rooms (their own shells, scenes and finishes) and
 * houses.layout; edits are split back and saved to each room's own scene.
 *
 * Variants pick which per-room scenes are shown: "empty" is each room's own
 * scene (rooms.scene: the plan's fixtures), "claude" / "codex" are the per-room
 * design rows `pnpm recon house-designs` writes (designs, status "proposed").
 */
export type HouseVariant = "claude" | "codex" | "empty";
export const HOUSE_VARIANTS: readonly HouseVariant[] = ["claude", "codex", "empty"];
export const VARIANT_LABEL: Record<HouseVariant, string> = {
  claude: "Claude",
  codex: "Codex",
  empty: "Empty",
};
export const HOUSE_DESIGN_KIND = "house-room-design";

/** Where a room's scene is saved: the room itself, or its design row. */
type Target = {
  roomId: string;
  table: "rooms" | "designs";
  rowId: string;
  /** The room's scene (room coordinates) as last loaded or saved. */
  scene: SceneSpec;
};
export type HouseView = {
  viewId: string;
  houseId: string;
  variant: HouseVariant;
  /** Display name of the apartment, e.g. "Mill Creek · Kipling". */
  name: string;
  layout: HouseLayout;
  house: HouseShell;
  definition: RoomDefinition;
  targets: Map<string, Target>;
  /** Object id -> room id: every piece stays in (and saves to) its own room. */
  objectRoom: Record<string, string>;
  scene: SceneSpec;
  notes: string[];
};
type HouseEntry = {
  houseId: string;
  name: string;
  layout: HouseLayout;
  shells: Map<string, RoomShell>;
  variants: HouseVariant[];
};

export const houseViews = new Map<string, HouseView>();
const houses = new Map<string, HouseEntry>();
/** Any room row of a reconstructed house (rooms, whole view, design rooms) -> house id. */
export const houseOfRoom = new Map<string, string>();

export const viewIdFor = (houseId: string, variant: HouseVariant) =>
  stableUuid(houseId, "house-view", variant);
export const houseShellId = (houseId: string) =>
  stableUuid(houseId, "house-shell");
export const houseName = (name: string) =>
  name.replace(/\s*\(from floor plan\)\s*$/, "");
export const isHouseView = (roomId: string) => houseViews.has(roomId);
export const houseViewOf = (roomId: string) => houseViews.get(roomId);
export function variantsOf(houseId: string): HouseVariant[] {
  return houses.get(houseId)?.variants ?? [];
}
/** The view to open for a house: the Claude design, else Codex, else the empty rooms. */
export function defaultViewFor(houseId: string): string | undefined {
  const v = houses.get(houseId)?.variants[0];
  return v ? viewIdFor(houseId, v) : undefined;
}
/** All house views' default entries, in load order (the room switcher lists these first). */
export function houseEntries(): { houseId: string; name: string; viewId: string }[] {
  return [...houses.values()].map((h) => ({
    houseId: h.houseId,
    name: h.name,
    viewId: defaultViewFor(h.houseId)!,
  }));
}
/** Opening any room of a reconstructed apartment opens its house view instead. */
export function houseViewForRoom(roomId: string): string | undefined {
  const houseId = houseOfRoom.get(roomId);
  return houseId ? defaultViewFor(houseId) : undefined;
}

/**
 * The old stand-ins for a whole apartment (the "Whole apartment" room and its
 * design copies) open the house view instead; the apartment's own rooms still
 * open on their own.
 */
export function houseViewInsteadOf(roomId: string): string | undefined {
  const houseId = houseOfRoom.get(roomId);
  const entry = houseId ? houses.get(houseId) : undefined;
  if (!entry || entry.layout.rooms.some((r) => r.roomId === roomId)) return undefined;
  return defaultViewFor(entry.houseId);
}
/** `?house=<houseId>` opens that apartment's house view. */
export function viewFromSearch(search: string): string | undefined {
  const id = new URLSearchParams(search).get("house");
  return id ? defaultViewFor(id) : undefined;
}

/** A room's shell at the house view's ceiling height (validation and settling). */
const atCeiling = (shell: RoomShell, ceiling: number): RoomShell => ({
  ...shell,
  ceilingHeightM: ceiling,
  walls: shell.walls.map((w) => ({ ...w, heightM: ceiling })),
});

/** Validation for a house view: each piece against its own room. */
export function houseContext(
  viewId: string,
): Pick<SceneContext, "roomOf"> | Record<string, never> {
  const view = houseViews.get(viewId);
  if (!view) return {};
  const byId = new Map(view.house.rooms.map((r) => [r.roomId, r]));
  return {
    roomOf: (o: SceneObject) => {
      const known = byId.get(view.objectRoom[o.id]);
      return (
        known ??
        nearestRoom(view.house.rooms, [
          o.transform.position[0],
          o.transform.position[2],
        ])
      )?.shell;
    },
  };
}

type Settle = (scene: SceneSpec, shell: RoomShell) => SceneSpec;
type RoomScenes = Map<string, { table: Target["table"]; rowId: string; scene: SceneSpec }>;

function compose(view: HouseView, scenes: RoomScenes, settle: Settle) {
  const ceiling = view.house.shell.ceilingHeightM ?? HOUSE_CEILING_M;
  const targets = new Map<string, Target>();
  const entry = houses.get(view.houseId)!;
  for (const r of view.house.rooms) {
    const found = scenes.get(r.roomId);
    const shell = entry.shells.get(r.roomId)!;
    const scene: SceneSpec = found
      ? settle(structuredClone(found.scene), atCeiling(shell, ceiling))
      : emptyScene(r.roomId, shell.id);
    targets.set(r.roomId, {
      roomId: r.roomId,
      table: found?.table ?? "rooms",
      rowId: found?.rowId ?? r.roomId,
      scene,
    });
  }
  const composed = composeHouseScene({
    id: view.viewId,
    house: view.house,
    scenes: [...targets.values()].map((t) => t.scene),
  });
  view.targets = targets;
  view.objectRoom = composed.objectRoom;
  view.scene = composed.scene;
  view.notes = [...view.house.notes, ...composed.notes];
  return composed.scene;
}
const emptyScene = (roomId: string, shellId: string): SceneSpec => ({
  schemaVersion: 1,
  id: stableUuid(roomId, "house-empty-scene"),
  roomId,
  shellId,
  revision: 0,
  objects: [],
  lightingPreset: "daylight",
  updatedAt: new Date(0).toISOString(),
});

/**
 * Registers one apartment's house views (one per available variant) and adds
 * them to the room list. `scenes` holds each variant's per-room scenes.
 */
export function registerHouse(input: {
  houseId: string;
  name: string;
  layout: HouseLayout;
  shells: Map<string, RoomShell>;
  scenes: Partial<Record<HouseVariant, RoomScenes>>;
  settle?: Settle;
}): string[] {
  const settle = input.settle ?? ((s) => s);
  const variants = HOUSE_VARIANTS.filter(
    (v) => v === "empty" || (input.scenes[v]?.size ?? 0) > 0,
  );
  const shells = [...input.shells.values()];
  const house = composeHouseShell(input.layout, shells, {
    id: houseShellId(input.houseId),
  });
  houses.set(input.houseId, {
    houseId: input.houseId,
    name: houseName(input.name),
    layout: input.layout,
    shells: input.shells,
    variants,
  });
  const ids: string[] = [];
  for (const variant of variants) {
    const viewId = viewIdFor(input.houseId, variant);
    const previous = houseViews.get(viewId);
    const view: HouseView = previous ?? {
      viewId,
      houseId: input.houseId,
      variant,
      name: houseName(input.name),
      layout: input.layout,
      house,
      definition: undefined as unknown as RoomDefinition,
      targets: new Map(),
      objectRoom: {},
      scene: undefined as unknown as SceneSpec,
      notes: [],
    };
    Object.assign(view, { house, layout: input.layout, name: houseName(input.name) });
    compose(view, input.scenes[variant] ?? new Map(), settle);
    const definition: RoomDefinition = {
      roomId: viewId,
      name: `${view.name} · Whole home`,
      shell: house.shell,
      createScene: () => structuredClone(view.scene),
    };
    const index = rooms.findIndex((r) => r.roomId === viewId);
    // Update in place: the editor compares room definitions by identity.
    if (index >= 0) Object.assign(rooms[index], definition);
    else rooms.push(definition);
    view.definition = index >= 0 ? rooms[index] : definition;
    houseViews.set(viewId, view);
    ids.push(viewId);
  }
  return ids;
}

/** Forgets every house view (signing out). */
export function clearHouses() {
  for (const id of houseViews.keys()) {
    const index = rooms.findIndex((r) => r.roomId === id);
    if (index >= 0) rooms.splice(index, 1);
  }
  houseViews.clear();
  houses.clear();
  houseOfRoom.clear();
}

// ---------- Supabase ----------

type Db = {
  from: (table: string) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
};
type DbResult<T> = { data: T | null; error: { message: string } | null };
const parseScene = (v: unknown) => {
  const r = SceneSpecSchema.safeParse(v);
  return r.success ? r.data : null;
};

/** Per-room scenes of one variant, fresh from the database. */
async function fetchVariant(
  db: Db,
  houseId: string,
  variant: HouseVariant,
  roomIds: string[],
): Promise<RoomScenes> {
  const out: RoomScenes = new Map();
  if (variant === "empty") {
    const r: DbResult<{ id: string; scene: unknown }[]> = await db
      .from("rooms")
      .select("id,scene")
      .in("id", roomIds);
    if (r.error) throw new Error(r.error.message);
    for (const row of r.data ?? []) {
      const scene = parseScene(row.scene);
      if (scene) out.set(row.id, { table: "rooms", rowId: row.id, scene });
    }
    return out;
  }
  const r: DbResult<{ id: string; room_id: string; scene: unknown; brief: { model?: string } | null }[]> =
    await db
      .from("designs")
      .select("id,room_id,scene,brief")
      .eq("house_id", houseId)
      .eq("status", "proposed")
      .eq("brief->>kind", HOUSE_DESIGN_KIND);
  if (r.error) throw new Error(r.error.message);
  for (const row of r.data ?? []) {
    const scene = parseScene(row.scene);
    if (scene && row.brief?.model === variant && roomIds.includes(row.room_id))
      out.set(row.room_id, { table: "designs", rowId: row.id, scene });
  }
  return out;
}

/**
 * Finds the signed-in user's reconstructed apartments (houses with a layout of
 * two or more rooms, all rebuilt from a floor plan) and registers their views.
 * Three queries in all; `shellOf` and `sceneOf` read the rooms loadCloudRooms
 * already parsed.
 */
export async function loadCloudHouses(
  db: Db,
  rooms_: {
    shellOf: (roomId: string) => RoomShell | undefined;
    sceneOf?: (roomId: string) => SceneSpec | undefined;
    settle: Settle;
  },
): Promise<string[]> {
  const h: DbResult<{ id: string; name: string; layout: unknown }[]> = await db
    .from("houses")
    .select("id,name,layout")
    .not("layout", "is", null)
    .order("created_at", { ascending: true });
  if (h.error || !h.data?.length) return [];
  const parsed = h.data.flatMap((row) => {
    const layout = HouseLayoutSchema.safeParse(row.layout);
    return layout.success && layout.data.rooms.length >= 2
      ? [{ ...row, layout: layout.data }]
      : [];
  });
  if (!parsed.length) return [];
  const houseIds = parsed.map((p) => p.id);
  const [r, d] = await Promise.all([
    db
      .from("rooms")
      .select("id,house_id,source:render_report->>source")
      .in("house_id", houseIds) as Promise<
      DbResult<{ id: string; house_id: string; source: string | null }[]>
    >,
    db
      .from("designs")
      .select("id,house_id,room_id,scene,brief")
      .in("house_id", houseIds)
      .eq("status", "proposed")
      .eq("brief->>kind", HOUSE_DESIGN_KIND) as Promise<
      DbResult<
        {
          id: string;
          house_id: string;
          room_id: string;
          scene: unknown;
          brief: { model?: string } | null;
        }[]
      >
    >,
  ]);
  if (r.error) return [];
  const ids: string[] = [];
  for (const house of parsed) {
    const members = (r.data ?? []).filter((x) => x.house_id === house.id);
    // Scanned houses keep opening room by room; only rebuilt apartments get a house view.
    if (!members.length || members.some((m) => m.source !== "floor_plan"))
      continue;
    const roomIds = house.layout.rooms.map((x) => x.roomId);
    const shells = new Map<string, RoomShell>();
    for (const id of roomIds) {
      const s = rooms_.shellOf(id);
      if (s && RoomShellSchema.safeParse(s).success) shells.set(id, s);
    }
    if (shells.size !== roomIds.length) continue;
    const scenes: Partial<Record<HouseVariant, RoomScenes>> = { empty: new Map() };
    for (const id of roomIds) {
      const scene = rooms_.sceneOf?.(id);
      if (scene) scenes.empty!.set(id, { table: "rooms", rowId: id, scene });
    }
    for (const row of d.data ?? []) {
      const model = row.brief?.model;
      const scene = parseScene(row.scene);
      if (row.house_id !== house.id || !scene || !roomIds.includes(row.room_id)) continue;
      if (model !== "claude" && model !== "codex") continue;
      (scenes[model] ??= new Map()).set(row.room_id, { table: "designs", rowId: row.id, scene });
    }
    for (const m of members) houseOfRoom.set(m.id, house.id);
    ids.push(
      ...registerHouse({
        houseId: house.id,
        name: house.name,
        layout: house.layout,
        shells,
        scenes,
        settle: rooms_.settle,
      }),
    );
  }
  return ids;
}

/** Re-reads every room's scene of a view and composes it again (opening a house view). */
export async function fetchHouseScene(
  db: Db,
  viewId: string,
  settle: Settle,
): Promise<SceneSpec> {
  const view = houseViews.get(viewId);
  if (!view) throw new Error("This house is unavailable.");
  const scenes = await fetchVariant(
    db,
    view.houseId,
    view.variant,
    view.house.rooms.map((r) => r.roomId),
  );
  return structuredClone(compose(view, scenes, settle));
}

/**
 * Saves a house view's scene back to its rooms: splits it per room and writes
 * only the rooms whose pieces or finishes changed, each at its revision + 1.
 */
export async function pushHouseScene(
  db: Db,
  scene: SceneSpec,
): Promise<{ written: string[] }> {
  const view = houseViews.get(scene.roomId);
  if (!view) throw new Error("This house is unavailable.");
  const previous = new Map(
    [...view.targets].map(([id, t]) => [id, t.scene.objects]),
  );
  const split = splitHouseScene({
    scene,
    house: view.house,
    objectRoom: view.objectRoom,
    previous,
  });
  const now = new Date().toISOString();
  const writes: Promise<void>[] = [];
  const written: string[] = [];
  for (const [roomId, part] of split) {
    const t = view.targets.get(roomId);
    if (!t) continue;
    const appearance =
      part.appearance && Object.keys(part.appearance).length
        ? part.appearance
        : t.scene.appearance;
    if (
      stableStringify(part.objects) === stableStringify(t.scene.objects) &&
      stableStringify(appearance ?? null) ===
        stableStringify(t.scene.appearance ?? null)
    )
      continue;
    const next: SceneSpec = {
      ...t.scene,
      objects: part.objects,
      revision: t.scene.revision + 1,
      updatedAt: now,
    };
    if (appearance) next.appearance = appearance;
    else delete next.appearance;
    written.push(roomId);
    writes.push(
      (async () => {
        const r: DbResult<unknown> =
          t.table === "rooms"
            ? await db
                .from("rooms")
                .update({ scene: next, revision: next.revision })
                .eq("id", t.rowId)
                .lt("revision", next.revision)
            : await db
                .from("designs")
                .update({ scene: next })
                .eq("id", t.rowId);
        if (r.error) throw new Error(r.error.message);
        t.scene = next;
        for (const o of next.objects) view.objectRoom[o.id] = roomId;
      })(),
    );
  }
  const results = await Promise.allSettled(writes);
  const failed = results.find((x) => x.status === "rejected");
  if (failed)
    throw new Error(
      `Some rooms could not be saved (${(failed as PromiseRejectedResult).reason instanceof Error ? (failed as PromiseRejectedResult).reason.message : "unknown error"}). Retry to save them.`,
    );
  view.scene = structuredClone(scene);
  return { written };
}
