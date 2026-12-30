// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { initialRoom, rememberRoom } from "./lastRoom";

describe("initialRoom", () => {
  beforeEach(() => {
    const items = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
    });
  });

  it("opens the room named in ?room= over the remembered one", () => {
    rememberRoom("remembered-room");
    expect(initialRoom("?room=5a3a71d4-022b-5c1d-809d-99afe8af5fac")).toBe("5a3a71d4-022b-5c1d-809d-99afe8af5fac");
  });

  it("falls back to the remembered room, else none", () => {
    expect(initialRoom("")).toBeUndefined();
    rememberRoom("remembered-room");
    expect(initialRoom("?perf")).toBe("remembered-room");
  });
});
