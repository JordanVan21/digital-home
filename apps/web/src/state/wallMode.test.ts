// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { effectiveWallMode, loadWallMode, saveWallMode, WALL_MODE_KEY } from "./wallMode";

describe("wall mode", () => {
  let items: Map<string, string>;
  beforeEach(() => {
    items = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
    });
  });

  it("defaults to viewing (cutaway)", () => expect(loadWallMode()).toBe("cutaway"));

  it("remembers the choice", () => {
    saveWallMode("show");
    expect(items.get(WALL_MODE_KEY)).toBe("show");
    expect(loadWallMode()).toBe("show");
  });

  it("ignores junk and survives storage errors", () => {
    items.set(WALL_MODE_KEY, "nonsense");
    expect(loadWallMode()).toBe("cutaway");
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
    });
    expect(loadWallMode()).toBe("cutaway");
    expect(() => saveWallMode("show")).not.toThrow();
  });

  it("forces realistic while walking and restores afterwards", () => {
    expect(effectiveWallMode({ wallMode: "cutaway", walk: true })).toBe("show");
    expect(effectiveWallMode({ wallMode: "cutaway", walk: false })).toBe("cutaway");
  });
});
