import type { OnshapeFeature } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";

type Json = Schema.Json;
export type JsonObject = { readonly [key: string]: Json };

export const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const objectsIn = (value: Json | undefined): ReadonlyArray<JsonObject> =>
  Array.isArray(value) ? value.filter(isObject) : [];

/** The inputs in a feature's or list item's `parameters`, by their id. */
export const inputsOf = (parameters: Json | undefined): ReadonlyMap<string, JsonObject> =>
  new Map(
    objectsIn(parameters).flatMap((parameter) =>
      typeof parameter.parameterId === "string" ? [[parameter.parameterId, parameter]] : [],
    ),
  );

export interface FoundInput {
  /** `depth`, `<entityId>.length` inside a sketch, or `profiles[0].faces` inside a list. */
  readonly name: string;
  readonly parameter: JsonObject;
}

/** Every input in the feature, including those nested in lists, sketch entities and constraints. */
export const allInputs = (feature: OnshapeFeature): ReadonlyArray<FoundInput> => {
  const visit = (value: Json, prefix: string): ReadonlyArray<FoundInput> => {
    if (Array.isArray(value)) return value.flatMap((item: Json) => visit(item, prefix));
    if (!isObject(value)) return [];
    const id = value.parameterId ?? value.entityId;
    const name = typeof id === "string" ? `${prefix}${id}` : null;
    const inner = Object.entries(value).flatMap(([key, item]) => {
      if (key === "items" && name !== null && Array.isArray(item))
        return item.flatMap((one: Json, index) => visit(one, `${name}[${index}].`));
      return typeof item === "object" ? visit(item, name === null ? prefix : `${name}.`) : [];
    });
    return typeof value.parameterId === "string" && name !== null
      ? [{ name, parameter: value }, ...inner]
      : inner;
  };
  const { parameters = [], entities = [], constraints = [], subFeatures = [] } = feature;
  return visit([parameters, entities, constraints, subFeatures], "");
};

/** An input's value as short text, or null for picks and lists. */
export const inputText = (parameter: JsonObject): string | null => {
  if (typeof parameter.expression === "string") return parameter.expression;
  const { value } = parameter;
  return typeof value === "string" || typeof value === "boolean" ? String(value) : null;
};

const NOISE = new Set(["filter", "nodeId", "libraryRelationType", "parameterName"]);
const isReadableQuery = (value: Json | undefined) =>
  typeof value === "string" && value.trim() !== "" && !value.includes("qCompressed(");

/**
 * The feature without what an agent never needs to see: Onshape's pick filters and node ids, and the
 * ids it fills in beside a readable query. `mergeFeature` keeps whatever is hidden here.
 */
export const withoutNoise = (value: Json): Json => {
  if (Array.isArray(value)) return value.map(withoutNoise);
  if (!isObject(value)) return value;
  const readable = isReadableQuery(value.queryString);
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key, item]) =>
          !NOISE.has(key) &&
          item !== null &&
          // An empty `value` is a choice of its own, unlike an empty name or namespace.
          (item !== "" || key === "value") &&
          !(readable && key === "deterministicIds"),
      )
      .map(([key, item]) => [key, withoutNoise(item)]),
  );
};

/** Lists whose items have an id of their own, and where each keeps it. */
const ITEM_IDS: Readonly<Record<string, string>> = {
  parameters: "parameterId",
  entities: "entityId",
  constraints: "entityId",
  subFeatures: "featureId",
};
/** Marks a value `featurePage` left out for its length. Sent back, it means "as it was". */
export const NOT_SHOWN = "notShown";

/** Whether a left-out value is still in there, with nothing in the draft to stand for. */
export const hasNotShown = (value: Json | undefined): boolean =>
  Array.isArray(value)
    ? value.some(hasNotShown)
    : isObject(value) && (NOT_SHOWN in value || Object.values(value).some(hasNotShown));

/**
 * `changes` laid over the feature. Items of the lists above merge one by one and are never lost by
 * being left out, because the agent may have seen only a page of them. A value sent back as it was
 * shown keeps the fields that were hidden. Fails when an item does not say which one it changes.
 */
export const mergeFeature = (
  feature: OnshapeFeature,
  changes: JsonObject,
): Result.Result<JsonObject, string> => {
  let problem: string | null = null;
  const mergeValue = (key: string, current: Json | undefined, next: Json): Json => {
    if (current !== undefined && Equal.equals(withoutNoise(current), next)) return current;
    if (isObject(next) && NOT_SHOWN in next) return current ?? null;
    const idKey = ITEM_IDS[key];
    if (idKey === undefined) {
      if (!Array.isArray(current) || !Array.isArray(next)) return next;
      // Each old item stands for one new one: unchanged in place, then moved, then edited in place.
      const left = new Set(current.keys());
      const take = (index: number) => (left.delete(index) ? current[index] : undefined);
      const isUnchanged = (index: number, item: Json) =>
        index < current.length && Equal.equals(withoutNoise(current[index]), item);
      const inPlace = next.map((item: Json, index) =>
        isUnchanged(index, item) ? take(index) : undefined,
      );
      const matched = next.map((item: Json, index) => {
        if (inPlace[index] !== undefined) return inPlace[index];
        const from = [...left].find((old) => isUnchanged(old, item));
        return from === undefined ? undefined : take(from);
      });
      return next.map((item: Json, index) => {
        if (matched[index] !== undefined) return matched[index];
        // List items have no id, so only an unchanged count says that this one was edited.
        const before = key === "items" && next.length === current.length ? take(index) : undefined;
        return isObject(before) && isObject(item) ? mergeObject(before, item) : item;
      });
    }
    const idOf = (item: Json) => {
      const id = isObject(item) ? item[idKey] : undefined;
      return typeof id === "string" ? id : null;
    };
    if (!Array.isArray(next) || next.some((item: Json) => idOf(item) === null)) {
      problem ??= `Every item in ${key} needs its ${idKey}.`;
      return current ?? null;
    }
    const pending = new Map(next.map((item: Json) => [idOf(item), item]));
    const kept = (Array.isArray(current) ? current : []).map((item: Json) => {
      const id = idOf(item);
      const change = pending.get(id);
      if (id === null || !isObject(item) || !isObject(change)) return item;
      pending.delete(id);
      return mergeObject(item, change);
    });
    return [...kept, ...pending.values()];
  };
  const mergeObject = (current: JsonObject, next: JsonObject): JsonObject => ({
    ...current,
    ...Object.fromEntries(
      Object.entries(next)
        .filter(([key]) => key !== NOT_SHOWN)
        .map(([key, value]) => [key, mergeValue(key, current[key], value)]),
    ),
  });
  // Its id stays, because a feature is updated in place.
  const merged = { ...mergeObject(feature, changes), featureId: feature.featureId };
  return problem === null ? Result.succeed(merged) : Result.fail(problem);
};
