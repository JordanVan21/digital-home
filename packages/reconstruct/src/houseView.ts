import {
  isFloorFinish,
  type HouseLayout,
  type Opening,
  type PlanRoomType,
  type RoomAppearance,
  type RoomShell,
  type SceneObject,
  type SceneSpec,
  type Wall,
} from "@house/contracts";
import { bbox, cross, dot, pointInPolygon, round, sub, type P } from "./geom";

// House view (AGE-63): every room of a house in one scene, placed by its
// HouseLayout placement. Pure, so the editor and the recon scripts share it.
//
// Rooms keep their own shells, scenes and finishes. For drawing, the rooms'
// walls are merged in house coordinates: two rooms sharing a wall each have
// one on the same traced centreline (shells.ts), so the pair becomes a single
// 0.12 m wall, its door cut once (the opening both rooms had) and each face
// painted for the room it looks into. Open edges never had walls.

export const HOUSE_CEILING_M = 2.7;
const DEFAULT_WALL = "#ece6dc";
const DEFAULT_TRIM = "#f7f3ec";
/** Doors swing into these rooms when the other side is a living space. */
const PRIVATE_TYPES: readonly PlanRoomType[] = ["bedroom", "bathroom", "closet", "laundry", "utility"];
const WET_TYPES: readonly PlanRoomType[] = ["bathroom", "laundry", "utility"];
/** Two walls of different rooms are one wall when they share this much of a line. */
const MERGE_OVERLAP_M = 0.05;
const COLLINEAR_SIN = 0.02;
const COLLINEAR_OFFSET_M = 0.03;

type Placement = HouseLayout["rooms"][number]["placement"];
type Quat = [number, number, number, number];
type Vec3 = [number, number, number];

export type HouseRoom = {
  roomId: string;
  name: string;
  type: PlanRoomType;
  outdoor: boolean;
  areaM2: number;
  placement: Placement;
  /** The room's own shell moved into house coordinates (validation: bounds, doors, supports). */
  shell: RoomShell;
};
export type HouseDoor = {
  /** Room the leaf swings into (null: no leaf). */
  into: string | null;
  /** +1: into the wall's plus side (normal (-dz, dx)), -1: the minus side. */
  side: 1 | -1;
  /** Hinge at the opening's start (towards the wall's fromXZ) or end. */
  hinge: "start" | "end";
};
export type HouseShell = {
  /** One shell for the whole house: merged walls and openings, floor = rooms' bounding box. */
  shell: RoomShell;
  rooms: HouseRoom[];
  /** Per merged wall, the room each face looks into (null: outside the apartment). */
  wallSides: Record<string, { plus: string | null; minus: string | null }>;
  /** Per swinging door (not sliders, windows or passages). */
  doors: Record<string, HouseDoor>;
  /** Walls removed by merging (per-room walls minus house walls). */
  mergedWalls: number;
  notes: string[];
};

// ---------- placement transforms ----------

const yawOfPlacement = (q: Quat) => 2 * Math.atan2(q[1], q[3]);
/** Ry(θ): local +X → (cosθ, −sinθ), local +Z → (sinθ, cosθ) (AGENTS.md). */
function rotateXZ([x, z]: readonly [number, number], yaw: number): P {
  const c = Math.cos(yaw),
    s = Math.sin(yaw);
  return [x * c + z * s, -x * s + z * c];
}
const isIdentity = (q: Quat) => Math.abs(q[0]) < 1e-12 && Math.abs(q[1]) < 1e-12 && Math.abs(q[2]) < 1e-12;
export function toHouseXZ(p: readonly [number, number], placement: Placement): [number, number] {
  const r = isIdentity(placement.rotation) ? [p[0], p[1]] : rotateXZ(p, yawOfPlacement(placement.rotation));
  return [r[0] + placement.position[0], r[1] + placement.position[2]];
}
export function toRoomXZ(p: readonly [number, number], placement: Placement): [number, number] {
  const d: P = [p[0] - placement.position[0], p[1] - placement.position[2]];
  return isIdentity(placement.rotation) ? d : rotateXZ(d, -yawOfPlacement(placement.rotation));
}
function qmul(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a,
    [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}
const conj = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]];
function placeObject(o: SceneObject, placement: Placement, inverse: boolean): SceneObject {
  const q = placement.rotation;
  const [x, y, z] = o.transform.position;
  const xz = inverse ? toRoomXZ([x, z], placement) : toHouseXZ([x, z], placement);
  const dy = inverse ? -placement.position[1] : placement.position[1];
  const rotation = isIdentity(q) ? o.transform.rotation : qmul(inverse ? conj(q) : q, o.transform.rotation);
  return { ...o, transform: { ...o.transform, position: [xz[0], y + dy, xz[1]] as Vec3, rotation } };
}

function placeShell(shell: RoomShell, placement: Placement, ceiling: number): RoomShell {
  const at = (p: readonly [number, number]) => toHouseXZ(p, placement);
  return {
    ...shell,
    floor: { ...shell.floor, polygonXZ: shell.floor.polygonXZ.map(at), elevationY: shell.floor.elevationY + placement.position[1] },
    walls: shell.walls.map((w) => ({ ...w, fromXZ: at(w.fromXZ), toXZ: at(w.toXZ), heightM: ceiling })),
    ceilingHeightM: ceiling,
  };
}

// ---------- wall merging ----------

type Item = { roomId: string; wall: Wall; openings: Opening[] };
const wdir = (w: Wall): P => {
  const d = sub(w.toXZ as P, w.fromXZ as P),
    l = Math.hypot(d[0], d[1]);
  return [d[0] / l, d[1] / l];
};
const wlen = (w: Wall) => Math.hypot(w.toXZ[0] - w.fromXZ[0], w.toXZ[1] - w.fromXZ[1]);
/** Length two walls share on one line (0 when not collinear). */
function collinearOverlap(a: Wall, b: Wall): number {
  const u = wdir(a),
    v = wdir(b);
  if (Math.abs(cross(u, v)) > COLLINEAR_SIN) return 0;
  const off = (p: readonly number[]) => Math.abs(cross(u, sub(p as P, a.fromXZ as P)));
  if (off(b.fromXZ) > COLLINEAR_OFFSET_M || off(b.toXZ) > COLLINEAR_OFFSET_M) return 0;
  const t = (p: readonly number[]) => dot(sub(p as P, a.fromXZ as P), u);
  const [b0, b1] = [t(b.fromXZ), t(b.toXZ)].sort((x, y) => x - y);
  return Math.max(0, Math.min(wlen(a), b1) - Math.max(0, b0));
}

function unionFind(n: number) {
  const parent = [...Array(n).keys()];
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  return { find, union: (a: number, b: number) => void (parent[find(b)] = find(a)) };
}

/** Room whose floor holds the point (house XZ), if any. */
export function roomAtPoint(rooms: readonly HouseRoom[], p: readonly [number, number]): HouseRoom | undefined {
  return rooms.find((r) => pointInPolygon([p[0], p[1]], r.shell.floor.polygonXZ as P[]));
}
/** The room holding the point, else the nearest by floor bounding box. */
export function nearestRoom(rooms: readonly HouseRoom[], p: readonly [number, number]): HouseRoom | undefined {
  const inside = roomAtPoint(rooms, p);
  if (inside) return inside;
  const d = (r: HouseRoom) => {
    const b = bbox(r.shell.floor.polygonXZ as P[]);
    return Math.hypot(Math.max(b.x0 - p[0], 0, p[0] - b.x1), Math.max(b.y0 - p[1], 0, p[1] - b.y1));
  };
  return [...rooms].sort((a, b) => d(a) - d(b) || Number(a.outdoor) - Number(b.outdoor))[0];
}

/**
 * All rooms of a house as one shell. `shells` are the rooms' own shells (room
 * coordinates, by id = layout roomId). Rooms without a shell are left out with a note.
 */
export function composeHouseShell(layout: HouseLayout, shells: readonly RoomShell[], opts: { id: string; ceilingM?: number }): HouseShell {
  const notes: string[] = [];
  const ceiling = opts.ceilingM ?? layout.ceilingHeightM ?? HOUSE_CEILING_M;
  const rooms: HouseRoom[] = [];
  for (const r of layout.rooms) {
    const shell = shells.find((s) => s.id === r.roomId);
    if (!shell) {
      notes.push(`${r.name} has no shell; left out of the house view.`);
      continue;
    }
    rooms.push({ roomId: r.roomId, name: r.name, type: r.type, outdoor: r.outdoor, areaM2: r.areaM2, placement: r.placement, shell: placeShell(shell, r.placement, ceiling) });
  }

  // 1. Pair walls: shared edges first (ids), then any collinear overlap between rooms.
  const items: Item[] = rooms.flatMap((r) => r.shell.walls.map((wall) => ({ roomId: r.roomId, wall, openings: r.shell.openings.filter((o) => o.wallId === wall.id) })));
  const index = new Map(items.map((it, i) => [it.wall.id, i]));
  const uf = unionFind(items.length);
  for (const e of layout.sharedEdges) {
    if (e.kind !== "wall" || !e.wallA || !e.wallB) continue;
    const a = index.get(e.wallA),
      b = index.get(e.wallB);
    if (a !== undefined && b !== undefined && collinearOverlap(items[a].wall, items[b].wall) > MERGE_OVERLAP_M) uf.union(a, b);
  }
  for (let i = 0; i < items.length; i++)
    for (let j = i + 1; j < items.length; j++)
      if (items[i].roomId !== items[j].roomId && uf.find(i) !== uf.find(j) && collinearOverlap(items[i].wall, items[j].wall) > MERGE_OVERLAP_M)
        uf.union(i, j);
  const groups = new Map<number, number[]>();
  items.forEach((_, i) => groups.set(uf.find(i), [...(groups.get(uf.find(i)) ?? []), i]));

  // 2. One wall per group, spanning every member; openings moved onto it, door pairs cut once.
  const pairOf = new Map<string, string>();
  for (const c of layout.connections)
    if (c.openingA && c.openingB) {
      pairOf.set(c.openingB, c.openingA);
      pairOf.set(c.openingA, c.openingB);
    }
  const connectionOf = new Map(layout.connections.flatMap((c) => [c.openingA, c.openingB].filter(Boolean).map((id) => [id!, c] as const)));
  const walls: Wall[] = [];
  const openings: Opening[] = [];
  let mergedWalls = 0;
  for (const members of [...groups.values()].sort((a, b) => a[0] - b[0])) {
    const lead = items[members[0]].wall;
    const u = wdir(lead),
      o0 = lead.fromXZ as P;
    const t = (p: readonly number[]) => dot(sub(p as P, o0), u);
    let t0 = Infinity,
      t1 = -Infinity;
    for (const m of members) for (const p of [items[m].wall.fromXZ, items[m].wall.toXZ]) [t0, t1] = [Math.min(t0, t(p)), Math.max(t1, t(p))];
    const at = (s: number): [number, number] => [round(o0[0] + u[0] * s), round(o0[1] + u[1] * s)];
    const wall: Wall = { ...lead, fromXZ: at(t0), toXZ: at(t1), thicknessM: Math.max(...members.map((m) => items[m].wall.thicknessM)), heightM: ceiling };
    const length = wlen(wall);
    walls.push(wall);
    mergedWalls += members.length - 1;
    const kept: Opening[] = [];
    for (const m of members) {
      const src = items[m].wall,
        su = wdir(src);
      for (const o of items[m].openings) {
        if (members.length > 1 && pairOf.has(o.id) && kept.some((k) => k.id === pairOf.get(o.id))) continue;
        const a = t([src.fromXZ[0] + su[0] * o.offsetM, src.fromXZ[1] + su[1] * o.offsetM]) - t0;
        const b = t([src.fromXZ[0] + su[0] * (o.offsetM + o.widthM), src.fromXZ[1] + su[1] * (o.offsetM + o.widthM)]) - t0;
        const lo = Math.max(0, Math.min(a, b)),
          width = Math.min(o.widthM, length - lo);
        // The same opening seen from the other room without a recorded pair.
        const twin = kept.find((k) => k.kind === o.kind && Math.min(k.offsetM + k.widthM, lo + width) - Math.max(k.offsetM, lo) > 0.5 * Math.min(k.widthM, width));
        if (twin) continue;
        kept.push({ ...o, wallId: wall.id, offsetM: round(lo), widthM: round(width) });
      }
    }
    openings.push(...kept);
  }
  if (mergedWalls) notes.push(`Merged ${mergedWalls} shared wall${mergedWalls === 1 ? "" : "s"}.`);

  // 3. Faces: which room each side of each wall looks into.
  const wallSides: HouseShell["wallSides"] = {};
  for (const w of walls) {
    const u = wdir(w),
      n: P = [-u[1], u[0]],
      reach = w.thicknessM / 2 + 0.05;
    const vote = (sign: 1 | -1) => {
      const counts = new Map<string, number>();
      for (const f of [0.15, 0.5, 0.85]) {
        const p: P = [w.fromXZ[0] + (w.toXZ[0] - w.fromXZ[0]) * f + n[0] * reach * sign, w.fromXZ[1] + (w.toXZ[1] - w.fromXZ[1]) * f + n[1] * reach * sign];
        const r = roomAtPoint(rooms, p);
        if (r) counts.set(r.roomId, (counts.get(r.roomId) ?? 0) + 1);
      }
      return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    };
    wallSides[w.id] = { plus: vote(1), minus: vote(-1) };
  }

  // 4. Door leaves: into the private room (else the smaller one); the entry swings in.
  const byId = new Map(rooms.map((r) => [r.roomId, r]));
  const doors: HouseShell["doors"] = {};
  for (const o of openings) {
    if (o.kind !== "door" || o.glazing) continue;
    const w = walls.find((x) => x.id === o.wallId)!;
    const sides = wallSides[w.id];
    const c = connectionOf.get(o.id);
    const candidates = [sides.plus, sides.minus].filter((id): id is string => !!id && (!c || id === c.roomA || id === c.roomB));
    const score = (id: string) => {
      const r = byId.get(id)!;
      return (PRIVATE_TYPES.includes(r.type) ? 0 : 1) * 1e6 + r.areaM2;
    };
    const into = [...candidates].sort((a, b) => score(a) - score(b))[0] ?? null;
    const hinge = o.offsetM <= wlen(w) - o.offsetM - o.widthM ? "start" : "end";
    doors[o.id] = { into, side: into && into === sides.minus ? -1 : 1, hinge };
  }

  // 5. The house's own floor: the rooms' bounding box (camera, sun, search start).
  const pts = rooms.flatMap((r) => r.shell.floor.polygonXZ as P[]).concat(walls.flatMap((w) => [w.fromXZ as P, w.toXZ as P]));
  const b = bbox(pts.length ? pts : [[0, 0], [1, 1]]);
  const shell: RoomShell = {
    id: opts.id,
    sourceScanId: rooms[0]?.shell.sourceScanId ?? opts.id,
    coordinateVersion: 1,
    floor: { polygonXZ: [[round(b.x0), round(b.y0)], [round(b.x1), round(b.y0)], [round(b.x1), round(b.y1)], [round(b.x0), round(b.y1)]], elevationY: 0 },
    walls,
    openings,
    ceilingHeightM: ceiling,
  };
  return { shell, rooms, wallSides, doors, mergedWalls, notes };
}

// ---------- finishes ----------

/** A room's finishes for drawing: its saved ones, else a default by room type. */
export function roomFinishFor(saved: RoomAppearance | undefined, type: PlanRoomType, outdoor: boolean): Required<RoomAppearance> {
  const fallback = outdoor ? "concrete" : WET_TYPES.includes(type) ? "tile-light" : "oak";
  const floor = saved?.floorMaterial;
  return {
    floorMaterial: floor && isFloorFinish(floor) ? floor : fallback,
    wallColor: saved?.wallColor ?? DEFAULT_WALL,
    trimColor: saved?.trimColor ?? DEFAULT_TRIM,
  };
}

// ---------- scenes ----------

const stripByRoom = (a: SceneSpec["appearance"]): RoomAppearance | undefined => {
  if (!a) return undefined;
  const own = { ...a };
  delete own.byRoom;
  return own;
};

/**
 * One scene for the house view: every room scene's objects in house
 * coordinates, each room's finishes under appearance.byRoom, and the room each
 * object came from (so edits are saved back to that room).
 */
export function composeHouseScene(args: { id: string; house: HouseShell; scenes: readonly SceneSpec[]; lightingPreset?: string }): {
  scene: SceneSpec;
  objectRoom: Record<string, string>;
  notes: string[];
} {
  const notes: string[] = [];
  const objects: SceneObject[] = [];
  const objectRoom: Record<string, string> = {};
  const byRoom: Record<string, RoomAppearance> = {};
  let revision = 0,
    updatedAt = "1970-01-01T00:00:00.000Z";
  for (const r of args.house.rooms) {
    // A room's scene is the one whose roomId is the room, or (designs) whose shellId is.
    const s = args.scenes.find((x) => x.roomId === r.roomId) ?? args.scenes.find((x) => x.shellId === r.roomId);
    if (!s) continue;
    revision += s.revision;
    if (s.updatedAt > updatedAt) updatedAt = s.updatedAt;
    const own = stripByRoom(s.appearance);
    if (own && Object.keys(own).length) byRoom[r.roomId] = own;
    for (const o of s.objects) {
      if (objectRoom[o.id]) {
        notes.push(`${o.displayName} appeared twice (in ${r.name}); kept the first.`);
        continue;
      }
      objectRoom[o.id] = r.roomId;
      objects.push(placeObject(o, r.placement, false));
    }
  }
  const scene: SceneSpec = {
    schemaVersion: 1,
    id: args.id,
    roomId: args.id,
    shellId: args.house.shell.id,
    revision,
    objects,
    lightingPreset: args.lightingPreset ?? args.scenes[0]?.lightingPreset ?? "daylight",
    appearance: { byRoom },
    updatedAt,
  };
  return { scene, objectRoom, notes };
}

/**
 * The house scene split back per room, in room coordinates: objects with a
 * known room go back to it; new ones go to the room they stand in.
 */
export function splitHouseScene(args: {
  scene: SceneSpec;
  house: HouseShell;
  objectRoom: Readonly<Record<string, string>>;
  /** Each room's objects as last saved: unchanged pieces come back exactly (no float drift). */
  previous?: ReadonlyMap<string, readonly SceneObject[]>;
}): Map<string, { objects: SceneObject[]; appearance: RoomAppearance | undefined }> {
  const out = new Map(args.house.rooms.map((r) => [r.roomId, { objects: [] as SceneObject[], appearance: args.scene.appearance?.byRoom?.[r.roomId] }]));
  const byId = new Map(args.house.rooms.map((r) => [r.roomId, r]));
  for (const o of args.scene.objects) {
    const known = byId.get(args.objectRoom[o.id]);
    const room = known ?? nearestRoom(args.house.rooms, [o.transform.position[0], o.transform.position[2]]);
    if (!room) continue;
    const local = placeObject(o, room.placement, true);
    const before = args.previous?.get(room.roomId)?.find((p) => p.id === o.id);
    out.get(room.roomId)!.objects.push(before && sameObject(before, local) ? before : local);
  }
  return out;
}

const NEAR = 1e-9;
function sameObject(a: SceneObject, b: SceneObject): boolean {
  const { transform: ta, ...ra } = a,
    { transform: tb, ...rb } = b;
  const nums = (t: SceneObject["transform"]) => [...t.position, ...t.rotation, ...t.scale];
  const na = nums(ta),
    nb = nums(tb);
  return na.every((v, i) => Math.abs(v - nb[i]) < NEAR) && JSON.stringify(ra) === JSON.stringify(rb);
}
