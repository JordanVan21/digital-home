import { useStore } from "zustand";
import { editor } from "../state/editor";
import {
  HOUSE_VARIANTS,
  VARIANT_LABEL,
  houseViewOf,
  variantsOf,
  viewIdFor,
} from "../state/house";
import { FloatingPanel } from "./FloatingPanel";

/** A whole apartment (house view): which design is shown in every room. A small movable pill. */
export function HouseBar() {
  const roomId = useStore(editor.room, (s) => s.room.roomId),
    dragging = useStore(editor.interaction, (s) => s.dragging),
    ready = useStore(editor.scene, (s) => s.ready),
    pending = useStore(editor.draft, (s) => s.scene !== null);
  const view = houseViewOf(roomId);
  if (!view) return null;
  const available = variantsOf(view.houseId);
  return (
    <FloatingPanel
      id="design"
      label="Design switch"
      className="house-bar glass"
      role="group"
      aria-label="Design"
    >
      <span className="house-bar-label" id="house-design-label" title={`Design shown in every room of ${view.name}`}>
        Design
      </span>
      <div className="segmented" role="radiogroup" aria-labelledby="house-design-label">
        {HOUSE_VARIANTS.map((v) => {
          const has = available.includes(v);
          return (
            <button
              key={v}
              role="radio"
              aria-checked={v === view.variant}
              disabled={!has || dragging || !ready}
              title={
                !has
                  ? `No ${VARIANT_LABEL[v]} design for this apartment yet`
                  : pending
                    ? "Accept or discard your suggestions first"
                    : v === "empty"
                      ? "The rooms as built from the floor plan, without furniture"
                      : `${VARIANT_LABEL[v]}'s finishes and furniture in every room`
              }
              onClick={() => void editor.switchRoom(viewIdFor(view.houseId, v))}
            >
              {VARIANT_LABEL[v]}
            </button>
          );
        })}
      </div>
    </FloatingPanel>
  );
}
