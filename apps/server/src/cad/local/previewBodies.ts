import type {
  CadDraft,
  CadMesh,
  CadPart,
  OnshapeFeature,
  OnshapeFeatureId,
} from "@t3tools/contracts";
import { type Expression, parseExpression, sourceFile } from "@t3tools/featurescript";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { sameJson } from "../mirror/featureList.ts";
import { joinParts, readShapeFile, type ShapeFile } from "../models/joinParts.ts";

// Only standard features added after the last synced feature can use the synced body's identity.
export function bodyEdits(draft: CadDraft) {
  const { baseFeatures, workingFeatures } = draft;
  if (
    draft.manifest?.isRolledToEnd !== true ||
    draft.workingFilesProblem ||
    draft.variableChanges.length ||
    draft.otherParts?.length ||
    draft.partLooks?.length ||
    workingFeatures.length <= baseFeatures.length
  )
    return null;
  const tail = workingFeatures.slice(baseFeatures.length);
  return tail.every((f) =>
    ["mirror", "deleteBodies", "transform", "linearPattern"].includes(f.featureType),
  ) && sameJson(baseFeatures, workingFeatures.slice(0, baseFeatures.length))
    ? tail
    : null;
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

function pick(parameter: typeof Parameter.Type | undefined) {
  const [query, ...others] = parameter?.queries ?? [];
  if (
    parameter?.btType !== "BTMParameterQueryList-148" ||
    !query ||
    others.length ||
    query.btType !== "BTMIndividualQuery-138"
  )
    return null;
  if (query.queryString.length > 64_000) return null;
  const text = query.queryString.replace(/^\s*query\s*=\s*|\s*;\s*$/g, "");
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

function creator(expr: Expression, type: "BODY" | "FACE") {
  const args = call(expr, "qCreatedBy", 2);
  const id = args && call(args[0], "makeId", 1)?.[0];
  return args && id?.kind === "String" && member(args[1], "EntityType", type) ? id.value : null;
}

// Keep non-solids in the set algebra until an explicit filter removes them.
// An unknown operand invalidates the entire expression, including a subtraction.
function select(
  expr: Expression,
  byFeature: ReadonlyMap<string, readonly string[]>,
  solids: ReadonlySet<string>,
): Set<string> | null {
  const id = creator(expr, "BODY");
  if (id !== null) {
    const found = byFeature.get(id);
    return found ? new Set(found) : null;
  }
  const union = call(expr, "qUnion", 1)?.[0];
  if (union?.kind === "Array") {
    const all = new Set<string>();
    for (const element of union.elements) {
      const found = select(element, byFeature, solids);
      if (!found) return null;
      for (const body of found) all.add(body);
    }
    return all;
  }
  const filter = call(expr, "qBodyType", 2);
  if (filter && member(filter[1], "BodyType", "SOLID")) {
    const found = select(filter[0]!, byFeature, solids);
    return found?.intersection(solids) ?? null;
  }
  const minus = call(expr, "qSubtraction", 2);
  if (!minus) return null;
  const left = select(minus[0]!, byFeature, solids);
  const right = select(minus[1]!, byFeature, solids);
  return left && right ? left.difference(right) : null;
}

type ParametersById = ReadonlyMap<string, typeof Parameter.Type>;
type Offset = readonly [number, number, number];
const zero: Offset = [0, 0, 0];

function planeOf(param: typeof Parameter.Type | undefined) {
  const plane = pick(param);
  const id = plane && creator(plane, "FACE");
  return id === "Right" ? 0 : id === "Front" ? 1 : id === "Top" ? 2 : null;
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

function placements(type: string, params: ParametersById) {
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
    const axis = planeOf(read(key));
    const distance = lengthOf(read("distance" + suffix));
    const reverse = flag("oppositeDirection" + suffix);
    if (axis === null || distance === null || distance < 1e-5 || reverse === null) return null;
    // The Front plane's normal is -Y.
    const delta: [number, number, number] = [0, 0, 0];
    delta[axis] = reverse !== (axis === 1) ? -distance : distance;
    return delta;
  };
  const done = (offsets: readonly Offset[], copy = true, mirror: number | null = null) =>
    used.size === params.size && offsets.length ? { offsets, copy, mirror } : null;

  if (type === "transform") {
    const method = choice("transformType", "TransformType");
    if (method === "COPY") return done([zero]);
    const copy = flag("makeCopy", null);
    if (copy === null) return null;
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

  if (choice("operationType", "NewBodyOperationType") !== "NEW") return null;
  if (type === "mirror") {
    const axis = planeOf(read("mirrorPlane"));
    return axis !== null && choice("patternType", "MirrorType") === "PART"
      ? done([zero], true, axis)
      : null;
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
function mirrored(source: ShapeFile): ShapeFile {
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

function placed(
  part: CadPart,
  id: string,
  featureId: OnshapeFeatureId,
  axis: number | null,
  offset: Offset,
  copy: boolean,
): CadPart {
  return {
    ...part,
    partId: id,
    transform: part.transform.map((value, i) => {
      if (axis === null) return value + (offset[i - 12] ?? 0);
      const localX = i < 4;
      const worldNormal = i % 4 === axis;
      return localX !== worldNormal ? -value : value;
    }),
    faceIds: part.faceIds.map((_, i) => id + "/f" + i),
    edgeIds: part.edgeIds.map((edge, i) => edge && id + "/e" + i),
    faceFeatureIds: copy ? part.faceIds.map(() => [featureId]) : part.faceFeatureIds,
  };
}

/** Evaluate all the trailing operations or publish none. Never infer a missing pick from faces. */
export function previewBodies(file: Uint8Array, edits: readonly OnshapeFeature[]) {
  const source = readShapeFile(file);
  const { bodyQueries, parts } = source.header;
  if (!bodyQueries || !parts.length || !edits.length) return null;
  const solids = new Set(bodyQueries.solids);
  if (
    solids.size !== bodyQueries.solids.length ||
    parts.some((p) => !p.partId || p.isSolid === undefined || p.isSolid !== solids.has(p.partId)) ||
    parts.filter((p) => p.isSolid).length !== solids.size
  )
    return null;
  const byFeature = new Map(Object.entries(bodyQueries.createdBy));
  const live = new Map(parts.map((part) => [part.partId, { part, from: source }]));
  if (live.size !== parts.length) return null;
  // This path runs on the server. Bound the work even for nested mirrors of
  // instances that all share one tiny mesh in the input file.
  let coordinates = 0;
  let topology = 0;
  function fits(part: CadPart) {
    coordinates += source.header.meshes[part.mesh]!.positions.count;
    topology += part.faceIds.length + part.edgeIds.length;
    return coordinates <= 12_000_000 && topology <= 500_000;
  }
  if (!parts.every(fits)) return null;
  const reflected = mirrored(source);
  const deleted = new Set<string>();
  const made = new Set<string>();
  for (const feature of edits) {
    // Configured suppression and a second, deterministic selection can change the result.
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
    const expr = pick(params.get("entities"));
    const picked = expr && select(expr, byFeature, solids);
    if (!picked) return null;
    for (const id of deleted) picked.delete(id);
    if (!picked.size || [...picked].some((id) => !solids.has(id) || !live.has(id))) return null;
    if (featureType === "deleteBodies" && params.size === 1) {
      for (const id of picked) {
        live.delete(id);
        deleted.add(id);
        made.delete(id);
      }
      byFeature.set(featureId, []);
      continue;
    }
    const operation = placements(featureType, params);
    if (!operation) return null;
    const { copy, mirror, offsets } = operation;
    const copies: string[] = [];
    for (const offset of offsets)
      for (const id of picked) {
        const { part, from } = live.get(id)!;
        const partId = "local:" + featureId + ":" + copies.length;
        if (!fits(part) || live.has(partId) || deleted.has(partId)) return null;
        copies.push(partId);
        // An in-place move retains the original creator and logical body id.
        // Only the new drawing's public id changes.
        const key = copy ? partId : id;
        made.add(key);
        solids.add(key);
        live.set(key, {
          from: mirror === null ? from : from === source ? reflected : source,
          part: placed(part, partId, featureId, mirror, offset, copy),
        });
      }
    if (copy) byFeature.set(featureId, copies);
  }
  const synced = new Set(parts.map((p) => p.partId));
  const joined = joinParts([...live.values()]);
  return (
    joined && {
      file: joined,
      made: [...made].map((key) => {
        const { partId, name } = live.get(key)!.part;
        return { partId, name, ...(synced.has(key) && { syncedPartId: key }) };
      }),
    }
  );
}
