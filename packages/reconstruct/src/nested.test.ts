import { describe, expect, it } from "vitest";
import { HouseLayoutSchema, RoomShellSchema, type PlanIR, type RoomShell } from "@house/contracts";
import { buildHouse } from "./assemble";
import { cleanRooms } from "./clean";
import { polygonArea } from "./geom";

// Nested-room repair ("carve it out"). Models sometimes trace an open zone or a
// closet *inside* a bigger room (Task 3: Mill Creek, Woodland 1x1, Lincoln
// Glen). Clean-up subtracts the inner room from the outer one and keeps both.

const rect = (x0: number, y0: number, x1: number, y1: number): [number, number][] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];
const okClean = (out: ReturnType<typeof cleanRooms>) => {
  if (!out.ok) throw new Error(out.reason);
  return out;
};
type Built = Extract<ReturnType<typeof buildHouse>, { ok: true }>;
const build = (plan: PlanIR, sqft: number): Built => {
  const out = buildHouse(plan, { sqft });
  if (!out.ok) throw new Error(out.reason);
  return out;
};
const roomOf = (b: Built, planId: string) => {
  const room = b.layout.rooms.find((r) => r.planRoomId === planId);
  if (!room) throw new Error(`no room ${planId}`);
  return { room, shell: b.shells.find((s) => s.id === room.roomId) as RoomShell };
};
const edgeKinds = (b: Built, x: string, y: string) => {
  const ids = [x, y].map((p) => roomOf(b, p).room.roomId).sort().join();
  return b.layout.sharedEdges.filter((e) => [e.roomA, e.roomB].sort().join() === ids).map((e) => e.kind);
};
const connection = (b: Built, x: string, y: string) => {
  const ids = [x, y].map((p) => roomOf(b, p).room.roomId).sort().join();
  return b.layout.connections.filter((c) => [c.roomA, c.roomB].sort().join() === ids);
};
const valid = (b: Built) => {
  for (const s of b.shells) expect(RoomShellSchema.safeParse(s).success).toBe(true);
  expect(HouseLayoutSchema.safeParse(b.layout).success).toBe(true);
};

describe("cleanRooms carves a nested room out of its container", () => {
  it("turns the container into an L when the inner room sits in its corner", () => {
    const out = okClean(cleanRooms([
      { id: "living", name: "Living / Dining", polygon: rect(0, 0, 400, 300) },
      { id: "kitchen", name: "Kitchen", polygon: rect(250, 150, 400, 300) },
    ]));
    expect(out.polygons.get("kitchen")).toEqual(rect(250, 150, 400, 300));
    const living = out.polygons.get("living")!;
    expect(living).toHaveLength(6);
    expect(polygonArea(living)).toBeCloseTo(400 * 300 - 150 * 150);
    expect(out.carves).toEqual([{ outer: "living", inner: "kitchen", pieces: [] }]);
    expect(out.warnings.some((w) => /Kitchen/.test(w) && /inside Living \/ Dining/.test(w) && /carved/i.test(w))).toBe(true);
  });

  it("carves a room that is at least 90% inside, leaving its outside part alone", () => {
    // 20 px of the kitchen's 300 px width pokes out past the living room's left wall (93% inside).
    const out = okClean(cleanRooms([
      { id: "living", polygon: rect(100, 0, 600, 400) },
      { id: "kitchen", polygon: rect(80, 200, 380, 400) },
    ]));
    expect(out.carves.map((c) => c.inner)).toEqual(["kitchen"]);
    expect(polygonArea(out.polygons.get("living")!)).toBeCloseTo(500 * 400 - 280 * 200);
  });

  it("still trims (not carves) a room that is less than 90% inside", () => {
    const out = okClean(cleanRooms([
      { id: "living", polygon: rect(0, 0, 400, 300) },
      { id: "closet", polygon: rect(350, 0, 450, 100) }, // half inside
    ]));
    expect(out.carves).toEqual([]);
    expect(out.polygons.get("living")).toEqual(rect(0, 0, 400, 300));
    expect(polygonArea(out.polygons.get("closet")!)).toBeCloseTo(50 * 100);
  });

  it("snaps the inner room onto a container wall within a wall's thickness, so no sliver is left", () => {
    // The closet stops 8 px short of the bedroom's right and bottom walls.
    const out = okClean(cleanRooms(
      [
        { id: "bedroom", polygon: rect(0, 0, 300, 300) },
        { id: "closet", polygon: rect(200, 220, 292, 292) },
      ],
      { partitionPx: 12 },
    ));
    expect(out.polygons.get("closet")).toEqual(rect(200, 220, 300, 300));
    expect(out.polygons.get("bedroom")).toHaveLength(6);
  });

  it("moves a free-floating inner room out to the nearest container wall (no holes)", () => {
    const out = okClean(cleanRooms([
      { id: "bedroom", name: "Bedroom", polygon: rect(0, 0, 400, 400) },
      { id: "closet", name: "Closet", polygon: rect(300, 100, 360, 200) }, // 40 px from the right wall
    ]));
    expect(out.polygons.get("closet")).toEqual(rect(300, 100, 400, 200));
    expect(polygonArea(out.polygons.get("bedroom")!)).toBeCloseTo(400 * 400 - 100 * 100);
    expect(out.warnings.some((w) => /Closet/.test(w) && /nearest wall/i.test(w))).toBe(true);
  });

  it("splits the container when the carve cuts it in two, keeping each part as a room", () => {
    // A hall traced right across the living room.
    const out = okClean(cleanRooms([
      { id: "living", name: "Living", polygon: rect(0, 0, 400, 500) },
      { id: "hall", name: "Hall", polygon: rect(0, 200, 400, 300) },
    ]));
    const [carve] = out.carves;
    expect(carve.pieces).toHaveLength(1);
    const a = polygonArea(out.polygons.get("living")!),
      b = polygonArea(out.polygons.get(carve.pieces[0])!);
    expect(a + b).toBeCloseTo(400 * 400);
    expect(out.names?.get(carve.pieces[0])).toBe("Living (part 2)");
    expect(out.warnings.some((w) => /split/i.test(w))).toBe(true);
  });

  it("can be turned off, and then rejects the nested room as before", () => {
    const out = cleanRooms(
      [{ id: "bedroom", polygon: rect(0, 0, 300, 300) }, { id: "closet", polygon: rect(200, 200, 300, 300) }],
      { carveNested: false },
    );
    expect(out.ok).toBe(false);
  });
});

// Mill Creek "Kipling"-like: Claude traced Living / Dining across the kitchen
// corner and the kitchen again on top (and edges: none).
const openKitchen = (edges?: PlanIR["edges"]): PlanIR => ({
  units: "plan_px",
  rooms: [
    { id: "r1", type: "living", label: "Living / Dining", polygon: [[42, 557], [750, 557], [750, 735], [1140, 735], [1140, 1105], [42, 1105]] },
    { id: "r2", type: "kitchen", label: "Kitchen", polygon: [[750, 735], [1140, 735], [1140, 1105], [750, 1105]] },
    { id: "r3", type: "bedroom", label: "Bedroom", polygon: rect(263, 5, 888, 557) },
    { id: "r7", type: "bathroom", label: "Bath", polygon: rect(888, 300, 1143, 733) },
  ],
  openings: [
    { kind: "door", roomIds: ["r3", "r1"], at: [670, 557], width_px: 90 },
    { kind: "door", roomIds: ["r7", "r3"], at: [888, 420], width_px: 90 },
    { kind: "door", roomIds: ["r1"], at: [400, 1105], width_px: 100 },
    // An exterior window the model pinned on Living / Dining but drawn on the kitchen's wall.
    { kind: "window", roomIds: ["r1"], at: [1140, 900], width_px: 120 },
  ],
  fixtures: [
    { kind: "fridge", roomId: "r2", at: [1075, 790], size_px: [100, 90] },
    { kind: "sink", roomId: "r1", at: [1085, 950], size_px: [60, 80] }, // labelled Living, sits in the kitchen
  ],
  edges,
  confidence: 0.7,
  notes: [],
});

describe("buildHouse: an open kitchen traced inside Living / Dining", () => {
  const plan = openKitchen();

  it("builds, keeps both rooms, and leaves Living / Dining an L-shape", () => {
    const b = build(plan, 544);
    valid(b);
    expect(b.layout.rooms.map((r) => r.planRoomId).sort()).toEqual(["r1", "r2", "r3", "r7"]);
    expect(roomOf(b, "r1").shell.floor.polygonXZ).toHaveLength(6);
    expect(b.warnings.some((w) => /Kitchen lay inside Living \/ Dining/.test(w))).toBe(true);
  });

  it("defaults the carved edge to open, unwalled", () => {
    const b = build(plan, 544);
    expect(new Set(edgeKinds(b, "r1", "r2"))).toEqual(new Set(["open"]));
    expect(connection(b, "r1", "r2").map((c) => c.kind)).toEqual(["open"]);
  });

  it("lets an explicit PlanIR edge win", () => {
    const walled = { ...plan, edges: [{ roomIds: ["r1", "r2"] as [string, string], kind: "wall" as const }] };
    const b = build(walled, 544);
    expect(new Set(edgeKinds(b, "r1", "r2"))).toEqual(new Set(["wall"]));
    expect(connection(b, "r1", "r2").every((c) => c.inferred)).toBe(true);
  });

  it("moves items and exterior openings that now fall in the kitchen onto the kitchen", () => {
    const b = build(plan, 544);
    const kitchen = roomOf(b, "r2");
    expect(b.layout.fixtures.filter((f) => f.roomId === kitchen.room.roomId).map((f) => f.kind).sort()).toEqual(["fridge", "sink"]);
    expect(kitchen.shell.openings.some((o) => o.kind === "window")).toBe(true);
  });
});

// Woodland 1x1-like: a closet traced in the bedroom's corner, entered by a slider.
const closetInBedroom = (withDoor: boolean): PlanIR => ({
  units: "plan_px",
  rooms: [
    { id: "r1", type: "bedroom", label: "Bedroom", polygon: rect(339, 310, 540, 568) },
    { id: "r2", type: "living", label: "Living", polygon: rect(540, 310, 818, 568) },
    { id: "r3", type: "closet", label: "Closet", polygon: rect(435, 502, 540, 568) },
  ],
  openings: [
    { kind: "door", roomIds: ["r2"], at: [700, 568], width_px: 40 },
    { kind: "door", roomIds: ["r1", "r2"], at: [540, 400], width_px: 40 },
    ...(withDoor ? [{ kind: "slider" as const, roomIds: ["r1", "r3"], at: [490, 502] as [number, number], width_px: 50 }] : []),
  ],
  fixtures: [],
  confidence: 0.7,
  notes: [],
});

describe("buildHouse: a closet traced inside the bedroom", () => {
  it("builds with the closet walled off and its slider on the new shared wall", () => {
    const b = build(closetInBedroom(true), 400);
    valid(b);
    expect(b.layout.rooms).toHaveLength(3);
    expect(roomOf(b, "r1").shell.floor.polygonXZ).toHaveLength(6);
    expect(new Set(edgeKinds(b, "r1", "r3"))).toEqual(new Set(["wall"]));
    const [c] = connection(b, "r1", "r3");
    expect(c.kind).toBe("slider");
    expect(c.inferred).toBeUndefined();
    expect(b.warnings.some((w) => /Closet lay inside Bedroom/.test(w))).toBe(true);
  });

  it("infers the closet door when the plan gives none", () => {
    const b = build(closetInBedroom(false), 400);
    valid(b);
    const [c] = connection(b, "r1", "r3");
    expect(c).toMatchObject({ kind: "door", inferred: true });
  });

  it("keeps a laundry, bath or utility room walled too", () => {
    for (const type of ["laundry", "bathroom", "utility"] as const) {
      const plan = closetInBedroom(true);
      plan.rooms[2].type = type;
      const b = build(plan, 400);
      expect(new Set(edgeKinds(b, "r1", "r3"))).toEqual(new Set(["wall"]));
    }
  });
});

describe("buildHouse: a container split in two by the carve", () => {
  it("adds the second part as its own room and keeps every room reachable", () => {
    const plan: PlanIR = {
      units: "plan_px",
      rooms: [
        { id: "living", type: "living", label: "Living", polygon: rect(0, 0, 400, 500) },
        { id: "hall", type: "hall", label: "Hall", polygon: rect(0, 200, 400, 300) },
      ],
      openings: [
        { kind: "door", roomIds: ["living"], at: [200, 0], width_px: 80 },
        { kind: "window", roomIds: ["living"], at: [200, 500], width_px: 100 },
      ],
      fixtures: [],
      confidence: 0.6,
      notes: [],
    };
    const b = build(plan, 400);
    valid(b);
    expect(b.layout.rooms.map((r) => r.name).sort()).toEqual(["Hall", "Living", "Living (part 2)"]);
    const part2 = b.layout.rooms.find((r) => r.name === "Living (part 2)")!;
    const shell = b.shells.find((s) => s.id === part2.roomId)!;
    expect(shell.openings.some((o) => o.kind === "window")).toBe(true);
    expect(b.layout.connections.filter((c) => c.kind === "open")).toHaveLength(2);
  });
});
