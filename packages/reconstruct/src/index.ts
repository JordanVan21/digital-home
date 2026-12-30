export { buildHouse, type BuildHints, type BuildResult } from "./assemble";
export { cleanRooms, GAP_PX, MERGE_PX, SNAP_DEG, HULL_MAX_AREA_CHANGE, NEST_FRACTION, type Carve } from "./clean";
export { deriveScale, FT_TO_M, SQFT_TO_M2 } from "./scale";
export { WALL_M, CEILING_M, OPEN_PLAN_TYPES } from "./shells";
export { wholeApartmentShell } from "./whole";
export { hashString, stableUuid } from "./ids";
