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
  return tail.every((f) => f.featureType === "mirror" || f.featureType === "deleteBodies") &&
    sameJson(baseFeatures, workingFeatures.slice(0, baseFeatures.length))
    ? tail
    : null;
}

const Parameter = Schema.Struct({
  btType: Schema.String,
  parameterId: Schema.String,
  namespace: Schema.optionalKey(Schema.Literal("")),
  enumName: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.String),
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

const planeOf = (parameters: ReadonlyMap<string, typeof Parameter.Type>) => {
  const choice = (name: string, type: string, value: string) => {
    const param = parameters.get(name);
    return (
      param?.btType === "BTMParameterEnum-145" && param.enumName === type && param.value === value
    );
  };
  if (
    parameters.size !== 4 ||
    !choice("patternType", "MirrorType", "PART") ||
    !choice("operationType", "NewBodyOperationType", "NEW")
  )
    return null;
  const plane = pick(parameters.get("mirrorPlane"));
  const id = plane && creator(plane, "FACE");
  return id === "Right" ? 0 : id === "Front" ? 1 : id === "Top" ? 2 : null;
};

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

function copyOf(part: CadPart, id: string, featureId: OnshapeFeatureId, axis: number): CadPart {
  return {
    ...part,
    partId: id,
    transform: part.transform.map((value, i) => {
      const localX = i < 4;
      const worldNormal = i % 4 === axis;
      return localX !== worldNormal ? -value : value;
    }),
    faceIds: part.faceIds.map((_, i) => id + "/f" + i),
    edgeIds: part.edgeIds.map((edge, i) => edge && id + "/e" + i),
    faceFeatureIds: part.faceIds.map(() => [featureId]),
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
    const axis = featureType === "mirror" ? planeOf(params) : null;
    if (axis === null) return null;
    const copies: string[] = [];
    for (const id of picked) {
      const { part, from } = live.get(id)!;
      const partId = "local:" + featureId + ":" + copies.length;
      if (!fits(part) || live.has(partId) || deleted.has(partId)) return null;
      copies.push(partId);
      made.add(partId);
      solids.add(partId);
      live.set(partId, {
        from: from === source ? reflected : source,
        part: copyOf(part, partId, featureId, axis),
      });
    }
    byFeature.set(featureId, copies);
  }
  const joined = joinParts([...live.values()]);
  return (
    joined && {
      file: joined,
      made: [...made].map((partId) => ({ partId, name: live.get(partId)!.part.name })),
    }
  );
}
