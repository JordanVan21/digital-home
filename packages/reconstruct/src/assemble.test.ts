import { describe, expect, it } from "vitest";
import { HouseLayoutSchema, RoomShellSchema, type PlanIR, type RoomShell } from "@house/contracts";
import { buildHouse } from "./assemble";
import { fountainPlazaA1 } from "./__fixtures__/fountainPlazaA1";

type Built = Extract<ReturnType<typeof buildHouse>, { ok: true }>;
const build = (plan: PlanIR, hints: { sqft?: number } = {}): Built => {
  const out = buildHouse(plan, hints);
  if (!out.ok) throw new Error(out.reason);
  return out;
};
const roomOf = (b: Built, planId: string) => {
  const room = b.layout.rooms.find((r) => r.planRoomId === planId);
  if (!room) throw new Error(`no room ${planId}`);
  const shell = b.shells.find((s) => s.id === room.roomId) as RoomShell;
  return { room, shell };
};
const bbox = (pts: [number, number][]) => {
  const xs = pts.map((p) => p[0]),
    zs = pts.map((p) => p[1]);
  return { x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs) };
};
/** Shell floor in house XZ. */
const houseFloor = (b: Built, planId: string): [number, number][] => {
  const { room, shell } = roomOf(b, planId);
  const [px, , pz] = room.placement.position;
  return shell.floor.polygonXZ.map(([x, z]) => [x + px, z + pz] as [number, number]);
};
const toHouse = (b: Built, roomId: string, p: [number, number]): [number, number] => {
  const pos = b.layout.rooms.find((r) => r.roomId === roomId)!.placement.position;
  return [p[0] + pos[0], p[1] + pos[2]];
};
const openingCentre = (b: Built, roomId: string, openingId: string): [number, number] => {
  const shell = b.shells.find((s) => s.id === roomId)!;
  const o = shell.openings.find((o) => o.id === openingId)!;
  const w = shell.walls.find((w) => w.id === o.wallId)!;
  const len = Math.hypot(w.toXZ[0] - w.fromXZ[0], w.toXZ[1] - w.fromXZ[1]);
  const t = (o.offsetM + o.widthM / 2) / len;
  return toHouse(b, roomId, [
    w.fromXZ[0] + (w.toXZ[0] - w.fromXZ[0]) * t,
    w.fromXZ[1] + (w.toXZ[1] - w.fromXZ[1]) * t,
  ]);
};
const reachable = (b: Built) => {
  const start = b.layout.entry?.roomId;
  const seen = new Set(start ? [start] : []);
  const queue = [...seen];
  while (queue.length) {
    const id = queue.shift()!;
    for (const c of b.layout.connections) {
      const other = c.roomA === id ? c.roomB : c.roomB === id ? c.roomA : null;
      if (other && !seen.has(other)) {
        seen.add(other);
        queue.push(other);
      }
    }
  }
  return seen;
};

describe("buildHouse on a Fountain Plaza A1-shaped 1-bed", () => {
  const b = build(fountainPlazaA1(), { sqft: 634 });

  it("builds one valid shell per room and a valid layout", () => {
    expect(b.shells).toHaveLength(12);
    for (const s of b.shells) expect(RoomShellSchema.safeParse(s).success).toBe(true);
    expect(HouseLayoutSchema.safeParse(b.layout).success).toBe(true);
  });

  it("scales from the dimension labels so the bedroom is about 2.95 × 3.58 m", () => {
    expect(b.layout.scale.source).toBe("dimension_labels");
    const { x0, x1, z0, z1 } = bbox(roomOf(b, "bedroom").shell.floor.polygonXZ);
    expect(x1 - x0).toBeCloseTo(2.95, 1);
    expect(z1 - z0).toBeCloseTo(3.58, 1);
    expect(Math.abs(x1 - x0 - 2.946) / 2.946).toBeLessThan(0.02);
    expect(Math.abs(z1 - z0 - 3.581) / 3.581).toBeLessThan(0.02);
  });

  it("centres each shell on its own origin (bounding-box centre)", () => {
    for (const s of b.shells) {
      const { x0, x1, z0, z1 } = bbox(s.floor.polygonXZ);
      expect(Math.abs(x0 + x1)).toBeLessThan(1e-3);
      expect(Math.abs(z0 + z1)).toBeLessThan(1e-3);
    }
  });

  it("makes shared walls exactly 0.12 m: interiors 0.12 m apart, both walls on the same centreline", () => {
    const bed = bbox(houseFloor(b, "bedroom"));
    const walk = bbox(houseFloor(b, "walkin"));
    expect(bed.z0 - walk.z1).toBeCloseTo(0.12, 4);
    const edge = b.layout.sharedEdges.find(
      (e) =>
        e.kind === "wall" &&
        [e.roomA, e.roomB].sort().join() ===
          [roomOf(b, "bedroom").room.roomId, roomOf(b, "walkin").room.roomId].sort().join(),
    )!;
    expect(edge.wallA && edge.wallB).toBeTruthy();
    const wallA = b.shells.find((s) => s.id === edge.roomA)!.walls.find((w) => w.id === edge.wallA)!;
    const wallB = b.shells.find((s) => s.id === edge.roomB)!.walls.find((w) => w.id === edge.wallB)!;
    expect(wallA.thicknessM).toBe(0.12);
    expect(wallB.thicknessM).toBe(0.12);
    const za = toHouse(b, edge.roomA, wallA.fromXZ)[1];
    const zb = toHouse(b, edge.roomB, wallB.fromXZ)[1];
    expect(za).toBeCloseTo(zb, 4);
    expect(za).toBeCloseTo((bed.z0 + walk.z1) / 2, 4);
  });

  it("leaves open-plan edges unwalled and marks them open", () => {
    const dining = roomOf(b, "dining").room.roomId;
    const living = roomOf(b, "living").room.roomId;
    const edge = b.layout.sharedEdges.find(
      (e) => [e.roomA, e.roomB].sort().join() === [dining, living].sort().join(),
    )!;
    expect(edge.kind).toBe("open");
    expect(edge.wallA).toBeUndefined();
    const d = bbox(houseFloor(b, "dining"));
    const l = bbox(houseFloor(b, "living"));
    expect(l.z0 - d.z1).toBeCloseTo(0, 3); // abutting, no gap (0.1 mm rounding)
    // No wall of the living room runs along that edge.
    const livingShell = roomOf(b, "living").shell;
    const onEdge = livingShell.walls.filter((w) => {
      const a = toHouse(b, living, w.fromXZ),
        c = toHouse(b, living, w.toXZ);
      return Math.abs(a[1] - l.z0) < 0.1 && Math.abs(c[1] - l.z0) < 0.1;
    });
    expect(onEdge).toHaveLength(0);
    expect(b.layout.connections.some((c) => c.kind === "open" && [c.roomA, c.roomB].includes(living))).toBe(true);
  });

  it("marks the patio outdoor, walled only where it meets the house", () => {
    const { room, shell } = roomOf(b, "patio");
    expect(room.outdoor).toBe(true);
    expect(roomOf(b, "living").room.outdoor).toBe(false);
    expect(shell.walls.length).toBeGreaterThanOrEqual(1);
    expect(shell.walls.length).toBeLessThanOrEqual(2); // living + bedroom sides
    expect(shell.openings.filter((o) => o.glazing)).toHaveLength(1); // the slider
  });

  it("mirrors each door onto both rooms, aligned in house space", () => {
    const doors = b.layout.connections.filter((c) => c.kind !== "open");
    expect(doors.length).toBe(7);
    for (const c of doors) {
      expect(c.openingA && c.openingB).toBeTruthy();
      const a = openingCentre(b, c.roomA, c.openingA!);
      const bb = openingCentre(b, c.roomB, c.openingB!);
      expect(Math.hypot(a[0] - bb[0], a[1] - bb[1])).toBeLessThan(0.01); // both on the shared centreline
    }
  });

  it("finds the entry door and reaches every room through openings", () => {
    expect(b.layout.entry?.roomId).toBe(roomOf(b, "entry").room.roomId);
    expect(reachable(b).size).toBe(12);
  });

  it("is within 15% of the listed area without an area warning", () => {
    const target = 634 * 0.09290304;
    expect(Math.abs(b.layout.scale.areaM2 - target) / target).toBeLessThan(0.15);
    expect(b.warnings.filter((w) => /sq ?ft/i.test(w))).toEqual([]);
  });

  it("carries fixtures and furniture into room-local metres", () => {
    expect(b.layout.fixtures).toHaveLength(9);
    const bath = roomOf(b, "bath").room.roomId;
    const tub = b.layout.fixtures.find((f) => f.kind === "tub")!;
    expect(tub.roomId).toBe(bath);
    const { x0 } = bbox(roomOf(b, "bath").shell.floor.polygonXZ);
    expect(tub.positionXZ[0] - x0).toBeLessThan(0.3); // against the left wall
    expect(b.layout.furniture[0].kind).toBe("bed");
  });

  it("is deterministic", () => {
    const again = build(fountainPlazaA1(), { sqft: 634 });
    expect(again.shells.map((s) => s.id)).toEqual(b.shells.map((s) => s.id));
    expect(again.layout).toEqual(b.layout);
  });
});

describe("prefers printed dimensions", () => {
  it("uses the labels over a conflicting sqft hint and notes the conflict", () => {
    const b = build(fountainPlazaA1(), { sqft: 900 });
    expect(b.layout.scale.source).toBe("dimension_labels");
    expect(b.warnings.some((w) => /sq ?ft/i.test(w) && /dimension/i.test(w))).toBe(true);
    const { x0, x1 } = bbox(roomOf(b, "bedroom").shell.floor.polygonXZ);
    expect(x1 - x0).toBeCloseTo(2.95, 1);
  });

  it("falls back to the sqft hint when no room is labelled, and records it", () => {
    const plan = fountainPlazaA1();
    for (const r of plan.rooms) delete r.dims;
    const b = build(plan, { sqft: 634 });
    expect(b.layout.scale.source).toBe("sqft");
    expect(b.layout.scale.areaM2).toBeCloseTo(634 * 0.09290304, 3);
  });

  it("warns when the area misses the sqft hint by more than 15%", () => {
    const b = build(fountainPlazaA1(), { sqft: 500 });
    expect(b.warnings.some((w) => /sq ?ft/i.test(w))).toBe(true);
  });

  it("fails without labels, a plan scale or a sqft hint", () => {
    const plan = fountainPlazaA1();
    for (const r of plan.rooms) delete r.dims;
    const out = buildHouse(plan, {});
    expect(out.ok).toBe(false);
  });
});

describe("rejects or repairs bad polygons", () => {
  const withRoom = (id: string, polygon: [number, number][]) => {
    const plan = fountainPlazaA1();
    plan.rooms.find((r) => r.id === id)!.polygon = polygon;
    return plan;
  };
  const valid = (b: Built) => {
    for (const s of b.shells) expect(RoomShellSchema.safeParse(s).success).toBe(true);
  };

  it("gives an overlap to the larger room", () => {
    // The walk-in pushes 30 px down into the bedroom.
    const b = build(withRoom("walkin", [[0, 470], [200, 470], [200, 602], [0, 602]]), { sqft: 634 });
    valid(b);
    expect(b.warnings.some((w) => /overlap/i.test(w))).toBe(true);
    const bed = bbox(houseFloor(b, "bedroom"));
    const walk = bbox(houseFloor(b, "walkin"));
    expect(bed.z0 - walk.z1).toBeCloseTo(0.12, 3); // bedroom kept its area, wall between them
  });

  it("closes small gaps between neighbours", () => {
    for (const gap of [3, 6]) {
      const b = build(withRoom("walkin", [[0, 470], [200, 470], [200, 572 - gap], [0, 572 - gap]]), { sqft: 634 });
      valid(b);
      expect(b.warnings.some((w) => /gap|merged/i.test(w))).toBe(true);
      const bed = bbox(houseFloor(b, "bedroom"));
      const walk = bbox(houseFloor(b, "walkin"));
      expect(bed.z0 - walk.z1).toBeCloseTo(0.12, 3);
    }
  });

  it("snaps nearly-axis edges and merges near-duplicate vertices", () => {
    const b = build(withRoom("bath", [[0, 250], [200, 252], [201, 470], [2, 470], [0, 471]]), { sqft: 634 });
    valid(b);
    const bath = bbox(houseFloor(b, "bath"));
    const walk = bbox(houseFloor(b, "walkin"));
    expect(walk.z0 - bath.z1).toBeCloseTo(0.12, 3);
    expect(bath.x1).toBeCloseTo(walk.x1, 3);
    expect(bath.x0).toBeCloseTo(walk.x0, 3);
    expect(roomOf(b, "bath").shell.floor.polygonXZ).toHaveLength(4);
  });

  it("repairs a slightly self-intersecting room by its convex hull", () => {
    // Two corners swapped near the bottom make a thin bow-tie.
    const b = build(withRoom("bath", [[0, 250], [200, 250], [200, 470], [0, 466], [3, 470]]), { sqft: 634 });
    valid(b);
    expect(b.warnings.some((w) => /self-intersect/i.test(w))).toBe(true);
  });

  it("rejects a badly self-intersecting room", () => {
    const out = buildHouse(withRoom("bath", [[0, 250], [200, 470], [200, 250], [0, 470]]), { sqft: 634 });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toMatch(/bath/i);
  });

  it("rejects a plan that fails the schema (non-closed room)", () => {
    const out = buildHouse(withRoom("bath", [[0, 250], [200, 250]]), { sqft: 634 });
    expect(out.ok).toBe(false);
  });
});

describe("reachability", () => {
  it("adds a door when a room has none, and says so", () => {
    const plan = fountainPlazaA1();
    plan.openings = plan.openings.filter((o) => !o.roomIds.includes("hvac"));
    const b = build(plan, { sqft: 634 });
    expect(reachable(b).size).toBe(12);
    const hvac = b.layout.rooms.find((r) => r.planRoomId === "hvac")!.roomId;
    expect(b.layout.connections.some((c) => c.inferred && [c.roomA, c.roomB].includes(hvac))).toBe(true);
    expect(b.warnings.some((w) => /HVAC/.test(w) && /door/i.test(w))).toBe(true);
  });
});

describe("explicit edges override the room-type default", () => {
  // Kitchen | Living side by side, bedroom along the bottom.
  const small = (edges: PlanIR["edges"]): PlanIR => ({
    units: "plan_px",
    rooms: [
      { id: "kitchen", type: "kitchen", polygon: [[0, 0], [300, 0], [300, 300], [0, 300]] },
      { id: "living", type: "living", polygon: [[300, 0], [700, 0], [700, 300], [300, 300]] },
      { id: "bedroom", type: "bedroom", polygon: [[0, 300], [700, 300], [700, 600], [0, 600]] },
    ],
    openings: [{ kind: "door", roomIds: ["living"], at: [500, 0], width_px: 90 }],
    fixtures: [],
    edges,
    confidence: 0.8,
    notes: [],
  });
  const edgeBetween = (b: Built, x: string, y: string) => {
    const ids = [x, y].map((p) => roomOf(b, p).room.roomId).sort().join();
    return b.layout.sharedEdges.filter((e) => [e.roomA, e.roomB].sort().join() === ids);
  };

  it("defaults kitchen/living to open and bedroom/living to a wall", () => {
    const b = build(small(undefined), { sqft: 450 });
    expect(edgeBetween(b, "kitchen", "living").map((e) => e.kind)).toEqual(["open"]);
    expect(edgeBetween(b, "bedroom", "living").map((e) => e.kind)).toEqual(["wall"]);
  });

  it("keeps both walls on an explicit wall between kitchen and living", () => {
    const b = build(small([{ roomIds: ["kitchen", "living"], kind: "wall" }]), { sqft: 450 });
    const [e] = edgeBetween(b, "kitchen", "living");
    expect(e.kind).toBe("wall");
    expect(e.wallA && e.wallB).toBeTruthy();
    expect(bbox(houseFloor(b, "living")).x0 - bbox(houseFloor(b, "kitchen")).x1).toBeCloseTo(0.12, 3);
  });

  it("removes both walls on an explicit open edge between bedroom and living", () => {
    const b = build(small([{ roomIds: ["bedroom", "living"], kind: "open" }]), { sqft: 450 });
    const [e] = edgeBetween(b, "bedroom", "living");
    expect(e.kind).toBe("open");
    expect(e.wallA).toBeUndefined();
    expect(e.wallB).toBeUndefined();
    expect(bbox(houseFloor(b, "bedroom")).z0 - bbox(houseFloor(b, "living")).z1).toBeCloseTo(0, 3);
    for (const s of b.shells) expect(RoomShellSchema.safeParse(s).success).toBe(true);
  });
});

describe("reachability is enforced", () => {
  // Living with the entry; a closet touching it along a 35 px (0.44 m) stub.
  const stub = (closet: [number, number][]): PlanIR => ({
    units: "plan_px",
    scale: { metersPerPx: 0.0125, source: "dimension_labels" },
    rooms: [
      { id: "living", type: "living", polygon: [[0, 0], [400, 0], [400, 300], [0, 300]] },
      { id: "closet", type: "closet", label: "Closet", polygon: closet },
    ],
    openings: [{ kind: "door", roomIds: ["living"], at: [200, 0], width_px: 80 }],
    fixtures: [],
    confidence: 0.8,
    notes: [],
  });

  it("infers a door on a shared edge shorter than 0.5 m but at least 0.3 m", () => {
    const b = build(stub([[400, 100], [460, 100], [460, 135], [400, 135]]));
    expect(b.layout.scale.source).toBe("plan");
    expect(reachable(b).size).toBe(2);
    expect(b.layout.connections.some((c) => c.inferred)).toBe(true);
  });

  it("connects a stranded patio through an inferred slider", () => {
    const plan = fountainPlazaA1();
    plan.openings = plan.openings.filter((o) => o.kind !== "slider");
    const b = build(plan, { sqft: 634 });
    expect(reachable(b).size).toBe(12);
    const patio = roomOf(b, "patio").room.roomId;
    const c = b.layout.connections.find((c) => c.inferred && [c.roomA, c.roomB].includes(patio))!;
    expect(c.kind).toBe("slider");
    expect(roomOf(b, "patio").shell.openings.filter((o) => o.glazing)).toHaveLength(1);
  });

  it("fails when a room touches nothing it could be reached through", () => {
    const out = buildHouse(stub([[500, 0], [560, 0], [560, 60], [500, 60]]), {});
    expect(out).toEqual({ ok: false, reason: "unreachable room: Closet" });
  });
});

describe("interior-traced plans (12 px partitions)", () => {
  // Same A1, but each room traced on its inner faces: every edge that isn't on
  // the outer boundary moves 6 px into its room, leaving 12 px partitions.
  const interiorTraced = (): PlanIR => {
    const plan = fountainPlazaA1();
    const exterior = (axis: 0 | 1, v: number) => (axis === 0 ? v === 0 || v === 544 : v === 0 || v === 900);
    for (const r of plan.rooms) {
      const xs = r.polygon.map((p) => p[0]), ys = r.polygon.map((p) => p[1]);
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
      r.polygon = r.polygon.map(([x, y], i, p) => {
        // Move a vertex coordinate inward when the edge through it on that axis is interior.
        const prev = p[(i - 1 + p.length) % p.length], next = p[(i + 1) % p.length];
        const vEdge = prev[0] === x || next[0] === x; // a vertical edge runs through x
        const hEdge = prev[1] === y || next[1] === y;
        let nx = x, ny = y;
        if (vEdge && !exterior(0, x)) nx = x + (inwardSign(r.polygon, i, 0) || (x < cx ? 6 : -6));
        if (hEdge && !exterior(1, y)) ny = y + (inwardSign(r.polygon, i, 1) || (y < cy ? 6 : -6));
        return [nx, ny];
      });
    }
    return plan;
  };
  /** ±6 toward the interior for the axis edge through vertex i (0 if none). */
  function inwardSign(p: [number, number][], i: number, axis: 0 | 1): number {
    const v = p[i];
    for (const j of [(i - 1 + p.length) % p.length, (i + 1) % p.length]) {
      const w = p[j];
      if (w[axis] !== v[axis]) continue;
      const other = axis === 0 ? 1 : 0;
      const mid: [number, number] = [0, 0];
      mid[axis] = v[axis] + 0.5;
      mid[other] = (v[other] + w[other]) / 2;
      return pointIn(mid, p) ? 6 : -6;
    }
    return 0;
  }
  function pointIn(q: [number, number], p: [number, number][]) {
    let inside = false;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++)
      if (p[i][1] > q[1] !== p[j][1] > q[1] && q[0] < ((p[j][0] - p[i][0]) * (q[1] - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0])
        inside = !inside;
    return inside;
  }

  it("collapses each partition to one shared 0.12 m wall and matches the centreline scale", () => {
    const plan = interiorTraced();
    expect(plan.rooms.find((r) => r.id === "bedroom")!.polygon[0]).toEqual([0, 578]);
    const centre = build(fountainPlazaA1(), { sqft: 634 });
    const b = build(plan, { sqft: 634 });
    for (const s of b.shells) expect(RoomShellSchema.safeParse(s).success).toBe(true);
    expect(b.warnings.some((w) => /12 px/.test(w))).toBe(true);
    const bed = bbox(houseFloor(b, "bedroom")), walk = bbox(houseFloor(b, "walkin"));
    expect(bed.z0 - walk.z1).toBeCloseTo(0.12, 3);
    const e = b.layout.sharedEdges.find(
      (e) => e.kind === "wall" && [e.roomA, e.roomB].sort().join() === [roomOf(b, "bedroom").room.roomId, roomOf(b, "walkin").room.roomId].sort().join(),
    )!;
    expect(e.wallA && e.wallB).toBeTruthy();
    expect(Math.abs(b.layout.scale.metersPerPx - centre.layout.scale.metersPerPx) / centre.layout.scale.metersPerPx).toBeLessThan(0.01);
    expect(b.layout.connections.filter((c) => c.kind !== "open" && !c.inferred)).toHaveLength(7);
  });

  it("still infers doors across collapsed partitions", () => {
    const plan = interiorTraced();
    plan.openings = plan.openings.filter((o) => !o.roomIds.includes("hvac"));
    const b = build(plan, { sqft: 634 });
    expect(reachable(b).size).toBe(12);
  });

  it("warns, with no upper cap, about a gap wider than a wall", () => {
    const plan = fountainPlazaA1();
    plan.rooms.find((r) => r.id === "walkin")!.polygon = [[0, 470], [200, 470], [200, 500], [0, 500]];
    const b = build(plan, { sqft: 634 });
    expect(b.warnings.some((w) => /72 px gap/.test(w) && /missing room|bad trace/.test(w))).toBe(true);
  });
});

describe("minor repairs are warned", () => {
  it("warns when a door is narrowed to fit its wall", () => {
    const plan = fountainPlazaA1();
    plan.openings.find((o) => o.roomIds.includes("hvac"))!.width_px = 200;
    const b = build(plan, { sqft: 634 });
    expect(b.warnings.some((w) => /narrowed|shifted/i.test(w))).toBe(true);
  });
});
