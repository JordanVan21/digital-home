// Geometry and storage for movable floating panels (FloatingPanel.tsx). Pure apart from localStorage.

/** Gap kept between a snapped panel and the viewport edge. */
export const PANEL_GUTTER = 12;
/** A panel dropped within this distance of the gutter line snaps to it. */
export const PANEL_SNAP = 12;

/**
 * A saved position: distance from the left (or, when `right`, from the right edge to the
 * panel's right side) and from the top (or, when `bottom`, from the bottom). Snapped edges
 * are kept as edges so the panel stays there when the window changes size.
 */
export type PanelPos = { x: number; y: number; right?: boolean; bottom?: boolean };

const fit = (v: number, size: number, room: number) => Math.max(0, Math.min(v, room - size));

/** Keeps a panel of `w` × `h` fully inside a `vw` × `vh` viewport (pinned top-left if it can't fit). */
export function clampPanel(left: number, top: number, w: number, h: number, vw: number, vh: number) {
  return { left: fit(left, w, vw), top: fit(top, h, vh) };
}

/** Where a dropped panel lands: clamped on screen, snapped to any edge within PANEL_SNAP of the gutter. */
export function snapPanel(left: number, top: number, w: number, h: number, vw: number, vh: number): PanelPos {
  const c = clampPanel(left, top, w, h, vw, vh);
  const near = (d: number) => Math.abs(d - PANEL_GUTTER) <= PANEL_SNAP;
  const pos: PanelPos = { x: c.left, y: c.top };
  if (near(c.left)) pos.x = PANEL_GUTTER;
  else if (near(vw - w - c.left)) Object.assign(pos, { x: PANEL_GUTTER, right: true });
  if (near(c.top)) pos.y = PANEL_GUTTER;
  else if (near(vh - h - c.top)) Object.assign(pos, { y: PANEL_GUTTER, bottom: true });
  return pos;
}

/** A saved position in pixels for the current viewport, always fully on screen. */
export function resolvePanel(pos: PanelPos, w: number, h: number, vw: number, vh: number) {
  return clampPanel(pos.right ? vw - w - pos.x : pos.x, pos.bottom ? vh - h - pos.y : pos.y, w, h, vw, vh);
}

const key = (id: string) => `panel.${id}`;

export function loadPanelPos(id: string): PanelPos | null {
  try {
    const raw = localStorage.getItem(key(id));
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<PanelPos>;
    if (typeof p.x !== "number" || typeof p.y !== "number" || !Number.isFinite(p.x) || !Number.isFinite(p.y))
      return null;
    const pos: PanelPos = { x: p.x, y: p.y };
    if (p.right === true) pos.right = true;
    if (p.bottom === true) pos.bottom = true;
    return pos;
  } catch {
    return null;
  }
}

export function savePanelPos(id: string, pos: PanelPos | null) {
  try {
    if (pos) localStorage.setItem(key(id), JSON.stringify(pos));
    else localStorage.removeItem(key(id));
  } catch {
    // Private windows and blocked storage: the position just isn't remembered.
  }
}
