// Room finishes shared by the editor (Room inspector, floor renderer) and the recon
// realism pass (which maps a model's "carpet, light" onto one of these ids).
// Ids are what SceneSpec.appearance.floorMaterial stores; oak/honey/walnut are the
// original three and must keep working.

export type FloorFamily = "wood" | "tile" | "carpet" | "stone";

export const FLOOR_FINISHES = {
  oak: { label: "Light oak", family: "wood" },
  honey: { label: "Honey oak", family: "wood" },
  walnut: { label: "Walnut", family: "wood" },
  maple: { label: "Light maple", family: "wood" },
  "grey-oak": { label: "Grey oak", family: "wood" },
  "dark-walnut": { label: "Dark walnut", family: "wood" },
  "tile-light": { label: "Light tile, large", family: "tile" },
  "tile-dark": { label: "Dark tile, large", family: "tile" },
  "tile-hex": { label: "White hex mosaic", family: "tile" },
  "carpet-light": { label: "Light carpet", family: "carpet" },
  "carpet-dark": { label: "Dark carpet", family: "carpet" },
  stone: { label: "Stone", family: "stone" },
  concrete: { label: "Concrete", family: "stone" },
} as const satisfies Record<string, { label: string; family: FloorFamily }>;

export type FloorFinishId = keyof typeof FLOOR_FINISHES;
export const FLOOR_FINISH_IDS = Object.keys(FLOOR_FINISHES) as FloorFinishId[];
export const isFloorFinish = (id: string): id is FloorFinishId => Object.hasOwn(FLOOR_FINISHES, id);

/** Wall paint swatches offered next to the free colour picker. */
export const WALL_PAINTS: readonly { name: string; hex: string }[] = [
  { name: "Warm white", hex: "#ece6dc" },
  { name: "Bright white", hex: "#f4f3ef" },
  { name: "Greige", hex: "#d9d3c7" },
  { name: "Pale grey", hex: "#d4d6d6" },
  { name: "Cool grey", hex: "#c5c9cf" },
  { name: "Sage", hex: "#c9d0bf" },
  { name: "Soft blue", hex: "#c8d3dc" },
  { name: "Clay", hex: "#d8bfa8" },
];
