import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type HTMLAttributes,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import {
  clampPanel,
  loadPanelPos,
  resolvePanel,
  savePanelPos,
  snapPanel,
  type PanelPos,
} from "./panelGeometry";

const PHONE = "(max-width: 760px)";
const subscribe = (cb: () => void) => {
  const mq = typeof window.matchMedia === "function" ? window.matchMedia(PHONE) : null;
  mq?.addEventListener("change", cb);
  window.addEventListener("resize", cb);
  return () => {
    mq?.removeEventListener("change", cb);
    window.removeEventListener("resize", cb);
  };
};
const isPhone = () =>
  typeof window.matchMedia === "function" ? window.matchMedia(PHONE).matches : window.innerWidth <= 760;
/** True at phone width, where expanded panels become bottom sheets. */
export function usePhoneLayout() {
  return useSyncExternalStore(subscribe, isPhone, () => false);
}

/** Pixels a pointer must travel before a press on the handle counts as a drag. */
const DRAG_START = 3;

type Props = HTMLAttributes<HTMLElement> & {
  /** Storage key: the position is remembered as `panel.<id>`. */
  id: string;
  /** Names the panel for the handle ("Move <label>"). */
  label: string;
  as?: "div" | "aside" | "section";
  /** Render as a phone bottom sheet: CSS places it, and it can't be dragged. */
  sheet?: boolean;
  children: ReactNode;
};

/**
 * A panel floating over the 3D view that can be moved by a small grab handle. Its default
 * place comes from CSS (`className`); once moved, it keeps its own place (per panel, in
 * localStorage), always fully on screen and snapped to an edge it was dropped near.
 * Double-click the handle, or press Home on it, to put it back. Arrow keys nudge it.
 */
export function FloatingPanel({ id, label, as: Tag = "div", sheet = false, className = "", children, ...rest }: Props) {
  const ref = useRef<HTMLElement | null>(null);
  const [pos, setPos] = useState<PanelPos | null>(() => loadPanelPos(id));
  const drag = useRef<{ pointer: number; x: number; y: number; left: number; top: number; moved: boolean } | null>(
    null,
  );
  const [dragging, setDragging] = useState(false);

  const place = useCallback(
    (left: number, top: number) => {
      const el = ref.current;
      if (!el) return;
      Object.assign(el.style, { left: `${left}px`, top: `${top}px`, right: "auto", bottom: "auto", transform: "none" });
    },
    [],
  );
  const apply = useCallback(() => {
    const el = ref.current;
    if (!el || drag.current?.moved) return;
    if (!pos || sheet) {
      for (const p of ["left", "top", "right", "bottom", "transform"] as const) el.style[p] = "";
      return;
    }
    const r = el.getBoundingClientRect();
    const at = resolvePanel(pos, r.width, r.height, window.innerWidth, window.innerHeight);
    place(at.left, at.top);
  }, [pos, sheet, place]);

  useLayoutEffect(() => {
    apply();
    window.addEventListener("resize", apply);
    // Expanding or collapsing changes the size: stay fully on screen.
    const ro = typeof ResizeObserver === "function" && ref.current ? new ResizeObserver(apply) : null;
    if (ro && ref.current) ro.observe(ref.current);
    return () => {
      window.removeEventListener("resize", apply);
      ro?.disconnect();
    };
  }, [apply]);

  const commit = (next: PanelPos | null) => {
    savePanelPos(id, next);
    setPos(next);
  };

  const onPointerDown = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    drag.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, left: r.left, top: r.top, moved: false };
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Synthetic or already-released pointers can't be captured; the drag still works.
    }
    e.preventDefault();
  };
  const onPointerMove = (e: PointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId || !ref.current) return;
    const dx = e.clientX - d.x,
      dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < DRAG_START) return;
    if (!d.moved) setDragging(true);
    d.moved = true;
    const r = ref.current.getBoundingClientRect();
    const c = clampPanel(d.left + dx, d.top + dy, r.width, r.height, window.innerWidth, window.innerHeight);
    place(c.left, c.top);
  };
  const onPointerUp = (e: PointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (!d.moved || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    commit(snapPanel(r.left, r.top, r.width, r.height, window.innerWidth, window.innerHeight));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const step = e.shiftKey ? 50 : 10;
    const move: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    if (e.key === "Home") commit(null);
    else if (move[e.key] && ref.current) {
      const r = ref.current.getBoundingClientRect();
      const c = clampPanel(
        r.left + move[e.key][0],
        r.top + move[e.key][1],
        r.width,
        r.height,
        window.innerWidth,
        window.innerHeight,
      );
      place(c.left, c.top);
      commit({ x: c.left, y: c.top });
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <Tag
      {...rest}
      ref={(el: HTMLElement | null) => {
        ref.current = el;
      }}
      data-panel={id}
      className={`floating-panel ${className}${sheet ? " is-sheet" : ""}${dragging ? " is-dragging" : ""}${
        pos && !sheet ? " is-moved" : ""
      }`}
    >
      {!sheet && (
        <button
          type="button"
          className="panel-grip"
          aria-label={`Move ${label}`}
          title="Drag to move · double-click to reset"
          aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight Home"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onDoubleClick={() => commit(null)}
          onKeyDown={onKeyDown}
        />
      )}
      {children}
    </Tag>
  );
}
