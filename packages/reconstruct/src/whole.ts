import { RoomShellSchema, type RoomShell } from "@house/contracts";
import type { BuildResult } from "./assemble";
import { rectilinearBoolean } from "./clean";
import { bbox, isRectilinear, polygonArea, round, type P } from "./geom";
import { CEILING_M } from "./shells";

// One RoomShell for the whole apartment, so the editor (which opens one room
// at a time) can show the plan as a whole: the floor is the union of the
// rooms' traced outlines, and every room's walls and openings are moved from
// room-local into house coordinates (house origin = plan centre). Two rooms
// sharing a wall each keep theirs, as in the per-room shells.

type Built = Extract<BuildResult, { ok: true }>;

export function wholeApartmentShell(built: Built, opts: { id: string }): { shell: RoomShell; notes: string[] } {
  const notes: string[] = [];
  const outlines = Object.values(built.outlinesXZ).map((p) => p.map(([x, z]) => [x, z] as P));
  const floor = unionFloor(outlines, notes);
  const placement = new Map(built.layout.rooms.map((r) => [r.roomId, r.placement.position]));
  const walls: RoomShell["walls"] = [];
  const openings: RoomShell["openings"] = [];
  for (const shell of built.shells) {
    const [px, , pz] = placement.get(shell.id)!;
    const at = (p: readonly [number, number]): [number, number] => [round(p[0] + px), round(p[1] + pz)];
    for (const w of shell.walls) walls.push({ ...w, fromXZ: at(w.fromXZ), toXZ: at(w.toXZ) });
    openings.push(...shell.openings);
  }
  const shell: RoomShell = {
    id: opts.id,
    sourceScanId: built.shells[0].sourceScanId,
    coordinateVersion: 1,
    floor: { polygonXZ: floor.map(([x, z]) => [round(x), round(z)]), elevationY: 0 },
    walls,
    openings,
    ceilingHeightM: CEILING_M,
  };
  const check = RoomShellSchema.safeParse(shell);
  if (!check.success) throw new Error(`whole-apartment shell is invalid: ${check.error.issues[0].message}`);
  return { shell, notes };
}

/** Union of rectilinear outlines; the largest piece, holes filled. Falls back to the bounding box. */
function unionFloor(outlines: P[][], notes: string[]): P[] {
  const box = () => {
    const b = bbox(outlines.flat());
    return [[b.x0, b.y0], [b.x1, b.y0], [b.x1, b.y1], [b.x0, b.y1]] as P[];
  };
  if (!outlines.every(isRectilinear)) {
    notes.push("Some rooms aren't rectilinear; the whole-apartment floor is the plan's bounding box.");
    return box();
  }
  // Grow one piece; an outline that doesn't touch it yet waits for a room that links them.
  let acc = outlines[0];
  let pending = outlines.slice(1);
  let holes = false;
  while (pending.length) {
    const waiting: P[][] = [];
    for (const next of pending) {
      const loops = rectilinearBoolean(acc, next, (a, b) => a || b).loops;
      const outers = loops.filter((l) => polygonArea(l) > 0);
      if (outers.length !== 1) {
        waiting.push(next);
        continue;
      }
      holes ||= loops.some((l) => polygonArea(l) < 0);
      acc = outers[0];
    }
    if (waiting.length === pending.length) {
      notes.push("Rooms don't all touch; the whole-apartment floor is the plan's bounding box.");
      return box();
    }
    pending = waiting;
  }
  if (holes) notes.push("The rooms enclose a gap; the whole-apartment floor covers it.");
  return acc;
}
