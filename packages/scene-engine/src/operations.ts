import { resizeAssembly } from "./resize";
import { hasWallSupport, onCeiling } from "./mounting";
import { bottomContactFaces } from "./contactFaces";
import { moveAssembly, supportedDescendants } from "./assembly";
import { objectsCollide } from "./collision";
import {
  canSupport,
  hasFloorSupport,
  supportCycle,
  topY,
  withContactSupport,
} from "./support";
import {
  SceneObjectSchema,
  SceneOpSchema,
  type AssetSpec,
  type RoomShell,
  type SceneObject,
  type SceneOp,
  type SceneSpec,
} from "@house/contracts";
import {
  doorClearances,
  footprint,
  insidePolygon,
  overlaps,
  wallFootprints,
  verticalBounds,
} from "./geometry";
export type ErrorCode =
  | "OBJECT_LOCKED"
  | "OUT_OF_BOUNDS"
  | "COLLISION"
  | "BLOCKS_OPENING"
  | "UNKNOWN_OBJECT"
  | "UNKNOWN_ASSET"
  | "DUPLICATE_ID"
  | "INVALID_TRANSFORM"
  | "ROOM_MISMATCH"
  | "INVALID_SUPPORT";
export type ValidationError = {
  code: ErrorCode;
  message: string;
  objectId?: string;
};
export type Validation = { ok: true } | { ok: false; error: ValidationError };
export interface SceneContext {
  room: RoomShell;
  assets: Readonly<Record<string, AssetSpec>>;
  roomId?: string;
  /**
   * Additive (house views): the room a piece belongs to. Bounds, walls, doors and
   * supports are then checked against that room instead of `room`.
   */
  roomOf?: (o: SceneObject) => RoomShell | undefined;
}
/** The shell a piece is checked against: its own room in a house view, else the room. */
export const roomFor = (ctx: SceneContext, o: SceneObject): RoomShell =>
  ctx.roomOf?.(o) ?? ctx.room;
const fail = (
  code: ErrorCode,
  message: string,
  objectId?: string,
): Validation => ({ ok: false, error: { code, message, objectId } });
// Explicit semantic rules. These exemptions apply ONLY to floor occupancy, not bounds or doorway clearance.
export const occupancyRules = {
  underlayCategories: ["rug"],
  nonFloorSupports: ["wall", "object"],
} as const;
/**
 * Draft edits pass `allowConflicts` to skip only the checks a later resolve can
 * fix by moving or settling the piece (bounds, wall band, doorway, overlaps,
 * surface contact). Locks, identity, asset, upright rotation and support-reference
 * rules always apply.
 */
export type ValidationOptions = { allowConflicts?: boolean };
export function validateObject(
  scene: SceneSpec,
  o: SceneObject,
  ctx: SceneContext,
  options: ValidationOptions = {},
): Validation {
  if (!SceneObjectSchema.safeParse(o).success)
    return fail(
      "INVALID_TRANSFORM",
      "Use a valid position, rotation, and size.",
    );
  if (
    o.assetId &&
    (!ctx.assets[o.assetId] ||
      ctx.assets[o.assetId].licenseStatus !== "verified")
  )
    return fail("UNKNOWN_ASSET", "This asset is unavailable.");
  const room = roomFor(ctx, o);
  const support = o.placement?.support ?? "floor";
  if (supportCycle(scene, o))
    return fail("INVALID_SUPPORT", "Support cannot form a cycle.");
  if (
    !o.placement?.float &&
    support === "object" &&
    (!o.placement?.parentId ||
      !scene.objects.some(
        (p) => p.id === o.placement?.parentId && p.id !== o.id,
      ))
  )
    return fail("INVALID_SUPPORT", "Choose an existing supporting object.");
  if (
    support === "wall" &&
    !room.walls.some((w) => w.id === o.placement?.parentId)
  )
    return fail("INVALID_SUPPORT", "Choose a supporting wall.");
  if (options.allowConflicts) return { ok: true };
  if (
    !o.placement?.float &&
    support === "floor" &&
    !hasFloorSupport(o, room, ctx.assets)
  )
    return fail(
      "INVALID_SUPPORT",
      "Accept will settle this piece onto the nearest floor or furniture surface.",
    );
  if (!o.placement?.float && support === "wall" && !hasWallSupport(room, o))
    return fail(
      "INVALID_SUPPORT",
      "Mount the rear face on a solid part of the wall.",
    );
  if (
    !o.placement?.float &&
    support === "ceiling" &&
    Math.abs(
      onCeiling(room, o).transform.position[1] - o.transform.position[1],
    ) > 0.0001
  )
    return fail(
      "INVALID_SUPPORT",
      "Accept will mount this piece on the ceiling.",
    );
  if (!o.placement?.float && support === "object") {
    const parent = scene.objects.find((p) => p.id === o.placement?.parentId)!;
    if (!canSupport(parent, o, ctx.assets))
      return fail("INVALID_SUPPORT", "Place the centre over its contact area.");
  }
  if (
    o.transform.position[1] + bottomContactFaces(o, ctx.assets).offsetY <
      room.floor.elevationY - 0.0001 ||
    (room.ceilingHeightM !== undefined &&
      topY(o) > room.floor.elevationY + room.ceilingHeightM + 1e-5)
  )
    return fail("OUT_OF_BOUNDS", "Keep the piece between floor and ceiling.");
  const rect = footprint(o);
  if (!insidePolygon(rect, room.floor.polygonXZ))
    return fail("OUT_OF_BOUNDS", "Keep the whole object inside the room.");
  if (
    support !== "wall" &&
    wallFootprints(room).some((w) => overlaps(rect, w))
  )
    return fail("OUT_OF_BOUNDS", "Leave a little space from the wall.");
  if (
    support !== "wall" &&
    verticalBounds(o).bottom <
      room.floor.elevationY +
        Math.max(
          0,
          ...room.openings
            .filter((o) => o.kind === "door")
            .map((o) => o.bottomM + o.heightM),
        ) &&
    doorClearances(room).some((d) => overlaps(rect, d))
  )
    return fail("BLOCKS_OPENING", "Leave the doorway clear.");
  if (!occupancyRules.underlayCategories.some((c) => c === o.category))
    for (const other of scene.objects) {
      if (
        other.id !== o.id &&
        !occupancyRules.underlayCategories.some((c) => c === other.category) &&
        Math.min(topY(o), topY(other)) -
          Math.max(verticalBounds(o).bottom, verticalBounds(other).bottom) >
          1e-7 &&
        overlaps(rect, footprint(other)) &&
        objectsCollide(o, other, ctx.assets)
      )
        return fail(
          "COLLISION",
          `Would collide with ${other.displayName}.`,
          other.id,
        );
    }
  return { ok: true };
}
export function validateOp(
  scene: SceneSpec,
  op: SceneOp,
  ctx: SceneContext,
  options: ValidationOptions = {},
): Validation {
  if (
    scene.shellId !== ctx.room.id ||
    (ctx.roomId && ctx.roomId !== scene.roomId)
  )
    return fail("ROOM_MISMATCH", "This edit belongs to another room.");
  if (!SceneOpSchema.safeParse(op).success)
    return fail(
      "INVALID_TRANSFORM",
      "Use a valid position, rotation, and size.",
    );
  if (op.type === "add") {
    if (scene.objects.some((o) => o.id === op.object.id))
      return fail("DUPLICATE_ID", "This object is already in the room.");
    return validateObject(scene, op.object, ctx, options);
  }
  if (op.type === "setAppearance") return { ok: true };
  const id = op.type === "replacePhysicalItem" ? op.oldObjectId : op.objectId;
  const obj = scene.objects.find((o) => o.id === id);
  if (!obj)
    return fail("UNKNOWN_OBJECT", "This object is no longer in the room.");
  if (op.type === "setLock" || op.type === "setPlan") return { ok: true };
  if (obj.locked)
    return fail(
      "OBJECT_LOCKED",
      `${obj.displayName} is locked. Unlock it first.`,
      obj.id,
    );
  if (op.type === "setLight")
    return obj.category === "lamp" ||
      (obj.assetId && ctx.assets[obj.assetId]?.light)
      ? { ok: true }
      : fail("INVALID_TRANSFORM", "Choose a light to switch.");
  if (op.type === "setPlacement")
    return validateObject(
      scene,
      { ...obj, placement: op.placement },
      ctx,
      options,
    );
  if (op.type === "setFloat") return { ok: true };
  if (op.type === "delete" || op.type === "replacePhysicalItem") {
    if (
      scene.objects.some(
        (o) => o.placement?.parentId === id && !o.placement?.float,
      )
    )
      return fail("INVALID_SUPPORT", "Move supported objects first.");
  }
  if (op.type === "delete") return { ok: true };
  if (op.type === "changeMaterial" || op.type === "setGroup")
    return { ok: true };
  if (op.type === "replacePhysicalItem") {
    if (scene.objects.some((o) => o.id === op.newObject.id))
      return fail("DUPLICATE_ID", "A replacement needs a new identity.");
    return validateObject(
      { ...scene, objects: scene.objects.filter((o) => o.id !== id) },
      { ...op.newObject, replacesObjectId: id },
      ctx,
      options,
    );
  }
  if (op.type === "resize") {
    const descendants = supportedDescendants(scene, id);
    const locked = scene.objects.find((o) => descendants.has(o.id) && o.locked);
    if (locked)
      return fail(
        "OBJECT_LOCKED",
        `${locked.displayName} is locked. Unlock it before resizing its support.`,
        locked.id,
      );
    const resized = resizeAssembly(
      scene,
      id,
      op.dimensionsM,
      roomFor(ctx, obj),
      ctx.assets,
    );
    for (const item of resized.objects.filter(
      (o) => o.id === id || descendants.has(o.id),
    )) {
      const valid = validateObject(resized, item, ctx, options);
      if (!valid.ok) return valid;
    }
    return { ok: true };
  }
  if (op.type === "move") {
    const descendants = supportedDescendants(scene, id);
    const locked = scene.objects.find((o) => descendants.has(o.id) && o.locked);
    if (locked)
      return fail(
        "OBJECT_LOCKED",
        `${locked.displayName} is locked. Unlock it before moving its support.`,
        locked.id,
      );
    const ratios = op.transform.scale.map((n, i) => n / obj.transform.scale[i]);
    if (descendants.size && ratios.some((n) => Math.abs(n - ratios[0]) > 1e-6))
      return fail("INVALID_TRANSFORM", "Scale a snapped group uniformly.", id);
    const moved = moveAssembly(scene, id, op.transform);
    moved.objects = moved.objects.map((o) =>
      o.id === id
        ? withContactSupport(moved, o, roomFor(ctx, o), ctx.assets)
        : o,
    );
    for (const o of moved.objects) {
      if (o.id !== id && !descendants.has(o.id)) continue;
      const valid = validateObject(moved, o, ctx, options);
      if (!valid.ok) return valid;
    }
    return { ok: true };
  }
  const next = { ...obj, assetId: op.assetId, dimensionsM: op.dimensionsM };
  const validation = validateObject(scene, next, ctx, options);
  if (!validation.ok || options.allowConflicts) return validation;
  const candidateScene = {
    ...scene,
    objects: scene.objects.map((o) => (o.id === id ? next : o)),
  };
  for (const child of candidateScene.objects.filter(
    (o) => o.placement?.parentId === id,
  )) {
    const supported = validateObject(candidateScene, child, ctx);
    if (!supported.ok)
      return fail(
        "INVALID_SUPPORT",
        "Move supported objects together as suggestions first.",
        child.id,
      );
  }
  return validation;
}
export type ApplyResult =
  | { ok: true; scene: SceneSpec }
  | { ok: false; error: ValidationError };
export function applyOp(
  scene: SceneSpec,
  op: SceneOp,
  ctx: SceneContext,
  options: ValidationOptions = {},
): ApplyResult {
  const valid = validateOp(scene, op, ctx, options);
  if (!valid.ok) return valid;
  if (op.type === "setAppearance") {
    const next = { ...scene, revision: scene.revision + 1 };
    if (op.appearance === undefined) delete next.appearance;
    else next.appearance = structuredClone(op.appearance);
    return { ok: true, scene: next };
  }
  let objects: SceneObject[];
  if (op.type === "add")
    objects = [...scene.objects, structuredClone(op.object)];
  else if (op.type === "delete")
    objects = scene.objects.filter((o) => o.id !== op.objectId);
  else if (op.type === "replacePhysicalItem")
    objects = scene.objects.map((o) =>
      o.id === op.oldObjectId
        ? { ...structuredClone(op.newObject), replacesObjectId: op.oldObjectId }
        : o,
    );
  else if (op.type === "resize")
    objects = resizeAssembly(
      scene,
      op.objectId,
      op.dimensionsM,
      roomFor(ctx, scene.objects.find((o) => o.id === op.objectId)!),
      ctx.assets,
    ).objects;
  else if (op.type === "move") {
    const moved = moveAssembly(scene, op.objectId, op.transform);
    objects = moved.objects.map((o) =>
      o.id === op.objectId
        ? withContactSupport(moved, o, roomFor(ctx, o), ctx.assets)
        : o,
    );
  } else
    objects = scene.objects.map((o) => {
      if (o.id !== op.objectId) return o;
      switch (op.type) {
        case "setPlacement": {
          const next = { ...o };
          if (op.placement === undefined) delete next.placement;
          else next.placement = structuredClone(op.placement);
          return next;
        }
        case "setPlan": {
          const next = { ...o };
          if (op.decision === undefined) delete next.renovationDecision;
          else next.renovationDecision = op.decision;
          return next;
        }
        case "setFloat": {
          const next = {
            ...o,
            placement: {
              ...o.placement,
              support: o.placement?.support ?? "floor",
            },
          };
          if (op.float === undefined) delete next.placement.float;
          else next.placement.float = op.float;
          return next;
        }
        case "setGroup": {
          const next = { ...o };
          if (op.groupId === undefined) delete next.groupId;
          else next.groupId = op.groupId;
          return next;
        }
        case "setLight": {
          const next = { ...o };
          if (op.lightOn === undefined) delete next.lightOn;
          else next.lightOn = op.lightOn;
          return next;
        }

        case "replaceAsset":
          return {
            ...o,
            assetId: op.assetId,
            dimensionsM: [...op.dimensionsM],
          };
        case "changeMaterial": {
          const next = { ...o };
          if (op.overrides === undefined) delete next.materialOverrides;
          else next.materialOverrides = structuredClone(op.overrides);
          return next;
        }
        case "setLock":
          return { ...o, locked: op.locked };
      }
    });
  // A pure reducer must not read the wall clock. The persistence adapter stamps real save time.
  return {
    ok: true,
    scene: { ...scene, objects, revision: scene.revision + 1 },
  };
}
/** Internal history checkpoints cover changes the public op union cannot losslessly invert (notably null assets). */
export type Checkpoint = { type: "checkpoint"; scene: SceneSpec };
export type Inverse = SceneOp | Checkpoint;
export function invertOp(before: SceneSpec, op: SceneOp): Inverse {
  if (op.type === "setAppearance")
    return {
      type: "setAppearance",
      appearance: structuredClone(before.appearance),
    };
  if (op.type === "add") return { type: "delete", objectId: op.object.id };
  const id = op.type === "replacePhysicalItem" ? op.oldObjectId : op.objectId;
  const obj = before.objects.find((o) => o.id === id);
  if (!obj) throw new Error("Cannot invert an unknown object");
  switch (op.type) {
    case "setPlacement":
      return {
        type: "setPlacement",
        objectId: id,
        placement: structuredClone(obj.placement),
      };
    case "setPlan":
      return {
        type: "setPlan",
        objectId: id,
        decision: obj.renovationDecision,
      };
    case "setFloat":
      return { type: "checkpoint", scene: structuredClone(before) };
    case "resize":
      return { type: "checkpoint", scene: structuredClone(before) };
    case "setGroup":
      return { type: "setGroup", objectId: id, groupId: obj.groupId };
    case "setLight":
      return { type: "setLight", objectId: id, lightOn: obj.lightOn };
    case "delete":
      return { type: "add", object: structuredClone(obj) };
    case "move":
      return {
        type: "move",
        objectId: id,
        transform: structuredClone(obj.transform),
      };
    case "setLock":
      return { type: "setLock", objectId: id, locked: obj.locked };
    case "changeMaterial":
      return {
        type: "changeMaterial",
        objectId: id,
        overrides: structuredClone(obj.materialOverrides),
      };
    case "replaceAsset":
      return obj.assetId
        ? {
            type: "replaceAsset",
            objectId: id,
            assetId: obj.assetId,
            dimensionsM: [...obj.dimensionsM],
          }
        : { type: "checkpoint", scene: structuredClone(before) };
    case "replacePhysicalItem":
      return { type: "checkpoint", scene: structuredClone(before) };
  }
}
