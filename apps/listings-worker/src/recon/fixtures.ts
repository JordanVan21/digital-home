// Kitchen and bath fixtures for the design rooms (Apartment List -> 3D POC, Task 6). Pure.
// The plan's placeholder boxes (fridge, stove, sink, counter, toilet, tub, ...) become:
//   - catalog models (fridge, range, toilet, tub, shower, stacked W/D, vanity when its size
//     fits), turned to face into the room with their back to the nearest wall and scaled to
//     the plan's size within real-world bounds;
//   - generated cabinet runs (SceneObject.procedural, drawn by the editor) for the counters:
//     a line of counter / sink / dishwasher / range / fridge boxes against one wall becomes
//     base cabinets with the sink and dishwasher built in, carved around the range and the
//     fridge, with wall cabinets except under windows; free-standing counters become islands;
//     vanities whose plan size the model can't take become generated vanity cabinets.
// Cabinet style and counter finish come from the realism pass's per-room finishes.
import {
  assetById,
  type CabinetModule,
  type CabinetRun,
  type RoomShell,
  type SceneObject,
  type SceneSpec,
} from "@house/contracts";
import { stableUuid } from "@house/reconstruct";
import { cabinetRunSize, footprint } from "@house/scene-engine";
import { roomAt, yawFor, type DesignRoom } from "./place";
import type { Finishes, Realism } from "./realism";

type Point = [number, number];
type Side = "N" | "E" | "S" | "W";
type Dims = [number, number, number];

/** Gap between a fixture's back and its wall's centre line (walls are 0.12 m, centred). */
export const WALL_GAP_M = 0.065;
/** Plan boxes this close to a wall are pushed flush to it. */
const SNAP_M = 0.35;
/** Counters farther than this from every wall are islands. */
const ISLAND_M = 0.6;
/** Boxes in one line this close along the wall join one cabinet run. */
const JOIN_M = 0.9;
/** A model is stretched at most this much on any axis. */
export const STRETCH = 1.4;

export type FixtureKind = "fridge" | "stove" | "dishwasher" | "sink" | "counter" | "island" | "vanity" | "toilet" | "tub" | "shower" | "washer_dryer";

/** Fixture kind -> catalog model (scripts/fixture-asset-sources.json, Poly Haven stove). */
export const FIXTURE_ASSETS = {
  fridge: "00000000-0000-4000-8000-000000003101",
  stove: "00000000-0000-4000-8000-000000002121",
  toilet: "00000000-0000-4000-8000-000000003102",
  tub: "00000000-0000-4000-8000-000000003103",
  vanity: "00000000-0000-4000-8000-000000003104",
  shower: "00000000-0000-4000-8000-000000003105",
  washer_dryer: "00000000-0000-4000-8000-000000003106",
} as const;
type ModelKind = keyof typeof FIXTURE_ASSETS;

/** Real-world [min, max] width along the wall and depth from it, metres. */
export const SANE: Record<ModelKind, { w: [number, number]; d: [number, number] }> = {
  fridge: { w: [0.6, 0.92], d: [0.62, 0.8] },
  stove: { w: [0.5, 0.78], d: [0.6, 0.7] },
  toilet: { w: [0.38, 0.5], d: [0.62, 0.76] },
  tub: { w: [1.35, 1.83], d: [0.7, 0.84] },
  shower: { w: [0.8, 1.6], d: [0.8, 1.2] },
  vanity: { w: [0.6, 1.5], d: [0.45, 0.6] },
  washer_dryer: { w: [0.6, 0.72], d: [0.6, 0.8] },
};
/** The vanity model is used when the plan's width is within this factor of its own. */
const VANITY_FIT = 1.25;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The fixture a plan placeholder stands for (build.ts fixtureObjects), or null. */
export function fixtureKind(o: SceneObject): FixtureKind | null {
  if (o.assetId !== null || o.procedural || o.source !== "roomplan_approximation") return null;
  switch (o.category) {
    case "refrigerator":
      return "fridge";
    case "stove":
    case "oven":
      return "stove";
    case "dishwasher":
      return "dishwasher";
    case "sink":
      return o.displayName.startsWith("Vanity") ? "vanity" : "sink";
    case "storage":
      return o.displayName.startsWith("Island") ? "island" : "counter";
    case "toilet":
      return "toilet";
    case "bathtub":
      return "tub";
    case "shower":
      return "shower";
    case "washerDryer":
      return "washer_dryer";
    default:
      return null;
  }
}

/**
 * A model's [width, height, depth] for a plan box [width along the wall, depth]: each clamped
 * to real-world bounds, then to at most STRETCH times the model's own size; height is the model's.
 */
export function fixtureSize(kind: ModelKind, [pw, pd]: [number, number]): Dims {
  const [nw, nh, nd] = assetById[FIXTURE_ASSETS[kind]].dimensionsM;
  const fit = (v: number, [lo, hi]: [number, number], n: number) => clamp(clamp(v, lo, hi), n / STRETCH, n * STRETCH);
  return [fit(pw, SANE[kind].w, nw), nh, fit(pd, SANE[kind].d, nd)];
}

// ---------- finishes ----------

const DEFAULT_CABINET = "#f3f2ee";
const KITCHEN_TILE = "#f6f5f1";
const COUNTER_DEFAULT: Record<CabinetRun["counter"]["finish"], string> = { quartz: "#eeeeec", granite: "#3b3a39", butcherBlock: "#b07a4a" };
const lightness = (hex: string) => (parseInt(hex.slice(1, 3), 16) + parseInt(hex.slice(3, 5), 16) + parseInt(hex.slice(5, 7), 16)) / 765;

/** Cabinet style and counter finish from a room's realism finishes (defaults: white slab, white quartz). */
export function cabinetFinish(f: Finishes | undefined, use: CabinetRun["use"]): Pick<CabinetRun, "style" | "cabinetColor" | "counter" | "backsplash"> {
  const style = /shaker|raised|recessed|framed/i.test(f?.cabinet?.style ?? "") ? "shaker" : "slab";
  const m = f?.counter?.material ?? "",
    c = f?.counter?.colorHex;
  const finish: CabinetRun["counter"]["finish"] = /butcher|wood|block/i.test(m)
    ? "butcherBlock"
    : /granite|soapstone|slate|basalt/i.test(m)
      ? "granite"
      : /quartz|marble|solid|cultured|corian/i.test(m)
        ? "quartz"
        : c && lightness(c) < 0.45
          ? "granite"
          : "quartz";
  return {
    style,
    cabinetColor: f?.cabinet?.colorHex ?? DEFAULT_CABINET,
    counter: { finish, colorHex: c ?? COUNTER_DEFAULT[finish] },
    backsplash: use === "island" ? { kind: "none" } : { kind: "tile", colorHex: KITCHEN_TILE },
  };
}

// ---------- geometry ----------

type Box = { x0: number; x1: number; z0: number; z1: number };
const boxOf = (o: SceneObject): Box => {
  const f = footprint(o);
  return { x0: Math.min(...f.map((p) => p[0])), x1: Math.max(...f.map((p) => p[0])), z0: Math.min(...f.map((p) => p[1])), z1: Math.max(...f.map((p) => p[1])) };
};
const along = (b: Box, s: Side): [number, number] => (s === "N" || s === "S" ? [b.x0, b.x1] : [b.z0, b.z1]);
const across = (b: Box, s: Side) => (s === "N" || s === "S" ? b.z1 - b.z0 : b.x1 - b.x0);
const FACING: Record<Side, Side> = { N: "S", S: "N", W: "E", E: "W" };

/**
 * Distance from each side of a box to each room edge parallel to it and beside it (negative
 * when the plan box pokes past the edge, as drawn fixtures often do by a few centimetres).
 */
function wallDistances(b: Box, poly: Point[]): { side: Side; dist: number; line: number }[] {
  const out: { side: Side; dist: number; line: number }[] = [];
  const cx = (b.x0 + b.x1) / 2,
    cz = (b.z0 + b.z1) / 2;
  for (let i = 0; i < poly.length; i++) {
    const [ax, az] = poly[i],
      [bx, bz] = poly[(i + 1) % poly.length];
    if (Math.abs(az - bz) < 1e-3) {
      const ov = Math.min(b.x1, Math.max(ax, bx)) - Math.max(b.x0, Math.min(ax, bx));
      if (ov < Math.min(0.1, (b.x1 - b.x0) / 2)) continue;
      if (az <= cz) out.push({ side: "N", dist: b.z0 - az, line: az });
      else out.push({ side: "S", dist: az - b.z1, line: az });
    } else if (Math.abs(ax - bx) < 1e-3) {
      const ov = Math.min(b.z1, Math.max(az, bz)) - Math.max(b.z0, Math.min(az, bz));
      if (ov < Math.min(0.1, (b.z1 - b.z0) / 2)) continue;
      if (ax <= cx) out.push({ side: "W", dist: b.x0 - ax, line: ax });
      else out.push({ side: "E", dist: ax - b.x1, line: ax });
    }
  }
  return out.filter((d) => d.dist > -0.3);
}

/** The wall a fixture backs onto: the nearest one (tubs and showers: along their long side). */
function backOf(kind: FixtureKind, b: Box, room: DesignRoom | null): { side: Side; dist: number; line: number } | null {
  if (!room || kind === "island") return null;
  let ds = wallDistances(b, room.polygonXZ);
  const w = b.x1 - b.x0,
    d = b.z1 - b.z0;
  // Tubs, showers and counters stand along their long side (a counter touching a wall only
  // at its end is a peninsula).
  const longSided = kind === "tub" || kind === "shower" ? 1.15 : kind === "counter" ? 1.3 : Infinity;
  if (Math.max(w, d) / Math.min(w, d) > longSided) {
    const long = w >= d ? ["N", "S"] : ["W", "E"];
    const only = ds.filter((x) => long.includes(x.side));
    if (only.length || kind === "counter") ds = only;
  }
  const best = [...ds].sort((p, q) => p.dist - q.dist || "NESW".indexOf(p.side) - "NESW".indexOf(q.side))[0];
  if (!best) return null;
  if (kind === "counter" && best.dist > ISLAND_M) return null;
  return best;
}

const quat = (yaw: number): [number, number, number, number] => [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
const r4 = (n: number) => Math.round(n * 10000) / 10000;

/**
 * Centre of a piece `depth` deep standing against `side` at wall line `line` (or at the plan
 * box's own back when it isn't near the wall), centred at `c` along the wall.
 */
function standAt(side: Side, line: number, snap: boolean, b: Box, c: number, depth: number): Point {
  const back = snap ? (side === "N" || side === "W" ? line + WALL_GAP_M : line - WALL_GAP_M) : side === "N" ? b.z0 : side === "S" ? b.z1 : side === "W" ? b.x0 : b.x1;
  const mid = side === "N" || side === "W" ? back + depth / 2 : back - depth / 2;
  return side === "N" || side === "S" ? [c, mid] : [mid, c];
}

// ---------- the pass ----------

type Item = { o: SceneObject; kind: FixtureKind; box: Box; room: DesignRoom | null; back: { side: Side; dist: number; line: number } | null; index: number };

export type FixtureSummary = { kind: string; objectId: string; as: "model" | "cabinets"; assetId?: string; dimensionsM: Dims; note?: string };

export function fitFixtures(
  scene: SceneSpec,
  shell: RoomShell,
  rooms: DesignRoom[],
  plan: Realism | null,
): { scene: SceneSpec; notes: string[]; fixtures: FixtureSummary[] } {
  const notes = new Set<string>();
  const summary: FixtureSummary[] = [];
  const finishesOf = (room: DesignRoom | null) => (room ? plan?.rooms.find((r) => r.room === room.key)?.finishes : undefined);
  /** A room's own cabinet finishes, else another room's of the same kind (kitchen / bath), else none. */
  const cabinetsFor = (room: DesignRoom | null, use: CabinetRun["use"]) => {
    const own = finishesOf(room);
    if (own?.cabinet || own?.counter) return own;
    const bathy = use === "vanity";
    const other = plan?.rooms.find((r) => {
      const t = rooms.find((x) => x.key === r.room)?.type;
      return (r.finishes.cabinet || r.finishes.counter) && (bathy ? t === "bathroom" : t !== "bathroom");
    });
    return other?.finishes;
  };

  const items: Item[] = [];
  scene.objects.forEach((o, index) => {
    const kind = fixtureKind(o);
    if (!kind) return;
    const box = boxOf(o);
    const room = roomAt(rooms, [(box.x0 + box.x1) / 2, (box.z0 + box.z1) / 2]);
    items.push({ o, kind, box, room, back: backOf(kind, box, room), index });
  });
  const replaced = new Map<number, SceneObject[]>();
  const emit = (index: number, ...objs: SceneObject[]) => replaced.set(index, [...(replaced.get(index) ?? []), ...objs]);

  const model = (it: Item, kind: ModelKind, size?: Dims): SceneObject => {
    const asset = assetById[FIXTURE_ASSETS[kind]];
    const side = it.back?.side ?? "N";
    const [a0, a1] = along(it.box, side);
    const dims = size ?? fixtureSize(kind, [a1 - a0, across(it.box, side)]);
    const snap = !!it.back && it.back.dist <= SNAP_M;
    const [x, z] = standAt(side, it.back?.line ?? 0, snap, it.box, (a0 + a1) / 2, dims[2]);
    const rest = { ...it.o };
    delete rest.materialOverrides;
    summary.push({ kind: it.kind, objectId: it.o.id, as: "model", assetId: asset.id, dimensionsM: dims.map(r4) as Dims });
    return {
      ...rest,
      assetId: asset.id,
      category: asset.category,
      transform: { position: [r4(x), 0, r4(z)], rotation: quat(yawFor(FACING[side])), scale: [1, 1, 1] },
      dimensionsM: dims.map(r4) as Dims,
      placement: { support: "floor" },
    };
  };

  const cabinets = (id: string, name: string, run: CabinetRun, facing: Side, centre: Point, width: number, kind: string): SceneObject => {
    const [, h, d] = cabinetRunSize(run);
    summary.push({ kind, objectId: id, as: "cabinets", dimensionsM: [r4(width), r4(h), r4(d)] });
    return {
      id,
      assetId: null,
      category: run.use === "vanity" ? "vanity" : "cabinets",
      transform: { position: [r4(centre[0]), 0, r4(centre[1])], rotation: quat(yawFor(facing)), scale: [1, 1, 1] },
      dimensionsM: [r4(width), r4(h), r4(d)],
      locked: false,
      source: "roomplan_approximation",
      displayName: name,
      placement: { support: "floor" },
      procedural: run,
    };
  };

  /** Door and drawer modules filling `g` metres (drawers next to the range). */
  const fill = (g: number, drawersFirst: boolean, drawersLast: boolean): CabinetModule[] => {
    if (g < 0.02) return [];
    if (g < 0.15) return [{ type: "filler", widthM: g }];
    const n = Math.max(Math.ceil(g / 0.9), Math.round(g / 0.6), 1);
    return Array.from({ length: n }, (_, i) => ({ type: (i === 0 && drawersFirst) || (i === n - 1 && drawersLast) ? "drawers" : "doors", widthM: g / n }) as CabinetModule);
  };

  type Fixed = { kind: "sink" | "dishwasher"; c: number; w: number };
  /**
   * Modules for a stretch [a, b] along a wall or island, in increasing world order: sinks
   * and dishwashers at their plan centres (pushed apart, a sink shrunk to fit, a dishwasher
   * left out when there's no room), doors and drawers in between (drawers next to `ranges`).
   */
  const layout = (a: number, b: number, fixed: Fixed[], ranges: [number, number][], lineNotes: string[]) => {
    const mods: { type: CabinetModule["type"]; a: number; b: number }[] = [];
    let cursor = a;
    for (const f of fixed.filter((x) => x.c >= a && x.c <= b).sort((p, q) => p.c - q.c)) {
      let start = clamp(f.c - f.w / 2, cursor, b - f.w);
      let w = f.w;
      if (start < cursor - 1e-9 || start + w > b + 1e-9) {
        if (f.kind === "sink" && b - cursor >= 0.45) {
          start = cursor;
          w = Math.min(f.w, b - cursor);
        } else {
          lineNotes.push(`${f.kind} left out: no room for it in the cabinet run`);
          continue;
        }
      }
      if (start - cursor > 1e-9) mods.push({ type: "doors", a: cursor, b: start });
      mods.push({ type: f.kind, a: start, b: start + w });
      cursor = start + w;
    }
    if (b - cursor > 1e-9) mods.push({ type: "doors", a: cursor, b });
    const nearRange = (x: number) => ranges.some(([g0, g1]) => Math.abs(x - g0) < 0.02 || Math.abs(x - g1) < 0.02);
    const world: (CabinetModule & { a: number; b: number })[] = [];
    for (const m of mods) {
      if (m.type !== "doors") world.push({ type: m.type, widthM: m.b - m.a, a: m.a, b: m.b });
      else {
        let at = m.a;
        for (const f of fill(m.b - m.a, nearRange(m.a), nearRange(m.b))) {
          world.push({ ...f, a: at, b: at + f.widthM });
          at += f.widthM;
        }
      }
    }
    return world;
  };
  /** World-ordered modules to the run's local left-to-right (local +X is world -x facing N, -z facing E). */
  const toLocal = (world: (CabinetModule & { a: number; b: number })[], facing: Side): CabinetModule[] =>
    (facing === "N" || facing === "E" ? [...world].reverse() : world).map(({ type, widthM, upper }) => ({ type, widthM: r4(widthM), ...(upper === undefined ? {} : { upper }) }));

  // Windows as wall intervals, for keeping wall cabinets off them.
  const windows = shell.openings
    .filter((o) => o.kind === "window" && o.bottomM < 2.13 && o.bottomM + o.heightM > 1.37)
    .map((o) => {
      const w = shell.walls.find((x) => x.id === o.wallId)!;
      const len = Math.hypot(w.toXZ[0] - w.fromXZ[0], w.toXZ[1] - w.fromXZ[1]);
      const u = [(w.toXZ[0] - w.fromXZ[0]) / len, (w.toXZ[1] - w.fromXZ[1]) / len];
      const p0 = [w.fromXZ[0] + u[0] * o.offsetM, w.fromXZ[1] + u[1] * o.offsetM],
        p1 = [p0[0] + u[0] * o.widthM, p0[1] + u[1] * o.widthM];
      const horizontal = Math.abs(u[1]) < 1e-3;
      return horizontal ? { horizontal, line: p0[1], a: [Math.min(p0[0], p1[0]), Math.max(p0[0], p1[0])] } : { horizontal, line: p0[0], a: [Math.min(p0[1], p1[1]), Math.max(p0[1], p1[1])] };
    });
  const underWindow = (side: Side, line: number, a0: number, a1: number) =>
    windows.some((w) => w.horizontal === (side === "N" || side === "S") && Math.abs(w.line - line) < 0.3 && Math.min(a1, w.a[1]) - Math.max(a0, w.a[0]) > 0.02);

  // ----- islands and peninsulas: counters with no wall along their length -----
  const used = new Set<Item>();
  for (const isl of items.filter((it) => it.kind === "island" || (it.kind === "counter" && !it.back))) {
    const b = isl.box;
    const alongX = b.x1 - b.x0 >= b.z1 - b.z0;
    const [a0, a1] = alongX ? [b.x0, b.x1] : [b.z0, b.z1];
    const inside = items.filter((it) => {
      if (it === isl || (it.kind !== "sink" && it.kind !== "dishwasher")) return false;
      const cx = (it.box.x0 + it.box.x1) / 2,
        cz = (it.box.z0 + it.box.z1) / 2;
      return cx > b.x0 - 0.05 && cx < b.x1 + 0.05 && cz > b.z0 - 0.05 && cz < b.z1 + 0.05;
    });
    // Fronts face the kitchen's working side: toward its other fixtures, else the room's middle.
    const others = items.filter((it) => it.room === isl.room && it !== isl && !inside.includes(it) && ["stove", "fridge", "counter", "sink", "dishwasher"].includes(it.kind));
    const pts: Point[] = others.length ? others.map((it) => [(it.box.x0 + it.box.x1) / 2, (it.box.z0 + it.box.z1) / 2]) : isl.room ? isl.room.polygonXZ : [];
    const target = pts.length ? [pts.reduce((n, p) => n + p[0], 0) / pts.length, pts.reduce((n, p) => n + p[1], 0) / pts.length] : [0, 0];
    const cx = (b.x0 + b.x1) / 2,
      cz = (b.z0 + b.z1) / 2;
    const facing: Side = alongX ? (target[1] < cz ? "N" : "S") : target[0] > cx ? "E" : "W";
    const fixed: Fixed[] = inside.map((it) => {
      const [i0, i1] = alongX ? [it.box.x0, it.box.x1] : [it.box.z0, it.box.z1];
      return { kind: it.kind as Fixed["kind"], c: (i0 + i1) / 2, w: it.kind === "sink" ? clamp(i1 - i0, 0.6, 0.9) : 0.6 };
    });
    const len = clamp(a1 - a0, 0.6, 3.6);
    const mid = (a0 + a1) / 2;
    const islandNotes: string[] = [];
    const modules = toLocal(layout(mid - len / 2, mid + len / 2, fixed, [], islandNotes), facing);
    const run: CabinetRun = { kind: "cabinetRun", use: "island", ...cabinetFinish(cabinetsFor(isl.room, "kitchen"), "island"), modules };
    emit(isl.index, cabinets(isl.o.id, "Island (from plan)", run, facing, [cx, cz], modules.reduce((n, m) => n + m.widthM, 0), "island"));
    used.add(isl);
    for (const it of inside) used.add(it);
    for (const n of islandNotes) notes.add(`${isl.room?.name ?? "kitchen"} island: ${n}`);
  }

  // ----- kitchen lines -----
  const LINE: FixtureKind[] = ["counter", "sink", "dishwasher", "stove", "fridge"];
  const inLine = items.filter((it) => !used.has(it) && LINE.includes(it.kind) && it.back && !(it.kind === "sink" && it.room?.type === "bathroom"));
  // Boxes inside a wall counter take that counter's wall.
  const counters = inLine.filter((it) => it.kind === "counter");
  type Wall = { side: Side; line: number; dist: number };
  const wallOf = new Map<Item, Wall>();
  /** Every wall a box could stand against (a box in a corner has two). */
  const candidates = new Map<Item, Wall[]>();
  for (const it of inLine) {
    const cx = (it.box.x0 + it.box.x1) / 2,
      cz = (it.box.z0 + it.box.z1) / 2;
    const host = it.kind === "counter" ? null : counters.find((c) => c.room === it.room && cx > c.box.x0 - 0.05 && cx < c.box.x1 + 0.05 && cz > c.box.z0 - 0.05 && cz < c.box.z1 + 0.05);
    wallOf.set(it, host ? host.back! : it.back!);
    candidates.set(it, host ? [host.back!] : [it.back!, ...wallDistances(it.box, it.room!.polygonXZ).filter((w) => w.dist <= SNAP_M)]);
  }
  // Cluster: same room, same wall (within 0.35 m), close along it.
  const parent = inLine.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < inLine.length; i++)
    for (let j = i + 1; j < inLine.length; j++) {
      const a = inLine[i],
        b = inLine[j];
      if (a.room !== b.room) continue;
      const shared = candidates.get(a)!.find((wa) => candidates.get(b)!.some((wb) => wa.side === wb.side && Math.abs(wa.line - wb.line) <= 0.35));
      if (!shared) continue;
      const [a0, a1] = along(a.box, shared.side),
        [b0, b1] = along(b.box, shared.side);
      if (Math.max(a0, b0) - Math.min(a1, b1) <= JOIN_M) {
        parent[find(i)] = find(j);
        // A corner box joins the line along the wall it shares.
        for (const it of [a, b])
          if (it.kind !== "counter" && wallOf.get(it)!.side !== shared.side) {
            const w = candidates.get(it)!.find((c) => c.side === shared.side);
            if (w) wallOf.set(it, w);
          }
      }
    }
  const clusters = new Map<number, Item[]>();
  inLine.forEach((it, i) => (clusters.get(find(i)) ?? clusters.set(find(i), []).get(find(i))!).push(it));
  for (const members of clusters.values()) {
    if (!members.some((m) => m.kind === "counter" || m.kind === "sink" || m.kind === "dishwasher")) continue;
    const lead = members.find((m) => m.kind === "counter") ?? members.find((m) => m.kind === "sink") ?? members[0];
    const wall = wallOf.get(lead)!;
    const side = wall.side;
    const snap = Math.min(...members.map((m) => wallOf.get(m)!.dist)) <= SNAP_M;
    const finish = cabinetFinish(cabinetsFor(lead.room, "kitchen"), "kitchen");
    // Appliances first (models), so the cabinets are carved around their real width.
    const gaps: [number, number][] = [];
    for (const m of members) {
      if (m.kind !== "stove" && m.kind !== "fridge") continue;
      const obj = model({ ...m, back: { ...wall, dist: snap ? 0 : SNAP_M + 1 } }, m.kind);
      const c = side === "N" || side === "S" ? obj.transform.position[0] : obj.transform.position[2];
      gaps.push([c - obj.dimensionsM[0] / 2 - 0.005, c + obj.dimensionsM[0] / 2 + 0.005]);
      emit(m.index, obj);
      used.add(m);
    }
    // Sinks and dishwashers at their plan centres, at standard widths.
    const fixed = members
      .filter((m) => m.kind === "sink" || m.kind === "dishwasher")
      .map((m) => {
        const [a0, a1] = along(m.box, side);
        const w = m.kind === "sink" ? clamp(a1 - a0, 0.6, 0.9) : clamp(a1 - a0, 0.45, 0.61);
        return { m, c: (a0 + a1) / 2, w };
      })
      .sort((p, q) => p.c - q.c);
    let s0 = Math.min(...members.map((m) => along(m.box, side)[0]), ...fixed.map((f) => f.c - f.w / 2));
    const s1 = Math.max(...members.map((m) => along(m.box, side)[1]), ...fixed.map((f) => f.c + f.w / 2));
    // Segments between the appliances.
    const segs: [number, number][] = [];
    for (const [g0, g1] of [...gaps].sort((p, q) => p[0] - q[0])) {
      if (g0 > s0) segs.push([s0, Math.min(g0, s1)]);
      s0 = Math.max(s0, g1);
    }
    if (s1 > s0) segs.push([s0, s1]);
    const lineNotes: string[] = [];
    let k = 0;
    for (const [a, b] of segs) {
      if (b - a < 0.15) continue;
      const world = layout(
        a,
        b,
        fixed.map((f) => ({ kind: f.m.kind as Fixed["kind"], c: f.c, w: f.w })),
        gaps,
        lineNotes,
      );
      const kitchenish = lead.room?.type !== "bathroom" && lead.room?.type !== "laundry";
      for (const m of world) m.upper = kitchenish && !underWindow(side, wall.line, m.a, m.b);
      const modules = toLocal(world, FACING[side]);
      const width = modules.reduce((n, m) => n + m.widthM, 0);
      const run: CabinetRun = { kind: "cabinetRun", use: "kitchen", ...finish, modules };
      const [, , d] = cabinetRunSize(run);
      const centre = standAt(side, wall.line, snap, lead.box, (a + b) / 2, d);
      emit(lead.index, cabinets(stableUuid(lead.o.id, "cabinets", k++), "Kitchen cabinets (from plan)", { ...run, modules }, FACING[side], centre, width, "kitchen run"));
    }
    for (const m of members) used.add(m);
    for (const n of lineNotes) notes.add(`${lead.room?.name ?? "kitchen"}: ${n}`);
    notes.add(`${lead.room?.name ?? "Kitchen"}: cabinet runs ${finish.style}, ${finish.cabinetColor}; ${finish.counter.finish} counter ${finish.counter.colorHex}`);
  }

  // ----- everything else -----
  for (const it of items) {
    if (used.has(it)) continue;
    switch (it.kind) {
      case "fridge":
      case "stove":
      case "toilet":
      case "tub":
      case "shower":
      case "washer_dryer":
        emit(it.index, model(it, it.kind));
        break;
      case "vanity":
      case "sink": {
        // A sink on its own: a vanity in a bath, else a one-sink kitchen run.
        const side = it.back?.side ?? "N";
        const [a0, a1] = along(it.box, side);
        const pw = a1 - a0;
        const native = assetById[FIXTURE_ASSETS.vanity].dimensionsM;
        const bath = it.kind === "vanity" || it.room?.type === "bathroom";
        if (bath && pw >= native[0] / VANITY_FIT && pw <= native[0] * VANITY_FIT) {
          const size = fixtureSize("vanity", [pw, across(it.box, side)]);
          emit(it.index, { ...model(it, "vanity", size), category: "vanity" });
          break;
        }
        const use: CabinetRun["use"] = bath ? "vanity" : "kitchen";
        const width = bath ? clamp(pw, 0.55, 1.6) : clamp(pw, 0.6, 0.9);
        const modules: CabinetModule[] =
          width <= 0.95
            ? [{ type: "sink", widthM: r4(width) }]
            : [
                { type: "drawers", widthM: r4((width - 0.6) / 2) },
                { type: "sink", widthM: 0.6 },
                { type: "doors", widthM: r4(width - 0.6 - r4((width - 0.6) / 2)) },
              ];
        const run: CabinetRun = { kind: "cabinetRun", use, ...cabinetFinish(cabinetsFor(it.room, use), use), modules };
        if (use === "vanity") run.backsplash = { kind: "tile", colorHex: run.counter.colorHex };
        const w = modules.reduce((n, m) => n + m.widthM, 0);
        const [, , d] = cabinetRunSize(run);
        const centre = standAt(side, it.back?.line ?? 0, !!it.back && it.back.dist <= SNAP_M, it.box, (a0 + a1) / 2, d);
        emit(it.index, cabinets(it.o.id, it.o.displayName, run, FACING[side], centre, w, it.kind));
        if (bath && it.kind === "vanity") notes.add(`${it.room?.name ?? "bath"}: vanity generated (${pw.toFixed(2)} m on the plan; the model fits ${(native[0] / VANITY_FIT).toFixed(2)}-${(native[0] * VANITY_FIT).toFixed(2)} m)`);
        break;
      }
      case "counter":
      case "island":
      case "dishwasher": {
        // A lone dishwasher off any line: one dishwasher module against its wall.
        const side = it.back?.side ?? "N";
        const run: CabinetRun = { kind: "cabinetRun", use: "kitchen", ...cabinetFinish(cabinetsFor(it.room, "kitchen"), "kitchen"), modules: [{ type: "dishwasher", widthM: 0.6, upper: true }] };
        const [, , d] = cabinetRunSize(run);
        const [l0, l1] = along(it.box, side);
        const centre = standAt(side, it.back?.line ?? 0, !!it.back && it.back.dist <= SNAP_M, it.box, (l0 + l1) / 2, d);
        emit(it.index, cabinets(it.o.id, it.o.displayName, run, FACING[side], centre, 0.6, it.kind));
        break;
      }
    }
  }

  const objects = scene.objects.flatMap((o, i) => (items.some((it) => it.index === i) ? (replaced.get(i) ?? []) : [o]));
  return { scene: { ...scene, objects }, notes: [...notes], fixtures: summary };
}
