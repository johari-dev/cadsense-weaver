// oxlint-disable effecttsgo/node-builtin-import -- sha256 of a draft, as elsewhere in the server
import * as NodeCrypto from "node:crypto";

import type {
  CadOperation,
  CadPartLook,
  CadVariableChange,
  OnshapeFeature,
  OnshapeFeatureId,
} from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";

import { hasQuery, isEdited, isJsonObject, sameFeatureJson } from "../batch/sameFeatureJson.ts";

type Features = ReadonlyArray<OnshapeFeature>;

/** Compares JSON by value. Key order does not matter, and neither does `-0`, which JSON text cannot hold. */
export const sameJson = (left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || !left || !right) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftEntries = Object.entries(left);
  const rightValues = new Map(Object.entries(right));
  return (
    leftEntries.length === rightValues.size &&
    leftEntries.every(
      ([key, value]) => rightValues.has(key) && sameJson(value, rightValues.get(key)),
    )
  );
};

type Json = Schema.Json;
type JsonObject = { readonly [key: string]: Json };

const listIn = (value: Json | undefined): ReadonlyArray<Json> =>
  Array.isArray(value) ? value : [];

/**
 * What sketches refer to by Onshape's ids alone, as `<feature>/<constraint>/<parameter>`, which is how
 * the local engine names them. Onshape leaves the text of these out of a feature list.
 */
export const wordlessReferences = (features: Features): ReadonlyMap<string, Json> =>
  new Map(
    features.flatMap(({ featureId, constraints }) =>
      listIn(constraints).flatMap((constraint) =>
        !isJsonObject(constraint)
          ? []
          : listIn(constraint.parameters).flatMap((parameter) => {
              if (!isJsonObject(parameter)) return [];
              const isWordless = listIn(parameter.queries).some(
                (query) => isJsonObject(query) && !hasQuery(query),
              );
              const key = `${featureId}/${String(constraint.entityId)}/${String(parameter.parameterId)}`;
              return isWordless ? [[key, parameter] as const] : [];
            }),
      ),
    ),
  );

const idsOf = ({ deterministicIds }: JsonObject): ReadonlyArray<Json> =>
  Array.isArray(deterministicIds) ? deterministicIds : [];

const mapObjects = (value: Json, change: (object: JsonObject) => JsonObject): Json => {
  if (Array.isArray(value)) return value.map((item: Json) => mapObjects(item, change));
  if (!isJsonObject(value)) return value;
  return Object.fromEntries(
    Object.entries(change(value)).map(([key, item]) => [key, mapObjects(item, change)]),
  );
};

/** `to` with the ids it lacks, from the same place in `from`. For two reads of one unchanged feature. */
const takeIds = (from: Json | undefined, to: Json): Json => {
  if (Array.isArray(from) && Array.isArray(to))
    return to.map((item: Json, index) => takeIds(from[index], item));
  if (!isJsonObject(from) || !isJsonObject(to)) return to;
  return Object.fromEntries(
    Object.entries(to).map(([key, item]) => {
      if (key !== "deterministicIds") return [key, takeIds(from[key], item)];
      return [key, idsOf(to).length === 0 ? idsOf(from) : item];
    }),
  );
};

/** `features` with ids they lack, taken from another read. Not in changed features, where they may be stale. */
export const withIdsFrom = (other: Features, features: Features): Features => {
  const others = new Map(other.map((feature) => [feature.featureId, feature]));
  return features.map((feature) => {
    const twin = others.get(feature.featureId);
    // Only ids are filled in, so a feature stays a feature.
    return twin && sameFeatureJson(twin, feature)
      ? (takeIds(twin, feature) as OnshapeFeature)
      : feature;
  });
};

/** A base feature's picks, by the `nodeId` they keep while a draft moves them about. */
const picksByNode = (feature: OnshapeFeature | undefined) => {
  const picks = new Map<Json | undefined, JsonObject>();
  if (feature !== undefined)
    mapObjects(feature, (object) => {
      if (typeof object.nodeId === "string" && "deterministicIds" in object)
        picks.set(object.nodeId, object);
      return object;
    });
  return picks;
};

/** Changes every pick in a draft, next to the base pick it came from. An edit may have left the ids' field out. */
const mapPicks = (
  base: Features,
  working: Features,
  change: (pick: JsonObject, basePick: JsonObject | undefined) => JsonObject,
): ReadonlyArray<Json> => {
  const originals = new Map(base.map((feature) => [feature.featureId, feature]));
  return working.map((feature) => {
    const picks = picksByNode(originals.get(feature.featureId));
    return mapObjects(feature, (object) =>
      "deterministicIds" in object || picks.has(object.nodeId)
        ? change(object, picks.get(object.nodeId))
        : object,
    );
  });
};

/**
 * A draft whose picks have the ids its base knows. Without them, a pick that nobody touched would be
 * sent to Onshape as a pick of nothing. Ids that someone picked stay.
 */
export const regainIds = (base: Features, working: Features) =>
  mapPicks(base, working, (pick, basePick) =>
    basePick !== undefined && idsOf(pick).length === 0 && !isEdited(basePick, pick)
      ? { ...pick, deterministicIds: idsOf(basePick) }
      : pick,
  ) as Features;

/**
 * JSON text that is equal for drafts with the same edits. Ids count only when someone picked them:
 * without a query, and not simply those of the base, which may have arrived after an earlier version.
 * Then the pick's `nodeId` stands in for them, or two untouched picks could not be told apart.
 */
const canonicalFeatures = (base: Features, working: Features) => {
  const edits = mapPicks(base, working, (fields, basePick) => {
    const { deterministicIds: _ids, ...pick } = fields;
    if (hasQuery(fields)) return pick;
    const isUntouched =
      basePick === undefined ? idsOf(fields).length === 0 : !isEdited(basePick, fields);
    return isUntouched ? { ...pick, untouchedPick: pick.nodeId ?? null } : fields;
  });
  return JSON.stringify(edits, (_key, value: Json) =>
    isJsonObject(value)
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([key]) => key !== "nodeId")
            .toSorted(([a], [b]) => (a < b ? -1 : 1)),
        )
      : value,
  );
};

/** Each pick of `from` by its `nodeId`, with the pick in the same place of `to`. For two reads of one list. */
const pickPairs = (from: Json | undefined, to: Json | undefined): ReadonlyMap<Json, JsonObject> => {
  const pairs = new Map<Json, JsonObject>();
  const visit = (left: Json | undefined, right: Json | undefined) => {
    if (Array.isArray(left) && Array.isArray(right))
      left.forEach((item: Json, index) => visit(item, right[index]));
    if (!isJsonObject(left) || !isJsonObject(right)) return;
    if (typeof left.nodeId === "string" && "deterministicIds" in left)
      pairs.set(left.nodeId, right);
    for (const [key, item] of Object.entries(left)) visit(item, right[key]);
  };
  visit(from, to);
  return pairs;
};

/**
 * A draft of `base`, made into the same draft of `now`, another read of the same features. A pick that
 * nobody touched becomes the one `now` has, ids or none, so it never passes for an edit. Others stay.
 */
export const moveToBase = (base: Features, working: Features, now: Features) => {
  const pairs = pickPairs(base, now);
  return mapPicks(base, working, (pick, basePick) => {
    const pickNow = pairs.get(pick.nodeId ?? null);
    return basePick === undefined || pickNow === undefined || isEdited(basePick, pick)
      ? pick
      : { ...pick, nodeId: pickNow.nodeId ?? null, deterministicIds: idsOf(pickNow) };
  }) as Features;
};

/** Size edits only change the suffix. Keep the hash state after the unchanged list. */
export const versionOf = (base: Features, working: Features) => {
  const features = NodeCrypto.createHash("sha256").update(canonicalFeatures(base, working));
  return (
    variableChanges: ReadonlyArray<CadVariableChange>,
    partLooks: ReadonlyArray<CadPartLook> = [],
  ) => {
    const hash = features.copy();
    if (variableChanges.length > 0) hash.update(JSON.stringify(variableChanges));
    if (partLooks.length > 0) hash.update(JSON.stringify({ partLooks }));
    return hash.digest("hex");
  };
};

/** Equal for drafts with the same edits. Without changed values it is the one it was before there were any. */
export const contentIdOf = (
  base: Features,
  working: Features,
  variableChanges: ReadonlyArray<CadVariableChange>,
  partLooks: ReadonlyArray<CadPartLook> = [],
) => versionOf(base, working)(variableChanges, partLooks);

/** Every Part Studio starts with these, and the feature list leaves them out. */
export const BUILT_IN: ReadonlySet<string> = new Set(["Origin", "Top", "Front", "Right"]);

/** The parameters that share an id with another one of the feature. Which of them counts, nobody could tell. */
const repeatedParameters = ({ parameters }: OnshapeFeature): ReadonlyArray<Json> => {
  const idIn = (one: Json) => (isJsonObject(one) ? one.parameterId : undefined);
  const ids = listIn(parameters).map(idIn);
  return listIn(parameters).filter((one) => {
    const id = idIn(one);
    return id !== undefined && ids.indexOf(id) !== ids.lastIndexOf(id);
  });
};

/**
 * What in a draft would be sent as something else than it says, or null. Drafts and milestones from before
 * this was looked for can still have it, so it counts again when a draft is sent.
 */
export const misleadingProblem = (base: Features, working: Features): string | null => {
  const originals = new Map(base.map((feature) => [feature.featureId, feature]));
  for (const feature of working) {
    const original = originals.get(feature.featureId);
    const repeated = repeatedParameters(feature);
    if (repeated.length > 0 && !(original && sameJson(repeatedParameters(original), repeated)))
      return `"${shownName(feature)}" has the parameter ${String((repeated[0] as JsonObject).parameterId)} more than once. Keep only one.`;
    if (original === undefined && BUILT_IN.has(feature.featureId))
      return `"${shownName(feature)}" has the id ${feature.featureId}, which Onshape uses itself. Give it an id of its own.`;
  }
  return null;
};

/** Why `working` cannot be a draft of `base`, or null when it can. */
export const workingListProblem = (base: Features, working: Features): string | null => {
  const byId = new Map<OnshapeFeatureId, OnshapeFeature>();
  for (const feature of working) {
    const twin = byId.get(feature.featureId);
    if (twin)
      return `"${shownName(twin)}" and "${shownName(feature)}" share the id ${feature.featureId}. Give the new one an id of its own.`;
    byId.set(feature.featureId, feature);
  }
  const position = new Map(base.map((feature, index) => [feature.featureId, index]));
  let last = -1;
  for (const feature of working) {
    const index = position.get(feature.featureId);
    if (index === undefined) continue;
    if (index < last)
      return `"${shownName(feature)}" moved. Features that came from Onshape must stay in their original order.`;
    last = index;
  }
  return misleadingProblem(base, working);
};

/**
 * What turns `base` into `working`. Adds and updates come first, in build order, so an added feature
 * exists before one that refers to it. Deletes follow, last feature first, so nothing that is
 * kept still refers to a feature when it goes.
 */
export const diffFeatures = (
  base: Features,
  working: Features,
  /** Another rule when `base` is no copy from Onshape, which can lack ids. */
  isChanged = isEdited,
): ReadonlyArray<CadOperation> => {
  const before = new Map(base.map((feature) => [feature.featureId, feature]));
  const kept = new Set(working.map((feature) => feature.featureId));
  return [
    ...working.flatMap((feature, index): CadOperation[] => {
      const original = before.get(feature.featureId);
      if (original === undefined)
        return [
          {
            _tag: "add-feature",
            feature,
            afterFeatureId: working[index - 1]?.featureId ?? null,
          },
        ];
      return !isChanged(original, feature) ? [] : [{ _tag: "update-feature", feature }];
    }),
    ...base
      .filter((feature) => !kept.has(feature.featureId))
      .toReversed()
      .map(({ featureId }): CadOperation => ({ _tag: "delete-feature", featureId })),
  ];
};

/** Runs the operations in order. Fails without a result if any of them does not fit. */
export const applyOperations = (
  features: Features,
  operations: ReadonlyArray<CadOperation>,
): Result.Result<Features, "unknown-feature" | "invalid-edit"> => {
  if (!operations.length) return Result.succeed(features);
  const next = [...features];
  const indexOf = (featureId: OnshapeFeatureId) =>
    next.findIndex((feature) => feature.featureId === featureId);
  for (const operation of operations) {
    if (operation._tag === "add-feature") {
      if (indexOf(operation.feature.featureId) !== -1) return Result.fail("invalid-edit");
      const after = operation.afterFeatureId === null ? -1 : indexOf(operation.afterFeatureId);
      if (operation.afterFeatureId !== null && after === -1) return Result.fail("unknown-feature");
      next.splice(after + 1, 0, operation.feature);
      continue;
    }
    const index = indexOf(
      operation._tag === "update-feature" ? operation.feature.featureId : operation.featureId,
    );
    if (index === -1) return Result.fail("unknown-feature");
    if (operation._tag === "update-feature") next[index] = operation.feature;
    else next.splice(index, 1);
  }
  return Result.succeed(next);
};
