import type {
  CadDraft,
  CadLocalResult,
  CadOperation,
  CadPartLook,
  CadPlan,
  OnshapeFeature,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { sizesOf } from "../edit/cadFeatures";

const Parameter = Schema.StructWithRest(
  Schema.Struct({
    parameterId: Schema.optionalKey(Schema.String),
    expression: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const decodeParameters = Schema.decodeUnknownOption(Schema.Array(Parameter));
const parametersOf = ({ parameters }: OnshapeFeature) =>
  Option.getOrElse(decodeParameters(parameters), () => []);

/** What the user typed for each parameter that takes a size or a count. */
const expressionsOf = (feature: OnshapeFeature) =>
  new Map(
    parametersOf(feature).flatMap(({ parameterId, expression }) =>
      parameterId !== undefined && typeof expression === "string"
        ? [[parameterId, expression] as const]
        : [],
    ),
  );

/** All of a feature that a change does not spell out: picks, directions, options. */
const otherSettings = (feature: OnshapeFeature) => {
  const { name: _name, suppressed: _suppressed, parameters: _parameters, ...others } = feature;
  return {
    others,
    parameters: parametersOf(feature).map((parameter) => {
      if (typeof parameter.expression !== "string") return parameter;
      // Onshape works `value` out from the expression.
      const { expression: _expression, value: _value, ...rest } = parameter;
      return rest;
    }),
  };
};

/** The unit most sizes in the Part Studio are typed in, for showing what the user measures. */
export function lengthUnit(features: ReadonlyArray<OnshapeFeature>): "in" | "mm" {
  let inches = 0;
  let metric = 0;
  for (const { expression } of features.flatMap((feature) => sizesOf(feature).sizes)) {
    if (/\d[.\s)]*\*?\s*(?:in|inch|inches|ft|foot|feet)\b/.test(expression)) inches += 1;
    else if (/\d[.\s)]*\*?\s*(?:mm|cm|m|(?:milli|centi)?meters?)\b/.test(expression)) metric += 1;
  }
  return inches > metric ? "in" : "mm";
}

/** Onshape's name for a setting, as words: `holeDiameterV3` is "hole diameter". */
export const fieldLabel = (field: string) =>
  field
    .replace(/V\d+$/, "")
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .toLowerCase();

/** How many changes a draft, or what Apply sent of it, has. */
export const changeCount = ({
  operations,
  variableChanges = [],
  partLooks = [],
}: Pick<CadPlan, "operations" | "variableChanges" | "partLooks">) =>
  operations.length + variableChanges.length + partLooks.length;

export interface LookChange extends CadPartLook {
  /** It was given before, and is not in the draft now. */
  readonly isGone?: true;
}
/** What became of the names and colors since `before`. */
export const changedLooks = (
  now: ReadonlyArray<CadPartLook> = [],
  before: ReadonlyArray<CadPartLook> = [],
): ReadonlyArray<LookChange> => {
  const isIn = (looks: ReadonlyArray<CadPartLook>, look: CadPartLook) =>
    looks.some((one) => Equal.equals(one, look));
  const news = now.filter((look) => !isIn(before, look));
  const gone = before.filter(
    ({ madeBy, nth }) => !now.some((one) => one.madeBy === madeBy && one.nth === nth),
  );
  return [...news, ...gone.map((look) => ({ ...look, isGone: true }) as const)];
};

/** The draft's own parts, which the user can rename. */
export type OwnParts = NonNullable<CadLocalResult["ownParts"]>;
export const isSameBody = (
  one: Pick<CadPartLook, "madeBy" | "nth">,
  other: Pick<CadPartLook, "madeBy" | "nth">,
) => one.madeBy === other.madeBy && one.nth === other.nth;

/**
 * The draft's looks with another name for one part of its last rebuild. Null when somebody has named or colored
 * what may be another part since then, as the rebuild does not say which of the two the name is for.
 */
export const renamed = (
  { revision, partLooks = [] }: Pick<CadDraft, "revision" | "partLooks">,
  { look }: OwnParts[number],
  name: string,
  /** The revision that the rebuild was of. */
  builtFrom: number | undefined,
): ReadonlyArray<CadPartLook> | null => {
  const now = partLooks.find((one) => isSameBody(one, look));
  const isOfThisPart = now === undefined || Equal.equals(now.given, look.given);
  if (revision !== builtFrom && !isOfThisPart) return null;
  // The draft can have a newer color than the rebuild.
  const known = now !== undefined && isOfThisPart ? now : look;
  return [...partLooks.filter((one) => one !== now), { ...known, name }];
};

export interface CadChange {
  readonly featureId: string;
  readonly kind: "added" | "edited" | "deleted";
  readonly name: string;
  readonly values: ReadonlyArray<{
    /** Onshape's name for it, unique within the change. */
    readonly field: string;
    readonly from: string;
    readonly to: string;
  }>;
  /** Null when the change leaves it as it was. */
  readonly suppressed: boolean | null;
  /** It also changes something that `values` and `suppressed` do not show. */
  readonly other: boolean;
}

/** A draft's operations as a person reads them, whoever made them. */
export function cadChanges(
  operations: ReadonlyArray<CadOperation>,
  baseFeatures: ReadonlyArray<OnshapeFeature>,
): ReadonlyArray<CadChange> {
  const base = new Map(baseFeatures.map((feature) => [feature.featureId, feature]));
  return operations.map((operation): CadChange => {
    switch (operation._tag) {
      case "add-feature": {
        const { featureId, name } = operation.feature;
        return { featureId, kind: "added", name, values: [], suppressed: null, other: false };
      }
      case "delete-feature": {
        const { featureId } = operation;
        const name = base.get(featureId)?.name ?? featureId;
        return { featureId, kind: "deleted", name, values: [], suppressed: null, other: false };
      }
      case "update-feature": {
        const { feature } = operation;
        const before = base.get(feature.featureId);
        const change = {
          featureId: feature.featureId,
          kind: "edited",
          name: feature.name,
        } as const;
        if (before === undefined) return { ...change, values: [], suppressed: null, other: true };
        const old = expressionsOf(before);
        const values = [...expressionsOf(feature)].flatMap(([id, to]) => {
          const from = old.get(id);
          return from === undefined || from === to ? [] : [{ field: id, from, to }];
        });
        if (before.name !== feature.name) {
          values.push({ field: "name", from: before.name, to: feature.name });
        }
        const isSuppressed = feature.suppressed ?? false;
        const suppressed = isSuppressed === (before.suppressed ?? false) ? null : isSuppressed;
        return {
          ...change,
          values,
          suppressed,
          other:
            (values.length === 0 && suppressed === null) ||
            !Equal.equals(otherSettings(before), otherSettings(feature)),
        };
      }
    }
  });
}
