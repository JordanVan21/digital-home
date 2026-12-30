import { z } from "zod";
import { UUIDSchema } from "./schemas";

// Floor-plan reconstruction (apartment-list → 3D POC, Task 2).
// PlanIR is what a model reads off a floor-plan image, in image pixels
// (x right, y down). HouseLayout is what packages/reconstruct builds from it:
// how the RoomShells sit in the house and connect. houses.layout stores it.

const finite = z.number().finite();
const positive = finite.positive();
const px = z.tuple([finite, finite]);
const xz = z.tuple([finite, finite]);

export const PLAN_ROOM_TYPES = [
  "living",
  "dining",
  "kitchen",
  "bedroom",
  "bathroom",
  "closet",
  "laundry",
  "hall",
  "entry",
  "patio",
  "balcony",
  "utility",
  "other",
] as const;
export const PlanRoomTypeSchema = z.enum(PLAN_ROOM_TYPES);
export type PlanRoomType = z.infer<typeof PlanRoomTypeSchema>;

/** Room types that are outdoors (no walls of their own; `outdoor: true` in the layout). */
export const OUTDOOR_ROOM_TYPES: readonly PlanRoomType[] = ["patio", "balcony"];

export const PlanRoomSchema = z.object({
  id: z.string().min(1),
  type: PlanRoomTypeSchema,
  label: z.string().optional(),
  /** Image pixels, traced along the wall centrelines; closed implicitly. */
  polygon: z.array(px).min(3),
  /** Printed dimension label: w_ft is the image-horizontal side, h_ft the vertical. */
  dims: z.object({ w_ft: positive, h_ft: positive }).optional(),
});
export type PlanRoom = z.infer<typeof PlanRoomSchema>;

export const PlanOpeningSchema = z.object({
  kind: z.enum(["door", "window", "slider"]),
  /** One room for an exterior door/window, two for a door between rooms. */
  roomIds: z.array(z.string().min(1)).min(1).max(2),
  at: px,
  width_px: positive,
  swing: z.enum(["in", "out"]).optional(),
});
export type PlanOpening = z.infer<typeof PlanOpeningSchema>;

export const PlanItemSchema = z.object({
  kind: z.string().min(1),
  roomId: z.string().min(1),
  at: px,
  size_px: z.tuple([positive, positive]).optional(),
});
export const PlanFurnitureSchema = PlanItemSchema.extend({
  /** Clockwise in the image, degrees. */
  rotation_deg: finite.optional(),
});

export const PlanIRSchema = z
  .object({
    units: z.literal("plan_px"),
    scale: z
      .object({
        metersPerPx: positive,
        source: z.enum(["dimension_labels", "sqft"]),
      })
      .optional(),
    rooms: z.array(PlanRoomSchema).min(1),
    openings: z.array(PlanOpeningSchema),
    fixtures: z.array(PlanItemSchema),
    furniture: z.array(PlanFurnitureSchema).optional(),
    /**
     * Explicit wall/open edges between two rooms. Overrides the room-type
     * default (open between living/dining/kitchen/entry/hall, walled otherwise).
     */
    edges: z
      .array(
        z.object({
          roomIds: z.tuple([z.string().min(1), z.string().min(1)]),
          kind: z.enum(["wall", "open"]),
        }),
      )
      .optional(),
    confidence: finite.min(0).max(1),
    notes: z.array(z.string()),
  })
  .superRefine((p, ctx) => {
    const pairs = new Set<string>();
    for (const { roomIds: [a, b] } of p.edges ?? []) {
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      if (a === b || pairs.has(key))
        ctx.addIssue({ code: "custom", message: `Duplicate or self edge "${key}"` });
      pairs.add(key);
    }
    const ids = new Set(p.rooms.map((r) => r.id));
    if (ids.size !== p.rooms.length)
      ctx.addIssue({ code: "custom", message: "Duplicate room ids" });
    const refs = [
      ...p.openings.flatMap((o) => o.roomIds),
      ...p.fixtures.map((f) => f.roomId),
      ...(p.furniture ?? []).map((f) => f.roomId),
      ...(p.edges ?? []).flatMap((e) => e.roomIds),
    ];
    for (const id of refs)
      if (!ids.has(id))
        ctx.addIssue({ code: "custom", message: `Unknown room id "${id}"` });
  });
export type PlanIR = z.infer<typeof PlanIRSchema>;

const placement = z.object({
  position: z.tuple([finite, finite, finite]),
  rotation: z.tuple([finite, finite, finite, finite]),
});

/** A fixture or furniture slot, in its room's local XZ (the shell's frame). */
const LayoutItemSchema = z.object({
  kind: z.string().min(1),
  roomId: UUIDSchema,
  positionXZ: xz,
  sizeM: z.tuple([positive, positive]).optional(),
  /** Yaw about +Y, radians. */
  rotationY: finite.optional(),
});

export const HouseLayoutSchema = z
  .object({
    version: z.literal(1),
    scale: z.object({
      metersPerPx: positive,
      /** "plan" = the PlanIR's own scale, used when no room carries dims. */
      source: z.enum(["dimension_labels", "sqft", "plan"]),
      /** Indoor floor area at that scale (traced polygons). */
      areaM2: positive,
      sqftHint: positive.nullable(),
    }),
    rooms: z.array(
      z.object({
        roomId: UUIDSchema,
        planRoomId: z.string(),
        name: z.string(),
        type: PlanRoomTypeSchema,
        outdoor: z.boolean(),
        /** Interior (shell floor) area. */
        areaM2: positive,
        /** Room-to-house transform, the shape rooms.placement stores. */
        placement,
      }),
    ),
    connections: z.array(
      z.object({
        roomA: UUIDSchema,
        roomB: UUIDSchema,
        kind: z.enum(["door", "slider", "open"]),
        /** Opening ids on each room's shell; null for an open edge. */
        openingA: UUIDSchema.nullable(),
        openingB: UUIDSchema.nullable(),
        swing: z.enum(["in", "out"]).optional(),
        /** True when reconstruct added it so every room is reachable. */
        inferred: z.boolean().optional(),
      }),
    ),
    /** Edges two rooms share, in house XZ along the traced line. */
    sharedEdges: z.array(
      z.object({
        roomA: UUIDSchema,
        roomB: UUIDSchema,
        kind: z.enum(["wall", "open"]),
        fromXZ: xz,
        toXZ: xz,
        wallA: UUIDSchema.optional(),
        wallB: UUIDSchema.optional(),
      }),
    ),
    entry: z.object({ roomId: UUIDSchema, openingId: UUIDSchema }).nullable(),
    /** Additive: the plan's ceiling height when it states one (house views default to 2.7 m). */
    ceilingHeightM: positive.optional(),
    fixtures: z.array(LayoutItemSchema),
    furniture: z.array(LayoutItemSchema),
    confidence: finite.min(0).max(1),
    notes: z.array(z.string()),
  })
  .superRefine((l, ctx) => {
    const ids = new Set(l.rooms.map((r) => r.roomId));
    if (ids.size !== l.rooms.length)
      ctx.addIssue({ code: "custom", message: "Duplicate room ids" });
    const refs = [
      ...l.connections.flatMap((c) => [c.roomA, c.roomB]),
      ...l.sharedEdges.flatMap((e) => [e.roomA, e.roomB]),
      ...l.fixtures.map((f) => f.roomId),
      ...l.furniture.map((f) => f.roomId),
      ...(l.entry ? [l.entry.roomId] : []),
    ];
    for (const id of refs)
      if (!ids.has(id))
        ctx.addIssue({ code: "custom", message: `Unknown room id "${id}"` });
  });
export type HouseLayout = z.infer<typeof HouseLayoutSchema>;
