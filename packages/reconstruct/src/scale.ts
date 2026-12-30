import { median } from "./geom";

// Metres per plan pixel. Printed dimension labels win (median over labelled
// rooms); then the plan's own scale; then fitting the indoor area to the
// listing's sqft. The area check against sqft happens in assemble.

export const FT_TO_M = 0.3048;
export const SQFT_TO_M2 = FT_TO_M * FT_TO_M;
/** A labelled room whose scale is this far from the median gets a warning. */
const OUTLIER = 0.2;

export type ScaleRoom = {
  id: string;
  name?: string;
  /** Traced (wall-centreline) bounding box, pixels. */
  bboxPx: { w: number; h: number };
  /** How much the interior is smaller than the traced box along x and y, metres (walls). */
  insetM: { x: number; y: number };
  dims?: { w_ft: number; h_ft: number };
};
export type ScaleInput = {
  rooms: ScaleRoom[];
  indoorAreaPx: number;
  sqft?: number;
  planScale?: { metersPerPx: number; source: "dimension_labels" | "sqft" };
};
export type ScaleResult =
  | { ok: true; metersPerPx: number; source: "dimension_labels" | "sqft" | "plan"; warnings: string[] }
  | { ok: false; reason: string };

const spread = (a: number, b: number) => Math.abs(a - b) / Math.max(a, b);

export function deriveScale(input: ScaleInput): ScaleResult {
  const warnings: string[] = [];
  const perRoom: { room: ScaleRoom; values: number[] }[] = [];
  for (const room of input.rooms) {
    if (!room.dims || room.bboxPx.w <= 0 || room.bboxPx.h <= 0) continue;
    // Labels measure the interior; the traced box runs on wall centrelines.
    const w = room.dims.w_ft * FT_TO_M,
      h = room.dims.h_ft * FT_TO_M;
    const direct = [(w + room.insetM.x) / room.bboxPx.w, (h + room.insetM.y) / room.bboxPx.h];
    const swapped = [(h + room.insetM.x) / room.bboxPx.w, (w + room.insetM.y) / room.bboxPx.h];
    const useSwapped = spread(swapped[0], swapped[1]) < spread(direct[0], direct[1]) / 2 && spread(direct[0], direct[1]) > 0.05;
    if (useSwapped) warnings.push(`${room.name ?? room.id}: its dimension label looks swapped (w × h); paired it the way it fits.`);
    perRoom.push({ room, values: useSwapped ? swapped : direct });
  }
  if (perRoom.length) {
    const metersPerPx = median(perRoom.flatMap((r) => r.values));
    for (const { room, values } of perRoom) {
      const worst = Math.max(...values.map((v) => spread(v, metersPerPx)));
      if (worst > OUTLIER)
        warnings.push(
          `${room.name ?? room.id}: its dimension label disagrees with the others by ${Math.round(worst * 100)}%; outvoted by the median.`,
        );
    }
    return { ok: true, metersPerPx, source: "dimension_labels", warnings };
  }
  if (input.planScale) return { ok: true, metersPerPx: input.planScale.metersPerPx, source: "plan", warnings };
  if (input.sqft && input.indoorAreaPx > 0)
    return { ok: true, metersPerPx: Math.sqrt((input.sqft * SQFT_TO_M2) / input.indoorAreaPx), source: "sqft", warnings };
  return { ok: false, reason: "No scale: no room has printed dimensions, the plan gives no scale and there's no sqft hint." };
}
