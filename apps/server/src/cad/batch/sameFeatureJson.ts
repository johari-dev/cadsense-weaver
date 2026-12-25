import type * as Schema from "effect/Schema";

import { plainName } from "../featureNames.ts";

type Json = Schema.Json;
type JsonObject = { readonly [key: string]: Json };

export const isJsonObject = (value: Json | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a pick or reference says what it finds, instead of only listing ids. */
export const hasQuery = ({ queryString }: JsonObject) =>
  typeof queryString === "string" && queryString.trim() !== "";

const idsOf = ({ deterministicIds }: JsonObject): ReadonlyArray<Json> =>
  Array.isArray(deterministicIds) ? deterministicIds : [];

/**
 * The number of a line or a constraint in its sketch, which Onshape counts anew whenever it stores it. Which
 * line it is, its `entityId` says, and the order is that of the list.
 */
export const isSketchNumber = (key: string, ...objects: ReadonlyArray<JsonObject>) =>
  key === "index" &&
  objects.some(({ btType }) => typeof btType === "string" && btType.startsWith("BTMSketch"));

/**
 * The name of a feature, written as Onshape's template on one side only. A copy from before Weaver knew of
 * templates can still have one.
 */
export const isSameName = (key: string, left: JsonObject, right: JsonObject) =>
  key === "name" &&
  "featureType" in left &&
  "featureType" in right &&
  plainName(left) === plainName(right);

/** `nodeId` never counts: Onshape gives a feature new ones whenever it is written. */
const compare = (
  before: Json | undefined,
  after: Json | undefined,
  options: { readonly gainedIdsCount: boolean; readonly lostIdsCount?: boolean },
): boolean => {
  if (before === after) return true;
  if (Array.isArray(before) && Array.isArray(after)) {
    return (
      before.length === after.length &&
      before.every((item: Json, index) => compare(item, after[index], options))
    );
  }
  if (!isJsonObject(before) || !isJsonObject(after)) return false;
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].every((key) => {
    if (key === "nodeId" || isSketchNumber(key, before, after)) return true;
    if (isSameName(key, before, after)) return true;
    if (key !== "deterministicIds") return compare(before[key], after[key], options);
    // Onshape fills in the ids beside a query. A query that differs is found under its own key.
    if (hasQuery(before) || hasQuery(after)) return true;
    const [idsBefore, idsAfter] = [idsOf(before), idsOf(after)];
    if (idsAfter.length === 0) return !options.lostIdsCount || idsBefore.length === 0;
    if (idsBefore.length === 0) return !options.gainedIdsCount;
    return compare(idsBefore, idsAfter, options);
  });
};

/**
 * Whether two copies read from Onshape mean the same. It sometimes leaves all ids out of a list, so
 * only another set of ids, on a pick without a query, is a difference.
 */
export const sameFeatureJson = (left: Json | undefined, right: Json | undefined) =>
  compare(left, right, { gainedIdsCount: false });

/**
 * Whether the draft was edited. Here a pick without a query that had no ids and now has some counts
 * too: the copy came without them, and a person or an agent has picked something since.
 */
export const isEdited = (base: Json | undefined, working: Json | undefined) =>
  !compare(base, working, { gainedIdsCount: true });

/**
 * Whether the branch still holds a feature as Onshape answered when it was written. A pick without a
 * query says what it finds by its ids alone, so there it must have the very same ones.
 */
export const isAsAnswered = (answer: Json | undefined, now: Json | undefined) =>
  compare(answer, now, { gainedIdsCount: true, lostIdsCount: true });
