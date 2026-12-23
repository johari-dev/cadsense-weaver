import type { OnshapeFeature, OnshapeFeatureId } from "@t3tools/contracts";
import type * as Schema from "effect/Schema";

import { unpackPicks } from "../../mcp/toolkits/cad/check.ts";
import { isJsonObject } from "./sameFeatureJson.ts";

type Json = Schema.Json;

/** The text from each quote to the next one, so that an empty or escaped quote hides nothing after it. */
const QUOTED = /"(?=([^"]+)")/g;
/** Inside a pick made by hand, the next word follows an id without a break and can start with a digit. */
const ONSHAPE_ID = /(F[\w+/]{14}_)(\d+)/g;
const VARIABLE = /#([A-Za-z_]\w*)/g;

/** What a variable feature is called in the expressions of others, null for one that sets nothing. */
const variableOf = ({ featureType, parameters, suppressed }: OnshapeFeature) => {
  if (featureType !== "assignVariable" || suppressed === true) return null;
  if (!Array.isArray(parameters)) return null;
  const name: unknown = parameters.find((one) => one?.parameterId === "name")?.value;
  return typeof name === "string" ? `#${name}` : null;
};

/** Every id and variable that a feature's inputs name. */
const namedIn = (feature: OnshapeFeature): ReadonlySet<string> => {
  const named = new Set<string>();
  const visit = (value: Json | undefined, key: string) => {
    if (Array.isArray(value)) return value.forEach((item: Json) => visit(item, key));
    if (isJsonObject(value)) {
      return Object.entries(value).forEach(([name, item]) => visit(item, name));
    }
    if (typeof value !== "string") return;
    if (key === "featureId" || key === "featureIds") named.add(value);
    else if (key === "expression") {
      for (const [variable] of value.matchAll(VARIABLE)) named.add(variable);
    } else if (key === "queryString") {
      for (const [, quoted = ""] of value.matchAll(QUOTED)) named.add(quoted);
      const picks = value.includes("qCompressed(") ? (unpackPicks(value) ?? "") : "";
      for (const [, start = "", digits = ""] of picks.matchAll(ONSHAPE_ID)) {
        for (let end = 1; end <= digits.length; end += 1) named.add(start + digits.slice(0, end));
      }
    }
  };
  const { featureId: _own, ...inputs } = feature;
  visit(inputs, "");
  return named;
};

/**
 * The first of `missing` that a feature needs, by its id or its variable. `features` are in build order,
 * because a variable that is set twice is the later one's.
 */
export const findNeeded = (
  feature: OnshapeFeature,
  missing: ReadonlyArray<OnshapeFeature>,
  features: ReadonlyArray<OnshapeFeature>,
) => {
  if (missing.length === 0) return undefined;
  const named = namedIn(feature);
  const place = features.findIndex(({ featureId }) => featureId === feature.featureId);
  const earlier = features.slice(0, Math.max(0, place));
  return missing.find((one) => {
    if (named.has(one.featureId)) return true;
    const variable = variableOf(one);
    if (variable === null || !named.has(variable)) return false;
    const setBy = earlier.findLast((other) => variableOf(other) === variable);
    return setBy?.featureId === one.featureId;
  });
};

/**
 * For each feature in `failed`, the first cause among the others: the earliest failed feature that it
 * names, or that one's own first cause. Null for a first cause. `features` are in build order, and a
 * feature only depends on earlier ones, so one pass finds them all. What fails because geometry changed,
 * without naming why, counts as a cause of its own.
 */
export const findFirstCauses = (
  features: ReadonlyArray<OnshapeFeature>,
  failed: ReadonlySet<OnshapeFeatureId>,
): ReadonlyMap<OnshapeFeatureId, OnshapeFeatureId | null> => {
  const causes = new Map<OnshapeFeatureId, OnshapeFeatureId | null>();
  /** The failed features so far, by how others name them, each with its first cause and place. */
  const known = new Map<string, { readonly cause: OnshapeFeatureId; readonly place: number }>();
  for (const [place, feature] of features.entries()) {
    const { featureId } = feature;
    const variable = variableOf(feature);
    if (!failed.has(featureId)) {
      // Sets it anew, so whatever comes after no longer uses the one that failed.
      if (variable !== null) known.delete(variable);
      continue;
    }
    const first = [...namedIn(feature)]
      .flatMap((name) => known.get(name) ?? [])
      .toSorted((left, right) => left.place - right.place)[0];
    causes.set(featureId, first?.cause ?? null);
    const own = first ?? { cause: featureId, place };
    known.set(featureId, own);
    if (variable !== null) known.set(variable, own);
  }
  return causes;
};
