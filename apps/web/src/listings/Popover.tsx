import { useEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";

type TriggerProps = {
  ref: React.RefObject<HTMLButtonElement | null>;
  "aria-expanded": boolean;
  "aria-haspopup": "dialog";
  onClick: () => void;
};

/**
 * A glass popover anchored under its trigger (a bottom sheet on phones).
 * Outside click or Esc closes it; Esc returns focus to the trigger.
 */
export function Popover({
  label,
  className = "",
  trigger,
  children,
  onOpen,
  onOpenChange,
}: {
  label: string;
  className?: string;
  trigger: (props: TriggerProps) => ReactNode;
  children: ReactNode | ((close: () => void) => ReactNode);
  onOpen?: () => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpenState] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
    if (next) onOpen?.();
  };
  const close = (returnFocus = true) => {
    setOpen(false);
    if (returnFocus) button.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!container.current?.contains(e.target as Node)) close(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <div className="menu-container" ref={container}>
      {trigger({
        ref: button,
        "aria-expanded": open,
        "aria-haspopup": "dialog",
        onClick: () => setOpen(!open),
      })}
      {open && (
        <>
          <div
            className="sheet-scrim"
            aria-hidden="true"
            onPointerDown={() => close(false)}
          />
          <div
            className={`listings-popover glass ${className}`}
            role="dialog"
            aria-label={label}
          >
            {/* Shown on phones, where the popover is a bottom sheet. */}
            <button
              type="button"
              className="sheet-close"
              aria-label="Close"
              title="Close (Esc)"
              onClick={() => close()}
            >
              <X size={18} />
            </button>
            {typeof children === "function"
              ? children(() => close())
              : children}
          </div>
        </>
      )}
    </div>
  );
}
