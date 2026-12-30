import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  results: {} as Record<string, { data: unknown; error: null | { message: string } }>,
  calls: [] as { table: string; op: string; args: unknown[] }[],
  signed: { data: { signedUrl: "https://x/signed?token=t" } as unknown, error: null as unknown },
  signCalls: [] as unknown[][],
  cloudRoomIds: new Set<string>(),
  designParents: new Map<string, string>(),
}));
function builder(table: string) {
  const b: Record<string, unknown> = {};
  for (const op of ["select", "eq", "order", "limit", "maybeSingle"])
    b[op] = (...args: unknown[]) => {
      h.calls.push({ table, op, args });
      return b;
    };
  b.then = (res: (v: unknown) => unknown) => res(h.results[table]);
  return b;
}
vi.mock("../state/cloud", () => ({
  cloudRoomIds: h.cloudRoomIds,
  designParents: h.designParents,
  supabase: {
    from: (t: string) => builder(t),
    storage: {
      from: (bucket: string) => ({
        createSignedUrl: (...a: unknown[]) => {
          h.signCalls.push([bucket, ...a]);
          return Promise.resolve(h.signed);
        },
      }),
    },
  },
}));
import { loadRoomListing, signPlanImage } from "./roomListing";

const ok = (data: unknown) => ({ data, error: null });
beforeEach(() => {
  h.calls.length = 0;
  h.signCalls.length = 0;
  h.cloudRoomIds.clear();
  h.cloudRoomIds.add("room-1");
  h.designParents.clear();
  h.signed = { data: { signedUrl: "https://x/signed?token=t" }, error: null };
  h.results = {
    rooms: ok({ house_id: "house-1" }),
    saved_listing_units: ok([
      {
        id: "unit-1",
        saved_listing_id: "sl-1",
        label: "A2",
        beds: "2.0",
        baths: "1.5",
        sqft_min: 900,
        sqft_max: 950,
        rent_min_cents: 350000,
        plan_images: ["u/sl-1/plans/a2.png"],
      },
    ]),
    saved_listings: ok({
      name: "The Maple",
      address: "1 Main St",
      source_url: "https://www.apartmentlist.com/ca/x/the-maple",
      website: "https://maple.example",
      photos: ["https://res.cloudinary.com/apartmentlist/a.jpg"],
    }),
  };
});

describe("loadRoomListing", () => {
  it("follows room -> house -> unit -> saved listing", async () => {
    const l = await loadRoomListing("room-1");
    expect(l).toMatchObject({
      unitId: "unit-1",
      building: "The Maple",
      unitLabel: "A2",
      beds: 2,
      baths: 1.5,
      rentMinCents: 350000,
      planImages: ["u/sl-1/plans/a2.png"],
      photos: ["https://res.cloudinary.com/apartmentlist/a.jpg"],
    });
    expect(h.calls).toContainEqual({ table: "rooms", op: "eq", args: ["id", "room-1"] });
    expect(h.calls).toContainEqual({ table: "saved_listing_units", op: "eq", args: ["house_id", "house-1"] });
    expect(h.calls).toContainEqual({ table: "saved_listings", op: "eq", args: ["id", "sl-1"] });
  });
  it("is null for a room with no house, no unit, or no listing row", async () => {
    h.results.rooms = ok({ house_id: null });
    expect(await loadRoomListing("room-1")).toBeNull();
    h.results.rooms = ok({ house_id: "house-1" });
    h.results.saved_listing_units = ok([]);
    expect(await loadRoomListing("room-1")).toBeNull();
    h.results.saved_listing_units = ok([{ id: "u", saved_listing_id: "s", label: "x" }]);
    h.results.saved_listings = ok(null);
    expect(await loadRoomListing("room-1")).toBeNull();
  });
  it("does not query for rooms that are not cloud rooms", async () => {
    expect(await loadRoomListing("fixture-room")).toBeNull();
    expect(h.calls).toHaveLength(0);
  });
  it("looks up a saved design through the room it came from", async () => {
    h.designParents.set("design-9", "room-1");
    expect(await loadRoomListing("design-9")).not.toBeNull();
    expect(h.calls[0]).toMatchObject({ table: "rooms" });
    expect(h.calls.find((c) => c.table === "rooms" && c.op === "eq")?.args).toEqual(["id", "room-1"]);
  });
  it("throws on a database error", async () => {
    h.results.rooms = { data: null, error: { message: "boom" } };
    await expect(loadRoomListing("room-1")).rejects.toThrow("boom");
  });
});

describe("signPlanImage", () => {
  it("signs the first plan path for ten minutes", async () => {
    expect(await signPlanImage(["a.png", "b.png"])).toBe("https://x/signed?token=t");
    expect(h.signCalls).toEqual([["listing-media", "a.png", 600]]);
  });
  it("is null with no paths or a signing error", async () => {
    expect(await signPlanImage([])).toBeNull();
    h.signed = { data: null, error: { message: "nope" } };
    expect(await signPlanImage(["a.png"])).toBeNull();
  });
});
