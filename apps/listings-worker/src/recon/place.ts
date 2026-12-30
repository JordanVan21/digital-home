// Realism-pass placement (Apartment List -> 3D POC, Task 5; spec §4.5). Pure: no I/O.
// Each furniture item from the realism reply is mapped to the catalog by category and
// closest size, put where the reply says (room frame: x from the room's west edge, z from
// its north edge; a `wall` pushes the back flush), and added through scene-engine
// validateOp/applyOp on the whole-apartment shell: in bounds, off the walls, door swings
// clear, no collisions (rugs may lie under furniture), plus inside its own room. If that
// spot fails it is nudged in 10 cm steps up to 0.5 m each way, else dropped with a note.
// Finishes map onto the editor's room settings (SceneSpec.appearance: wall paint, trim and
// one of the @house/contracts floor finishes: wood by tone, carpet, tile, concrete). The
// plan's fixtures become models and generated cabinets in fixtures.ts.
import {
  catalog,
  type AssetSpec,
  type FloorFinishId,
  type HouseLayout,
  type PlanRoomType,
  type RoomShell,
  type SceneAppearance,
  type SceneObject,
  type SceneSpec,
} from "@house/contracts";
import { stableUuid } from "@house/reconstruct";
import { applyOp, footprint, insidePoint, insidePolygon, validateOp } from "@house/scene-engine";
import type { Finishes, FurnitureItem, Realism } from "./realism";

/** Largest nudge each way, and its step. */
export const NUDGE_M = 0.5;
export const NUDGE_STEP_M = 0.1;
/** Gap between a piece's back and the wall it stands against (clears the wall band). */
const WALL_GAP_M = 0.08;

/** Room types that get no furniture: the plan's fixtures are all they hold. */
export const NO_FURNITURE: readonly PlanRoomType[] = ["kitchen", "bathroom", "closet", "laundry", "utility"];

type Point = [number, number];

// ---------- rooms ----------

export type DesignRoom = {
  key: string;
  name: string;
  type: PlanRoomType;
  /** Interior floor, house coordinates (the whole-apartment shell's frame). */
  polygonXZ: Point[];
  /** The room frame's origin: the floor's north-west bounding corner, house coordinates. */
  origin: Point;
  widthM: number;
  depthM: number;
  areaM2: number;
};

const area = (p: Point[]) => Math.abs(p.reduce((s, a, i) => s + a[0] * p[(i + 1) % p.length][1] - p[(i + 1) % p.length][0] * a[1], 0)) / 2;

export function designRooms(layout: HouseLayout, shells: RoomShell[]): DesignRoom[] {
  return layout.rooms.map((r) => {
    const shell = shells.find((s) => s.id === r.roomId)!;
    const [px, , pz] = r.placement.position;
    const poly = shell.floor.polygonXZ.map(([x, z]) => [x + px, z + pz] as Point);
    const xs = poly.map((p) => p[0]),
      zs = poly.map((p) => p[1]);
    const origin: Point = [Math.min(...xs), Math.min(...zs)];
    return { key: r.planRoomId, name: r.name, type: r.type, polygonXZ: poly, origin, widthM: Math.max(...xs) - origin[0], depthM: Math.max(...zs) - origin[1], areaM2: area(poly) };
  });
}

/**
 * Sliding doors (reconstruct marks them `glazing`) as `swing: "none"`, an existing Opening
 * field: scene-engine then keeps a 0.9 m walkway clear in front of them instead of a
 * door-width swing arc (a 3 m patio slider would otherwise clear 3 m of floor).
 */
export function slidingDoors(shell: RoomShell): RoomShell {
  return { ...shell, openings: shell.openings.map((o) => (o.kind === "door" && o.glazing && o.swing === undefined ? { ...o, swing: "none" as const } : o)) };
}

// ---------- catalog ----------

/** Reply category -> catalog category; a note when the catalog has no such piece and another stands in. */
export const CATALOG_MAP: Record<string, { category: string; note?: string }> = {
  bed: { category: "bed" },
  nightstand: { category: "side-table", note: "no nightstand model: a side table stands in" },
  dresser: { category: "dresser" },
  wardrobe: { category: "cabinet", note: "no wardrobe model: a cabinet stands in" },
  sofa: { category: "sofa" },
  loveseat: { category: "sofa" },
  sectional: { category: "sofa" },
  armchair: { category: "armchair" },
  coffee_table: { category: "coffee-table" },
  side_table: { category: "side-table" },
  end_table: { category: "side-table" },
  rug: { category: "rug" },
  tv_stand: { category: "sideboard", note: "no TV stand model: a sideboard stands in" },
  media_console: { category: "sideboard", note: "no media console model: a sideboard stands in" },
  dining_table: { category: "table" },
  table: { category: "table" },
  dining_chair: { category: "chair" },
  chair: { category: "chair" },
  bar_stool: { category: "stool" },
  stool: { category: "stool" },
  desk: { category: "desk" },
  desk_chair: { category: "chair" },
  bookshelf: { category: "bookshelf" },
  floor_lamp: { category: "lamp" },
  lamp: { category: "lamp" },
  plant: { category: "plant" },
  bench: { category: "bench" },
  ottoman: { category: "ottoman" },
  sideboard: { category: "sideboard" },
  console_table: { category: "sideboard" },
  cabinet: { category: "cabinet" },
};

/** Typical [width, depth, height] when the reply gives no size. */
const TYPICAL: Record<string, [number, number, number]> = {
  bed: [1.6, 2.1, 1.0],
  nightstand: [0.5, 0.4, 0.6],
  dresser: [1.2, 0.5, 0.9],
  sofa: [2.1, 0.9, 0.85],
  armchair: [0.85, 0.85, 0.8],
  coffee_table: [1.1, 0.6, 0.4],
  side_table: [0.5, 0.5, 0.55],
  rug: [2.4, 1.7, 0.01],
  tv_stand: [1.6, 0.45, 0.6],
  media_console: [1.8, 0.45, 0.6],
  dining_table: [1.4, 0.9, 0.75],
  dining_chair: [0.45, 0.55, 0.9],
  bar_stool: [0.4, 0.4, 0.75],
  desk: [1.2, 0.6, 0.76],
  desk_chair: [0.55, 0.55, 0.85],
  bookshelf: [0.9, 0.35, 1.8],
  floor_lamp: [0.45, 0.45, 1.6],
  plant: [0.5, 0.5, 1.0],
  wardrobe: [1.2, 0.6, 2.0],
};

/** Distance in size: |log ratio| of width and depth, half weight on height. */
const sizeOff = (a: AssetSpec, [w, d, h]: [number, number, number]) => {
  const [x, y, z] = a.dimensionsM;
  return Math.abs(Math.log(x / w)) + Math.abs(Math.log(z / d)) + 0.5 * Math.abs(Math.log(y / h));
};

export function catalogFor(category: string, size?: [number, number, number]): { asset: AssetSpec; note?: string } | { asset: null; note: string } {
  const map = CATALOG_MAP[category];
  if (!map) return { asset: null, note: `no catalog model for "${category}"` };
  const pool = catalog.filter((a) => a.category === map.category && a.licenseStatus === "verified");
  if (!pool.length) return { asset: null, note: `no catalog model for "${category}"` };
  const want = size ?? TYPICAL[category] ?? [pool[0].dimensionsM[0], pool[0].dimensionsM[2], pool[0].dimensionsM[1]];
  const asset = [...pool].sort((a, b) => sizeOff(a, want) - sizeOff(b, want) || a.id.localeCompare(b.id))[0];
  const notes = [map.note];
  if (pool.length === 1 && size && sizeOff(asset, size) > 0.3)
    notes.push(`the catalog's only ${map.category} is ${asset.dimensionsM[0].toFixed(2)} x ${asset.dimensionsM[2].toFixed(2)} m (wanted ${size[0]} x ${size[1]})`);
  const note = notes.filter(Boolean).join("; ");
  return note ? { asset, note } : { asset };
}

// ---------- placement ----------

export type Placed = {
  objectId: string;
  room: string;
  category: string;
  assetId: string;
  title: string;
  source: FurnitureItem["source"];
  /** How far the placer moved it from where the reply put it (x, z metres). */
  nudgeM: [number, number];
  note?: string;
};
export type Dropped = { room: string; category: string; source: FurnitureItem["source"]; reason: string };

/** The yaw that turns a catalog model's front (+Z) toward `facing` (N = -Z). */
export const yawFor = (facing: FurnitureItem["facing"]) => ({ S: 0, E: Math.PI / 2, N: Math.PI, W: -Math.PI / 2 })[facing];

/** Nudge offsets within NUDGE_M each way, nearest first (deterministic). */
const OFFSETS: Point[] = (() => {
  const n = Math.round(NUDGE_M / NUDGE_STEP_M);
  const out: Point[] = [];
  for (let i = -n; i <= n; i++) for (let j = -n; j <= n; j++) out.push([i * NUDGE_STEP_M, j * NUDGE_STEP_M]);
  return out.sort((a, b) => Math.hypot(...a) - Math.hypot(...b) || a[0] - b[0] || a[1] - b[1]);
})();

const round3 = (n: number) => Math.round(n * 1000) / 1000;

export function furnish(
  scene: SceneSpec,
  shell: RoomShell,
  rooms: DesignRoom[],
  plan: Realism,
  opts: { seed: string },
): { scene: SceneSpec; placed: Placed[]; dropped: Dropped[]; notes: string[] } {
  const ctx = { room: shell, assets: Object.fromEntries(catalog.map((a) => [a.id, a])) };
  const placed: Placed[] = [];
  const dropped: Dropped[] = [];
  const notes = new Set<string>();
  type Want = { room: DesignRoom; item: FurnitureItem; asset: AssetSpec; note?: string; index: number };
  const wants: Want[] = [];
  for (const r of plan.rooms) {
    const room = rooms.find((x) => x.key === r.room);
    if (!room) {
      for (const item of r.furniture) dropped.push({ room: r.room, category: item.category, source: item.source, reason: `unknown room "${r.room}"` });
      continue;
    }
    r.furniture.forEach((item, index) => {
      if (NO_FURNITURE.includes(room.type)) {
        dropped.push({ room: room.key, category: item.category, source: item.source, reason: `no furniture in a ${room.type} (fixtures only)` });
        return;
      }
      const m = catalogFor(item.category, item.size);
      if (!m.asset) {
        dropped.push({ room: room.key, category: item.category, source: item.source, reason: m.note });
        notes.add(m.note);
        return;
      }
      if (m.note) notes.add(m.note);
      wants.push({ room, item, asset: m.asset, note: m.note, index });
    });
  }
  // Big pieces first, rugs last (they never collide, so order only matters for the rest).
  const footArea = (a: AssetSpec) => a.dimensionsM[0] * a.dimensionsM[2];
  wants.sort((a, b) => Number(a.asset.category === "rug") - Number(b.asset.category === "rug") || footArea(b.asset) - footArea(a.asset) || a.room.key.localeCompare(b.room.key) || a.index - b.index);

  let current = scene;
  for (const w of wants) {
    const { room, item, asset } = w;
    const yaw = yawFor(item.facing);
    const [aw, , ad] = asset.dimensionsM;
    const sideways = item.facing === "E" || item.facing === "W";
    const ex = (sideways ? ad : aw) / 2,
      ez = (sideways ? aw : ad) / 2;
    let x = room.origin[0] + item.x,
      z = room.origin[1] + item.z;
    if (item.wall === "N") z = room.origin[1] + ez + WALL_GAP_M;
    if (item.wall === "S") z = room.origin[1] + room.depthM - ez - WALL_GAP_M;
    if (item.wall === "W") x = room.origin[0] + ex + WALL_GAP_M;
    if (item.wall === "E") x = room.origin[0] + room.widthM - ex - WALL_GAP_M;
    const id = stableUuid(opts.seed, "furniture", room.key, w.index);
    const at = (dx: number, dz: number): SceneObject => ({
      id,
      assetId: asset.id,
      category: asset.category,
      transform: { position: [round3(x + dx), 0, round3(z + dz)], rotation: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], scale: [1, 1, 1] },
      dimensionsM: [...asset.dimensionsM],
      locked: false,
      source: "agent",
      displayName: asset.title,
      placement: { support: "floor" },
    });
    let first: string | null = null;
    let done = false;
    for (const [dx, dz] of OFFSETS) {
      const object = at(dx, dz);
      if (!insidePolygon(footprint(object), room.polygonXZ)) {
        first ??= `outside ${room.name}`;
        continue;
      }
      const res = applyOp(current, { type: "add", object }, ctx);
      if (!res.ok) {
        first ??= res.error.message;
        continue;
      }
      current = res.scene;
      placed.push({ objectId: id, room: room.key, category: item.category, assetId: asset.id, title: asset.title, source: item.source, nudgeM: [round3(dx), round3(dz)], ...(w.note ? { note: w.note } : {}) });
      done = true;
      break;
    }
    if (!done) dropped.push({ room: room.key, category: item.category, source: item.source, reason: `no valid spot within ${NUDGE_M} m (${first ?? "?"})` });
  }
  for (const d of dropped) if (d.reason.startsWith("no valid spot")) notes.add(`dropped ${d.category} in ${d.room}: ${d.reason}`);
  return { scene: current, placed, dropped, notes: [...notes] };
}

/** True when `validateOp` would accept the add on its own; exported for checks. */
export const canAdd = (scene: SceneSpec, shell: RoomShell, object: SceneObject) =>
  validateOp(scene, { type: "add", object }, { room: shell, assets: Object.fromEntries(catalog.map((a) => [a.id, a])) }).ok;

// ---------- finishes ----------

const WOOD_BY_TONE: Record<Finishes["floorTone"], FloorFinishId> = { light: "oak", medium: "honey", dark: "walnut" };
const MAIN_TYPES: readonly PlanRoomType[] = ["living", "dining", "bedroom", "other"];
const WET: readonly PlanRoomType[] = ["bathroom", "laundry"];

/**
 * A room's floor as one of the editor's finishes (@house/contracts FLOOR_FINISHES): woods
 * (and "other") by tone as before, carpet as carpet, tile as large-format tile (a hex
 * mosaic in baths and laundries, dark tile when dark), concrete as concrete.
 */
export function floorFinishFor(f: Finishes, type: PlanRoomType): FloorFinishId {
  switch (f.floor) {
    case "carpet":
      return f.floorTone === "dark" ? "carpet-dark" : "carpet-light";
    case "tile":
      return f.floorTone === "dark" ? "tile-dark" : WET.includes(type) ? "tile-hex" : "tile-light";
    case "concrete":
      return "concrete";
    default:
      return WOOD_BY_TONE[f.floorTone];
  }
}

export type RoomFinish = { room: string; name: string; type: PlanRoomType; floorMaterial: FloorFinishId; wallColor: string; trimColor?: string };

/** Every room's own finishes, mapped (kept in the design report for a future per-room view). */
export function roomFinishes(rooms: DesignRoom[], plan: Realism): RoomFinish[] {
  return plan.rooms.flatMap((r) => {
    const room = rooms.find((x) => x.key === r.room);
    if (!room) return [];
    const f = r.finishes;
    return [{ room: room.key, name: room.name, type: room.type, floorMaterial: floorFinishFor(f, room.type), wallColor: f.wallColor, ...(f.trimColor ? { trimColor: f.trimColor } : {}) }];
  });
}

/**
 * The scene's one appearance (the editor has one wall paint and one floor finish per room,
 * and the whole-apartment view is one room): the main room's finishes, mapped by
 * floorFinishFor. Rooms that differ are noted.
 */
export function finishAppearance(rooms: DesignRoom[], plan: Realism): { appearance: SceneAppearance; notes: string[] } {
  const notes: string[] = [];
  const withRoom = plan.rooms.flatMap((r) => {
    const room = rooms.find((x) => x.key === r.room);
    return room ? [{ room, f: r.finishes }] : [];
  });
  if (!withRoom.length) return { appearance: {}, notes: ["no finishes for any known room"] };
  const rank = (t: PlanRoomType) => (t === "living" ? 0 : MAIN_TYPES.includes(t) ? 1 : 2);
  const main = [...withRoom].sort((a, b) => rank(a.room.type) - rank(b.room.type) || b.room.areaM2 - a.room.areaM2)[0];
  const floorMaterial = floorFinishFor(main.f, main.room.type);
  const appearance: SceneAppearance = { wallColor: main.f.wallColor, ...(main.f.trimColor ? { trimColor: main.f.trimColor } : {}), floorMaterial };
  for (const { room, f } of withRoom) {
    if (room === main.room) continue;
    const own = floorFinishFor(f, room.type);
    if (own !== floorMaterial || f.wallColor !== main.f.wallColor)
      notes.push(`${room.name}: ${f.floor} (${f.floorTone}) as ${own}, walls ${f.wallColor}, not shown per room (one finish per scene; ${main.room.name}'s is used)`);
  }
  return { appearance, notes };
}

export function roomAt(rooms: DesignRoom[], [x, z]: Point): DesignRoom | null {
  const inside = rooms.find((r) => insidePoint([x, z], r.polygonXZ));
  if (inside) return inside;
  const dist = (r: DesignRoom) => Math.hypot(Math.max(r.origin[0] - x, 0, x - r.origin[0] - r.widthM), Math.max(r.origin[1] - z, 0, z - r.origin[1] - r.depthM));
  const near = [...rooms].sort((a, b) => dist(a) - dist(b))[0];
  return near && dist(near) < 0.3 ? near : null;
}
