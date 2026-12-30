// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import ReactThreeTestRenderer from "@react-three/test-renderer";
import { Box3, Mesh, MeshStandardMaterial, Vector3 } from "three";
import { createFixtureScene, type SceneObject } from "@house/contracts";
import { cabinetRunSize } from "@house/scene-engine";
import { Model } from "./Model";
vi.mock("@react-three/drei", () => ({ useGLTF: () => ({ scene: null }), Html: () => null }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const run = {
  kind: "cabinetRun" as const,
  use: "kitchen" as const,
  style: "shaker" as const,
  cabinetColor: "#f5f5f3",
  counter: { finish: "quartz" as const, colorHex: "#eeeeec" },
  backsplash: { kind: "tile" as const, colorHex: "#ffffff" },
  modules: [
    { type: "drawers" as const, widthM: 0.45, upper: true },
    { type: "sink" as const, widthM: 0.8, upper: true },
    { type: "dishwasher" as const, widthM: 0.6 },
  ],
};
const cabinets = (id: string): SceneObject => ({
  ...createFixtureScene().objects[0],
  id,
  assetId: null,
  category: "cabinets",
  displayName: "Kitchen cabinets",
  dimensionsM: cabinetRunSize(run),
  procedural: run,
});

it("draws a cabinet run as a few merged meshes filling the object's box, with no proxy label", async () => {
  const r = await ReactThreeTestRenderer.create(<Model object={cabinets("00000000-0000-4000-8000-00000000c001")} />);
  try {
    const meshes = r.scene.findAll((n) => n.instance instanceof Mesh).map((n) => n.instance as Mesh);
    expect(meshes.length).toBeGreaterThan(4);
    expect(meshes.length).toBeLessThan(12);
    const box = new Box3();
    for (const m of meshes) {
      m.geometry.computeBoundingBox();
      box.union(m.geometry.boundingBox!);
    }
    const size = box.getSize(new Vector3());
    const [w, h, d] = cabinetRunSize(run);
    expect(size.x).toBeCloseTo(w, 4);
    expect(size.y).toBeCloseTo(h, 4);
    expect(size.z).toBeCloseTo(d, 4);
    expect(box.min.y).toBeCloseTo(0, 5);
    // Interaction uses the furniture hitbox, never these meshes.
    expect(meshes.every((m) => m.raycast !== Mesh.prototype.raycast)).toBe(true);
  } finally {
    await r.unmount();
  }
});

it("shares materials (and so textures) between two runs with the same finish", async () => {
  const a = await ReactThreeTestRenderer.create(<Model object={cabinets("00000000-0000-4000-8000-00000000c001")} />);
  const b = await ReactThreeTestRenderer.create(<Model object={cabinets("00000000-0000-4000-8000-00000000c002")} />);
  try {
    const mats = (r: typeof a) => new Set(r.scene.findAll((n) => n.instance instanceof Mesh).map((n) => (n.instance as Mesh).material as MeshStandardMaterial));
    const ma = mats(a),
      mb = mats(b);
    expect([...ma].every((m) => mb.has(m))).toBe(true);
    const counter = [...ma].find((m) => m.name === "cabinet-counter")!;
    expect(counter.map).toBeTruthy();
  } finally {
    await a.unmount();
    await b.unmount();
  }
});

it("still draws a labelled proxy for an object with neither a model nor procedural cabinetry", async () => {
  const r = await ReactThreeTestRenderer.create(<Model object={{ ...cabinets("00000000-0000-4000-8000-00000000c003"), procedural: undefined }} />);
  try {
    const meshes = r.scene.findAll((n) => n.instance instanceof Mesh);
    expect(meshes).toHaveLength(1);
  } finally {
    await r.unmount();
  }
});
