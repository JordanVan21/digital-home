// AGE-64 spike: the vision call that finds clean surface patches in ONE listing photo.
// The model gets the photo (long side SEND_PX) and returns, per surface type it sees, the
// 4 image-space corners of the largest clean patch, a confidence, the material, and a guess
// at the patch's real-world size (for texture scale). Zod-validated; quads that fall
// outside the image or are degenerate are dropped (and listed), never silently kept.
import { z } from "zod";
import { dropNulls, extractJson } from "../models";
import { foreshortening, homography, type Pt } from "./homography";

export const TEX_PROMPT_VERSION = "t2";
/** Long side of the image the model sees (Claude downsamples beyond ~1568 px anyway). */
export const SEND_PX = 1568;
export const SURFACE_TYPES = ["floor", "wall", "cabinet_front", "countertop", "backsplash", "tile_wall"] as const;
export type SurfaceType = (typeof SURFACE_TYPES)[number];

const pt = z.tuple([z.number().finite(), z.number().finite()]);
export const SurfaceSchema = z.object({
  type: z.enum(SURFACE_TYPES),
  /** TL, TR, BR, BL of the patch as it lies on the surface (see prompt), image pixels. */
  quad: z.tuple([pt, pt, pt, pt]),
  confidence: z.number().min(0).max(1),
  material: z.string(),
  /** Real-world width x height of the patch, metres (model's estimate). */
  sizeM: z.tuple([z.number().positive(), z.number().positive()]).optional(),
  notes: z.string().optional(),
});
export const SurfaceReplySchema = z.object({
  room: z.string(),
  surfaces: z.array(SurfaceSchema),
  notes: z.string().optional(),
});
export type Surface = z.infer<typeof SurfaceSchema>;
export type SurfaceReply = z.infer<typeof SurfaceReplySchema> & { rejected: { type: string; why: string }[] };

/** Validate, then drop quads that leave the image (>2% margin) or are degenerate. */
export function parseSurfaceReply(text: string, img: { w: number; h: number }): { ok: true; plan: SurfaceReply } | { ok: false; error: string } {
  const json = extractJson(text);
  if (!json) return { ok: false, error: "The reply holds no JSON object." };
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (e) {
    return { ok: false, error: `The reply is not valid JSON: ${(e as Error).message}` };
  }
  const parsed = SurfaceReplySchema.safeParse(dropNulls(value));
  if (!parsed.success) return { ok: false, error: `The JSON does not match the shape: ${parsed.error.issues.slice(0, 8).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
  const mx = img.w * 0.02,
    my = img.h * 0.02;
  const rejected: SurfaceReply["rejected"] = [];
  const surfaces = parsed.data.surfaces.filter((s) => {
    const q = s.quad as Pt[];
    if (q.some(([x, y]) => x < -mx || y < -my || x > img.w + mx || y > img.h + my)) {
      rejected.push({ type: s.type, why: "quad outside the image" });
      return false;
    }
    try {
      homography(q, [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ]);
    } catch {
      rejected.push({ type: s.type, why: "degenerate quad" });
      return false;
    }
    if (foreshortening(q) > 12) {
      rejected.push({ type: s.type, why: "quad foreshortened more than 12:1" });
      return false;
    }
    return true;
  });
  return { ok: true, plan: { ...parsed.data, surfaces, rejected } };
}

export function texturePrompt(file: string, w: number, h: number): string {
  return `You are helping texture a 3D model of an apartment with surfaces cut from its own listing photo.

The photo ${file} is ${w} x ${h} pixels. Pixel coordinates: x from the left edge (0..${w}), y from the top edge (0..${h}).

For EACH of these surface types that is clearly visible in the photo: ${SURFACE_TYPES.join(", ")}
(floor = the floor covering; wall = a painted wall; cabinet_front = cabinet doors/drawer fronts; countertop = the counter's top surface; backsplash = the strip of wall material between counter and upper cabinets; tile_wall = tiled wall such as a shower surround)
pick ONE patch: a quadrilateral lying flat ON that surface, as LARGE as possible, that contains ONLY that surface's material. It must avoid furniture, appliances, fixtures, outlets, switches, vents, handles where possible, door or window openings, rugs, shadows with hard edges, specular glare, reflections, text and watermarks, and other surfaces (no wall in a floor patch, no baseboard, no ceiling). If a clean patch would be tiny (under ~120 px on its shorter side, except a cabinet door) or the surface is mostly covered, leave that type out.

Give the 4 corners in this order, as the patch lies on the surface:
- floor and countertop (horizontal): far-left, far-right, near-right, near-left (far = away from the camera);
- vertical surfaces: top-left, top-right, bottom-right, bottom-left.
The 4 corners must follow the surface's perspective, so that warping the quad to a rectangle gives a straight front-on view. The quad must be convex and its corners must be inside the image.

Per type:
- floor: put the quad where the floor is sharpest and closest to the camera (near the bottom of the photo), not far away. If it has planks or tiles, one pair of opposite edges MUST run exactly along the plank length / grout lines (trace a plank seam with the left edge and another with the right edge), so the planks come out straight after warping.
- wall: a wide, evenly lit open area of one wall plane; avoid narrow strips, inside corners and the falloff near them.
- cabinet_front: the outline of exactly ONE whole cabinet door or drawer front, corners on the door's own corners (it will be used as a door texture, handle included); pick the largest, most front-facing door.
- countertop: stay at least ~3 cm (real) inside the counter's front edge and away from the backsplash line; the patch must contain only the top surface.
- backsplash / tile_wall: edges parallel to the grout lines, corners on grout intersections where possible, covering several whole tiles.

Also give:
- confidence 0..1 that the patch is clean and correctly on that surface;
- material: a short description (e.g. "light oak vinyl plank, ~18 cm wide boards", "white shaker cabinet doors", "white 3x6 subway tile, white grout");
- sizeM: your estimate of the patch's real-world [width, height] in metres (for a floor or countertop: [left-right, far-near]);
- notes: optional, what you avoided or why the patch is small.

Reply with ONLY one JSON object, no prose, exactly this shape:
{"room": "kitchen|bathroom|living|bedroom|other", "surfaces": [{"type": "floor", "quad": [[x,y],[x,y],[x,y],[x,y]], "confidence": 0.8, "material": "...", "sizeM": [w, h], "notes": "..."}], "notes": "..."}`;
}
