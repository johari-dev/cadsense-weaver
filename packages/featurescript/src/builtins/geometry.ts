import { matrixOf } from "../geometry/Reuse.ts";
import {
  addBodies,
  chainHistory,
  historyOf,
  ordered,
  removeBodies,
  imagesOf,
  mayHaveMade,
  replaceBodies,
  sameAttributeType,
  updateEntities,
  type BodyType,
  type Entity,
  type EntityAttribute,
  type EntityType,
  type History,
  type Origin,
  flatNormal,
} from "../geometry/Model.ts";
import {
  fromList,
  planeFacing,
  ShapeSet,
  subShapes,
  surfaceKind,
  toList,
  xyz,
  type Oc,
  type Shape,
  runOn,
} from "../geometry/occt.ts";
import type { BuiltinCall, BuiltinImpl } from "../runtime/Interpreter.ts";
import type { ModelContext } from "../runtime/ModelContext.ts";
import { equals, FsMap, FsTagged, untag, type FsValue } from "../runtime/Value.ts";
import { checkStored, map } from "./args.ts";
import { properties } from "./edges.ts";
import { distance, reach, wholes } from "../geometry/Query.ts";
import type { Vec3 } from "../geometry/Sketch.ts";
import {
  chainsOf,
  edgeOf,
  flatAt,
  isCounterclockwise,
  isWhole,
  runsOver,
  segmentOf,
  startOf,
  turned,
} from "./chains.ts";
import { cutEach, type CutParts } from "./cuts.ts";
import { tidied } from "./faceEdit.ts";
import {
  idOf,
  isFacingKnown,
  isOrdered,
  kernel,
  magnitude,
  normalized,
  readAttribute,
  resolve,
  resolveFirst,
  transient,
  vector,
} from "./geometryArgs.ts";
import { toTrsf } from "./operations.ts";
import { profilesOf, sweptOrigins } from "./profiles.ts";
import { regenError, stdPlane, stdType } from "./std.ts";
import type { StdBuiltinName } from "./stdBuiltinNames.generated.ts";

// ------------------------------------------------------------------ attributes and properties

/** Where `setProperty` keeps a property on a body: its `PropertyType` member, or `CUSTOM:<id>`. */
function propertyKey(call: BuiltinCall, definition: FsMap): string {
  const type = untag(definition.getField("propertyType"));
  if (typeof type !== "string") return call.fail("propertyType must be a PropertyType.");
  if (type !== "CUSTOM") return type;
  return `CUSTOM:${String(untag(definition.getField("customPropertyId"))).toLowerCase()}`;
}

/** `attributePattern` matching: every key in the pattern is present with an equal value. */
const matchesPattern = (value: FsValue, pattern: FsValue): boolean => {
  const p = untag(pattern);
  if (!(p instanceof FsMap)) return true;
  const v = untag(value);
  return v instanceof FsMap && p.entries().every(([key, expected]) => equals(v.get(key), expected));
};
/** Legacy unnamed attributes are told apart by type tag. */

/** The attributes on `entities` that `definition` selects (by name, pattern, or legacy type). */
function selectAttributes(
  call: BuiltinCall,
  entities: readonly Entity[],
  definition: FsMap,
): EntityAttribute[] {
  const name = untag(definition.getField("name"));
  const pattern = definition.getField("attributePattern");
  return entities.flatMap((entity) =>
    entity.attributes.filter((attribute) => {
      // Whether it fits a pattern hangs on its value.
      if (pattern !== undefined && attribute.name === (typeof name === "string" ? name : null))
        readAttribute(call, attribute);
      if (typeof name === "string")
        return attribute.name === name && matchesPattern(attribute.value, pattern);
      if (pattern !== undefined)
        return (
          attribute.name === null &&
          sameAttributeType(attribute.value, pattern) &&
          matchesPattern(attribute.value, pattern)
        );
      return true;
    }),
  );
}
const uniqueValues = (values: readonly FsValue[]) =>
  values.filter((value, i) => values.findIndex((other) => equals(other, value)) === i);

// ------------------------------------------------------------------ extrude

/** Model size, for "through all" extrudes. */
function modelExtent(oc: Oc, shapes: readonly Shape[]): number {
  const box = new oc.Bnd_Box();
  for (const shape of shapes) oc.BRepBndLib.Add(shape, box, false);
  if (box.IsVoid()) return 1;
  return (
    Math.hypot(
      box.GetXMax() - box.GetXMin(),
      box.GetYMax() - box.GetYMin(),
      box.GetZMax() - box.GetZMin(),
    ) +
    Math.hypot(box.GetXMax(), box.GetYMax(), box.GetZMax()) +
    1
  );
}

const dot = (a: readonly number[], b: readonly number[]) =>
  a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;

/**
 * How far `profile` goes along unit `direction` before it lands on the next of `bodies`. Only where
 * all of it lands on a solid's flat faces square to its way at once, which leaves one answer;
 * anywhere else the extrude would end on several surfaces, which isn't built here.
 */
function distanceToNext(
  call: BuiltinCall,
  oc: Oc,
  bodies: readonly Entity[],
  profile: readonly Shape[],
  direction: Vec3,
  throughAll: number,
): number {
  const shapesOf = (type: BodyType) =>
    bodies.filter((body) => body.bodyType === type).map((body) => body.shape);
  const solids = shapesOf("SOLID");
  const scaledBy = (length: number) =>
    new oc.gp_Vec(direction[0] * length, direction[1] * length, direction[2] * length);
  const swept = (from: number, length: number) =>
    profile.map((face) => {
      const move = new oc.gp_Trsf();
      move.SetTranslation(scaledBy(from));
      const start = new oc.BRepBuilderAPI_Transform(face, move, true, false).Shape();
      return new oc.BRepPrimAPI_MakePrism(start, scaledBy(length), false, true).Shape();
    });
  /** What of `path` the solids take up. */
  const inside = (path: readonly Shape[]) => {
    const common = new oc.BRepAlgoAPI_Common();
    common.SetArguments(toList(oc, path));
    common.SetTools(toList(oc, solids));
    common.SetNonDestructive(true);
    common.Build(new oc.Message_ProgressRange());
    return common.HasErrors() ? [] : subShapes(oc, common.Shape(), "SOLID");
  };
  const back: Vec3 = [-direction[0], -direction[1], -direction[2]];
  const start = levelOf(call, oc, profile, direction);
  const hits = inside(swept(0, throughAll));
  if (hits.length === 0)
    return call.unsupported(
      "Extruding up to the next face with nothing ahead isn't known locally.",
    );
  const next = Math.min(...hits.map((hit) => -reach(oc, hit, back, call.unsupported))) - start;
  // Each face by itself: one can land a hair later than another, on two faces a hair apart, or on one
  // that slopes a hair, which the slice below doesn't show.
  const together = swept(0, next + 2 * LANDING).every((path) => {
    const landings = inside([path])
      .flatMap((hit) => subShapes(oc, hit, "FACE"))
      .filter((face) => !runsAlong(oc, face, direction));
    const ahead = landings.filter((face) => {
      const normal = flatNormal(oc, face);
      return !normal || dot(normal, direction) < 0;
    });
    return (
      ahead.length > 0 &&
      ahead.every((face) => {
        const normal = flatNormal(oc, face);
        return (
          normal !== null &&
          offSquare(normal, direction) <= SQUARE &&
          Math.abs(-reach(oc, face, back, call.unsupported) - start - next) < NOWHERE
        );
      })
    );
  });
  // Surfaces end an extrude too.
  const path = swept(0, next);
  if (shapesOf("SHEET").some((sheet) => path.some((part) => distance(oc, part, sheet) < 1e-7)))
    return call.unsupported(
      "Extruding up to the next face past a surface is not supported locally yet.",
    );
  // Of a thin slice just past the landing nothing may be left outside, however small beside the rest.
  const beside = new oc.BRepAlgoAPI_Cut();
  beside.SetArguments(toList(oc, swept(next, LANDING)));
  beside.SetTools(toList(oc, solids));
  if (
    next < LANDING ||
    !together ||
    runOn(oc, beside).HasErrors() ||
    subShapes(oc, beside.Shape(), "SOLID").length > 0
  )
    return call.unsupported(
      "Extruding up to the next face is only supported locally where the whole profile lands on flat faces square to it at once.",
    );
  return next;
}
/** Whether `face` is a wall along unit `direction`, like the sides of a straight extrude. */
function runsAlong(oc: Oc, face: Shape, direction: Vec3): boolean {
  const normal = flatNormal(oc, face);
  if (normal) return Math.abs(dot(normal, direction)) < 1e-9;
  const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face), true);
  const kind = surfaceKind(surface);
  if (kind === "Cylinder")
    return offSquare(xyz(surface.Cylinder().Axis().Direction()), direction) < 1e-9;
  return kind === "SurfaceOfExtrusion" && offSquare(xyz(surface.Direction()), direction) < 1e-9;
}
/** The sine of the angle between two units: of a small angle the cosine says nothing. */
const offSquare = (a: readonly [number, number, number], b: readonly [number, number, number]) =>
  Math.hypot(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]);

/** How far along unit `direction` a flat `profile` lies that is square to it; others stop. */
function levelOf(call: BuiltinCall, oc: Oc, profile: readonly Shape[], direction: Vec3): number {
  const back: Vec3 = [-direction[0], -direction[1], -direction[2]];
  const start = -reach(oc, profile[0]!, back, call.unsupported);
  // Faces at other heights, or slanted ones, would land at other times.
  const level = profile.every((face) =>
    [reach(oc, face, direction, call.unsupported), -reach(oc, face, back, call.unsupported)].every(
      (height) => Math.abs(height - start) < 1e-9,
    ),
  );
  return level
    ? start
    : call.unsupported(
        "Extruding up to something is only supported locally from flat faces square to the way, at one height.",
      );
}

/**
 * How far `profile` goes along unit `direction` to the plane or flat face `target`. A plane has no
 * end, like the one std puts through a picked vertex. Whether Onshape carries a face on past its
 * edges isn't recorded, so all of the profile must land on it.
 */
function distanceToFace(
  call: BuiltinCall,
  oc: Oc,
  target: Entity,
  profile: readonly Shape[],
  direction: Vec3,
): number {
  const normal = target.type === "FACE" ? flatNormal(oc, target.shape) : null;
  if (!normal || offSquare(normal, direction) > SQUARE)
    return call.unsupported(
      "Extruding up to a face is only supported locally for flat faces and planes square to the way.",
    );
  levelOf(call, oc, profile, direction);
  const plane = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(target.shape), true).Plane();
  // At every corner of the profile, which can be far from the plane's origin and spread out.
  const heights = profile
    .flatMap((face) => subShapes(oc, face, "VERTEX"))
    .map((corner) => {
      const from = xyz(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(corner)));
      const away = xyz(plane.Location()).map((c, i) => c - from[i]!);
      return dot(away, normal) / dot(direction, normal);
    });
  const ahead = Math.min(...heights);
  if (Math.max(...heights) - ahead > NOWHERE)
    return call.unsupported(
      "The plane to extrude up to isn't quite square to the way: it's nearer to one part of the sketch than to another.",
    );
  if (ahead < NOWHERE)
    return call.unsupported(
      "The face or plane to extrude up to isn't ahead of the sketch. What Onshape does then isn't known; flip the direction or pick another.",
    );
  if (target.construction) return ahead;
  const move = new oc.gp_Trsf();
  move.SetTranslation(
    new oc.gp_Vec(direction[0] * ahead, direction[1] * ahead, direction[2] * ahead),
  );
  const landed = profile.map((face) =>
    new oc.BRepBuilderAPI_Transform(face, move, true, false).Shape(),
  );
  const beside = new oc.BRepAlgoAPI_Cut();
  beside.SetArguments(toList(oc, landed));
  beside.SetTools(toList(oc, [target.shape]));
  if (runOn(oc, beside).HasErrors() || subShapes(oc, beside.Shape(), "FACE").length > 0)
    return call.unsupported(
      "Part of this extrude would miss the face it goes up to. Whether Onshape carries the face on isn't known; extrude up to a plane at that height, or by a depth.",
    );
  return ahead;
}

/** Std's `TOLERANCE.zeroAngle`, in radians. */
const SQUARE = 1e-11;
/** Std's `TOLERANCE.zeroLength`, in meters: nearer than this, something isn't ahead at all. */
const NOWHERE = 1e-8;
/** The slice checked past where an extrude lands, in meters. */
const LANDING = 1e-5;

/** Signed distance for one end of an extrude. `upTo` measures to the next of some bodies, or a face. */
function bound(
  call: BuiltinCall,
  definition: FsMap,
  end: "end" | "start",
  throughAll: () => number,
  upTo: (type: "UP_TO_NEXT" | "UP_TO_BODY" | "UP_TO_SURFACE", entity: FsValue) => number,
  /** Whether it's measured the way std gives an offset: `direction` for the end, against it for the start. */
  offsetSign: number,
): number {
  const type = String(
    untag(definition.getField(`${end}Bound`)) ?? (end === "end" ? "BLIND" : "NONE"),
  );
  if (type === "NONE" || (end === "start" && definition.getField("startBound") === undefined))
    return 0;
  if (type === "BLIND") return magnitude(call, definition.getField(`${end}Depth`), `${end}Depth`);
  if (type === "THROUGH_ALL") return throughAll();
  if (type === "UP_TO_NEXT" || type === "UP_TO_BODY" || type === "UP_TO_SURFACE") {
    const reached = upTo(type, definition.getField(`${end}BoundEntity`));
    const offset =
      magnitude(call, definition.getField(`${end}TranslationalOffset`) ?? 0, end) * offsetSign;
    return reached + offset > NOWHERE
      ? reached + offset
      : call.unsupported(
          "An extrude whose offset takes it back past its sketch isn't known locally.",
        );
  }
  return call.unsupported(`Extrude bound ${type} is not supported locally yet.`);
}

/**
 * Extrudes sketch lines and arcs into surfaces: one of each chain of them that meet. As recorded in
 * Onshape, a surface faces to the right of its first curve the way it's drawn, seen against the
 * extrude (its thickness goes there first), but a circle's faces outward either way.
 */
function extrudeCurves(
  call: BuiltinCall,
  model: ModelContext,
  oc: Oc,
  id: readonly string[],
  definition: FsMap,
  picked: readonly Entity[],
) {
  const direction = normalized(vector(call, definition.getField("direction"), 3, "direction"));
  const [end, start] = (["end", "start"] as const).map((side) => {
    const type = untag(definition.getField(`${side}Bound`)) ?? (side === "end" ? "BLIND" : "NONE");
    if (type === "NONE") return 0;
    return type === "BLIND"
      ? magnitude(call, definition.getField(`${side}Depth`), `${side}Depth`)
      : call.unsupported(
          "Extruding curves into a surface up to something is not supported locally yet; extrude by a depth.",
        );
  }) as [number, number];
  const back = untag(definition.getField("isStartBoundOpposite")) === false ? -start : start;
  if (end + back < 1e-12)
    return end + back > -1e-12
      ? call.fail("The extrude has zero depth.")
      : call.unsupported("Extruding a surface back past its sketch is not supported locally yet.");
  const given = definition.getField("transform");
  const placed = given === undefined ? new oc.gp_Trsf() : toTrsf(call, oc, given);
  if (placed.IsNegative())
    return call.unsupported("Extruding mirrored curves into a surface is not supported locally.");
  // Only a sketch's own curve is known to run the way it's drawn, not a region's or a part's edge.
  if (picked.some(({ sketch }) => typeof sketch?.entityId !== "string"))
    return call.unsupported(
      "Extruding other edges than a sketch's own curves into a surface is not supported locally yet. Pick lines drawn in a sketch.",
    );
  for (const { shape } of picked) {
    const [x, y, z] = model.sketchPlane(shape)?.normal ?? [0, 0, 0];
    const normal = new oc.gp_Vec(x, y, z).Transformed(placed);
    if (
      normal.Crossed(new oc.gp_Vec(...direction)).Magnitude() > SQUARE ||
      normal.Magnitude() < 0.5
    )
      return call.unsupported(
        "Extruding curves into a surface at a slant to their sketch is not supported locally yet.",
      );
  }
  const curves = picked.map((entity) => ({
    ...entity,
    shape: new oc.BRepBuilderAPI_Transform(entity.shape, placed, true, false).Shape(),
  }));
  const from = startOf(oc, curves[0]!.shape);
  const flat = flatAt(from, direction);
  const segments = curves.map((curve) => segmentOf(call, oc, curve, flat, "surface"));
  const [x, y, z] = direction.map((c, i) => from[i]! - c * back) as [number, number, number];
  const atStart = flatAt([x, y, z], direction);
  const entityOf = new Map(segments.map((segment, i) => [segment, picked[i]!]));
  const ordered = isOrdered(call, model, oc, definition.getField("entities"));
  const surfaces = chainsOf(call, segments, "surface").map((chain) => {
    const { first, picked: sources, segments: drawn, closed, mixed } = chain;
    const isCircle = isWhole(first);
    // Around a loop, "to the right" is outward counterclockwise. Where the two rules disagree, only a
    // circle's answer is recorded.
    // Where the picks don't say which curve is first, each of them could be.
    const firsts = ordered ? [first] : sources;
    const inward =
      firsts.some(({ arc }) => arc?.turn === -1) || (closed && !isCounterclockwise(drawn));
    if (!isCircle && (inward || (mixed && !ordered)))
      return call.unsupported(
        "Which way Onshape has this surface face isn't known. Pick its curves one by one, starting with a line drawn in the sketch, or extrude the other way.",
      );
    if (runsOver(drawn, closed))
      return call.unsupported(
        "The curves of this surface run over each other. What Onshape makes of that isn't known.",
      );
    const chained = isCircle && inward ? drawn.map(turned) : drawn;
    const maker = new oc.BRepBuilderAPI_MakeWire();
    // The wire's own copy of each edge.
    const edges = chained.map((segment) => {
      maker.Add(edgeOf(oc, atStart, segment));
      return maker.Edge();
    });
    const prism = new oc.BRepPrimAPI_MakePrism(
      maker.Wire(),
      new oc.gp_Vec(...(direction.map((c) => c * (end + back)) as [number, number, number])),
      false,
      true,
    );
    const origins = new ShapeSet<Pick<Origin, "kind" | "from">>(oc);
    for (const [i, edge] of edges.entries()) {
      const from = [entityOf.get(sources[i]!)!.id];
      for (const face of fromList(oc, prism.Generated(edge)))
        origins.set(face, { kind: "SWEPT", from });
      origins.set(prism.FirstShape(edge), { kind: "START", from });
      origins.set(prism.LastShape(edge), { kind: "END", from });
    }
    const all = { kind: "SWEPT" as const, from: sources.map((one) => entityOf.get(one)!.id) };
    return {
      // OpenCascade's faces look to the left of the wire.
      shape: prism.Shape().Reversed(),
      bodyType: "SHEET" as const,
      createdBy: id,
      origin: (shape: Shape, type: EntityType) => (type === "BODY" ? all : origins.get(shape)),
      annotate: (shape: Shape) => {
        const kind = origins.get(shape)?.kind;
        return { cap: kind === "START" || kind === "END" ? kind : null };
      },
    };
  });
  model.geometry = addBodies(oc, model.geometry, surfaces).state;
}

export const GEOMETRY_BUILTINS = {
  evaluateQuery: ([ctx, args], call) => {
    const { model, oc } = kernel(call, ctx);
    return resolve(call, model, oc, map(call, args, "definition").getField("query")).map((entity) =>
      transient(call, entity),
    );
  },
  evaluateQueryCount: ([ctx, args], call) => {
    const { model, oc } = kernel(call, ctx);
    return resolve(call, model, oc, map(call, args, "definition").getField("query")).length;
  },
  isQueryEmpty: ([ctx, args], call) => {
    const { model, oc } = kernel(call, ctx);
    return resolve(call, model, oc, map(call, args, "definition").getField("query")).length === 0;
  },
  transientIdToString: ([id]) => String(untag(id)),

  opExtrude: ([ctx, id, value], call) => {
    const { model, oc } = kernel(call, ctx);
    const definition = map(call, value, "definition");
    const entities = resolve(call, model, oc, definition.getField("entities"));
    if (!isFacingKnown(call, model, oc, definition.getField("entities")))
      return call.unsupported(
        "This pick finds things that face different ways, and which one Onshape extrudes by isn't known. Pick them one by one, the one that says the way first.",
      );
    const curves = entities.filter((entity) => entity.type === "EDGE");
    if (curves.length && curves.length < entities.length)
      return call.unsupported("Extruding curves together with faces is not supported locally yet.");
    if (curves.length) return extrudeCurves(call, model, oc, idOf(id), definition, curves);
    const faces = entities.filter((entity) => entity.type === "FACE");
    if (faces.length === 0) return call.fail("Nothing to extrude.");
    const direction = normalized(vector(call, definition.getField("direction"), 3, "direction"));
    // std moves the profile first: to its start offset, or to where a feature pattern puts it.
    const given = definition.getField("transform");
    const moved = given === undefined ? new oc.gp_Trsf() : toTrsf(call, oc, given);
    const starts = faces.map((face) =>
      new oc.BRepBuilderAPI_Transform(face.shape, moved, true, false).Shape(),
    );
    // A blind extrude needs no bounding box of the rest of the studio.
    let extent: number | undefined;
    const throughAll = () =>
      (extent ??= modelExtent(oc, [
        ...ordered(model.geometry, (entity) => entity.type === "BODY").map(
          (entity) => entity.shape,
        ),
        ...starts,
      ]));
    // startDepth extends opposite `direction`; isStartBoundOpposite (default true) keeps that sense.
    const startSign = untag(definition.getField("isStartBoundOpposite")) === false ? -1 : 1;
    const upTo =
      (sign: number): Parameters<typeof bound>[4] =>
      (type, picked) => {
        const way: Vec3 = [direction[0] * sign, direction[1] * sign, direction[2] * sign];
        const next = (bodies: readonly Entity[]) =>
          distanceToNext(call, oc, bodies, starts, way, throughAll());
        if (type === "UP_TO_NEXT")
          return next(
            ordered(
              model.geometry,
              (entity) => entity.type === "BODY" && !entity.construction && entity.sketch === null,
            ),
          );
        const targets = wholes(model.geometry, resolve(call, model, oc, picked));
        const [target] = targets;
        if (!target || targets.length > 1)
          return call.unsupported("Extruding up to several things is not supported locally yet.");
        return type === "UP_TO_SURFACE"
          ? distanceToFace(call, oc, target, starts, way)
          : target.bodyType === "SOLID" && target.type === "BODY"
            ? next([target])
            : call.unsupported("Extruding up to a surface body is not supported locally yet.");
      };
    const end = bound(call, definition, "end", throughAll, upTo(1), 1);
    const start =
      bound(call, definition, "start", throughAll, upTo(-startSign), startSign) * startSign;
    const length = end + start;
    if (Math.abs(length) < 1e-12) return call.fail("The extrude has zero depth.");
    const step = model.rebuilding?.start(model.geometry, idOf(id), faces, {
      extrude: direction,
      start,
      end,
      transform: given === undefined ? null : matrixOf(moved),
    });
    if (step?.kept) {
      model.geometry = step.kept;
      return undefined;
    }
    const caps = new ShapeSet<"START" | "END">(oc);
    const profiles = profilesOf(oc, model.geometry, faces);
    if (!profiles) return regenError(call, "EXTRUDE_FAILED");
    const solids = profiles.map((profile) => {
      const offset = new oc.gp_Trsf();
      offset.SetTranslation(
        new oc.gp_Vec(-direction[0] * start, -direction[1] * start, -direction[2] * start),
      );
      const placed = new oc.BRepBuilderAPI_Transform(
        profile.face,
        offset.Multiplied(moved),
        true,
        false,
      );
      const prism = new oc.BRepPrimAPI_MakePrism(
        placed.Shape(),
        new oc.gp_Vec(direction[0] * length, direction[1] * length, direction[2] * length),
        false,
        true,
      );
      for (const cap of subShapes(oc, prism.FirstShape(), "FACE"))
        caps.set(cap, length > 0 ? "START" : "END");
      for (const cap of subShapes(oc, prism.LastShape(), "FACE"))
        caps.set(cap, length > 0 ? "END" : "START");
      const solid = prism.Shape();
      // A negative-length prism comes out inside-out; reversing it keeps volumes positive.
      return {
        shape: length < 0 ? solid.Reversed() : solid,
        origin: sweptOrigins(oc, profile, (part) => placed.ModifiedShape(part), prism, {
          reversed: length < 0,
        }),
      };
    });
    model.geometry = addBodies(
      oc,
      model.geometry,
      solids.map((solid) => ({
        ...solid,
        bodyType: "SOLID" as const,
        createdBy: idOf(id),
        annotate: (s: Shape) => ({ cap: caps.get(s) ?? null }),
      })),
    ).state;
    step?.save(model.geometry);
    return undefined;
  },

  /**
   * The plane of the first entity `face` resolves to: a planar face's, or a mate connector's XY
   * plane (std's `QueryFilterCompound.ALLOWS_PLANE` sends both, e.g. cPlane's offset plane).
   */
  evPlane: ([ctx, args], call) => {
    const { model, oc } = kernel(call, ctx);
    const entity = resolveFirst(call, model, oc, map(call, args, "definition").getField("face"), {
      plane: true,
    });
    // A mate connector's body and vertex carry its coordinate system; std's `plane(cSys)`.
    const frame = entity && model.frameOf(entity);
    if (frame) return stdPlane(call, frame.origin, frame.zAxis, frame.xAxis);
    if (entity?.type !== "FACE")
      return call.fail("CANNOT_RESOLVE_PLANE: no planar face or mate connector to evaluate.");
    const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(entity.shape), true);
    if (surfaceKind(surface) !== "Plane")
      return call.fail("CANNOT_RESOLVE_PLANE: the face isn't planar.");
    const position = surface.Plane().Position();
    // A reversed face's outward normal is opposite its surface's; keep x, flip the normal.
    const flip = String(entity.shape.Orientation()) === "TopAbs_REVERSED" ? -1 : 1;
    const [nx, ny, nz] = planeFacing(surface.Plane());
    // The origin is the face's centroid, integrated as accurately as evArea's. Unverified: Onshape doesn't document it.
    const centroid = properties(oc, entity.shape, 2, call.unsupported).center;
    return stdPlane(call, centroid, [nx * flip, ny * flip, nz * flip], xyz(position.XDirection()));
  },

  setAttribute: ([ctx, value], call) => {
    const { model, oc } = kernel(call, ctx);
    const definition = map(call, value, "definition");
    const entities = resolve(call, model, oc, definition.getField("entities"));
    if (entities.length === 0) return call.fail("setAttribute: entities resolve to nothing.");
    const name = untag(definition.getField("name"));
    const attribute = definition.getField("attribute");
    checkStored(call, attribute);
    // Its axis is the kernel's, either way along the hole.
    const isThread =
      attribute instanceof FsTagged &&
      attribute.tag === stdType(call, "cosmeticThreadUtils.fs", "CosmeticThreadData");
    const note = {
      value: attribute,
      ...(model.exact && isThread ? { unsure: true as const } : {}),
    };
    model.geometry = updateEntities(
      model.geometry,
      entities.map((entity) => entity.id),
      (entity) => ({
        ...entity,
        attributes:
          typeof name === "string"
            ? [
                ...entity.attributes.filter((existing) => existing.name !== name),
                ...(attribute === undefined ? [] : [{ name, ...note }]),
              ]
            : [
                ...entity.attributes.filter(
                  (existing) =>
                    existing.name !== null || !sameAttributeType(existing.value, attribute),
                ),
                { name: null, ...note },
              ],
      }),
    );
    return undefined;
  },
  getAttributes: ([ctx, value], call) => {
    const { model, oc } = kernel(call, ctx);
    const definition = map(call, value, "definition");
    return uniqueValues(
      selectAttributes(
        call,
        resolve(call, model, oc, definition.getField("entities")),
        definition,
      ).map((attribute) => readAttribute(call, attribute)),
    );
  },
  getAttribute: ([ctx, value], call) => {
    const { model, oc } = kernel(call, ctx);
    const definition = map(call, value, "definition");
    const entity = resolve(call, model, oc, definition.getField("entity"))[0];
    const name = untag(definition.getField("name"));
    const found = entity?.attributes.find((attribute) => attribute.name === name);
    return found && readAttribute(call, found);
  },
  getAllAttributes: ([ctx, value], call) => {
    const { model, oc } = kernel(call, ctx);
    const entity = resolve(call, model, oc, map(call, value, "definition").getField("entity"))[0];
    return FsMap.fromEntries(
      (entity?.attributes ?? []).flatMap((attribute) =>
        attribute.name === null ? [] : [[attribute.name, readAttribute(call, attribute)] as const],
      ),
    );
  },
  removeAttributes: ([ctx, value], call) => {
    const { model, oc } = kernel(call, ctx);
    const definition = map(call, value, "definition");
    const entities = resolve(call, model, oc, definition.getField("entities"));
    for (const entity of entities) {
      const remove = new Set(selectAttributes(call, [entity], definition));
      model.geometry = updateEntities(model.geometry, [entity.id], (kept) => ({
        ...kept,
        attributes: kept.attributes.filter((attribute) => !remove.has(attribute)),
      }));
    }
    return undefined;
  },

  setProperty: ([ctx, value], call) => {
    const { model, oc } = kernel(call, ctx);
    const definition = map(call, value, "definition");
    const key = propertyKey(call, definition);
    const setTo = definition.getField("value");
    checkStored(call, setTo);
    if (setTo === undefined) return call.fail("setProperty needs a value.");
    // Std: bodies take every property, faces only APPEARANCE and NAME.
    const entities = resolve(call, model, oc, definition.getField("entities"));
    const faces = entities.filter((entity) => entity.type === "FACE");
    if (faces.length > 0 && key !== "APPEARANCE" && key !== "NAME")
      return call.unsupported(`setProperty ${key} on faces is not supported locally yet.`);
    model.geometry = updateEntities(
      model.geometry,
      [...entities.filter((entity) => entity.type === "BODY"), ...faces].map((entity) => entity.id),
      (entity) => ({ ...entity, properties: new Map([...entity.properties, [key, setTo]]) }),
    );
    return undefined;
  },
  // Std: getProperty "cannot be called on the current context inside custom features", and a
  // preview only ever has that context. Reading what setProperty stored would pass here and fail
  // in Onshape.
  getProperty: (_args, call) =>
    call.fail(
      "getProperty can't read the Part Studio a custom feature runs in. Onshape allows it only in table functions, editing logic and manipulator change functions.",
    ),

  // Sheet metal doesn't exist locally, so no query contains flattened sheet metal.
  queryContainsFlattenedSheetMetal: ([ctx], call) => {
    kernel(call, ctx);
    return false;
  },

  opBoolean: ([ctx, id, value], call) => {
    const { model, oc } = kernel(call, ctx);
    const definition = map(call, value, "definition");
    const bodies = (field: string) => {
      const query = definition.getField(field);
      if (query === undefined) return [];
      const ids = [...new Set(resolve(call, model, oc, query).map((entity) => entity.body))];
      return ids.map((bodyId) => model.geometry.entities.get(bodyId)!);
    };
    const tools = bodies("tools");
    const targets = bodies("targets");
    model.recordBooleanInputs(tools, targets);
    const operation = String(untag(definition.getField("operationType")));
    const keepTools = untag(definition.getField("keepTools")) === true;
    if (tools.length === 0) return regenError(call, "BOOLEAN_NEED_ONE_SOLID");
    if ([...tools, ...targets].some((body) => body.bodyType !== "SOLID"))
      return call.unsupported("Booleans on surface bodies are not supported locally yet.");

    const reuse = keepTools
      ? undefined
      : model.rebuilding?.start(model.geometry, idOf(id), [...tools, ...targets], {
          boolean: operation,
          tools: tools.length,
        });
    if (reuse?.kept) {
      model.geometry = reuse.kept;
      return undefined;
    }
    type Algorithm = InstanceType<Oc["BRepAlgoAPI_BooleanOperation"]>;
    /** What came out, and what became of what went in. */
    interface Built {
      readonly results: readonly { readonly shape: Shape; readonly from?: string }[];
      readonly history: History;
      readonly parts?: CutParts;
    }
    /** Whether a build gave nothing because its faces couldn't be merged. */
    const failed = { untidy: false };
    const built = (algorithm: Algorithm, inputs: readonly Shape[]) => {
      algorithm.SetNonDestructive(true);
      algorithm.Build(new oc.Message_ProgressRange());
      if (algorithm.HasErrors()) return null;
      // Parasolid merges the faces a boolean leaves split on one surface (a union's coplanar sides),
      // but not splits the inputs already had.
      const tidy = tidied(oc, algorithm, inputs);
      failed.untidy = !tidy;
      return tidy;
    };
    let build: () => Built | null;
    let consumed: Entity[];
    let keepIds: string[];
    let keepIdBy: "most" | "earliest" = "most";
    // An intersection of more than two bodies: what the bodies before the last share, and how it
    // came from them. OpenCascade's common of one argument with several tools is the argument and
    // the tools' union, so each body joins in its own step.
    let shared: { shape: Shape; history: History } | null = null;
    if (operation === "SUBTRACTION" || operation === "SUBTRACT_COMPLEMENT") {
      if (targets.length === 0) return regenError(call, "BOOLEAN_NEED_ONE_SOLID");
      if (targets.some((target) => tools.includes(target)))
        return call.unsupported("Cutting a part with itself is not supported locally yet.");
      // SUBTRACT_COMPLEMENT removes what's outside the tools' union: each target keeps only its
      // common part with them, and its id.
      const by = tools.map((body) => body.shape);
      build = () => {
        const parts = cutEach(
          oc,
          operation === "SUBTRACTION" ? "Cut" : "Common",
          targets,
          by,
          built,
          reuse?.cuts,
        );
        return parts && { ...parts, parts };
      };
      consumed = keepTools ? targets : [...targets, ...tools];
      keepIds = targets.map((body) => body.id);
    } else if (operation === "UNION" || operation === "INTERSECTION") {
      const all = [...tools, ...targets];
      if (all.length < 2) return regenError(call, "BOOLEAN_NEED_ONE_SOLID");
      if (operation === "INTERSECTION")
        for (const body of all.slice(1, -1)) {
          const step = new oc.BRepAlgoAPI_Common();
          step.SetArguments(toList(oc, [shared?.shape ?? all[0]!.shape]));
          step.SetTools(toList(oc, [body.shape]));
          step.SetNonDestructive(true);
          step.Build(new oc.Message_ProgressRange());
          if (step.HasErrors()) return regenError(call, "BOOLEAN_INVALID");
          const history = historyOf(oc, step);
          shared = {
            shape: step.Shape(),
            history: shared ? chainHistory(shared.history, history) : history,
          };
        }
      const algorithm: Algorithm =
        operation === "UNION" ? new oc.BRepAlgoAPI_Fuse() : new oc.BRepAlgoAPI_Common();
      algorithm.SetArguments(toList(oc, [shared?.shape ?? all[0]!.shape]));
      algorithm.SetTools(
        toList(
          oc,
          (shared ? all.slice(-1) : all.slice(1)).map((body) => body.shape),
        ),
      );
      const inputs = [...targets, ...tools].map((body) => body.shape);
      build = () => {
        const made = built(algorithm, shared ? [...inputs, shared.shape] : inputs);
        return (
          made && {
            results: subShapes(oc, made.shape, "SOLID").map((shape) => ({ shape })),
            history: shared ? chainHistory(shared.history, made.history) : made.history,
          }
        );
      };
      // With keepTools the tools stay as they are and the result is a new body.
      consumed = keepTools ? [] : all;
      keepIds = keepTools ? [] : all.map((body) => body.id);
      keepIdBy = "earliest";
    } else return call.unsupported(`Boolean ${operation} is not supported locally yet.`);

    const done = build();
    if (!done)
      return model.exact && failed.untidy
        ? call.unsupported("The faces this boolean leaves can't be merged locally; Onshape may.")
        : regenError(call, "BOOLEAN_INVALID");
    const { parts } = done;
    const untouched = new Set(
      parts ? targets.map(({ id }) => id).filter((id) => !parts.cut.includes(id)) : [],
    );
    const before = model.geometry;
    const kind = operation === "UNION" ? "join" : operation === "SUBTRACTION" ? "cut" : "common";
    const replaced = replaceBodies(oc, before, {
      consumed: consumed.map((body) => body.id).filter((id) => !untouched.has(id)),
      keepIds: keepIds.filter((id) => !untouched.has(id)),
      keepIdBy,
      results: done.results.map((result) => ({ ...result, bodyType: "SOLID" as const })),
      history: done.history,
      ...(parts ? { historyFor: parts.historyFor } : {}),
      boolean: kind,
      createdBy: idOf(id),
    });
    // Bodies that stay as they were, though what they're made of is in the result too.
    const stay = new Set(keepTools ? (parts ? tools : [...tools, ...targets]) : []);
    const into = new Set([...(stay.size ? replaced.ids : []), ...(parts?.against ?? [])]);
    const from = new Set((into.size ? (stay.size ? [...stay] : tools) : []).map((body) => body.id));
    model.geometry = into.size
      ? mayHaveMade(
          oc,
          replaced.state,
          into,
          [...before.entities.values()]
            .filter((entity) => from.has(entity.body) && entity.type !== "BODY")
            .map(({ shape, createdBy, alsoCreatedBy = [], maybeCreatedBy = [] }) => ({
              shape,
              makers: [idOf(id), createdBy, ...alsoCreatedBy, ...maybeCreatedBy],
            })),
          { kind, onto: parts?.onto ?? ((shape) => imagesOf(done.history, shape)) },
        )
      : replaced.state;
    // A new body made of ones that stay may count as theirs too.
    if (keepTools && !parts)
      model.geometry = updateEntities(model.geometry, replaced.ids, (body) => ({
        ...body,
        maybeCreatedBy: [...stay].flatMap((part) => [
          part.createdBy,
          ...(part.alsoCreatedBy ?? []),
          ...(part.maybeCreatedBy ?? []),
        ]),
      }));
    // A target merely touched can be marked in place, without being reinserted.
    if (!parts?.against.length) reuse?.save(model.geometry, parts?.saved);
    return undefined;
  },

  opDeleteBodies: ([ctx, , value], call) => {
    const { model, oc } = kernel(call, ctx);
    const bodies = resolve(
      call,
      model,
      oc,
      map(call, value, "definition").getField("entities"),
    ).map((entity) => entity.body);
    model.geometry = removeBodies(model.geometry, [...new Set(bodies)]);
    return undefined;
  },
} satisfies Partial<Record<StdBuiltinName, BuiltinImpl>>;
