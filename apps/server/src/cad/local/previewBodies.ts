import type {
  CadDraft,
  CadMesh,
  CadPart,
  OnshapeFeature,
  OnshapeFeatureId,
} from "@t3tools/contracts";
import {
  evaluateBodyQuery,
  FeatureScriptRuntime,
  type Expression,
  parseExpression,
  sourceFile,
} from "@t3tools/featurescript";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { positionPicks } from "./positionPicks.ts";
import { isJsonObject } from "../batch/sameFeatureJson.ts";
import { BUILT_IN, sameJson } from "../mirror/featureList.ts";
import { joinParts, readShapeFile, type ShapeFile } from "../models/joinParts.ts";

export function actsOnBodies(f: OnshapeFeature) {
  if (f.namespace) return false;
  if (f.featureType === "transform" || f.featureType === "deleteBodies") return true;
  if (f.featureType !== "mirror" && f.featureType !== "linearPattern") return false;
  return (
    Array.isArray(f.parameters) &&
    f.parameters.some(
      (p) => isJsonObject(p) && p.parameterId === "patternType" && p.value === "PART",
    )
  );
}

// These definitions can be solved without running the intervening solid
// operations. Their supports still have to be checked in source order.
const references = new Set([
  "newSketch",
  "cPlane",
  "cAxis",
  "cPoint",
  "mateConnector",
  "assignVariable",
]);
export const isReference = (f: OnshapeFeature) => !f.namespace && references.has(f.featureType);

// Only standard features added after the last synced feature can use the synced body's identity.
export function bodyEdits(draft: CadDraft, mode: "worker" | "estimate" = "worker") {
  const { baseFeatures, workingFeatures } = draft;
  if (
    draft.manifest?.isRolledToEnd !== true ||
    draft.workingFilesProblem ||
    draft.otherParts?.length ||
    workingFeatures.length <= baseFeatures.length
  )
    return null;
  // Leave earlier insertions in place for the worker. The final operations
  // act on exactly the bodies it could draw, even when it skipped a pattern.
  const existing = new Set(baseFeatures.map((f) => f.featureId));
  // Earlier edits are replayed by the worker. A deleted or reordered
  // creator would change the meaning of the synced body answers.
  const kept = workingFeatures.filter((f) => existing.has(f.featureId));
  if (
    kept.length !== baseFeatures.length ||
    kept.some(
      (f, i) =>
        f.featureId !== baseFeatures[i]!.featureId ||
        f.featureType !== baseFeatures[i]!.featureType,
    )
  )
    return null;
  const last = workingFeatures.findLastIndex((f) => existing.has(f.featureId));
  if (last < 0) return null;
  const added = workingFeatures.slice(last + 1);
  // Keep the suffix in order so each reference sees the right set of bodies.
  const first = added.findIndex(actsOnBodies);
  if (first < 0) return null;
  return mode === "estimate" ? added.filter(actsOnBodies) : added.slice(first);
}

const Parameter = Schema.Struct({
  btType: Schema.String,
  parameterId: Schema.String,
  namespace: Schema.optionalKey(Schema.Literal("")),
  enumName: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.Union([Schema.String, Schema.Boolean, Schema.Number])),
  expression: Schema.optionalKey(Schema.String),
  isInteger: Schema.optionalKey(Schema.Boolean),
  queries: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        btType: Schema.String,
        queryString: Schema.String,
        deterministicIds: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  ),
});
const Standard = Schema.Struct({
  featureId: Schema.String,
  featureType: Schema.String,
  name: Schema.String,
  suppressed: Schema.optionalKey(Schema.Boolean),
  btType: Schema.String,
  namespace: Schema.optionalKey(Schema.Literal("")),
  subFeatures: Schema.optionalKey(Schema.Array(Schema.Never)),
  parameters: Schema.Array(Parameter),
});
const standard = Schema.decodeUnknownOption(Standard, { onExcessProperty: "error" });

function pickText(parameter: typeof Parameter.Type | undefined) {
  const [query, ...others] = parameter?.queries ?? [];
  if (
    parameter?.btType !== "BTMParameterQueryList-148" ||
    !query ||
    others.length ||
    query.btType !== "BTMIndividualQuery-138" ||
    (query.deterministicIds?.length &&
      (query.deterministicIds.length !== 1 || parameter.parameterId === "entities"))
  )
    return null;
  if (query.queryString.length > 64_000) return null;
  return query.queryString.replace(/^\s*query\s*=\s*|\s*;\s*$/g, "");
}

function pick(parameter: typeof Parameter.Type | undefined) {
  const text = pickText(parameter);
  if (!text) return null;
  const { expression, diagnostics } = parseExpression(sourceFile("pick", text));
  return diagnostics.length ? null : expression;
}

const call = (expr: Expression | undefined, name: string, count: number) =>
  expr?.kind === "Call" &&
  expr.callee.kind === "Identifier" &&
  !expr.callee.namespace.length &&
  expr.callee.name === name &&
  expr.args.length === count
    ? expr.args
    : null;

const member = (expr: Expression | undefined, type: string, value: string) =>
  expr?.kind === "Member" &&
  !expr.optional &&
  expr.object.kind === "Identifier" &&
  !expr.object.namespace.length &&
  expr.object.name === type &&
  expr.property === value;

function creator(expr: Expression, type: "BODY" | "FACE" | "EDGE") {
  const args = call(expr, "qCreatedBy", 2);
  const id = args && call(args[0], "makeId", 1)?.[0];
  return args && id?.kind === "String" && member(args[1], "EntityType", type) ? id.value : null;
}

export const reservedPickId = /^deletePart[1-9]\d*$/;

// Match only the query written by deletionPicks, including its point precision.
// A rename or a suppression toggle leaves the pick itself alone.
const generatedQuery =
  /^query=qClosestTo\(qBodyType\((?:qCreatedBy\(makeId\("[\w+/=.-]+"\), EntityType\.BODY\)|qEverything\(EntityType\.BODY\)), BodyType\.SOLID\), vector\(-?\d+\.\d{5}, -?\d+\.\d{5}, -?\d+\.\d{5}\) \* millimeter\);$/;

function byMaker(expr: Expression): boolean {
  if (creator(expr, "BODY")?.trim()) return true;
  const filter = call(expr, "qBodyType", 2);
  if (filter?.[0] && member(filter[1], "BodyType", "SOLID")) return byMaker(filter[0]);
  const union = call(expr, "qUnion", 1)?.[0];
  const members = union?.kind === "Array" ? union.elements : call(expr, "qUnion", 2);
  return !!members?.length && members.every(byMaker);
}

/** Only a new or changed active deletion needs a verdict. The drawing and
 * Send must agree even when the local and branch shapes are identical. */
export function deletionKind(base: readonly OnshapeFeature[], f: OnshapeFeature) {
  if (f.featureType !== "deleteBodies" || f.suppressed) return;
  const before = base.find((old) => old.featureId === f.featureId);
  const samePick =
    before?.featureType === f.featureType &&
    before.namespace === f.namespace &&
    before.suppressionConfigured === f.suppressionConfigured &&
    sameJson(before.parameters, f.parameters);
  if (samePick && !before.suppressed) return;
  const decoded = standard(f);
  if (Option.isNone(decoded) || decoded.value.btType !== "BTMFeature-134") return "handwritten";
  const [entities, ...rest] = decoded.value.parameters;
  const query = entities?.queries?.[0];
  if (
    rest.length ||
    entities?.parameterId !== "entities" ||
    !query ||
    !pickText(entities) ||
    Object.keys(entities).some(
      (key) => !["btType", "parameterId", "queries", "namespace"].includes(key),
    )
  )
    return "handwritten";
  if (
    (!before || samePick) &&
    reservedPickId.test(f.featureId) &&
    generatedQuery.test(query.queryString) &&
    entities.namespace === undefined &&
    query.deterministicIds === undefined
  )
    return "generated";
  try {
    const expr = pick(entities);
    if (expr && byMaker(expr)) return "maker";
  } catch {
    // An unreadable query has no proof that it selects only by creator.
  }
  return "handwritten";
}

// Remember only a positional pick confined to a single maker. A ranking
// over all solids cannot be bound to a stable sibling group.
function deletionMaker(expr: Expression) {
  let group = call(expr, "qClosestTo", 2)?.[0] ?? expr;
  while (true) {
    const inner = call(group, "qInFrontOfPlane", 2)?.[0];
    if (!inner) break;
    group = inner;
  }
  if (group === expr) return null;
  const filter = call(group, "qBodyType", 2);
  return filter?.[0] && member(filter[1], "BodyType", "SOLID") ? creator(filter[0], "BODY") : null;
}

// A query ranked over the engine prefix can pick a different face once
// copies exist. Only take direct picks by maker. Guides can also collect
// several named points, provided every maker was checked.
export function simplePlacement(
  text: string,
  parents?: ReadonlySet<string>,
  unique?: (pick: string, saved: boolean) => boolean,
) {
  const source = sourceFile("placement", text.replace(/^\s*query\s*=\s*|\s*;\s*$/g, ""));
  const { expression, diagnostics } = parseExpression(source);
  const direct = (e: Expression): boolean => {
    const union = call(e, "qUnion", 1)?.[0];
    if (parents && union?.kind === "Array") return union.elements.every(direct);
    // Filters only narrow a direct selection. Never use rank or proximity
    // against a prefix missing the bodies the preview has already placed.
    const filter =
      call(e, "qBodyType", 2) ?? call(e, "qGeometry", 2) ?? call(e, "qEntityFilter", 2);
    if (filter)
      return (
        filter[1]?.kind === "Member" &&
        filter[1].object.kind === "Identifier" &&
        direct(filter[0]!) &&
        !!unique?.(source.text.slice(e.span.start, e.span.end), false)
      );
    const saved = call(e, "qCompressed", 3);
    if (saved) {
      const [version, packed, root] = saved;
      return (
        version?.kind === "Number" &&
        version.value === 1 &&
        packed?.kind === "String" &&
        root?.kind === "Identifier" &&
        !root.namespace.length &&
        root.name === "id" &&
        ((parents && parents.size > 0 && [...parents].every((id) => BUILT_IN.has(id))) ||
          !!unique?.(source.text.slice(e.span.start, e.span.end), true))
      );
    }
    const sketch = call(e, "sketchEntityQuery", 3);
    const args =
      sketch ?? call(e, "qCreatedBy", 2) ?? call(e, "qCapEntity", 3) ?? call(e, "qSketchRegion", 2);
    if (
      !args ||
      !args
        .slice(1)
        .every(
          (a) =>
            a.kind === "String" ||
            a.kind === "Boolean" ||
            (a.kind === "Member" && a.object.kind === "Identifier"),
        )
    )
      return false;
    const id = args[0];
    const maker =
      sketch &&
      id?.kind === "Binary" &&
      id.operator === "+" &&
      id.right.kind === "String" &&
      id.right.value === "wireOp"
        ? id.left
        : id;
    const name = call(maker, "makeId", 1)?.[0];
    return name?.kind === "String" && (!parents || parents.has(name.value));
  };
  return !diagnostics.length && expression !== null && direct(expression);
}

// Evaluate only std query constructors. A saved selection must not run
// arbitrary feature code on the server or load the geometry kernel.
function constructorOnly(expr: Expression): boolean {
  switch (expr.kind) {
    case "Array":
      return expr.elements.every(constructorOnly);
    case "String":
    case "Number":
      return true;
    case "Binary":
      return (
        expr.operator === "*" &&
        constructorOnly(expr.left) &&
        expr.right.kind === "Identifier" &&
        !expr.right.namespace.length &&
        ["meter", "millimeter", "centimeter", "inch", "foot"].includes(expr.right.name)
      );
    case "Unary":
      return expr.operator === "-" && expr.operand.kind === "Number";
    case "Member":
      return !expr.optional && expr.object.kind === "Identifier" && !expr.object.namespace.length;
    case "Call":
      return (
        expr.callee.kind === "Identifier" &&
        !expr.callee.namespace.length &&
        (["makeId", "plane", "vector", "line"].includes(expr.callee.name) ||
          /^q[A-Z]/.test(expr.callee.name)) &&
        expr.args.every(constructorOnly)
      );
    default:
      return false;
  }
}

let runtime: FeatureScriptRuntime | undefined;
function queryValue(expr: Expression) {
  if (!constructorOnly(expr)) return undefined;
  runtime ??= new FeatureScriptRuntime({
    maxSteps: 50000,
    ...(import.meta.url.endsWith(".ts")
      ? {}
      : { stdDir: new URL("./featurescript-std/", import.meta.url) }),
  });
  return runtime.interpreter.evaluate(expr, runtime.load("onshape/std/query.fs"));
}

type ParametersById = ReadonlyMap<string, typeof Parameter.Type>;
type Offset = readonly [number, number, number];
const zero: Offset = [0, 0, 0];

function planeOf(param: typeof Parameter.Type | undefined) {
  const plane = pick(param);
  const id = plane && creator(plane, "FACE");
  return id === "Right" ? 0 : id === "Front" ? 1 : id === "Top" ? 2 : null;
}

/** Even a body-only edit can need the worker's solved construction geometry. */
export function needsPlacement(feature: OnshapeFeature) {
  if (isReference(feature)) return true;
  if (feature.featureType === "transform")
    return Option.getOrNull(standard(feature))?.parameters.some(
      (p) => p.parameterId === "transformType" && p.value === "ROTATION",
    );
  if (feature.featureType !== "mirror" && feature.featureType !== "linearPattern") return false;
  const decoded = Option.getOrNull(standard(feature));
  return decoded?.parameters.some(
    (p) =>
      (p.parameterId === "mirrorPlane" ||
        p.parameterId === "directionOne" ||
        p.parameterId === "directionTwo") &&
      planeOf(p) === null,
  );
}

// No expression evaluation here. In particular, a resolved value alongside
// a variable expression may belong to an older version of the studio.
const meters = new Map([
  ["mm", 0.001],
  ["cm", 0.01],
  ["m", 1],
  ["in", 0.0254],
  ["ft", 0.3048],
]);
function lengthOf(param: typeof Parameter.Type | undefined) {
  if (param?.btType !== "BTMParameterQuantity-147" || param.isInteger) return null;
  return literalLength(param.expression ?? "");
}
export function literalLength(expression: string) {
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(mm|cm|m|in|ft)$/.exec(expression.trim());
  if (!match) return null;
  const value = Number(match[1]) * meters.get(match[2]!)!;
  return Math.abs(value) <= 500 ? value : null;
}

type Quantity = (expression: string, kind: "distance" | "count" | "angle") => number | null;

export type MirrorPlane = { normal: Offset; origin: Offset };
type Reflection = number | MirrorPlane;
type Rotation = readonly (readonly number[])[];

export type Present = (syncedId: string) => boolean;

type Solved = {
  reference: (feature: OnshapeFeature, present: Present) => boolean;
  quantity: Quantity;
  direction: (query: string, present: Present) => Offset | null;
  rotation: (query: string, present: Present, radians: number) => Rotation | null;
  plane: (query: string, present: Present) => MirrorPlane | null;
};

function placements(type: string, params: ParametersById, present: Present, solved?: Solved) {
  // A new parameter can change the meaning of the operation. Only accept
  // the options read on this branch, even if the others look harmless.
  const used = new Set(["entities"]);
  const read = (key: string) => {
    if (params.has(key)) used.add(key);
    return params.get(key);
  };
  const choice = (key: string, name: string) => {
    const p = read(key);
    return p?.btType === "BTMParameterEnum-145" && p.enumName === name ? p.value : null;
  };
  const flag = (key: string, fallback: boolean | null = false) => {
    const p = read(key);
    if (!p) return fallback;
    return p.btType === "BTMParameterBoolean-144" && typeof p.value === "boolean" ? p.value : null;
  };
  const direction = (key: string, suffix: string): Offset | null => {
    const selection = read(key);
    const axis = planeOf(selection);
    const param = read("distance" + suffix);
    const distance =
      lengthOf(param) ??
      (type === "linearPattern" &&
      param?.btType === "BTMParameterQuantity-147" &&
      !param.isInteger &&
      param.expression
        ? (solved?.quantity(param.expression, "distance") ?? null)
        : null);
    const reverse = flag("oppositeDirection" + suffix);
    if (distance === null || distance < 1e-5 || reverse === null) return null;
    if (axis === null) {
      if (type !== "linearPattern" || !solved) return null;
      const query = pickText(selection);
      if (!query) return null;
      const unit = solved.direction(query, present);
      const scale = reverse ? -distance : distance;
      return unit && [unit[0] * scale, unit[1] * scale, unit[2] * scale];
    }
    // The Front plane's normal is -Y.
    const delta: [number, number, number] = [0, 0, 0];
    delta[axis] = reverse !== (axis === 1) ? -distance : distance;
    return delta;
  };
  const done = (
    offsets: readonly Offset[],
    copy = true,
    mirror: Reflection | null = null,
    rotation: Rotation | null = null,
  ) => (used.size === params.size && offsets.length ? { offsets, copy, mirror, rotation } : null);

  if (type === "transform") {
    const method = choice("transformType", "TransformType");
    if (method === "COPY") return done([zero]);
    const copy = flag("makeCopy", null);
    if (copy === null) return null;
    if (method === "ROTATION" && solved) {
      const query = pickText(read("transformAxis"));
      const angle = read("angle");
      const reverse = flag("oppositeDirection");
      if (
        !query ||
        reverse === null ||
        angle?.btType !== "BTMParameterQuantity-147" ||
        angle.isInteger ||
        !angle.expression
      )
        return null;
      const radians = solved.quantity(angle.expression, "angle");
      if (radians === null || Math.abs(Math.sin(radians / 2)) < 1e-9) return null;
      const rotation = solved.rotation(query, present, reverse ? -radians : radians);
      return rotation && done([zero], copy, null, rotation);
    }
    if (method === "TRANSLATION_DISTANCE") {
      const delta = direction("transformDirection", "");
      return delta && done([delta], copy);
    }
    if (method !== "TRANSLATION_3D") return null;
    const x = lengthOf(read("dx")),
      y = lengthOf(read("dy")),
      z = lengthOf(read("dz"));
    return x === null || y === null || z === null || (!x && !y && !z)
      ? null
      : done([[x, y, z]], copy);
  }

  // Both std features default to NEW. An explicit boolean operation needs the engine.
  if (params.has("operationType") && choice("operationType", "NewBodyOperationType") !== "NEW")
    return null;
  if (type === "mirror") {
    const selection = read("mirrorPlane");
    const query = pickText(selection);
    if (!query || choice("patternType", "MirrorType") !== "PART") return null;
    const plane = planeOf(selection) ?? solved?.plane(query, present);
    return plane == null ? null : done([zero], true, plane);
  }
  if (
    type !== "linearPattern" ||
    choice("patternType", "PatternType") !== "PART" ||
    flag("skipInstances") !== false
  )
    return null;
  const row = (suffix: string) => {
    const offset = direction("direction" + (suffix || "One"), suffix);
    const n = read("instanceCount" + suffix);
    const count =
      n?.btType === "BTMParameterQuantity-147" && /^\d+$/.test(n.expression?.trim() ?? "")
        ? Number(n.expression)
        : n?.btType === "BTMParameterQuantity-147" && n.isInteger && n.expression
          ? (solved?.quantity(n.expression, "count") ?? 0)
          : 0;
    const centered = flag("isCentered" + suffix);
    if (!offset || count < 1 || count > 2500 || centered === null) return null;
    return { offset, count, start: centered ? 1 - count : 0 };
  };
  const second = flag("hasSecondDir");
  if (second === null) return null;
  const x = row(""),
    y = second ? row("Two") : { offset: zero, count: 1, start: 0 };
  if (!x || !y || x.count * y.count > 2500) return null;
  const offsets: Offset[] = [];
  for (let j = y.start; j < y.count; j++)
    for (let i = x.start; i < x.count; i++) {
      if (i === 0 && j === 0) continue;
      const delta = (k: 0 | 1 | 2) => x.offset[k] * i + y.offset[k] * j;
      offsets.push([delta(0), delta(1), delta(2)]);
    }
  return done(offsets);
}

// CADM stores only proper rotations. Reflect the local mesh on X, then reflect
// the placement on both sides so its determinant stays +1. Two mirrors cancel
// the local reflection even when their world planes differ.
export function mirrored(source: ShapeFile): ShapeFile {
  const meshes = source.header.meshes.map((mesh): CadMesh => {
    const { min, max } = mesh.bounds;
    return { ...mesh, bounds: { min: [-max[0], min[1], min[2]], max: [-min[0], max[1], max[2]] } };
  });
  return {
    ...source,
    header: { ...source.header, meshes },
    bytesOf(name, mesh) {
      const bytes = source.bytesOf(name, mesh);
      if (name === "edgeEnds" || name === "faceEnds") return bytes;
      const copy = new Uint8Array(bytes);
      if (name === "indices") {
        const indices = new Uint32Array(copy.buffer);
        for (let i = 0; i < indices.length; i += 3) {
          const second = indices[i + 1]!;
          indices[i + 1] = indices[i + 2]!;
          indices[i + 2] = second;
        }
      } else {
        const values =
          name === "normals" ? new Int16Array(copy.buffer) : new Float32Array(copy.buffer);
        for (let i = 0; i < values.length; i += name === "normals" ? 4 : 3) values[i] = -values[i]!;
      }
      return copy;
    },
  };
}

export function placed(
  part: CadPart,
  id: string,
  featureId: OnshapeFeatureId,
  axis: Reflection | null,
  offset: Offset,
  copy: boolean,
  rotation: Rotation | null,
): CadPart {
  return {
    ...part,
    partId: id,
    transform: part.transform.map((value, i) => {
      if (rotation) {
        // Left-multiply the existing world placement, including any reflection.
        // The last entry of each column is 0 for a vector and 1 for a point.
        const row = rotation[i % 4];
        const start = i - (i % 4);
        return row ? row.reduce((sum, n, j) => sum + n * part.transform[start + j]!, 0) : value;
      }
      if (axis === null) return value + (offset[i - 12] ?? 0);
      const localX = i < 4;
      if (typeof axis === "number") return localX !== (i % 4 === axis) ? -value : value;
      // Reflect the three basis vectors and the translation in world space.
      // Only the translation is a point, measured from the plane origin.
      const k = i % 4;
      if (k === 3) return value;
      const start = i - k;
      const origin = start === 12 ? axis.origin : zero;
      const dot = axis.normal.reduce(
        (sum, n, j) => sum + n * (part.transform[start + j]! - origin[j]!),
        0,
      );
      const reflected = value - 2 * axis.normal[k]! * dot;
      return localX ? -reflected : reflected;
    }),
    faceIds: part.faceIds.map((_, i) => id + "/f" + i),
    edgeIds: part.edgeIds.map((edge, i) => edge && id + "/e" + i),
    faceFeatureIds: copy ? part.faceIds.map(() => [featureId]) : part.faceFeatureIds,
  };
}

// An import creates whole bodies. Until the body answers arrive, only
// use it when every face on every touched solid belongs exclusively to it.
function imported(parts: readonly CadPart[], id: OnshapeFeatureId) {
  const found: string[] = [];
  for (const part of parts) {
    if (!part.isSolid) continue;
    const makers = part.faceFeatureIds;
    if (!makers.length || makers.length !== part.faceIds.length || makers.some((m) => !m.length))
      return null;
    if (!makers.some((m) => m.includes(id))) continue;
    if (!makers.every((m) => m.length === 1 && m[0] === id)) return null;
    found.push(part.partId);
  }
  return found.length ? found : null;
}

export function bodyTable(header: ShapeFile["header"]) {
  const { bodyQueries, parts } = header;
  if (!parts.length || new Set(parts.map((p) => p.partId)).size !== parts.length) return null;
  const solidIds = bodyQueries?.solids ?? parts.filter((p) => p.isSolid).map((p) => p.partId);
  const solids = new Set(solidIds);
  if (
    solids.size !== solidIds.length ||
    parts.some((p) => !p.partId || p.isSolid === undefined || p.isSolid !== solids.has(p.partId)) ||
    parts.filter((p) => p.isSolid).length !== solids.size
  )
    return null;
  const byFeature = new Map(Object.entries(bodyQueries?.createdBy ?? {}));
  return { solids, byFeature };
}

function addImportFallback(
  parts: readonly CadPart[],
  features: readonly OnshapeFeature[],
  byFeature: Map<string, readonly string[]>,
) {
  for (const feature of features) {
    if (
      feature.featureType !== "importDerived" ||
      feature.namespace ||
      feature.suppressed ||
      byFeature.has(feature.featureId)
    )
      continue;
    const ids = imported(parts, feature.featureId);
    if (ids) byFeature.set(feature.featureId, ids);
  }
}

export function bodyQuery(text: string) {
  const { expression, diagnostics } = parseExpression(sourceFile("pick", text));
  return !expression || diagnostics.length ? undefined : queryValue(expression);
}

export const SavedDeletion = Schema.Struct({
  featureId: Schema.String,
  maker: Schema.String,
  query: Schema.String,
  id: Schema.String,
  group: Schema.String,
});
export type SavedDeletion = typeof SavedDeletion.Type;

type Replacement = { partId: string; syncedPartId?: string };
/** Use stable synced identities for queries, even though rebuilding a
 * resized body changes its mesh and public id. */
export function previewBodies(
  file: Uint8Array,
  edits: readonly OnshapeFeature[],
  features: readonly OnshapeFeature[] = [],
  resized?: {
    file: Uint8Array;
    made: readonly Replacement[];
    doubtful?: readonly { partId: string }[];
    omitted?: readonly string[];
    omittedPartIds?: readonly string[];
    deletions?: readonly SavedDeletion[];
    changedMakers?: ReadonlySet<string>;
    riskyChange?: boolean;
  },
  unavailable?: (feature: OnshapeFeature, reason: string) => void,
  solved?: Solved,
) {
  const base = readShapeFile(file);
  const { parts } = base.header;
  const table = bodyTable(base.header);
  if (!edits.length || !table) return null;
  const { solids, byFeature } = table;
  addImportFallback(parts, features, byFeature);
  const source = resized ? readShapeFile(resized.file) : base;
  const ids = new Map(resized?.made.map((p) => [p.syncedPartId, p.partId]));
  if (ids.has(undefined) || ids.size !== (resized?.made.length ?? 0)) return null;
  const current = new Map(source.header.parts.map((p) => [p.partId, p]));
  // Only untranslated occurrences can be matched to sketch coordinates.
  // A translated copy can have exactly the same center as a reflection.
  type Signs = readonly [number, number];
  const live = new Map<
    string,
    { part: CadPart; from: ShapeFile; origin: string; signs: Signs | null }
  >();
  const absent = new Set(resized?.omittedPartIds);
  for (const { partId } of parts) {
    if (absent.has(partId)) continue;
    const id = ids.get(partId) ?? partId;
    const part = current.get(id);
    if (!part) return null;
    current.delete(id);
    live.set(partId, { part, from: source, origin: partId, signs: [1, 1] });
  }
  if (live.size + absent.size !== parts.length || current.size) return null;
  // This path runs on the server. Bound the work even for nested mirrors of
  // instances that all share one tiny mesh in the input file.
  let coordinates = 0;
  let topology = 0;
  function fits(part: CadPart) {
    coordinates += source.header.meshes[part.mesh]!.positions.count;
    topology += part.faceIds.length + part.edgeIds.length;
    return coordinates <= 12_000_000 && topology <= 500_000;
  }
  if (!source.header.parts.every(fits)) return null;
  const reflected = mirrored(source);
  const doubtful = new Set(resized?.doubtful?.map((p) => p.partId));
  for (const [id, partId] of ids) if (id && doubtful.has(partId)) doubtful.add(id);
  // A moved body still answers to its original id, but its old face
  // no longer supplies the position of a subsequent mirror.
  const present: Present = (id) =>
    live.get(id)?.part.partId === (ids.get(id) ?? id) && !doubtful.has(id);
  const deleted = new Set<string>();
  const omitted = new Set(resized?.omitted);
  const made = new Set<string>();
  // The public id changes on a move. The copy's creator, seed and pattern
  // occurrence stay the same even when other selected bodies are reordered.
  const occurrences = new Map<string, string>();
  for (const { syncedPartId } of resized?.made ?? []) {
    if (!syncedPartId || !live.has(syncedPartId)) return null;
    made.add(syncedPartId);
  }
  // A skipped creator has no answer, not an empty one. Explicit dependants
  // therefore fail even inside a subtraction. Other edits see the live bodies.
  const position = positionPicks(live, doubtful);
  const deletions: SavedDeletion[] = [];
  const uncheckedDeletions: OnshapeFeatureId[] = [];
  const prior = Map.groupBy(resized?.deletions ?? [], (one) => one.featureId);
  const initialOmissions = omitted.size;
  const originals = new Map(parts.map((part) => [part.partId, { part, from: base }]));
  const syncedPosition = positionPicks(originals, new Set());
  // A copy must still be attached to the same seed and mirror. A public
  // local id alone is just its ordinal among this run's copies.
  const groupOf = (maker: string) => {
    const siblings = byFeature.get(maker);
    if (!siblings?.length || omitted.has(maker) || resized?.changedMakers?.has(maker)) return null;
    const group = [];
    for (const id of siblings) {
      if (deleted.has(id)) continue;
      const body = live.get(id);
      if (!body || !solids.has(id) || body.part.partId !== id || ids.has(body.origin)) return null;
      const path = occurrences.get(id);
      if (path) {
        if (!edits.some((f) => f.featureId === maker && f.featureType === "mirror")) return null;
      } else {
        const original = originals.get(id)?.part;
        if (
          made.has(id) ||
          !original ||
          original.transform.some((v, i) => v !== body.part.transform[i])
        )
          return null;
      }
      group.push([id, path, body.part.transform]);
    }
    return JSON.stringify(group);
  };
  const prepare = (feature: OnshapeFeature) => {
    // Configured suppression can change the result.
    const decoded = Option.getOrNull(standard(feature));
    const { featureId, featureType } = feature;
    if (
      featureId.length > 128 ||
      !decoded ||
      feature.btType !== "BTMFeature-134" ||
      feature.suppressed ||
      byFeature.has(featureId)
    )
      return null;
    const params = new Map(decoded.parameters.map((p) => [p.parameterId, p]));
    if (params.size !== decoded.parameters.length) return null;
    let usedPosition = false;
    const select = (expr: Expression, syncedImport = false) => {
      try {
        const picked = evaluateBodyQuery(queryValue(expr), {
          // Query the full set, including withheld solids, before testing liveness.
          ids: [...live.keys(), ...absent],
          solids,
          createdBy: byFeature,
          position(...args) {
            usedPosition = true;
            return (syncedImport ? syncedPosition : position)(...args);
          },
          ...(syncedImport ? {} : { omitted }),
          // Rank the entire import, then require a surviving winner. Never
          // turn a repeated pick into a deletion of the next closest part.
          deleted: syncedImport ? new Set<string>() : deleted,
          unsupported(reason) {
            refusal = reason;
            throw new Error(reason);
          },
        });
        return [...picked].every((id) => solids.has(id) && live.has(id)) ? picked : null;
      } catch {
        return null;
      }
    };
    const entities = params.get("entities");
    if (featureType === "deleteBodies" && params.size === 1) {
      if (!entities?.queries?.length) return null;
      const picked = new Set<string>();
      const records: SavedDeletion[] = [];
      let unchecked = resized?.riskyChange || uncheckedDeletions.length > 0;
      // Resolve each pick before removing anything. Two separate positions
      // can identify two solids, but one position must never break a tie.
      for (const item of entities.queries) {
        const parameter = { ...entities, queries: [item] };
        const expr = pick(parameter);
        const text = pickText(parameter);
        if (!expr || !text) return null;
        const union = call(expr, "qUnion", 1)?.[0];
        const members = union?.kind === "Array" ? union.elements : call(expr, "qUnion", 2);
        // Non-positional unions can deliberately contain empty sets.
        const picks = members?.some((e) => deletionMaker(e)) ? members : [expr];
        for (const [index, one] of picks.entries()) {
          const maker = deletionMaker(one);
          const group = maker && groupOf(maker);
          const query = picks.length === 1 ? text : index + ":" + text;
          const saved =
            maker &&
            prior
              .get(featureId)
              ?.find((record) => record.query === query && record.maker === maker);
          let found = select(one);
          // A fresh answer on rebuilt bodies is still a valid drawing.
          // Only falling back to a stored id requires the old group.
          if (saved && !found) {
            if (
              saved.group !== group ||
              !live.has(saved.id) ||
              !byFeature.get(maker)?.includes(saved.id) ||
              omitted.size !== initialOmissions
            )
              return null;
            unchecked = true;
            picked.add(saved.id);
            continue;
          }
          // Later cuts can make positions doubtful, but cannot add a
          // sibling to a fixed import. This answer is for display only.
          if (
            !found &&
            group &&
            resized?.changedMakers &&
            !prior.has(featureId) &&
            omitted.size === initialOmissions &&
            features.some(
              (f) =>
                f.featureId === maker &&
                f.featureType === "importDerived" &&
                !f.namespace &&
                !f.suppressed &&
                !f.suppressionConfigured,
            )
          ) {
            found = select(one, true);
            if (found?.size !== 1) return null;
            unchecked = true;
          }
          if (!found) return null;
          // A successful empty union member contributes nothing. Nearest
          // ties fail in positionPicks, whereas a plane selects a set.
          for (const id of found) picked.add(id);
          const [id] = found;
          if (maker && group && id && found.size === 1 && omitted.size === initialOmissions)
            records.push({ featureId, maker, query, id, group });
        }
      }
      if (!picked.size) {
        refusal = "This deletion matches no parts in the local drawing.";
        return null;
      }
      if (unchecked || (usedPosition && omitted.size)) uncheckedDeletions.push(featureId);
      deletions.push(...records);
      return { picked, operation: null };
    }
    const expr = pick(entities);
    const picked = expr && select(expr);
    if (!picked?.size) return null;
    const operation = placements(featureType, params, present, solved);
    return operation && { picked, operation };
  };
  const targets = new Map<string, readonly string[]>();
  let applied = false;
  let refusal: string;
  let needsEngine = false;
  for (const feature of edits) {
    const { featureId } = feature;
    if (byFeature.has(featureId)) return null;
    if (feature.suppressed && !feature.suppressionConfigured) {
      byFeature.set(featureId, []);
      continue;
    }
    refusal = "The local drawing cannot apply this operation to the available bodies.";
    if (solved && isReference(feature)) {
      if (solved.reference(feature, present)) continue;
      if (!unavailable) return null;
      omitted.add(featureId);
      unavailable(feature, "The local drawing cannot verify the geometry for this reference.");
      continue;
    }
    if (!actsOnBodies(feature)) needsEngine = true;
    if (needsEngine) refusal = "The local engine cannot continue from the drawn bodies.";
    const step = needsEngine ? null : prepare(feature);
    if (!step) {
      if (!unavailable) return null;
      omitted.add(featureId);
      unavailable(feature, refusal);
      continue;
    }
    applied = true;
    const { picked, operation } = step;
    targets.set(featureId, [...new Set([...picked].map((id) => live.get(id)!.origin))]);
    if (!operation) {
      for (const id of picked) {
        live.delete(id);
        deleted.add(id);
        made.delete(id);
      }
      byFeature.set(featureId, []);
      continue;
    }
    const { copy, mirror, offsets, rotation } = operation;
    const copies: string[] = [];
    for (const [index, offset] of offsets.entries())
      for (const id of picked) {
        const { part, from, origin, signs } = live.get(id)!;
        const partId = "local:" + featureId + ":" + copies.length;
        if (!fits(part) || live.has(partId) || deleted.has(partId)) return null;
        copies.push(partId);
        // An in-place move retains the original creator and logical body id.
        // Only the new drawing's public id changes.
        const key = copy ? partId : id;
        if (copy)
          occurrences.set(
            key,
            (occurrences.get(id) ?? JSON.stringify(origin)) + JSON.stringify([featureId, index]),
          );
        made.add(key);
        if (doubtful.has(id)) doubtful.add(key);
        solids.add(key);
        live.set(key, {
          origin,
          signs:
            !signs ||
            rotation ||
            offset[0] ||
            offset[1] ||
            (mirror !== null && typeof mirror !== "number")
              ? null
              : [mirror === 0 ? -signs[0] : signs[0], mirror === 1 ? -signs[1] : signs[1]],
          from: mirror === null ? from : from === source ? reflected : source,
          part: placed(part, partId, featureId, mirror, offset, copy, rotation),
        });
      }
    if (copy) byFeature.set(featureId, copies);
  }
  const synced = new Set(parts.map((p) => p.partId));
  if (!applied || (!made.size && live.size === parts.length)) return null;
  // A deletion alone preserves the surviving bodies' creators. Keep only
  // pinned answers so the next pick can stay within the original import.
  const queries =
    !resized && !omitted.size && edits.every((f) => f.featureType === "deleteBodies")
      ? base.header.bodyQueries
      : undefined;
  const survives = (id: string) => !deleted.has(id);
  const joined = joinParts(
    [...live.values()],
    queries && {
      solids: queries.solids.filter(survives),
      createdBy: Object.fromEntries(
        Object.entries(queries.createdBy).map(([id, parts]) => [id, parts.filter(survives)]),
      ),
    },
  );
  // A mirror replacing its seed is still compared against that original.
  // When both survive, the extra instance must be checked independently.
  const copies = [...live].flatMap(([key, { part, origin }]) => {
    const occurrence = occurrences.get(key);
    return occurrence && live.has(origin) ? [[part.partId, occurrence] as const] : [];
  });
  return (
    joined && {
      file: joined,
      ...(copies.length && { copies: Object.fromEntries(copies) }),
      ...(deletions.length && { deletions }),
      ...(uncheckedDeletions.length && { uncheckedDeletions }),
      ...(!deleted.isDisjointFrom(doubtful) && { deletedDoubtful: true as const }),
      targets: Object.fromEntries(targets),
      sketchSigns: Object.fromEntries(
        [...live.values()].flatMap(({ part, signs }) =>
          signs ? [[part.partId, signs] as const] : [],
        ),
      ),
      origins: Object.fromEntries(
        [...live.values()].map(({ part, origin }) => [part.partId, origin]),
      ),
      doubtful: [...live].flatMap(([id, { part }]) =>
        doubtful.has(id) ? [{ partId: part.partId, name: part.name }] : [],
      ),
      made: [...made].map((key) => {
        const { partId, name } = live.get(key)!.part;
        return { partId, name, ...(synced.has(key) && { syncedPartId: key }) };
      }),
    }
  );
}

// Synced features include server-generated node IDs and filters. Decode
// only the semantic fields, but still require each parameter to be used.
const synced = Schema.decodeUnknownOption(Standard);
export function syncedOperation(feature: OnshapeFeature) {
  const row = Option.getOrNull(synced(feature));
  if (!row || row.btType !== "BTMFeature-134" || row.suppressed || feature.suppressionConfigured)
    return null;
  const params = new Map(row.parameters.map((p) => [p.parameterId, p]));
  const entities = params.get("entities");
  if (!entities || params.size !== row.parameters.length) return null;
  const ids = entities.queries?.[0]?.deterministicIds;
  const selection = {
    ...entities,
    queries: entities.queries?.map((q) => ({ ...q, deterministicIds: [] })) ?? [],
  };
  const expr = pick(selection);
  if (!ids?.length || !expr) return null;
  // Re-evaluate the checked query on the current drawing. Its saved IDs
  // identify the deleted inputs only in the original studio.
  const replay: OnshapeFeature = {
    ...row,
    featureId: feature.featureId,
    parameters: row.parameters.map((p) => (p === entities ? selection : p)),
  };
  const except = call(expr, "qSubtraction", 2)?.[1];
  const excluded = new Set<string>();
  function collect(e: Expression) {
    const union = call(e, "qUnion", 1)?.[0];
    if (union?.kind === "Array") union.elements.forEach(collect);
    const id = creator(e, "BODY");
    if (id) excluded.add(id);
  }
  if (except) collect(except);
  const query = queryValue(expr);
  if (row.featureType === "deleteBodies")
    return params.size === 1 ? { query, ids, replay, excluded, operation: null } : null;
  const operation = placements(row.featureType, params, () => false);
  return operation && { query, ids, replay, excluded, operation };
}
