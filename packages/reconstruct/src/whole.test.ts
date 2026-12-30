import { describe, expect, it } from "vitest";
import { RoomShellSchema } from "@house/contracts";
import { buildHouse } from "./assemble";
import { fountainPlazaA1 } from "./__fixtures__/fountainPlazaA1";
import { polygonArea } from "./geom";
import { wholeApartmentShell } from "./whole";

type Built = Extract<ReturnType<typeof buildHouse>, { ok: true }>;
const built = (() => {
  const out = buildHouse(fountainPlazaA1(), { sqft: 634, idSeed: "unit-1" });
  if (!out.ok) throw new Error(out.reason);
  return out as Built;
})();

describe("buildHouse outlines", () => {
  it("returns each room's traced outline in house metres, tiling the plan", () => {
    expect(Object.keys(built.outlinesXZ).sort()).toEqual(built.layout.rooms.map((r) => r.planRoomId).sort());
    const traced = Object.values(built.outlinesXZ).reduce((s, p) => s + polygonArea(p), 0);
    // Indoor + outdoor traced area ≥ the indoor area the scale was fitted to.
    expect(traced).toBeGreaterThanOrEqual(built.layout.scale.areaM2 - 1e-6);
  });
});

describe("wholeApartmentShell", () => {
  const whole = wholeApartmentShell(built, { id: "11111111-1111-4111-8111-111111111111" });

  it("is one valid RoomShell holding every room's walls and openings in house coordinates", () => {
    expect(RoomShellSchema.safeParse(whole.shell).success).toBe(true);
    expect(whole.shell.walls).toHaveLength(built.shells.reduce((s, sh) => s + sh.walls.length, 0));
    expect(whole.shell.openings).toHaveLength(built.shells.reduce((s, sh) => s + sh.openings.length, 0));
    const bedroom = built.layout.rooms.find((r) => r.planRoomId === "bedroom")!;
    const shell = built.shells.find((s) => s.id === bedroom.roomId)!;
    const w = shell.walls[0];
    const moved = whole.shell.walls.find((x) => x.id === w.id)!;
    expect(moved.fromXZ[0]).toBeCloseTo(w.fromXZ[0] + bedroom.placement.position[0], 6);
    expect(moved.fromXZ[1]).toBeCloseTo(w.fromXZ[1] + bedroom.placement.position[2], 6);
  });

  it("floors the union of the rooms' outlines", () => {
    const union = polygonArea(whole.shell.floor.polygonXZ);
    const traced = Object.values(built.outlinesXZ).reduce((s, p) => s + polygonArea(p), 0);
    expect(union).toBeCloseTo(traced, 1);
    expect(whole.notes).toEqual([]);
  });
});
