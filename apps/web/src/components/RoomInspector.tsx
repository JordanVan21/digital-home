import { useState } from "react";
import { useStore } from "zustand";
import { roomFinishFor } from "@house/reconstruct";
import { houseViewOf, type HouseView } from "../state/house";
import { X } from "lucide-react";
import { editor } from "../state/editor";
import { FLOOR_FINISHES, WALL_PAINTS, type FloorFamily } from "@house/contracts";
import { Button } from "./Button";
const FAMILIES: [FloorFamily, string][] = [
  ["wood", "Wood"],
  ["tile", "Tile"],
  ["carpet", "Carpet"],
  ["stone", "Stone and concrete"],
];
/** Finishes editor; `value` is what is saved, `shown` what is drawn when nothing is. */
function FinishControls({
  value,
  shown,
  dragging,
  onChange,
}: {
  value: { wallColor?: string; floorMaterial?: string };
  shown: { wallColor: string; floorMaterial: string };
  dragging: boolean;
  onChange: (next: { wallColor?: string; floorMaterial?: string }) => void;
}) {
  return (
    <>
      <div className="rotation-readout">
        <label htmlFor="wall-paint">Wall paint</label>
        <input
          id="wall-paint"
          type="color"
          key={value.wallColor ?? shown.wallColor}
          defaultValue={value.wallColor ?? shown.wallColor}
          disabled={dragging}
          onBlur={(e) => {
            if (e.currentTarget.value !== (value.wallColor ?? shown.wallColor))
              onChange({ wallColor: e.currentTarget.value });
          }}
        />
      </div>
      <div className="paint-swatches" role="group" aria-label="Wall paint swatches">
        {WALL_PAINTS.map((p) => (
          <button
            key={p.hex}
            type="button"
            className="paint-swatch"
            aria-label={`Wall paint: ${p.name}`}
            title={p.name}
            aria-pressed={(value.wallColor ?? shown.wallColor) === p.hex}
            disabled={dragging}
            style={{ background: p.hex }}
            onClick={() => onChange({ wallColor: p.hex })}
          />
        ))}
      </div>
      <div className="rotation-readout">
        <label htmlFor="floor-finish">Floor finish</label>
        <select
          id="floor-finish"
          aria-label="Floor finish"
          value={value.floorMaterial ?? shown.floorMaterial}
          disabled={dragging}
          onChange={(e) => onChange({ floorMaterial: e.currentTarget.value })}
        >
          {FAMILIES.map(([family, name]) => (
            <optgroup key={family} label={name}>
              {Object.entries(FLOOR_FINISHES)
                .filter(([, f]) => f.family === family)
                .map(([id, f]) => (
                  <option key={id} value={id}>
                    {f.label}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
      </div>
    </>
  );
}

/** A whole apartment: each room keeps its own finishes. */
function HouseInspector({ view }: { view: HouseView }) {
  const draft = useStore(editor.draft, (s) => s.scene),
    accepted = useStore(editor.scene, (s) => s.scene),
    dragging = useStore(editor.interaction, (s) => s.dragging);
  const scene = draft ?? accepted,
    appearance = scene.appearance ?? {},
    byRoom = appearance.byRoom ?? {};
  const indoor = view.house.rooms.filter((r) => !r.outdoor);
  const [roomId, setRoomId] = useState(
    () => [...indoor].sort((a, b) => b.areaM2 - a.areaM2)[0]?.roomId ?? view.house.rooms[0].roomId,
  );
  const room = view.house.rooms.find((r) => r.roomId === roomId) ?? view.house.rooms[0];
  const saved = byRoom[room.roomId] ?? {};
  const shown = roomFinishFor(saved, room.type, room.outdoor);
  const area = indoor.reduce((n, r) => n + r.areaM2, 0);
  return (
    <aside className="inspector glass" aria-label="Room inspector">
      <div className="panel-heading">
        <span>Whole home</span>
        <Button
          label="Hide room details"
          className="tiny-button"
          onClick={() => editor.interaction.setState({ inspector: false })}
        >
          <X size={14} />
        </Button>
      </div>
      <h2>{view.name}</h2>
      <p className="subtle">
        {view.house.rooms.length} rooms · {scene.objects.length} pieces · {Math.round(area)} m²
      </p>
      <section className="inspector-section">
        <h3>Room finishes</h3>
        <div className="rotation-readout">
          <label htmlFor="house-room">Room</label>
          <select id="house-room" aria-label="Room" value={room.roomId} onChange={(e) => setRoomId(e.currentTarget.value)}>
            {view.house.rooms.map((r) => (
              <option key={r.roomId} value={r.roomId}>
                {r.name}
              </option>
            ))}
          </select>
        </div>
        <FinishControls
          value={saved}
          shown={shown}
          dragging={dragging}
          onChange={(next) =>
            editor.suggest({
              type: "setAppearance",
              appearance: { ...appearance, byRoom: { ...byRoom, [room.roomId]: { ...saved, ...next } } },
            })
          }
        />
        <p className="subtle">Each room keeps its own finishes. Preview, then Accept to keep them.</p>
      </section>
    </aside>
  );
}

export function RoomInspector() {
  const roomId = useStore(editor.room, (s) => s.room.roomId);
  const view = houseViewOf(roomId);
  return view ? <HouseInspector key={view.viewId} view={view} /> : <SingleRoomInspector />;
}

function SingleRoomInspector() {
  const room = useStore(editor.room, (s) => s.room),
    draft = useStore(editor.draft, (s) => s.scene),
    accepted = useStore(editor.scene, (s) => s.scene),
    dragging = useStore(editor.interaction, (s) => s.dragging);
  const scene = draft ?? accepted,
    appearance = scene.appearance ?? {};
  const xs = room.shell.floor.polygonXZ.map((p) => p[0]),
    zs = room.shell.floor.polygonXZ.map((p) => p[1]);
  const change = (next: typeof appearance) =>
    editor.suggest({
      type: "setAppearance",
      appearance: { ...appearance, ...next },
    });
  return (
    <aside className="inspector glass" aria-label="Room inspector">
      <div className="panel-heading">
        <span>Room</span>
        <Button
          label="Hide room details"
          className="tiny-button"
          onClick={() => editor.interaction.setState({ inspector: false })}
        >
          <X size={14} />
        </Button>
      </div>
      <h2>{room.name}</h2>
      <p className="subtle">
        {scene.objects.length} pieces ·{" "}
        {(Math.max(...xs) - Math.min(...xs)).toFixed(1)} ×{" "}
        {(Math.max(...zs) - Math.min(...zs)).toFixed(1)} m
      </p>
      <section className="inspector-section">
        <h3>Room finishes</h3>
        <div className="rotation-readout">
          <label htmlFor="wall-paint">Wall paint</label>
          <input
            id="wall-paint"
            type="color"
            key={appearance.wallColor ?? "default"}
            defaultValue={appearance.wallColor ?? "#ece6dc"}
            disabled={dragging}
            onBlur={(e) => {
              if (e.currentTarget.value !== appearance.wallColor)
                change({ wallColor: e.currentTarget.value });
            }}
          />
        </div>
        <div className="paint-swatches" role="group" aria-label="Wall paint swatches">
          {WALL_PAINTS.map((p) => (
            <button
              key={p.hex}
              type="button"
              className="paint-swatch"
              aria-label={`Wall paint: ${p.name}`}
              title={p.name}
              aria-pressed={appearance.wallColor === p.hex}
              disabled={dragging}
              style={{ background: p.hex }}
              onClick={() => change({ wallColor: p.hex })}
            />
          ))}
        </div>
        <div className="rotation-readout">
          <label htmlFor="floor-finish">Floor finish</label>
          <select
            id="floor-finish"
            aria-label="Floor finish"
            value={appearance.floorMaterial ?? "oak"}
            disabled={dragging}
            onChange={(e) => change({ floorMaterial: e.currentTarget.value })}
          >
            {FAMILIES.map(([family, name]) => (
              <optgroup key={family} label={name}>
                {Object.entries(FLOOR_FINISHES)
                  .filter(([, f]) => f.family === family)
                  .map(([id, f]) => (
                    <option key={id} value={id}>
                      {f.label}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
        </div>
        <p className="subtle">
          Preview your finishes, then Accept to keep them.
        </p>
      </section>
    </aside>
  );
}
