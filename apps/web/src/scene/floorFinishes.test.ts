import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { FLOOR_FINISH_IDS } from "@house/contracts";
import { BACKSPLASH_TEXTURE, floorTexture, FLOOR_TEXTURES } from "./floorFinishes";

const pub = (p: string) => resolve(__dirname, "../../public", p);

describe("floor finish textures", () => {
  it("has a shipped, licensed, tileable texture set for every finish", () => {
    for (const id of FLOOR_FINISH_IDS) {
      const t = FLOOR_TEXTURES[id];
      expect(t, id).toBeDefined();
      for (const map of ["diff", "rough", "nor"]) expect(existsSync(pub(`textures/${t.dir}/${map}.webp`)), `${id} ${map}`).toBe(true);
      const meta = JSON.parse(readFileSync(pub(`textures/${t.dir}/meta.json`), "utf8"));
      expect(meta.license ?? meta.licence).toMatch(/CC0/);
      expect(t.tileM).toBeGreaterThan(0.2);
      expect(t.tint).toMatch(/^#[0-9a-f]{6}$/);
    }
    const source = readFileSync(pub("textures/SOURCE.md"), "utf8");
    for (const t of [...Object.values(FLOOR_TEXTURES), BACKSPLASH_TEXTURE]) expect(source).toContain(`\`${t.dir}/\``);
  });
  it("keeps the original three wood finishes exactly, and falls back to light oak", () => {
    expect(FLOOR_TEXTURES.oak).toEqual({ dir: "floor-oak", tileM: 1.7, tint: "#ffffff" });
    expect(FLOOR_TEXTURES.honey).toEqual({ dir: "floor-oak", tileM: 2.4, tint: "#ffcf95" });
    expect(FLOOR_TEXTURES.walnut).toEqual({ dir: "floor-oak", tileM: 1.7, tint: "#9b7656" });
    expect(floorTexture("something-old")).toBe(FLOOR_TEXTURES.oak);
    expect(floorTexture(undefined)).toBe(FLOOR_TEXTURES.oak);
    expect(floorTexture("carpet-light").dir).toBe("floor-carpet-light");
  });
});
