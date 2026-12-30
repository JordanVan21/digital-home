import { describe, expect, it } from "vitest";
import {
  assetById,
  createFixtureScene,
  fixtureId,
  roomShell,
  transformAt,
  type RoomShell,
  type SceneObject,
  type SceneSpec,
} from "@house/contracts";
import { applyOp, validateObject, type SceneContext } from "./operations";
import { diffScenes, resolveDraft } from "./resolve";

// A house view validates each piece against its own room (AGE-63): the house
// shell is the whole apartment, `roomOf` hands back the piece's room.
const left: RoomShell = {
  ...roomShell,
  id: fixtureId(700),
  floor: { polygonXZ: [[-2.6, -2.2], [0, -2.2], [0, 2.2], [-2.6, 2.2]], elevationY: 0 },
  walls: [],
  openings: [],
};
const right: RoomShell = {
  ...left,
  id: fixtureId(701),
  floor: { polygonXZ: [[0.12, -2.2], [2.6, -2.2], [2.6, 2.2], [0.12, 2.2]], elevationY: 0 },
};
const box = (id: number, x: number): SceneObject => ({
  id: fixtureId(id),
  assetId: null,
  displayName: `Box ${id}`,
  category: "table",
  dimensionsM: [0.6, 0.5, 0.6],
  locked: false,
  source: "user",
  placement: { support: "floor" },
  transform: transformAt(x, 0, 0),
});
const scene = (): SceneSpec => ({ ...createFixtureScene(), objects: [box(1, -1.2), box(2, 1.2)] });
const house: SceneContext = {
  room: { ...roomShell, walls: [], openings: [] },
  assets: assetById,
  roomId: createFixtureScene().roomId,
  roomOf: (o) => (o.id === fixtureId(1) ? left : right),
};

describe("SceneContext.roomOf", () => {
  it("checks bounds against the piece's own room, not the whole house", () => {
    const s = scene();
    expect(validateObject(s, s.objects[0], house).ok).toBe(true);
    // Into the other room: inside the house, outside its own room.
    const across = { ...s.objects[0], transform: transformAt(1.2, 1.2, 0) };
    const r = validateObject(s, across, house);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("OUT_OF_BOUNDS");
    // Without roomOf the same move is fine (single-room behaviour unchanged).
    expect(validateObject(s, across, { ...house, roomOf: undefined }).ok).toBe(true);
  });

  it("rejects a move across rooms and accepts one within the room", () => {
    const s = scene();
    const op = (x: number, z: number) => ({ type: "move" as const, objectId: fixtureId(1), transform: transformAt(x, z, 0) });
    expect(applyOp(s, op(1.2, 1.5), house).ok).toBe(false);
    expect(applyOp(s, op(1.2, 1.5), { ...house, roomOf: undefined }).ok).toBe(true);
    expect(applyOp(s, op(-0.8, 1.5), house).ok).toBe(true);
  });

  it("resolves a draft against each piece's own room", () => {
    const s = scene();
    const draft = { ...s, objects: [{ ...s.objects[0], transform: transformAt(-0.2, 0, 0) }, s.objects[1]] };
    const r = resolveDraft(s, draft, house);
    expect(r.ok).toBe(true);
    if (r.ok) {
      const x = r.scene.objects[0].transform.position[0];
      expect(x).toBeLessThanOrEqual(-0.3 + 1e-6);
    }
  });

  it("counts a change to per-room finishes as an appearance change", () => {
    const s = scene();
    const id = fixtureId(700);
    const a = { ...s, appearance: { byRoom: { [id]: { floorMaterial: "oak" } } } };
    const b = { ...s, appearance: { byRoom: { [id]: { floorMaterial: "tile-hex" } } } };
    expect(diffScenes(a, b).appearanceChanged).toBe(true);
    expect(diffScenes(a, structuredClone(a)).appearanceChanged).toBe(false);
  });
});
