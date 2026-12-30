import { Suspense, useLayoutEffect, useMemo, useRef } from "react";
import { Environment } from "@react-three/drei";
import { useThree } from "@react-three/fiber";
import type { DirectionalLight } from "three";
import { useStore } from "zustand";
import { editor } from "../state/editor";
import { useLighting } from "../theme";
import { lightingFrame } from "./lightingFrame";
import { houseViewOf } from "../state/house";
/** One shadow-casting sun, a local CC0 HDR, and room-relative shadow bounds. */
export function Lighting() {
  const shell = useStore(editor.room, (s) => s.room.shell),
    light = useLighting();
  // A whole apartment is viewed from further away: push the fog back to match.
  const house = useStore(editor.room, (s) => !!houseViewOf(s.room.roomId));
  // A narrow (phone) canvas puts the camera further back still.
  const aspect = useThree((s) => s.size.width / Math.max(1, s.size.height));
  const reach = house
    ? lightingFrame(shell, 45).radius * 2.2 * Math.max(1, 1.44 / aspect)
    : 0;
  const frame = useMemo(
    () => lightingFrame(shell, light.sunElevationDeg),
    [shell, light.sunElevationDeg],
  );
  const sun = useRef<DirectionalLight>(null);
  useLayoutEffect(() => {
    const l = sun.current;
    if (!l) return;
    const cam = l.shadow.camera,
      r = frame.radius * (light.id === "golden-hour" ? 1.6 : 1);
    cam.left = -r;
    cam.right = r;
    cam.top = r;
    cam.bottom = -r;
    cam.near = 0.5;
    cam.far = 40;
    cam.updateProjectionMatrix();
    l.target.position.fromArray(frame.target);
    l.target.updateMatrixWorld();
    l.shadow.needsUpdate = true;
  }, [frame, light.id]);
  return (
    <>
      <color attach="background" args={[light.backdrop]} />
      <fog
        attach="fog"
        args={[
          light.backdrop,
          14 + reach,
          (light.id === "golden-hour" ? 32 : 45) + reach * 1.5,
        ]}
      />
      <ambientLight intensity={light.ambient} />
      <hemisphereLight
        args={[
          light.hemisphere.sky,
          light.hemisphere.ground,
          light.hemisphere.intensity,
        ]}
      />
      <directionalLight
        ref={sun}
        position={frame.position}
        intensity={light.sun.intensity}
        color={light.sun.color}
        castShadow
        shadow-mapSize={[2048, 2048]}
        shadow-bias={-0.0004}
        shadow-normalBias={0.02}
        shadow-radius={3}
      />
      <Suspense fallback={null}>
        <Environment
          files={light.environment.file}
          environmentIntensity={light.environment.intensity}
        />
      </Suspense>
    </>
  );
}
