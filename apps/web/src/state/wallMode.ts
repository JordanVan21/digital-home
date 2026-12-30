export type WallMode = "cutaway" | "fade" | "show";

export const WALL_MODE_KEY = "editor.wallMode";

/** Viewing = cutaway (default); Realistic = show. Storage errors just mean it isn't remembered. */
export function loadWallMode(): WallMode {
  try {
    const v = window.localStorage.getItem(WALL_MODE_KEY);
    return v === "show" || v === "fade" || v === "cutaway" ? v : "cutaway";
  } catch {
    return "cutaway";
  }
}

export function saveWallMode(mode: WallMode): void {
  try {
    window.localStorage.setItem(WALL_MODE_KEY, mode);
  } catch {
    /* not remembered */
  }
}

/** Walking inside always shows solid walls; the chosen mode returns afterwards. */
export function effectiveWallMode(s: { wallMode: WallMode; walk: boolean }): WallMode {
  return s.walk ? "show" : s.wallMode;
}
