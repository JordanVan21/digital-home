import { CameraViewMenu } from "./CameraViewMenu";
import { useStore } from "zustand";
import {
  Boxes,
  Scan,
  Sun,
  Moon,
  Hand,
  Orbit,
  MousePointer2,
} from "lucide-react";
import { editor } from "../state/editor";
import { nextPreset, useLighting } from "../theme";
import { Button } from "./Button";
import { usePanelTheme } from "../uiTheme";

/** Round view buttons on the right edge: lighting preset, plan view, fit view. */
export function ViewControls() {
  const light = useLighting();
  const { theme, toggle } = usePanelTheme();
  const boundingBoxes = useStore(editor.interaction, (s) => s.boundingBoxes);
  const planView = useStore(editor.interaction, (s) => s.planView);
  return (
    <div className="view-controls" aria-label="View">
      <Button
        label={`Switch to ${theme === "light" ? "dark" : "light"} panels`}
        className="round glass glass-button"
        onClick={toggle}
        aria-pressed={theme === "dark"}
      >
        {theme === "light" ? <Moon size={19} /> : <Sun size={19} />}
      </Button>
      <Button
        label={`Lighting: ${light.label} (click to change)`}
        className="round glass glass-button"
        onClick={() => {
          const next = nextPreset(light.id);
          editor.interaction.setState({ lighting: next.id });
          editor.notify(`Lighting: ${next.label}`);
        }}
      >
        <Sun size={19} />
      </Button>
      <Button
        label="Bounding boxes"
        className="round glass glass-button"
        active={boundingBoxes}
        aria-pressed={boundingBoxes}
        onClick={() =>
          editor.interaction.setState((s) => ({
            boundingBoxes: !s.boundingBoxes,
          }))
        }
      >
        <Boxes size={19} />
      </Button>
      <CameraViewMenu />
      <Button
        label="2D plan view"
        className="round glass glass-button text-icon"
        active={planView}
        aria-pressed={planView}
        onClick={() => editor.requestView(planView ? "iso" : "top")}
      >
        2D
      </Button>
      <Button
        label="Fit room in view"
        className="round glass glass-button"
        onClick={() => editor.requestView("room")}
      >
        <Scan size={18} />
      </Button>
    </div>
  );
}

/** Explicit camera modes leave the selected furniture and its draft untouched. */
export function NavigationControls() {
  const mode = useStore(editor.interaction, (s) => s.navigationMode);
  const dragging = useStore(editor.interaction, (s) => s.dragging);
  return (
    <div
      className="navigation-controls glass"
      role="radiogroup"
      aria-label="Mouse controls"
    >
      {(
        [
          ["edit", "Edit objects", "Edit", MousePointer2],
          ["orbit", "Orbit camera", "Orbit", Orbit],
          ["pan", "Pan camera", "Pan", Hand],
        ] as const
      ).map(([id, label, text, Icon]) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-label={label}
          aria-checked={mode === id}
          disabled={dragging}
          title={
            id === "edit"
              ? `${text}: select and move furniture`
              : `${text}: left-drag to ${text.toLowerCase()} without selecting furniture`
          }
          onClick={() =>
            editor.interaction.setState({
              navigationMode: id,
              walk: false,
              hoveredId: null,
            })
          }
        >
          <Icon size={16} aria-hidden />
        </button>
      ))}
    </div>
  );
}

/** Two-state wall toggle: Viewing cuts walls away facing the camera; Realistic keeps every wall solid. */
export function WallModeToggle() {
  const mode = useStore(editor.interaction, (s) => s.wallMode);
  const walk = useStore(editor.interaction, (s) => s.walk);
  const realistic = mode === "show";
  return (
    <div
      className="wall-mode-toggle glass"
      role="radiogroup"
      aria-label="Wall display"
    >
      {(
        [
          ["cutaway", "Viewing", "Walls facing the camera cut away so you can see in"],
          ["show", "Realistic", "Every wall, door and window stays solid"],
        ] as const
      ).map(([id, text, tip]) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-checked={id === "show" ? realistic : !realistic}
          disabled={walk}
          title={walk ? "Walking always shows solid walls" : tip}
          onClick={() => editor.interaction.setState({ wallMode: id })}
        >
          {text}
        </button>
      ))}
    </div>
  );
}
