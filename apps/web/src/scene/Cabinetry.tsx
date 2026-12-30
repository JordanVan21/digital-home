// Procedural cabinetry (kitchen runs, islands, vanities): the parametric boxes from
// @house/scene-engine cabinetParts, merged into one mesh per surface. Materials are shared
// by finish across every run (and with them their textures); geometry is per object.
// Interaction uses the furniture hitbox, so these meshes never raycast.
import { useEffect, useMemo } from "react";
import { useThree } from "@react-three/fiber";
import {
  BoxGeometry,
  BufferGeometry,
  Color,
  DataTexture,
  MeshStandardMaterial,
  RepeatWrapping,
  SRGBColorSpace,
  Texture,
  TextureLoader,
} from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { CabinetRun, SceneObject } from "@house/contracts";
import { cabinetParts, type CabinetPartRole } from "@house/scene-engine";
import { BACKSPLASH_TEXTURE, textureUrls } from "./floorFinishes";

const noRaycast = () => null;

/** Planar UVs in metres (by each face's dominant normal), so textures tile at real size. */
function metreUVs(g: BufferGeometry) {
  const p = g.getAttribute("position"),
    n = g.getAttribute("normal"),
    uv = g.getAttribute("uv");
  for (let i = 0; i < p.count; i++) {
    const ax = Math.abs(n.getX(i)),
      ay = Math.abs(n.getY(i)),
      az = Math.abs(n.getZ(i));
    if (ay >= ax && ay >= az) uv.setXY(i, p.getX(i), p.getZ(i));
    else if (ax >= az) uv.setXY(i, p.getZ(i), p.getY(i));
    else uv.setXY(i, p.getX(i), p.getY(i));
  }
  uv.needsUpdate = true;
}

// ---------- shared textures (generated once; no downloads) ----------

/** Deterministic speckle / wood-strip patterns as data textures (work without a canvas). */
function pattern(kind: CabinetRun["counter"]["finish"]): DataTexture {
  const size = 256,
    data = new Uint8Array(size * size * 4);
  let seed = kind === "quartz" ? 11 : kind === "granite" ? 23 : 37;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let v = 1,
        r = 1,
        g = 1,
        b = 1;
      if (kind === "quartz") {
        const s = rnd();
        v = s > 0.985 ? 0.72 : s > 0.94 ? 0.9 : 0.97 + rnd() * 0.03;
        r = g = b = v;
      } else if (kind === "granite") {
        const s = rnd();
        v = s > 0.9 ? 0.35 + rnd() * 0.2 : s > 0.8 ? 1.25 : s > 0.75 ? 0.85 : 0.7 + rnd() * 0.12;
        r = v;
        g = v * 0.98;
        b = v * 0.95;
      } else {
        // Butcher block: strips about 4 cm wide (16 px per 0.04 m at the 0.64 m tile) with grain.
        const strip = Math.floor(x / 16);
        const tone = 0.82 + (((strip * 7919) % 13) / 13) * 0.22;
        const grain = 0.94 + 0.06 * Math.sin(y * 0.35 + strip * 3 + Math.sin(x * 0.7) * 0.8);
        v = tone * grain * (x % 16 === 0 ? 0.8 : 1);
        r = v;
        g = v * 0.97;
        b = v * 0.93;
      }
      const k = (y * size + x) * 4;
      data[k] = Math.min(255, r * 205);
      data[k + 1] = Math.min(255, g * 205);
      data[k + 2] = Math.min(255, b * 205);
      data[k + 3] = 255;
    }
  const t = new DataTexture(data, size, size);
  t.wrapS = t.wrapT = RepeatWrapping;
  // One repeat per 0.64 m of counter.
  t.repeat.set(1 / 0.64, 1 / 0.64);
  t.colorSpace = SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}
const patterns = new Map<string, DataTexture>();
const counterTexture = (k: CabinetRun["counter"]["finish"]) => patterns.get(k) ?? patterns.set(k, pattern(k)).get(k)!;

let subway: Texture[] | undefined;
const waiting = new Set<() => void>();
function backsplashMaps(onLoad: () => void): Texture[] {
  waiting.add(onLoad);
  if (!subway) {
    const loader = new TextureLoader();
    subway = textureUrls(BACKSPLASH_TEXTURE).map((url, i) =>
      loader.load(url, (t) => {
        t.wrapS = t.wrapT = RepeatWrapping;
        t.repeat.set(1 / BACKSPLASH_TEXTURE.tileM, 1 / BACKSPLASH_TEXTURE.tileM);
        if (i === 0) t.colorSpace = SRGBColorSpace;
        t.needsUpdate = true;
        waiting.forEach((f) => f());
      }),
    );
  }
  return subway;
}

// ---------- shared materials ----------

const materials = new Map<string, MeshStandardMaterial>();
const shade = (hex: string, k: number) => "#" + new Color(hex).multiplyScalar(k).getHexString();

function makeMaterial(role: CabinetPartRole, run: CabinetRun, invalidate: () => void): MeshStandardMaterial {
  const std = (name: string, p: ConstructorParameters<typeof MeshStandardMaterial>[0]) => Object.assign(new MeshStandardMaterial(p), { name });
  switch (role) {
    case "carcass":
    case "front":
      return std("cabinet-body", { color: run.cabinetColor, roughness: 0.5 });
    case "toeKick":
      return std("cabinet-toe-kick", { color: shade(run.cabinetColor, 0.45), roughness: 0.9 });
    case "handle":
      return std("cabinet-handle", { color: "#b4b4b2", metalness: 0.9, roughness: 0.3 });
    case "counter": {
      const f = run.counter.finish;
      return std("cabinet-counter", { color: run.counter.colorHex, map: counterTexture(f), roughness: f === "quartz" ? 0.22 : f === "granite" ? 0.28 : 0.55 });
    }
    case "basin":
      return run.use === "vanity"
        ? std("cabinet-basin", { color: "#f7f7f5", roughness: 0.12 })
        : std("cabinet-basin", { color: "#8e9193", metalness: 0.7, roughness: 0.38 });
    case "faucet":
      return std("cabinet-faucet", { color: "#d7d8d9", metalness: 1, roughness: 0.18 });
    case "appliance":
      return std("cabinet-appliance", { color: "#c4c5c6", metalness: 0.75, roughness: 0.33 });
    case "backsplash": {
      const [map, roughnessMap, normalMap] = backsplashMaps(invalidate);
      return std("cabinet-backsplash", { color: run.backsplash.colorHex ?? "#ffffff", map, roughnessMap, normalMap, roughness: 0.6 });
    }
  }
}
function keyFor(role: CabinetPartRole, run: CabinetRun): string {
  switch (role) {
    case "carcass":
    case "front":
    case "toeKick":
      return `${role === "toeKick" ? "toe" : "body"}|${run.cabinetColor}`;
    case "counter":
      return `counter|${run.counter.finish}|${run.counter.colorHex}`;
    case "basin":
      return `basin|${run.use === "vanity" ? "ceramic" : "steel"}`;
    case "backsplash":
      return `splash|${run.backsplash.colorHex ?? "#ffffff"}`;
    default:
      return role;
  }
}
export function cabinetMaterial(role: CabinetPartRole, run: CabinetRun, ghost: boolean, invalidate: () => void): MeshStandardMaterial {
  const key = keyFor(role, run) + (ghost ? "|ghost" : "");
  let m = materials.get(key);
  if (!m) {
    m = makeMaterial(role, run, invalidate);
    if (ghost) Object.assign(m, { transparent: true, opacity: 0.23, depthWrite: false });
    materials.set(key, m);
  }
  return m;
}

export function Cabinetry({ object }: { object: SceneObject }) {
  const run = object.procedural!;
  const invalidate = useThree((s) => s.invalidate);
  const ghost = object.renovationDecision === "remove";
  const meshes = useMemo(() => {
    const byRole = new Map<CabinetPartRole, BufferGeometry[]>();
    for (const p of cabinetParts(run, object.dimensionsM)) {
      const g = new BoxGeometry(...p.size);
      g.translate(...p.center);
      metreUVs(g);
      // Fronts share the carcass material: one mesh for both.
      const role = p.role === "front" ? "carcass" : p.role;
      (byRole.get(role) ?? byRole.set(role, []).get(role)!).push(g);
    }
    return [...byRole].map(([role, gs]) => {
      const geometry = mergeGeometries(gs)!;
      gs.forEach((g) => g.dispose());
      return { role, geometry };
    });
  }, [run, object.dimensionsM]);
  useEffect(() => () => meshes.forEach((m) => m.geometry.dispose()), [meshes]);
  return (
    <group name="cabinetry">
      {meshes.map(({ role, geometry }) => (
        <mesh
          key={role}
          geometry={geometry}
          material={cabinetMaterial(role, run, ghost, invalidate)}
          castShadow={!ghost && role !== "faucet" && role !== "handle"}
          receiveShadow
          raycast={noRaycast}
        />
      ))}
    </group>
  );
}
