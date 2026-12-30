import {
  HouseLayoutSchema,
  OUTDOOR_ROOM_TYPES,
  PlanIRSchema,
  RoomShellSchema,
  type HouseLayout,
  type PlanIR,
  type RoomShell,
} from "@house/contracts";
import { cleanRooms, type Carve } from "./clean";
import { add, bbox, dist, mul, pointInPolygon, polygonArea, projectOnSegment, round, sub, type P } from "./geom";
import { hashString, stableUuid } from "./ids";
import { deriveScale, SQFT_TO_M2 } from "./scale";
import {
  axisInsets,
  buildShell,
  classifySides,
  pairKey,
  type BuiltShell,
  type ShellOpening,
  type Side,
} from "./shells";

// PlanIR (plan pixels) → HouseLayout + one RoomShell per room.
// Pipeline: validate → clean (clean.ts) → classify each edge as wall/open by
// neighbour → scale (scale.ts) → shells (shells.ts) → doors mirrored on both
// rooms, connections, entry and reachability.

export type BuildHints = {
  /** Listed floor area; the scale fallback and a sanity check. */
  sqft?: number;
  /**
   * Namespace for the generated UUIDs; defaults to a hash of the plan. Units
   * that share one plan image would otherwise get identical ids, so the
   * caller (Task 4) passes the listing unit id here.
   */
  idSeed?: string;
  /** Carve nested rooms out of their containers (default true). False is the pre-repair behaviour, kept for scoring. */
  carveNested?: boolean;
};
export type BuildResult =
  | {
      ok: true;
      layout: HouseLayout;
      shells: RoomShell[];
      warnings: string[];
      /** Each room's traced (wall-centreline) outline in house metres, by plan room id. */
      outlinesXZ: Record<string, [number, number][]>;
    }
  | { ok: false; reason: string };

/** Listed area and traced area may differ by this much before a warning. */
export const AREA_TOLERANCE = 0.15;
/** Width of a door (or slider, to an outdoor room) reconstruct adds to reach a stranded room. */
const INFERRED_DOOR_M = 0.8;
const INFERRED_SLIDER_M = 1.5;
/** Shortest shared wall an inferred door may go on. */
const INFERRED_MIN_EDGE_M = 0.3;
/** Wall bands up to this thick (interior-traced plans) collapse to one partition. */
export const PARTITION_M = 0.35;

const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function buildHouse(plan: PlanIR, hints: BuildHints = {}): BuildResult {
  const parsed = PlanIRSchema.safeParse(plan);
  if (!parsed.success)
    return { ok: false, reason: `Invalid plan: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
  const ir0 = parsed.data;
  const warnings: string[] = [];
  const name = new Map(ir0.rooms.map((r) => [r.id, r.label ?? titleCase(r.type)]));
  const nameOf = (id: string) => name.get(id) ?? id;

  // 1. Clean-up, in pixels. A provisional scale (labels, else plan, else sqft;
  // raw boxes, no wall insets) sizes the wall band that collapses to one partition.
  const provisional = deriveScale({
    rooms: ir0.rooms.map((r) => {
      const b = bbox(r.polygon);
      return { id: r.id, bboxPx: { w: b.x1 - b.x0, h: b.y1 - b.y0 }, insetM: { x: 0, y: 0 }, dims: r.dims };
    }),
    indoorAreaPx: ir0.rooms
      .filter((r) => !OUTDOOR_ROOM_TYPES.includes(r.type))
      .reduce((s, r) => s + Math.abs(polygonArea(r.polygon)), 0),
    sqft: hints.sqft,
    planScale: ir0.scale,
  });
  const cleaned = cleanRooms(
    ir0.rooms.map((r) => ({ id: r.id, name: nameOf(r.id), polygon: r.polygon })),
    { ...(provisional.ok ? { partitionPx: PARTITION_M / provisional.metersPerPx } : {}), carveNested: hints.carveNested },
  );
  if (!cleaned.ok) return { ok: false, reason: cleaned.reason };
  warnings.push(...cleaned.warnings);
  const polyPx = cleaned.polygons;
  for (const [id, n] of cleaned.names ?? []) name.set(id, n);
  const ir = applyCarves(ir0, cleaned.carves, polyPx, nameOf, warnings);
  /** Carved containers: printed dims measured the room as drawn, before the carve. */
  const carvedOuter = new Set(cleaned.carves.map((c) => c.outer));
  const outdoor = new Map(ir.rooms.map((r) => [r.id, OUTDOOR_ROOM_TYPES.includes(r.type)]));

  // 2. Walls vs open edges: an explicit PlanIR edge wins; otherwise a door
  // between two rooms means a wall, and open-plan types are open.
  const doorPairs = new Set(
    ir.openings.filter((o) => o.kind !== "window" && o.roomIds.length === 2).map((o) => pairKey(o.roomIds[0], o.roomIds[1])),
  );
  const sidesPx = classifySides(
    ir.rooms.map((r) => ({ id: r.id, type: r.type, outdoor: outdoor.get(r.id)!, polygon: polyPx.get(r.id)! })),
    doorPairs,
    new Map((ir.edges ?? []).map((e) => [pairKey(e.roomIds[0], e.roomIds[1]), e.kind])),
  );

  // 3. Scale.
  const indoorAreaPx = ir.rooms.filter((r) => !outdoor.get(r.id)).reduce((s, r) => s + polygonArea(polyPx.get(r.id)!), 0);
  const scale = deriveScale({
    rooms: ir.rooms.map((r) => {
      const b = bbox(carvedOuter.has(r.id) ? r.polygon : polyPx.get(r.id)!);
      return { id: r.id, name: nameOf(r.id), bboxPx: { w: b.x1 - b.x0, h: b.y1 - b.y0 }, insetM: axisInsets(sidesPx.get(r.id)!), dims: r.dims };
    }),
    indoorAreaPx,
    sqft: hints.sqft,
    planScale: ir.scale,
  });
  if (!scale.ok) return { ok: false, reason: scale.reason };
  warnings.push(...scale.warnings);
  const mpp = scale.metersPerPx;
  const areaM2 = indoorAreaPx * mpp * mpp;
  if (hints.sqft && scale.source !== "sqft") {
    const target = hints.sqft * SQFT_TO_M2;
    const off = (areaM2 - target) / target;
    if (Math.abs(off) > AREA_TOLERANCE) {
      const by = scale.source === "dimension_labels" ? "printed dimensions" : "plan's own scale";
      warnings.push(
        `The ${by} give ${Math.round(areaM2 / SQFT_TO_M2)} sq ft but the listing says ${hints.sqft} sq ft (${Math.round(off * 100)}%); kept the ${by}.`,
      );
    }
  }

  // 4. Into house metres, centred on the whole plan's bounding box.
  const all = bbox([...polyPx.values()].flat());
  const houseCentre: P = [((all.x0 + all.x1) / 2) * mpp, ((all.y0 + all.y1) / 2) * mpp];
  const toHouse = (p: readonly [number, number]): P => sub(mul([p[0], p[1]], mpp), houseCentre);
  const sides = new Map<string, Side[]>(
    [...sidesPx].map(([id, list]) => [id, list.map((s) => ({ ...s, a: toHouse(s.a), b: toHouse(s.b) }))]),
  );

  // 5. Ids.
  const seed = hints.idSeed ?? hashString(JSON.stringify(ir));
  const roomUuid = new Map(ir.rooms.map((r) => [r.id, stableUuid(seed, "room", r.id)]));
  const sourceId = stableUuid(seed, "plan");

  // 6. Openings per room; doors between rooms go on both.
  const openingsFor = new Map<string, ShellOpening[]>(ir.rooms.map((r) => [r.id, []]));
  const openingIds = ir.openings.map((o, k) => o.roomIds.map((rid) => stableUuid(seed, "opening", k, rid)));
  ir.openings.forEach((o, k) =>
    o.roomIds.forEach((rid, j) =>
      openingsFor.get(rid)!.push({ kind: o.kind, at: toHouse(o.at), widthM: o.width_px * mpp, id: openingIds[k][j] }),
    ),
  );

  const built = new Map<string, BuiltShell>();
  const build = (rid: string) =>
    built.set(
      rid,
      buildShell({
        id: roomUuid.get(rid)!,
        sourceId,
        sides: sides.get(rid)!,
        wallId: (i) => stableUuid(seed, "wall", rid, i),
        openings: openingsFor.get(rid)!,
      }),
    );
  ir.rooms.forEach((r) => build(r.id));

  // 7. Shared edges (house XZ, traced line), recorded once per pair and side.
  const order = new Map(ir.rooms.map((r, i) => [r.id, i]));
  const sharedEdges: HouseLayout["sharedEdges"] = [];
  const sharedSides: { a: string; b: string; kind: Side["kind"]; from: P; to: P }[] = [];
  for (const r of ir.rooms)
    sides.get(r.id)!.forEach((s, i) => {
      if (!s.neighbour || order.get(s.neighbour)! < order.get(r.id)!) return;
      const mid = mul(add(s.a, s.b), 0.5);
      const j = sides.get(s.neighbour)!.findIndex((t) => t.neighbour === r.id && dist(mul(add(t.a, t.b), 0.5), mid) < 1e-3);
      sharedSides.push({ a: r.id, b: s.neighbour, kind: s.kind, from: s.a, to: s.b });
      const wallA = built.get(r.id)!.wallBySide.get(i);
      const wallB = j >= 0 ? built.get(s.neighbour)!.wallBySide.get(j) : undefined;
      sharedEdges.push({
        roomA: roomUuid.get(r.id)!,
        roomB: roomUuid.get(s.neighbour)!,
        kind: s.kind,
        fromXZ: [round(s.a[0]), round(s.a[1])],
        toXZ: [round(s.b[0]), round(s.b[1])],
        ...(s.kind === "wall" && wallA ? { wallA } : {}),
        ...(s.kind === "wall" && wallB ? { wallB } : {}),
      });
    });

  // 8. Connections: doors placed on both rooms, then open edges.
  const connections: HouseLayout["connections"] = [];
  const dropped = new Set<string>();
  ir.openings.forEach((o, k) => {
    const placed = o.roomIds.map((rid, j) => built.get(rid)!.placed.get(openingIds[k][j]) === true);
    const what = o.roomIds.map(nameOf).join(" / ");
    if (o.roomIds.length === 1 || o.kind === "window") {
      o.roomIds.forEach((rid, j) => {
        if (!placed[j]) warnings.push(`A ${o.kind} in ${nameOf(rid)} isn't near any of its walls; dropped it.`);
      });
      return;
    }
    if (!placed[0] || !placed[1]) {
      warnings.push(`The ${o.kind} between ${what} isn't on a wall they share; dropped it.`);
      openingIds[k].forEach((id) => dropped.add(id));
      return;
    }
    connections.push({
      roomA: roomUuid.get(o.roomIds[0])!,
      roomB: roomUuid.get(o.roomIds[1])!,
      kind: o.kind === "slider" ? "slider" : "door",
      openingA: openingIds[k][0],
      openingB: openingIds[k][1],
      ...(o.swing ? { swing: o.swing } : {}),
    });
  });
  const openPairs = new Set<string>();
  for (const s of sharedSides)
    if (s.kind === "open" && !openPairs.has(pairKey(s.a, s.b))) {
      openPairs.add(pairKey(s.a, s.b));
      connections.push({ roomA: roomUuid.get(s.a)!, roomB: roomUuid.get(s.b)!, kind: "open", openingA: null, openingB: null });
    }
  if (dropped.size)
    for (const rid of ir.rooms.map((r) => r.id)) {
      openingsFor.set(rid, openingsFor.get(rid)!.filter((o) => !dropped.has(o.id)));
      build(rid);
    }

  // 9. Entry: the first exterior door that landed on a wall of an indoor room.
  let entry: HouseLayout["entry"] = null;
  ir.openings.forEach((o, k) => {
    const rid = o.roomIds[0];
    if (entry || o.kind !== "door" || o.roomIds.length !== 1 || outdoor.get(rid)) return;
    if (built.get(rid)!.placed.get(openingIds[k][0])) entry = { roomId: roomUuid.get(rid)!, openingId: openingIds[k][0] };
  });
  if (!entry) warnings.push("No entry door found; reachability is checked from the first indoor room.");

  // 10. Reachability: add a door on the longest shared wall to reach a stranded room.
  const planIdOf = new Map([...roomUuid].map(([pid, uid]) => [uid, pid]));
  const startRoom = entry
    ? planIdOf.get((entry as { roomId: string }).roomId)!
    : (ir.rooms.find((r) => !outdoor.get(r.id)) ?? ir.rooms[0]).id;
  const reached = () => {
    const seen = new Set([startRoom]);
    const queue = [startRoom];
    while (queue.length) {
      const id = queue.shift()!;
      for (const c of connections) {
        const a = planIdOf.get(c.roomA)!,
          b = planIdOf.get(c.roomB)!;
        const other = a === id ? b : b === id ? a : null;
        if (other && !seen.has(other)) {
          seen.add(other);
          queue.push(other);
        }
      }
    }
    return seen;
  };
  for (let progress = true; progress; ) {
    progress = false;
    const seen = reached();
    for (const r of ir.rooms) {
      if (seen.has(r.id)) continue;
      const best = sharedSides
        .filter((s) => s.kind === "wall" && (s.a === r.id ? seen.has(s.b) : s.b === r.id && seen.has(s.a)))
        .sort((x, y) => dist(y.from, y.to) - dist(x.from, x.to))[0];
      if (!best || dist(best.from, best.to) < INFERRED_MIN_EDGE_M) continue;
      const other = best.a === r.id ? best.b : best.a;
      const kind = outdoor.get(r.id) || outdoor.get(other) ? "slider" : "door";
      const len = dist(best.from, best.to);
      const width = Math.min(kind === "slider" ? INFERRED_SLIDER_M : INFERRED_DOOR_M, len - Math.min(0.1, len / 4));
      const at = mul(add(best.from, best.to), 0.5);
      const idR = stableUuid(seed, "inferred", r.id, other),
        idO = stableUuid(seed, "inferred", other, r.id);
      openingsFor.get(r.id)!.push({ kind, at, widthM: width, id: idR });
      openingsFor.get(other)!.push({ kind, at, widthM: width, id: idO });
      build(r.id);
      build(other);
      connections.push({ roomA: roomUuid.get(other)!, roomB: roomUuid.get(r.id)!, kind, openingA: idO, openingB: idR, inferred: true });
      warnings.push(`${nameOf(r.id)} had no way in; added a ${kind} from ${nameOf(other)}.`);
      progress = true;
      break;
    }
  }
  const seen = reached();
  ir.openings.forEach((o, k) => {
    const how = new Set(o.roomIds.map((rid, j) => built.get(rid)!.adjusted.get(openingIds[k][j])).filter(Boolean));
    if (how.size)
      warnings.push(`The ${o.kind} in ${o.roomIds.map(nameOf).join(" / ")} was ${[...how].join(" and ")} to fit its wall.`);
  });
  const stranded = ir.rooms.find((r) => !seen.has(r.id));
  if (stranded) return { ok: false, reason: `unreachable room: ${nameOf(stranded.id)}` };

  // 11. Validate every shell; never hand back one that isn't valid.
  const shells: RoomShell[] = [];
  for (const r of ir.rooms) {
    const shell = built.get(r.id)!.shell;
    if (polygonArea(shell.floor.polygonXZ) <= 0) return { ok: false, reason: `${nameOf(r.id)} is too thin for its walls.` };
    const check = RoomShellSchema.safeParse(shell);
    if (!check.success) return { ok: false, reason: `${nameOf(r.id)} doesn't make a valid room: ${check.error.issues[0].message}` };
    shells.push(shell);
  }

  // 12. Fixtures and furniture, in room-local metres.
  const local = (rid: string, at: readonly [number, number]): [number, number] => {
    const p = sub(toHouse(at), built.get(rid)!.centre);
    return [round(p[0]), round(p[1])];
  };
  const size = (s?: [number, number]) => (s ? { sizeM: [round(s[0] * mpp), round(s[1] * mpp)] as [number, number] } : {});
  const fixtures = ir.fixtures.map((f) => ({ kind: f.kind, roomId: roomUuid.get(f.roomId)!, positionXZ: local(f.roomId, f.at), ...size(f.size_px) }));
  // Image clockwise (y down) is a negative yaw about +Y (AGENTS.md: Ry maps +X to (cos, −sin)).
  const furniture = (ir.furniture ?? []).map((f) => ({
    kind: f.kind,
    roomId: roomUuid.get(f.roomId)!,
    positionXZ: local(f.roomId, f.at),
    ...size(f.size_px),
    ...(f.rotation_deg !== undefined ? { rotationY: round((-f.rotation_deg * Math.PI) / 180, 1e-6) } : {}),
  }));

  const layout: HouseLayout = {
    version: 1,
    scale: { metersPerPx: mpp, source: scale.source, areaM2: round(areaM2), sqftHint: hints.sqft ?? null },
    rooms: ir.rooms.map((r) => {
      const b = built.get(r.id)!;
      return {
        roomId: roomUuid.get(r.id)!,
        planRoomId: r.id,
        name: nameOf(r.id),
        type: r.type,
        outdoor: outdoor.get(r.id)!,
        areaM2: round(b.areaM2),
        placement: { position: [round(b.centre[0]), 0, round(b.centre[1])], rotation: [0, 0, 0, 1] },
      };
    }),
    connections,
    sharedEdges,
    entry,
    fixtures,
    furniture,
    confidence: ir.confidence,
    notes: [...ir.notes, ...warnings],
  };
  const check = HouseLayoutSchema.safeParse(layout);
  if (!check.success) return { ok: false, reason: `Layout failed validation: ${check.error.issues[0].message}` };
  const outlinesXZ = Object.fromEntries(
    ir.rooms.map((r) => [r.id, polyPx.get(r.id)!.map((p) => toHouse(p)).map(([x, z]) => [round(x), round(z)] as [number, number])]),
  );
  return { ok: true, layout, shells, warnings, outlinesXZ };
}

/**
 * Folds clean-up's carves back into the plan: container parts become rooms of
 * the container's type, and openings, fixtures and furniture tagged with the
 * container move to whichever part (or carved room) they now sit in or on.
 * Explicit edges naming the container also apply to its parts.
 */
function applyCarves(ir: PlanIR, carves: Carve[], polys: Map<string, P[]>, nameOf: (id: string) => string, warnings: string[]): PlanIR {
  if (!carves.length) return ir;
  const family = new Map<string, Set<string>>();
  for (const c of carves) {
    const f = family.get(c.outer) ?? new Set([c.outer]);
    [c.inner, ...c.pieces].forEach((id) => f.add(id));
    family.set(c.outer, f);
  }
  const typeOf = new Map(ir.rooms.map((r) => [r.id, r.type]));
  const rooms: PlanIR["rooms"] = [
    ...ir.rooms,
    ...carves.flatMap((c) => c.pieces.map((id) => ({ id, type: typeOf.get(c.outer)!, label: nameOf(id), polygon: polys.get(id)! }))),
  ];
  const boundaryDist = (id: string, q: P) => {
    const p = polys.get(id)!;
    return Math.min(...p.map((a, i) => projectOnSegment(q, a, p[(i + 1) % p.length]).distance));
  };
  const moved = new Map<string, number>();
  const note = (from: string, to: string) => moved.set(`${from}>${to}`, (moved.get(`${from}>${to}`) ?? 0) + 1);
  /** On a wall: the family member whose outline is nearest. */
  const onWall = (id: string, at: P, exclude: string[]) => {
    const f = family.get(id);
    if (!f) return id;
    const best = [...f].filter((m) => !exclude.includes(m)).sort((x, y) => boundaryDist(x, at) - boundaryDist(y, at))[0];
    if (!best || best === id || boundaryDist(best, at) >= boundaryDist(id, at) - 1) return id;
    note(id, best);
    return best;
  };
  /** In a room: the family member it sits inside. */
  const within = (id: string, at: P) => {
    const f = family.get(id);
    if (!f || pointInPolygon(at, polys.get(id)!)) return id;
    const best = [...f].find((m) => pointInPolygon(at, polys.get(m)!));
    if (!best) return id;
    note(id, best);
    return best;
  };
  const openings = ir.openings.map((o) => {
    const at: P = [o.at[0], o.at[1]];
    return { ...o, roomIds: o.roomIds.map((rid) => onWall(rid, at, o.roomIds.filter((x) => x !== rid))) };
  });
  const fixtures = ir.fixtures.map((f) => ({ ...f, roomId: within(f.roomId, [f.at[0], f.at[1]]) }));
  const furniture = ir.furniture?.map((f) => ({ ...f, roomId: within(f.roomId, [f.at[0], f.at[1]]) }));
  const edges = [...(ir.edges ?? [])];
  const has = new Set(edges.map((e) => pairKey(e.roomIds[0], e.roomIds[1])));
  for (const c of carves)
    for (const e of ir.edges ?? [])
      for (const [k, other] of [[0, 1], [1, 0]] as const)
        if (e.roomIds[k] === c.outer)
          for (const piece of c.pieces) {
            const key = pairKey(piece, e.roomIds[other]);
            if (piece === e.roomIds[other] || has.has(key)) continue;
            has.add(key);
            edges.push({ roomIds: [piece, e.roomIds[other]], kind: e.kind });
          }
  for (const [k, n] of moved) {
    const [from, to] = k.split(">");
    warnings.push(`Moved ${n} item(s) or opening(s) tagged ${nameOf(from)} onto ${nameOf(to)}, where they sit after the carve.`);
  }
  return { ...ir, rooms, openings, fixtures, ...(furniture ? { furniture } : {}), ...(ir.edges || edges.length ? { edges } : {}) };
}
