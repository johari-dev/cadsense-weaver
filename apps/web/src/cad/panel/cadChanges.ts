import type {
  CadDraft,
  CadLocalResult,
  CadOperation,
  CadPartLook,
  CadPlan,
  OnshapeFeature,
} from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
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

/** Values are Onshape's own JSON. A size shows as the user typed it, and anything larger does not show. */
export function conflictValue(value: unknown): string | null {
  if (typeof value === "object" && value !== null) {
    if ("expression" in value && typeof value.expression === "string") return value.expression;
    if ("value" in value) value = value.value;
  }
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : null;
}

/** How many changes a draft, or what Apply sent of it, has. */
export const changeCount = ({
  operations,
  variableChanges = [],
  partLooks = [],
  otherParts = [],
}: Pick<CadPlan, "operations" | "variableChanges" | "partLooks" | "otherParts">) =>
  operations.length +
  variableChanges.length +
  partLooks.length +
  otherParts.reduce((sum, tab) => sum + tab.count, 0);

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
export type OwnPart = OwnParts[number];

const keyOf = ({ madeBy, nth }: Pick<CadPartLook, "madeBy" | "nth">) => `${madeBy} ${nth}`;
/** Another part can have the number of the one that the look was for. */
const isLookOf = (look: CadPartLook, part: OwnPart) =>
  keyOf(look) === keyOf(part) &&
  (Equal.equals(look.given, part.given) || Equal.equals(look.given, part.look?.given));
/** Whether a later rebuild still has the part there. */
export const isSamePart = (one: OwnPart, other: OwnPart) =>
  Equal.equals(one.given, other.given) ||
  (one.look !== undefined && Equal.equals(one.look.given, other.look?.given));

/**
 * The rows for parts: every look, with its part if that can be renamed, and then the parts without a look. One
 * whose number a look for another part still has is left out, because its name would replace that look.
 */
export const partRows = (
  looks: ReadonlyArray<LookChange> = [],
  ownParts: OwnParts = [],
): ReadonlyArray<{
  readonly key: string;
  readonly look: LookChange | null;
  readonly part: OwnPart | undefined;
}> => {
  const byKey = new Map(ownParts.map((part) => [keyOf(part), part]));
  const named = looks.map((look) => {
    const key = keyOf(look);
    const part = byKey.get(key);
    byKey.delete(key);
    return { key, look, part: part && isLookOf(look, part) ? part : undefined };
  });
  return [...named, ...[...byKey].map(([key, part]) => ({ key, look: null, part }))];
};

/** The draft's looks with another name for one of its parts. Null when that may be gone, or another one by now. */
export const renamed = (
  { workingFeatures, partLooks = [] }: Pick<CadDraft, "workingFeatures" | "partLooks">,
  part: OwnPart,
  name: string,
): ReadonlyArray<CadPartLook> | null => {
  const { madeBy, nth } = part;
  const now = partLooks.find((one) => keyOf(one) === keyOf(part));
  const isThere = workingFeatures.some(({ featureId }) => featureId === madeBy);
  if (!isThere || (now !== undefined && !isLookOf(now, part))) return null;
  // Its color is the draft's. An undo can have taken away the one that the rebuild has.
  const color = now?.color;
  // What found the part so far goes on finding it. The rebuild can be older than the last change of its size.
  const given = now?.given ?? part.given;
  return [
    ...partLooks.filter((one) => one !== now),
    { madeBy, nth, given, name, ...(color && { color }) },
  ];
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
        const { featureId } = operation.feature;
        const name = shownName(operation.feature);
        return { featureId, kind: "added", name, values: [], suppressed: null, other: false };
      }
      case "delete-feature": {
        const { featureId } = operation;
        const deleted = base.get(featureId);
        const name = deleted === undefined ? featureId : shownName(deleted);
        return { featureId, kind: "deleted", name, values: [], suppressed: null, other: false };
      }
      case "update-feature": {
        const { feature } = operation;
        const before = base.get(feature.featureId);
        const change = {
          featureId: feature.featureId,
          kind: "edited",
          name: shownName(feature),
        } as const;
        if (before === undefined) return { ...change, values: [], suppressed: null, other: true };
        const old = expressionsOf(before);
        const values = [...expressionsOf(feature)].flatMap(([id, to]) => {
          const from = old.get(id);
          return from === undefined || from === to ? [] : [{ field: id, from, to }];
        });
        if (before.name !== feature.name) {
          values.push({ field: "name", from: shownName(before), to: shownName(feature) });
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
