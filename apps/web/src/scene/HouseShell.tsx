import { Suspense, useEffect, useMemo, useRef } from "react";
import { effectiveWallMode } from "../state/wallMode";
import { useFrame } from "@react-three/fiber";
import { useStore } from "zustand";
import {
  DoubleSide,
  ExtrudeGeometry,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  Shape,
  ShapeGeometry,
  type Material,
} from "three";
import type { Opening, Wall } from "@house/contracts";
import { roomFinishFor, type HouseRoom } from "@house/reconstruct";
import { insidePoint } from "@house/scene-engine";
import { editor } from "../state/editor";
import type { HouseView } from "../state/house";
import { useLighting } from "../theme";
import { oakTexture } from "./Materials";
import { TexturedFloor } from "./Room";
import { boxesToGeometry, wallBoxes, type DoorSwing } from "./houseWalls";
import { CUTAWAY_HEIGHT_M, wallVisibility } from "./wallGeometry";

// The house view's structure (AGE-63): every room's own floor finish, each
// shared wall once with each face in its room's paint, door frames and open
// leaves, framed windows with glass, baseboards, and a soft ceiling light per room.

const EXTERIOR = "#d6d0c6";
const CAP = "#8f877c";
const FIXED: Record<string, { color: string; roughness?: number; metalness?: number }> = {
  cap: { color: CAP, roughness: 0.95 },
  slab: { color: "#b9aa91", roughness: 1 },
  threshold: { color: "#c9bca6", roughness: 0.7 },
  frame: { color: "#2b2926", roughness: 0.5 },
  leaf: { color: "#f1ede5", roughness: 0.6 },
  metal: { color: "#9b9a96", roughness: 0.35, metalness: 0.8 },
};
/** Ceiling lights: only rooms at least this big, at most this many (lights cost every pixel). */
const LIGHT_MIN_AREA_M2 = 2.5;
const NO_OPENINGS: Opening[] = [];
const MAX_CEILING_LIGHTS = 8;

type Finish = ReturnType<typeof roomFinishFor>;

function useFinishes(view: HouseView) {
  const accepted = useStore(editor.scene, (s) => s.scene),
    draft = useStore(editor.draft, (s) => s.scene);
  const byRoom = (draft ?? accepted).appearance?.byRoom;
  return useMemo(
    () =>
      new Map(
        view.house.rooms.map((r) => [
          r.roomId,
          roomFinishFor(byRoom?.[r.roomId], r.type, r.outdoor),
        ]),
      ),
    [view, byRoom],
  );
}

function RoomFloor({ room, finish }: { room: HouseRoom; finish: Finish }) {
  const { floor, slab } = useMemo(() => {
    const shape = new Shape();
    room.shell.floor.polygonXZ.forEach(([x, z], i) =>
      i === 0 ? shape.moveTo(x, -z) : shape.lineTo(x, -z),
    );
    shape.closePath();
    return {
      floor: new ShapeGeometry(shape),
      slab: new ExtrudeGeometry(shape, { depth: 0.16, bevelEnabled: false }),
    };
  }, [room]);
  useEffect(
    () => () => {
      floor.dispose();
      slab.dispose();
    },
    [floor, slab],
  );
  const y = room.shell.floor.elevationY;
  return (
    <group name={`room-floor-${room.roomId}`} userData={{ finish: finish.floorMaterial }}>
      <mesh geometry={slab} rotation={[-Math.PI / 2, 0, 0]} position={[0, y - 0.16, 0]} receiveShadow>
        <meshStandardMaterial color="#b9aa91" roughness={1} />
      </mesh>
      <Suspense
        fallback={
          <mesh geometry={floor} rotation={[-Math.PI / 2, 0, 0]} position={[0, y + 0.002, 0]} receiveShadow>
            <meshStandardMaterial map={oakTexture()} roughness={0.8} />
          </mesh>
        }
      >
        <TexturedFloor geometry={floor} y={y} finish={finish.floorMaterial} />
      </Suspense>
    </group>
  );
}

function colorFor(key: string, sides: { plus: string | null; minus: string | null }, finishes: Map<string, Finish>, casingRoom: string | null) {
  const side = key.endsWith("+") ? sides.plus : key.endsWith("-") ? sides.minus : null;
  if (key.startsWith("paint")) return { color: side ? finishes.get(side)!.wallColor : EXTERIOR, roughness: 0.92 };
  if (key.startsWith("trim") || key === "sill") {
    const room = side ?? sides.plus ?? sides.minus;
    return { color: room ? finishes.get(room)!.trimColor : "#f7f3ec", roughness: 0.6 };
  }
  if (key === "casing") {
    const room = casingRoom ?? sides.plus ?? sides.minus;
    return { color: room ? finishes.get(room)!.trimColor : "#f7f3ec", roughness: 0.6 };
  }
  return FIXED[key] ?? { color: "#cccccc" };
}

function HouseWall({
  wall,
  openings,
  sides,
  doors,
  finishes,
}: {
  wall: Wall;
  openings: Opening[];
  sides: { plus: string | null; minus: string | null };
  doors: Record<string, DoorSwing>;
  finishes: Map<string, Finish>;
}) {
  const mode = useStore(editor.interaction, effectiveWallMode);
  const full = useRef<Mesh>(null),
    glassRef = useRef<Mesh>(null),
    low = useRef<Mesh>(null),
    opacity = useRef(1);
  const frame = useMemo(() => {
    const dx = wall.toXZ[0] - wall.fromXZ[0],
      dz = wall.toXZ[1] - wall.fromXZ[1],
      len = Math.hypot(dx, dz);
    return {
      center: [(wall.fromXZ[0] + wall.toXZ[0]) / 2, (wall.fromXZ[1] + wall.toXZ[1]) / 2] as [number, number],
      yaw: -Math.atan2(dz, dx),
      normal: [-dz / len, dx / len] as [number, number],
    };
  }, [wall]);
  const casingRoom = useMemo(() => openings.map((o) => doors[o.id]?.into).find(Boolean) ?? null, [openings, doors]);
  const built = useMemo(() => {
    const boxes = wallBoxes({ wall, openings, sides, doors });
    const solid = boxesToGeometry(boxes.filter((b) => !b.glass));
    const panes = boxes.filter((b) => b.glass);
    const glass = panes.length ? boxesToGeometry(panes) : null;
    const cut = boxesToGeometry(wallBoxes({ wall, openings, sides, doors, maxY: CUTAWAY_HEIGHT_M }));
    return { solid, glass, cut };
  }, [wall, openings, sides, doors]);
  const materials = useMemo(() => {
    const make = (keys: string[]) =>
      keys.map((k) => {
        const c = colorFor(k, sides, finishes, casingRoom);
        return new MeshStandardMaterial({ color: c.color, roughness: c.roughness ?? 0.8, metalness: c.metalness ?? 0, transparent: true });
      });
    return {
      solid: make(built.solid.keys),
      cut: make(built.cut.keys),
      glass: new MeshPhysicalMaterial({ color: "#d7e8f0", roughness: 0.04, transparent: true, opacity: 0.16, depthWrite: false, side: DoubleSide }),
    };
  }, [built, sides, finishes, casingRoom]);
  useEffect(
    () => () => {
      built.solid.geometry.dispose();
      built.cut.geometry.dispose();
      built.glass?.geometry.dispose();
    },
    [built],
  );
  useEffect(
    () => () => {
      [...materials.solid, ...materials.cut, materials.glass].forEach((m: Material) => m.dispose());
    },
    [materials],
  );
  useEffect(
    () => () => {
      editor.motion.wallVisibility.delete(wall.id);
    },
    [wall.id],
  );
  const exterior = !sides.plus || !sides.minus;
  useFrame(({ camera, invalidate }, dt) => {
    const cx = camera.position.x - frame.center[0],
      cz = camera.position.z - frame.center[1];
    const side = frame.normal[0] * cx + frame.normal[1] * cz;
    const [tx, ty, tz] = editor.motion.cameraTarget;
    const hx = tx - camera.position.x,
      hz = tz - camera.position.z,
      horizontal = Math.hypot(hx, hz);
    const topDown = horizontal < 0.35 * Math.abs(camera.position.y - ty);
    let facing: boolean;
    if (exterior) facing = (sides.plus ? -side : side) > 0.08;
    else if (topDown) facing = false;
    else {
      // Interior walls on the camera's half of the view come down so the rooms behind show.
      const ahead = (hx * (frame.center[0] - tx) + hz * (frame.center[1] - tz)) / (horizontal || 1);
      facing = Math.abs(side) > 0.08 && ahead < 0.6;
    }
    const target = wallVisibility(mode, facing);
    editor.motion.wallVisibility.set(wall.id, target);
    if (full.current) full.current.visible = target > 0;
    if (glassRef.current) glassRef.current.visible = target > 0;
    if (low.current) low.current.visible = target === 0;
    const desired = target === 0 ? 1 : target,
      k = 1 - Math.exp(-Math.min(dt, 0.1) * 12);
    opacity.current += (desired - opacity.current) * k;
    if (Math.abs(opacity.current - desired) < 0.002) opacity.current = desired;
    for (const m of materials.solid) {
      m.opacity = opacity.current;
      m.depthWrite = opacity.current > 0.98;
    }
    materials.glass.opacity = 0.16 * opacity.current;
    if (opacity.current !== desired) invalidate();
  });
  return (
    <group name={`wall-${wall.id}`} position={[frame.center[0], 0, frame.center[1]]} rotation={[0, frame.yaw, 0]}>
      <mesh ref={full} geometry={built.solid.geometry} material={materials.solid} castShadow receiveShadow />
      {built.glass && <mesh ref={glassRef} name="opening-glass" geometry={built.glass.geometry} material={materials.glass} renderOrder={2} />}
      <mesh ref={low} geometry={built.cut.geometry} material={materials.cut} visible={false} receiveShadow />
    </group>
  );
}

/** A point well inside a room's floor for its ceiling light. */
function lightPoint(room: HouseRoom): [number, number] {
  const poly = room.shell.floor.polygonXZ;
  const xs = poly.map((p) => p[0]),
    zs = poly.map((p) => p[1]);
  const c: [number, number] = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...zs) + Math.max(...zs)) / 2];
  if (insidePoint(c, poly)) return c;
  let best = c,
    bestD = Infinity;
  for (let i = 1; i < 12; i++)
    for (let j = 1; j < 12; j++) {
      const p: [number, number] = [Math.min(...xs) + ((Math.max(...xs) - Math.min(...xs)) * i) / 12, Math.min(...zs) + ((Math.max(...zs) - Math.min(...zs)) * j) / 12];
      const d = (p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2;
      if (d < bestD && insidePoint(p, poly)) [best, bestD] = [p, d];
    }
  return best;
}

function CeilingLights({ view }: { view: HouseView }) {
  const boost = useLighting().lamps;
  const lights = useMemo(
    () =>
      view.house.rooms
        .filter((r) => !r.outdoor && r.areaM2 >= LIGHT_MIN_AREA_M2)
        .sort((a, b) => b.areaM2 - a.areaM2)
        .slice(0, MAX_CEILING_LIGHTS)
        .map((r) => ({ id: r.roomId, at: lightPoint(r), y: r.shell.floor.elevationY + (r.shell.ceilingHeightM ?? 2.7) - 0.25, area: r.areaM2 })),
    [view],
  );
  // No shadows: the sun keeps the one shadow map; ceiling lights only fill.
  return (
    <group name="ceiling-lights">
      {lights.map((l) => (
        <pointLight
          key={l.id}
          position={[l.at[0], l.y, l.at[1]]}
          color="#ffe4c4"
          intensity={(1.6 + Math.min(l.area, 25) * 0.09) * boost}
          distance={Math.max(4.5, Math.sqrt(l.area) * 2.2)}
          decay={2}
        />
      ))}
    </group>
  );
}

export function HouseShell({ view }: { view: HouseView }) {
  const finishes = useFinishes(view);
  // Balconies and patios count as outside: exterior paint, no baseboards, cut like outer walls.
  const sides = useMemo(() => {
    const outdoor = new Set(view.house.rooms.filter((r) => r.outdoor).map((r) => r.roomId));
    const inside = (id: string | null) => (id && !outdoor.has(id) ? id : null);
    return Object.fromEntries(
      Object.entries(view.house.wallSides).map(([id, s]) => [id, { plus: inside(s.plus), minus: inside(s.minus) }]),
    );
  }, [view]);
  const perWall = useMemo(() => {
    const byWall = new Map<string, Opening[]>();
    for (const o of view.house.shell.openings) byWall.set(o.wallId, [...(byWall.get(o.wallId) ?? []), o]);
    return byWall;
  }, [view]);
  return (
    <group name="house-shell">
      {view.house.rooms.map((r) => (
        <RoomFloor key={r.roomId} room={r} finish={finishes.get(r.roomId)!} />
      ))}
      {view.house.shell.walls.map((w) => (
        <HouseWall
          key={w.id}
          wall={w}
          openings={perWall.get(w.id) ?? NO_OPENINGS}
          sides={sides[w.id]}
          doors={view.house.doors}
          finishes={finishes}
        />
      ))}
      <CeilingLights view={view} />
    </group>
  );
}
