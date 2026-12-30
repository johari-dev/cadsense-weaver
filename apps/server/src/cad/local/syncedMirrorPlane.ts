import type { CadPart } from "@t3tools/contracts";
import {
  FsMap,
  FsTagged,
  type FeatureListJson,
  type FeatureScriptRuntime,
  type FsValue,
} from "@t3tools/featurescript";
import { readShapeFile, type ShapeFile } from "../models/joinParts.ts";
import type { DraftToBuild, Original } from "./buildDraft.ts";
import type { MirrorPlane } from "./previewBodies.ts";

type Feature = FeatureListJson["features"][number];
type Point = MirrorPlane["origin"];
const value = (x: FsValue) => (x instanceof FsTagged ? x.value : x);
const field = (x: FsValue, name: string) => {
  const map = value(x);
  return map instanceof FsMap ? value(map.getField(name)) : undefined;
};

// A split can discard the original face ID. Follow its saved history, not
// the label of the part or a similarly positioned face on another body.
function saved(runtime: FeatureScriptRuntime, text?: string | null) {
  const packed = /^query=qCompressed\(1\.0,"([^"]+)",id\);$/.exec(text ?? "")?.[1];
  if (!packed) return;
  return runtime.callStd("query.fs", "qCompressed", [
    1,
    packed,
    runtime.callStd("context.fs", "makeId", ["root"]),
  ]);
}

function maker(pick: FsValue, operation: string) {
  const id = field(pick, "operationId");
  return Array.isArray(id) && id.length === 3 && id[2] === operation && typeof id[1] === "string"
    ? id[1]
    : null;
}

function faces(file: ShapeFile, part: CadPart) {
  const mesh = file.header.meshes[part.mesh]!;
  const array = (section: Parameters<ShapeFile["bytesOf"]>[0]) =>
    new Uint8Array(file.bytesOf(section, mesh)).buffer;
  const points = new Float32Array(array("positions"));
  const normals = new Int16Array(array("normals"));
  const indices = new Uint32Array(array("indices"));
  const ends = new Uint32Array(array("faceEnds"));
  const t = part.transform;
  const turn = (x: number, y: number, z: number) =>
    [
      t[0]! * x + t[4]! * y + t[8]! * z,
      t[1]! * x + t[5]! * y + t[9]! * z,
      t[2]! * x + t[6]! * y + t[10]! * z,
    ] as const;
  return (face: number) => {
    const vertices = new Set(indices.subarray(ends[face - 1] ?? 0, ends[face]));
    return Array.from(vertices, (i) => {
      const [x, y, z] = turn(points[3 * i]!, points[3 * i + 1]!, points[3 * i + 2]!);
      const [u, v, w] = turn(
        normals[4 * i]! / 32767,
        normals[4 * i + 1]! / 32767,
        normals[4 * i + 2]! / 32767,
      );
      return { x: x + t[12]!, y: y + t[13]!, z: z + t[14]!, u, v, w };
    });
  };
}

// The saved pick is a planar face merged into a surface of revolution.
// Every surviving planar candidate must be horizontal, even after a split.
function horizontal(file: ShapeFile, part: CadPart, id: string) {
  const points = faces(file, part);
  let flat = false;
  for (const [index, makers] of part.faceFeatureIds.entries()) {
    if (!makers.some((m) => m === id)) continue;
    const vs = points(index),
      first = vs[0];
    if (!first || vs.length < 3) return false;
    if (
      vs.every((p) => Math.abs(p.w) < 1e-6) &&
      vs.some((p) => Math.hypot(p.u - first.u, p.v - first.v) > 1e-4)
    )
      continue;
    if (
      !vs.every(
        (p) =>
          Math.abs(p.z - first.z) < 1e-7 &&
          Math.abs(p.u) + Math.abs(p.v) < 1e-6 &&
          Math.abs(p.w) > 0.9999,
      )
    )
      return false;
    flat = true;
  }
  return flat;
}

// The wall can be outside the pitch circle. The radius only narrows candidates.
// Require normals across a broad arc to pass through the dimensioned XY to
// within the rounding of CADM positions (float32) and normals (signed 16-bit).
function confirms(file: ShapeFile, part: CadPart, x: number, y: number, r: number) {
  const points = faces(file, part);
  return part.faceIds.some((_, i) => {
    const vs = points(i),
      first = vs[0];
    if (!first || vs.length < 8) return false;
    const radius = Math.hypot(first.x - x, first.y - y);
    return (
      Math.abs(radius - r) < r * 0.1 &&
      vs.some((p) => Math.abs(p.z - first.z) > 1e-6) &&
      vs.some((p) => p.u * first.u + p.v * first.v < 0) &&
      vs.every((p) => {
        const dx = p.x - x,
          dy = p.y - y;
        return (
          Math.abs(p.w) < 1e-6 &&
          Math.abs(Math.hypot(dx, dy) - radius) < radius * 0.005 &&
          Math.abs(dx * p.v - dy * p.u) < 1e-7 + radius * 4e-5 &&
          dx * p.u + dy * p.v > 0
        );
      })
    );
  });
}

function center(sketch: Feature, vertex: string, distance: (expr: string) => number | null) {
  const circles = sketch.entities?.filter((e) => "centerId" in e && e.centerId === vertex);
  const circle = circles?.[0],
    g = circle?.geometry;
  if (
    circles?.length !== 1 ||
    !circle ||
    circle.btType !== "BTMSketchCurve-4" ||
    g?.btType !== "BTCurveGeometryCircle-115" ||
    typeof g.radius !== "number" ||
    typeof g.xCenter !== "number" ||
    typeof g.yCenter !== "number"
  )
    return null;
  // The stored coordinates can be rounded. Use the dimensions to the
  // projected origin, then independently check their solution on the solid.
  const coords = new Map<string, number>();
  for (const c of sketch.constraints ?? []) {
    const p = (id: string) => c.parameters.find((a) => a.parameterId === id);
    const first = p("localFirst")?.value === vertex;
    if (!first && p("localSecond")?.value !== vertex) continue;
    const refs = p(first ? "externalSecond" : "externalFirst")?.queries;
    const dir = p("direction")?.value,
      expr = p("length")?.expression;
    if (
      c.constraintType !== "DISTANCE" ||
      refs?.length !== 1 ||
      refs[0]?.queryString ||
      refs[0]?.deterministicIds?.join() !== "IB" ||
      p("alignment")?.value !== "ALIGNED" ||
      (dir !== "HORIZONTAL" && dir !== "VERTICAL") ||
      coords.has(dir) ||
      !expr
    )
      return null;
    const d = distance(expr);
    if (d === null) return null;
    const drawn = dir === "HORIZONTAL" ? g.xCenter : g.yCenter;
    if ((!drawn && d) || Math.abs(Math.abs(d) - Math.abs(drawn)) > 0.0001) return null;
    coords.set(dir, Math.sign(drawn) * Math.abs(d));
  }
  const x = coords.get("HORIZONTAL"),
    y = coords.get("VERTICAL");
  return x === undefined || y === undefined ? null : { x, y, r: g.radius, id: circle.entityId };
}

// A second off-axis guide could put a wall at the predicted center while
// the selected one lies on the other side. Allow only a distinct coaxial
// guide fixed at the projected origin alongside the selected one.
function guides(
  runtime: FeatureScriptRuntime,
  f: Feature,
  sketch: Feature,
  circle: { id: string; r: number },
) {
  const picks = f.parameters.flatMap(
    (p) =>
      p.queries ??
      p.items?.flatMap((item) => item.parameters.flatMap((q) => q.queries ?? [])) ??
      [],
  );
  if (!picks.length || picks.length > 2) return false;
  let matched = 0;
  for (const pick of picks) {
    const edge = saved(runtime, pick.queryString);
    if (
      field(edge, "queryType") !== "SKETCH_ENTITY" ||
      field(edge, "entityType") !== "EDGE" ||
      maker(edge, "wireOp") !== sketch.featureId
    )
      return false;
    const name = field(edge, "sketchEntityId");
    if (name === circle.id) {
      matched++;
      continue;
    }
    const other = sketch.entities?.find((e) => e.entityId === name);
    const g = other?.geometry;
    if (
      !other ||
      !("centerId" in other) ||
      typeof other.centerId !== "string" ||
      g?.btType !== "BTCurveGeometryCircle-115" ||
      g.xCenter !== 0 ||
      g.yCenter !== 0 ||
      typeof g.radius !== "number" ||
      Math.abs(g.radius - circle.r) < circle.r * 0.25 ||
      !sketch.constraints?.some(
        (c) =>
          c.constraintType === "COINCIDENT" &&
          c.parameters.some((p) => p.parameterId === "localFirst" && p.value === other.centerId) &&
          c.parameters.some(
            (p) =>
              p.parameterId === "externalSecond" &&
              p.queries?.length === 1 &&
              p.queries[0]?.deterministicIds?.join() === "IB",
          ),
      )
    )
      return false;
  }
  return matched === 1;
}

/** Just the first mirror, immediately after a plane appended to the exact
 * synced history. No prior edit may have moved the evidence. */
export function syncedMirrorPlane(
  runtime: FeatureScriptRuntime,
  input: DraftToBuild,
  original: Original,
  features: FeatureListJson["features"],
  query: string,
  point: (q: string) => Point | null,
  distance: (expr: string) => number | null,
): MirrorPlane | null {
  const plane = features.at(-1);
  if (
    !plane ||
    plane.btType !== "BTMFeature-134" ||
    plane.featureType !== "cPlane" ||
    plane.namespace ||
    plane.suppressed ||
    plane.subFeatures?.length ||
    /^qCreatedBy\(makeId\("([\w-]+)"\),\s*EntityType\.FACE\)$/.exec(query)?.[1] !==
      plane.featureId ||
    input.features.length !== original.features.length + 1 ||
    input.bodyEdits?.[0]?.featureType !== "mirror" ||
    input.bodyEdits.slice(1).some((f) => f.featureType !== "deleteBodies") ||
    input.variables.some((v) => "mayChange" in v && v.mayChange) ||
    new Set(features.map((f) => f.featureId)).size !== features.length ||
    JSON.stringify(input.features.slice(0, -1)) !== JSON.stringify(original.features) ||
    JSON.stringify(input.variables) !== JSON.stringify(original.variables) ||
    JSON.stringify(input.references) !== JSON.stringify(original.references) ||
    original.mayFail.length
  )
    return null;
  const picks = plane.parameters.find((p) => p.parameterId === "entities")?.queries;
  if (
    plane.parameters.length !== 2 ||
    !plane.parameters.some(
      (p) =>
        p.parameterId === "cplaneType" && p.enumName === "CPlaneType" && p.value === "THREE_POINT",
    ) ||
    picks?.length !== 3 ||
    picks.some((q) => q.btType !== "BTMIndividualQuery-138" || q.deterministicIds?.length)
  )
    return null;
  const [a, b, c] = picks.map((q) => q.queryString?.replace(/^query=|;$/g, ""));
  const pick =
    /^sketchEntityQuery\(makeId\("([\w-]+)"\)(?:\s*\+\s*"wireOp")?,\s*EntityType\.VERTEX,\s*"([\w.-]+)"\)$/;
  const third = pick.exec(c ?? "");
  if (!a || !b || !pick.test(a) || !pick.test(b) || !third) return null;
  const origin = point(a),
    end = point(b);
  if (
    !origin ||
    !end ||
    end[0] !== origin[0] ||
    end[1] !== origin[1] ||
    Math.abs(end[2] - origin[2]) < 1e-6
  )
    return null;
  const sketch = features.find((f) => f.featureId === third[1]);
  if (
    !sketch ||
    sketch.featureType !== "newSketch" ||
    sketch.namespace ||
    sketch.suppressed ||
    sketch.subFeatures?.length
  )
    return null;
  const circle = center(sketch, third[2]!, distance);
  if (!circle) return null;
  const support = sketch.parameters.find((p) => p.parameterId === "sketchPlane")?.queries;
  if (support?.length !== 1) return null;
  const merged = saved(runtime, support[0]?.queryString);
  const from = field(merged, "derivedFrom");
  if (
    field(merged, "queryType") !== "MERGE" ||
    field(merged, "entityType") !== "FACE" ||
    !Array.isArray(from) ||
    from.length !== 1 ||
    field(from[0], "queryType") !== "SWEPT_FACE" ||
    field(from[0], "entityType") !== "FACE"
  )
    return null;
  const id = maker(from[0], "opRevolve");
  if (
    !id ||
    !features.some(
      (f) => f.featureId === id && f.featureType === "revolve" && !f.suppressed && !f.namespace,
    )
  )
    return null;
  const file = readShapeFile(original.onshape);
  const parts = (key: string) =>
    file.header.bodyQueries?.createdBy[key]?.map((pid) =>
      file.header.parts.find((p) => p.partId === pid),
    );
  const bodies = parts(id);
  if (!bodies?.length || !bodies.every((p) => p?.isSolid && horizontal(file, p, id))) return null;
  const guided = features
    .slice(features.indexOf(sketch) + 1)
    .filter((f) => f.namespace && !f.suppressed && guides(runtime, f, sketch, circle));
  const targets = guided.length === 1 ? parts(guided[0]!.featureId) : undefined;
  const target = targets?.[0];
  if (
    targets?.length !== 1 ||
    !target?.isSolid ||
    !target.faceFeatureIds.every(
      (makers) => makers.length === 1 && makers[0] === guided[0]!.featureId,
    ) ||
    !confirms(file, target, circle.x, circle.y, circle.r)
  )
    return null;
  // A late move could level a formerly tilted support. Only unrelated
  // transforms with known, surviving target IDs leave this proof intact.
  for (const f of features.slice(features.findIndex((f) => f.featureId === id) + 1)) {
    if (f.suppressed) continue;
    if (
      f.featureType === "moveFace" &&
      !f.parameters.some((p) => p.parameterId === "moveFaceType" && p.value === "OFFSET")
    )
      return null;
    if (f.featureType !== "transform") continue;
    const moved = f.parameters.find((p) => p.parameterId === "entities")?.queries;
    if (
      !moved?.length ||
      !moved.every(
        (q) =>
          q.deterministicIds?.length &&
          q.deterministicIds.every(
            (pid) =>
              file.header.bodyQueries?.solids.includes(pid) &&
              pid !== target.partId &&
              !bodies.some((p) => p?.partId === pid),
          ),
      )
    )
      return null;
  }
  // Z cancels from (end - origin) × (center - origin).
  const x = circle.x - origin[0],
    y = circle.y - origin[1],
    len = Math.hypot(x, y);
  return len > 1e-6 ? { origin, normal: [-y / len, x / len, 0] } : null;
}
