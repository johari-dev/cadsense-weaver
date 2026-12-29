import type {
  CadDraft,
  CadModelHeader,
  OnshapeFeature,
  OnshapeFeatureId,
} from "@t3tools/contracts";
import { sourceFile, tokenize } from "@t3tools/featurescript";
import type * as Schema from "effect/Schema";

import { unpackPicks } from "../../mcp/toolkits/cad/check.ts";
import { isJsonObject } from "../batch/sameFeatureJson.ts";
import { diffFeatures, sameJson } from "../mirror/featureList.ts";
import { joinParts, readShapeFile } from "../models/joinParts.ts";
import type { BuiltPartly } from "./buildDraft.ts";
import { actsOnBodies, bodyEdits } from "./previewBodies.ts";

// Only set operations distribute over the remaining bodies. A selection
// by index, volume, etc. could change even on a previously untouched part.
const independent = new Set([
  "qCreatedBy",
  "qSketchRegion",
  "sketchEntityQuery",
  "qUnion",
  "qIntersection",
  "qSubtraction",
  "qBodyType",
  "qCompressed",
]);
const whole = new Set(["qEverything", "qAllSolidBodies", "qAllModifiableSolidBodies"]);

// Geometry ids can stand in for query text, especially on sketch constraints.
// A packed selection can hide a reference even when it selects nothing now.
function dependsOn(
  value: Schema.Json | undefined,
  id: string,
  geometry: ReadonlySet<string>,
  replayed: boolean,
): boolean {
  if (Array.isArray(value))
    return value.some((v: Schema.Json) => dependsOn(v, id, geometry, replayed));
  if (!isJsonObject(value)) return value === id;
  const { queryString, deterministicIds } = value;
  if (value.parameterId === "defaultScope" && value.value === true) return true;
  if (
    Array.isArray(value.queries) &&
    value.queries.some(
      (q: Schema.Json) =>
        !isJsonObject(q) ||
        (!q.queryString &&
          !q.featureId &&
          !(Array.isArray(q.deterministicIds) && q.deterministicIds.length)),
    )
  )
    return true;
  if (
    Array.isArray(deterministicIds) &&
    deterministicIds.some((v: unknown) => typeof v === "string" && geometry.has(v))
  )
    return true;
  if (typeof queryString === "string") {
    if (queryString.includes(id)) return true;
    const { tokens, diagnostics } = tokenize(sourceFile("selection", queryString));
    if (diagnostics.length) return true;
    for (const [i, token] of tokens.entries()) {
      if (token.kind === "string" && token.value === id) return true;
      if (token.kind !== "identifier") continue;
      if (tokens[i + 1]?.value !== "(" && !/^q[A-Z]/.test(token.value)) continue;
      const name = token.value;
      if (name === "makeId") continue;
      if (!independent.has(name) && !(replayed && whole.has(name))) return true;
      if (name === "qCompressed") {
        const text = unpackPicks(queryString.slice(token.start));
        if (!text || text.includes(id)) return true;
      }
    }
  }
  return Object.values(value).some((v) => dependsOn(v, id, geometry, replayed));
}

/** Restore the creators solely for the drawing pass. The strict rebuild always
 * receives the actual draft. A missing answer never means an empty one. */
export function independentRemovals(draft: CadDraft, { parts, bodyQueries }: CadModelHeader) {
  const { baseFeatures, workingFeatures } = draft;
  if (!bodyQueries || !draft.manifest?.isRolledToEnd) return null;
  const { createdBy, solids } = bodyQueries;
  const ids = new Set(solids);
  if (
    ids.size !== solids.length ||
    new Set(parts.map((p) => p.partId)).size !== parts.length ||
    parts.some((p) => !p.partId || p.isSolid !== ids.has(p.partId)) ||
    parts.filter((p) => p.isSolid).length !== ids.size ||
    baseFeatures.some(
      (f) => f.featureType !== "newSketch" && !Object.hasOwn(createdBy, f.featureId),
    )
  )
    return null;
  const original = new Set(baseFeatures.map((f) => f.featureId));
  const current = new Map(workingFeatures.map((f) => [f.featureId, f]));
  const removed = new Set<OnshapeFeatureId>();
  const before: OnshapeFeature[] = [];
  let index = 0;
  for (const f of baseFeatures) {
    const now = current.get(f.featureId);
    if (now) {
      while (index < workingFeatures.length && !original.has(workingFeatures[index]!.featureId))
        before.push(workingFeatures[index++]!);
      if (workingFeatures[index++] !== now) return null;
    }
    if (now && (!now.suppressed || f.suppressed)) {
      before.push(now);
      continue;
    }
    if (
      f.suppressed ||
      f.suppressionConfigured ||
      draft.manifest.featureStatuses[f.featureId] === "ERROR" ||
      (now && !sameJson({ ...f, suppressed: true }, now))
    )
      return null;
    removed.add(f.featureId);
    before.push(f);
  }
  if (!removed.size) return null;
  before.push(...workingFeatures.slice(index));
  const restored = {
    ...draft,
    workingFeatures: before,
    operations: diffFeatures(baseFeatures, before),
  };
  const edits = new Set(bodyEdits(restored)?.filter(actsOnBodies));
  const bodies = new Set<string>();
  const names = new Set<string>();
  for (const id of removed) {
    if (!Object.hasOwn(createdBy, id)) return null;
    const owned = new Set(createdBy[id]);
    if (
      !owned.size ||
      owned.size !== createdBy[id]?.length ||
      [...owned].some((key) => !ids.has(key)) ||
      Object.entries(createdBy).some(
        ([maker, keys]) => maker !== id && keys.some((key) => owned.has(key)),
      )
    )
      return null;
    const geometry = new Set<string>();
    for (const p of parts) {
      if (!owned.has(p.partId)) {
        if (p.faceFeatureIds.some((makers) => makers.includes(id))) return null;
        continue;
      }
      if (
        !p.faceIds.length ||
        p.faceIds.length !== p.faceFeatureIds.length ||
        !p.faceFeatureIds.every((m) => m.length === 1 && m[0] === id)
      )
        return null;
      bodies.add(p.partId);
      names.add(p.name);
      geometry.add(p.partId);
      for (const key of [...p.faceIds, ...p.edgeIds]) if (key) geometry.add(key);
    }
    // Whole-body copies and transforms distribute over a smaller set of
    // solids. A pick naming this creator explicitly still rules them out.
    const later = before.slice(before.findIndex((f) => f.featureId === id) + 1);
    if (later.some((f) => !f.suppressed && dependsOn(f, id, geometry, edits.has(f)))) return null;
  }
  for (const p of parts) if (!bodies.has(p.partId)) names.delete(p.name);
  return { restored, removed, bodies, names };
}

export type Removal = NonNullable<ReturnType<typeof independentRemovals>>;

/** A copy carries its source for this purpose only. It must never inherit
 * the source's identity in a selection or in an assembly. */
export function withoutBodies(
  file: Uint8Array,
  plan: Pick<Removal, "bodies" | "names" | "removed">,
  {
    origins,
    targets,
    made,
    doubtful,
    omittedPartIds,
    missingParts,
    variablesByBody,
  }: Pick<
    BuiltPartly,
    | "origins"
    | "targets"
    | "made"
    | "doubtful"
    | "omittedPartIds"
    | "missingParts"
    | "variablesByBody"
  >,
) {
  // If no trailing operation succeeded the worker still returned the
  // resized parts. Only its verified matches can stand in for synced ids.
  if (!origins && made.some((p) => !p.syncedPartId)) return null;
  const source = origins ?? Object.fromEntries(made.map((p) => [p.partId, p.syncedPartId!]));
  const from = readShapeFile(file);
  const gone = new Set<string>();
  const found = new Set<string>();
  const remaining = new Set<string>();
  const keep = from.header.parts.filter(({ partId }) => {
    const id = Object.hasOwn(source, partId) ? source[partId]! : partId;
    if (!plan.bodies.has(id)) {
      remaining.add(id);
      return true;
    }
    gone.add(partId);
    found.add(id);
    return false;
  });
  // A changed solid whose rebuild failed can already be absent. Only
  // accept that absence when the worker explicitly withheld this exact id.
  for (const partId of omittedPartIds ?? [])
    if (plan.bodies.has(partId) && !remaining.has(partId)) {
      found.add(partId);
      gone.add(partId);
    }
  if (found.size !== plan.bodies.size) return null;
  const joined = joinParts(keep.map((part) => ({ from, part })));
  return (
    joined && {
      file: joined,
      emptied: new Set(
        Object.entries(targets ?? {})
          .filter(([, ids]) => ids.every((id) => plan.bodies.has(id)))
          .map(([id]) => id),
      ),
      ...(variablesByBody && {
        drawnVariables: [
          ...new Set(
            Object.entries(variablesByBody).flatMap(([id, names]) =>
              remaining.has(id) ? names : [],
            ),
          ),
        ],
      }),
      made: made.filter((p) => !gone.has(p.partId)),
      doubtful: doubtful.filter((p) => !gone.has(p.partId)),
      ...(missingParts && {
        missingParts: Object.fromEntries(
          Object.entries(missingParts).map(([key, names]) => [
            key,
            names.filter((name) => !plan.names.has(name)),
          ]),
        ),
      }),
      removed: plan.removed,
    }
  );
}
