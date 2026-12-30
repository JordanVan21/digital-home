// Texture sets for the floor finishes in @house/contracts FLOOR_FINISHES (ids stored in
// SceneSpec.appearance.floorMaterial). The original three woods share the Poly Haven
// laminate with a tint, exactly as before; the rest are their own CC0 sets
// (public/textures/SOURCE.md). tileM is the real size one texture repeat covers.
import type { FloorFinishId } from "@house/contracts";

export type FloorTexture = { dir: string; tileM: number; tint: string };

export const FLOOR_TEXTURES: Record<FloorFinishId, FloorTexture> = {
  oak: { dir: "floor-oak", tileM: 1.7, tint: "#ffffff" },
  honey: { dir: "floor-oak", tileM: 2.4, tint: "#ffcf95" },
  walnut: { dir: "floor-oak", tileM: 1.7, tint: "#9b7656" },
  maple: { dir: "floor-maple", tileM: 1.3, tint: "#ffffff" },
  "grey-oak": { dir: "floor-grey-oak", tileM: 2, tint: "#e4e2df" },
  "dark-walnut": { dir: "floor-dark-walnut", tileM: 1.3, tint: "#ffffff" },
  "tile-light": { dir: "floor-tile-light", tileM: 1.2, tint: "#ffffff" },
  "tile-dark": { dir: "floor-tile-dark", tileM: 2.3, tint: "#ffffff" },
  "tile-hex": { dir: "floor-tile-hex", tileM: 0.45, tint: "#ffffff" },
  "carpet-light": { dir: "floor-carpet-light", tileM: 1.7, tint: "#ffffff" },
  "carpet-dark": { dir: "floor-carpet-dark", tileM: 2, tint: "#8f8b86" },
  stone: { dir: "floor-stone", tileM: 1.2, tint: "#ffffff" },
  concrete: { dir: "floor-concrete", tileM: 3, tint: "#ffffff" },
};

/** The cabinet backsplash's subway tile. */
export const BACKSPLASH_TEXTURE: FloorTexture = { dir: "wall-subway", tileM: 1, tint: "#ffffff" };

export const floorTexture = (id: string | undefined): FloorTexture =>
  (id && Object.hasOwn(FLOOR_TEXTURES, id) ? FLOOR_TEXTURES[id as FloorFinishId] : undefined) ?? FLOOR_TEXTURES.oak;
export const textureUrls = (t: FloorTexture) => ["diff", "rough", "nor"].map((m) => `/textures/${t.dir}/${m}.webp`);
