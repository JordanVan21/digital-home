// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FloatingPanel } from "./FloatingPanel";
import { clampPanel, loadPanelPos, resolvePanel, snapPanel, PANEL_GUTTER } from "./panelGeometry";

// jsdom has no layout: a panel is 200 × 40 and sits where its inline style puts it
// (its CSS default is left 300, top 100).
const W = 200,
  H = 40;
beforeAll(() => {
  if (!("PointerEvent" in window)) {
    class PointerEvent extends MouseEvent {
      pointerId: number;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
      }
    }
    Object.assign(window, { PointerEvent });
  }
  Element.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const left = this.style.left ? parseFloat(this.style.left) : 300,
      top = this.style.top ? parseFloat(this.style.top) : 100;
    return { x: left, y: top, left, top, width: W, height: H, right: left + W, bottom: top + H, toJSON() {} } as DOMRect;
  };
});
// Node's own localStorage global is unusable without a backing file: use an in-memory one.
const store = new Map<string, string>();
const memory = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
};
beforeEach(() => {
  store.clear();
  vi.stubGlobal("localStorage", { ...memory });
  Object.assign(window, { innerWidth: 1440, innerHeight: 900 });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const panel = () => document.querySelector<HTMLElement>('[data-panel="demo"]')!;
const handle = () => screen.getByRole("button", { name: "Move Demo panel" });
function drag(dx: number, dy: number, from = { x: 310, y: 120 }) {
  fireEvent.pointerDown(handle(), { pointerId: 1, button: 0, clientX: from.x, clientY: from.y });
  fireEvent.pointerMove(handle(), { pointerId: 1, clientX: from.x + dx / 2, clientY: from.y + dy / 2 });
  fireEvent.pointerMove(handle(), { pointerId: 1, clientX: from.x + dx, clientY: from.y + dy });
  fireEvent.pointerUp(handle(), { pointerId: 1, clientX: from.x + dx, clientY: from.y + dy });
}
const demo = () => (
  <FloatingPanel id="demo" label="Demo panel" className="demo">
    <button type="button">Inside</button>
  </FloatingPanel>
);

describe("panel geometry", () => {
  it("clamps a panel fully inside the viewport", () => {
    expect(clampPanel(-50, -10, W, H, 1440, 900)).toEqual({ left: 0, top: 0 });
    expect(clampPanel(1400, 880, W, H, 1440, 900)).toEqual({ left: 1240, top: 860 });
    // Wider than the screen: pinned to the left edge.
    expect(clampPanel(30, 10, 500, H, 390, 844)).toEqual({ left: 0, top: 10 });
  });
  it("snaps to an edge within about 12 px and remembers which edge", () => {
    expect(snapPanel(20, 400, W, H, 1440, 900)).toEqual({ x: PANEL_GUTTER, y: 400 });
    expect(snapPanel(1440 - W - 4, 893, W, H, 1440, 900)).toEqual({ x: PANEL_GUTTER, y: PANEL_GUTTER, right: true, bottom: true });
    // Away from every edge: kept where it was dropped.
    expect(snapPanel(500, 400, W, H, 1440, 900)).toEqual({ x: 500, y: 400 });
  });
  it("keeps right- and bottom-snapped panels on their edge when the window changes size", () => {
    const pos = { x: PANEL_GUTTER, y: PANEL_GUTTER, right: true, bottom: true };
    expect(resolvePanel(pos, W, H, 1440, 900)).toEqual({ left: 1440 - W - PANEL_GUTTER, top: 900 - H - PANEL_GUTTER });
    expect(resolvePanel(pos, W, H, 800, 600)).toEqual({ left: 800 - W - PANEL_GUTTER, top: 600 - H - PANEL_GUTTER });
    // A free position that no longer fits is pulled back on screen.
    expect(resolvePanel({ x: 1300, y: 850 }, W, H, 800, 600)).toEqual({ left: 600, top: 560 });
  });
  it("reads saved positions defensively", () => {
    localStorage.setItem("panel.demo", "{not json");
    expect(loadPanelPos("demo")).toBeNull();
    localStorage.setItem("panel.demo", JSON.stringify({ x: "a", y: 3 }));
    expect(loadPanelPos("demo")).toBeNull();
    localStorage.setItem("panel.demo", JSON.stringify({ x: 40, y: 50, right: true }));
    expect(loadPanelPos("demo")).toEqual({ x: 40, y: 50, right: true });
  });
});

describe("FloatingPanel", () => {
  it("starts at its CSS default, with a focusable grab handle", () => {
    render(demo());
    expect(panel().style.left).toBe("");
    expect(handle().tabIndex).toBe(0);
    expect(handle().getAttribute("title")).toMatch(/double-click to reset/i);
    expect(screen.getByRole("button", { name: "Inside" })).toBeTruthy();
  });

  it("drags by the handle, stays inside the viewport and persists the position", () => {
    render(demo());
    drag(400, 300);
    expect(panel().style.left).toBe("700px");
    expect(panel().style.top).toBe("400px");
    expect(JSON.parse(localStorage.getItem("panel.demo")!)).toEqual({ x: 700, y: 400 });
    // Far past the bottom-right corner: clamped fully on screen (and snapped to the gutter).
    drag(5000, 5000, { x: 710, y: 420 });
    expect(panel().style.left).toBe(`${1440 - W - PANEL_GUTTER}px`);
    expect(panel().style.top).toBe(`${900 - H - PANEL_GUTTER}px`);
    // Past the top-left corner.
    drag(-5000, -5000, { x: 1300, y: 850 });
    expect(panel().style.left).toBe(`${PANEL_GUTTER}px`);
    expect(panel().style.top).toBe(`${PANEL_GUTTER}px`);
  });

  it("snaps to an edge when dropped within about 12 px of it", () => {
    render(demo());
    drag(-288, 0); // left 12 + ... dropped at left 12
    expect(panel().style.left).toBe(`${PANEL_GUTTER}px`);
    drag(15, 0, { x: 20, y: 120 }); // left 27: no longer near the edge
    expect(panel().style.left).toBe("27px");
    drag(-10, 0, { x: 40, y: 120 }); // left 17: within the snap distance
    expect(panel().style.left).toBe(`${PANEL_GUTTER}px`);
  });

  it("a click on the handle without moving keeps the default position", () => {
    render(demo());
    drag(1, 1);
    expect(panel().style.left).toBe("");
    expect(localStorage.getItem("panel.demo")).toBeNull();
  });

  it("restores the saved position on the next load", () => {
    localStorage.setItem("panel.demo", JSON.stringify({ x: 640, y: 480 }));
    render(demo());
    expect(panel().style.left).toBe("640px");
    expect(panel().style.top).toBe("480px");
  });

  it("double-clicking the handle resets the default position", () => {
    render(demo());
    drag(400, 300);
    expect(panel().style.left).toBe("700px");
    fireEvent.doubleClick(handle());
    expect(panel().style.left).toBe("");
    expect(localStorage.getItem("panel.demo")).toBeNull();
  });

  it("arrow keys nudge the panel, Shift moves further, and editor shortcuts never see them", () => {
    render(demo());
    const seen: string[] = [];
    const spy = (e: KeyboardEvent) => seen.push(e.key);
    window.addEventListener("keydown", spy);
    handle().focus();
    fireEvent.keyDown(handle(), { key: "ArrowRight" });
    expect(panel().style.left).toBe("310px");
    expect(panel().style.top).toBe("100px");
    fireEvent.keyDown(handle(), { key: "ArrowDown", shiftKey: true });
    expect(panel().style.top).toBe("150px");
    expect(JSON.parse(localStorage.getItem("panel.demo")!)).toEqual({ x: 310, y: 150 });
    // Clamped at the edges.
    for (let i = 0; i < 40; i++) fireEvent.keyDown(handle(), { key: "ArrowUp", shiftKey: true });
    expect(panel().style.top).toBe("0px");
    // Home resets, like a double-click.
    fireEvent.keyDown(handle(), { key: "Home" });
    expect(panel().style.left).toBe("");
    window.removeEventListener("keydown", spy);
    expect(seen).toEqual([]);
  });

  it("pulls a saved panel back on screen when the window shrinks", () => {
    localStorage.setItem("panel.demo", JSON.stringify({ x: 1200, y: 800 }));
    render(demo());
    expect(panel().style.left).toBe("1200px");
    act(() => {
      Object.assign(window, { innerWidth: 390, innerHeight: 844 });
      window.dispatchEvent(new Event("resize"));
    });
    expect(panel().style.left).toBe(`${390 - W}px`);
    expect(panel().style.top).toBe("800px");
  });

  it("survives storage that throws", () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked, removeItem: blocked });
    render(demo());
    drag(100, 100);
    expect(panel().style.left).toBe("400px");
  });

  it("as a phone sheet it has no handle and no position of its own", () => {
    localStorage.setItem("panel.demo", JSON.stringify({ x: 640, y: 480 }));
    render(
      <FloatingPanel id="demo" label="Demo panel" sheet>
        <p>Body</p>
      </FloatingPanel>,
    );
    expect(screen.queryByRole("button", { name: "Move Demo panel" })).toBeNull();
    expect(panel().style.left).toBe("");
    expect(panel().classList.contains("is-sheet")).toBe(true);
  });
});
