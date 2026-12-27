import { describe, expect, it } from "vitest";
import { HouseLayoutSchema, PlanIRSchema } from "./house";

const plan = {
  units: "plan_px",
  rooms: [
    { id: "a", type: "living", polygon: [[0, 0], [100, 0], [100, 100], [0, 100]], dims: { w_ft: 10, h_ft: 10 } },
    { id: "b", type: "bedroom", label: "Bedroom", polygon: [[100, 0], [200, 0], [200, 100], [100, 100]] },
  ],
  openings: [
    { kind: "door", roomIds: ["a", "b"], at: [100, 50], width_px: 30, swing: "in" },
    { kind: "door", roomIds: ["a"], at: [50, 0], width_px: 30 },
  ],
  fixtures: [{ kind: "toilet", roomId: "b", at: [150, 50] }],
  confidence: 0.7,
  notes: [],
};

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const layout = {
  version: 1,
  scale: { metersPerPx: 0.01, source: "dimension_labels", areaM2: 2, sqftHint: null },
  rooms: [
    { roomId: uuid(1), planRoomId: "a", name: "Living", type: "living", outdoor: false, areaM2: 1, placement: { position: [0, 0, 0], rotation: [0, 0, 0, 1] } },
    { roomId: uuid(2), planRoomId: "b", name: "Bedroom", type: "bedroom", outdoor: false, areaM2: 1, placement: { position: [1, 0, 0], rotation: [0, 0, 0, 1] } },
  ],
  connections: [{ roomA: uuid(1), roomB: uuid(2), kind: "door", openingA: uuid(3), openingB: uuid(4) }],
  sharedEdges: [{ roomA: uuid(1), roomB: uuid(2), kind: "wall", fromXZ: [0.5, -0.5], toXZ: [0.5, 0.5], wallA: uuid(5), wallB: uuid(6) }],
  entry: { roomId: uuid(1), openingId: uuid(7) },
  fixtures: [{ kind: "toilet", roomId: uuid(2), positionXZ: [0, 0] }],
  furniture: [],
  confidence: 0.7,
  notes: [],
};

describe("PlanIRSchema", () => {
  it("parses a two-room plan", () => {
    expect(PlanIRSchema.parse(plan).rooms).toHaveLength(2);
  });
  it("rejects confidence outside 0..1", () => {
    expect(PlanIRSchema.safeParse({ ...plan, confidence: 1.2 }).success).toBe(false);
  });
  it("rejects a polygon with fewer than 3 points", () => {
    const rooms = [{ ...plan.rooms[0], polygon: [[0, 0], [1, 1]] }, plan.rooms[1]];
    expect(PlanIRSchema.safeParse({ ...plan, rooms }).success).toBe(false);
  });
  it("rejects duplicate room ids and openings or fixtures naming unknown rooms", () => {
    expect(PlanIRSchema.safeParse({ ...plan, rooms: [plan.rooms[0], { ...plan.rooms[1], id: "a" }] }).success).toBe(false);
    expect(PlanIRSchema.safeParse({ ...plan, openings: [{ ...plan.openings[0], roomIds: ["a", "zz"] }] }).success).toBe(false);
    expect(PlanIRSchema.safeParse({ ...plan, fixtures: [{ kind: "sink", roomId: "zz", at: [0, 0] }] }).success).toBe(false);
  });
});

describe("PlanIRSchema edges", () => {
  it("accepts explicit wall/open edges and rejects unknown rooms or duplicate pairs", () => {
    expect(PlanIRSchema.safeParse({ ...plan, edges: [{ roomIds: ["a", "b"], kind: "wall" }] }).success).toBe(true);
    expect(PlanIRSchema.safeParse({ ...plan, edges: [{ roomIds: ["a", "zz"], kind: "open" }] }).success).toBe(false);
    expect(
      PlanIRSchema.safeParse({ ...plan, edges: [{ roomIds: ["a", "b"], kind: "wall" }, { roomIds: ["b", "a"], kind: "open" }] }).success,
    ).toBe(false);
    expect(PlanIRSchema.safeParse({ ...plan, edges: [{ roomIds: ["a", "a"], kind: "open" }] }).success).toBe(false);
  });
});

describe("HouseLayoutSchema", () => {
  it("parses a two-room layout", () => {
    expect(HouseLayoutSchema.parse(layout).rooms).toHaveLength(2);
  });
  it("rejects shared edges or connections naming unknown rooms", () => {
    expect(HouseLayoutSchema.safeParse({ ...layout, sharedEdges: [{ ...layout.sharedEdges[0], roomB: uuid(99) }] }).success).toBe(false);
    expect(HouseLayoutSchema.safeParse({ ...layout, connections: [{ ...layout.connections[0], roomA: uuid(99) }] }).success).toBe(false);
  });
});
