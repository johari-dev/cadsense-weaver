import type { CadOperation, OnshapeFeature } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const Parameters = Schema.Struct({
  parameters: Schema.Array(
    Schema.Struct({
      parameterId: Schema.optionalKey(Schema.String),
      expression: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
});
const decodeParameters = Schema.decodeUnknownOption(Parameters);

/** What the user typed for each parameter that takes a size or a count. */
const expressionsOf = (feature: OnshapeFeature) =>
  new Map(
    Option.match(decodeParameters(feature), {
      onNone: () => [],
      onSome: ({ parameters }) =>
        parameters.flatMap(({ parameterId, expression }) =>
          parameterId !== undefined && typeof expression === "string"
            ? [[parameterId, expression] as const]
            : [],
        ),
    }),
  );

export interface CadChange {
  readonly featureId: string;
  readonly kind: "added" | "edited" | "deleted";
  readonly name: string;
  readonly values: ReadonlyArray<{ readonly from: string; readonly to: string }>;
  /** Null when the change leaves it as it was. */
  readonly suppressed: boolean | null;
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
        return { featureId, kind: "added", name, values: [], suppressed: null };
      }
      case "delete-feature": {
        const { featureId } = operation;
        const name = base.get(featureId)?.name ?? featureId;
        return { featureId, kind: "deleted", name, values: [], suppressed: null };
      }
      case "update-feature": {
        const { feature } = operation;
        const before = base.get(feature.featureId);
        const change = {
          featureId: feature.featureId,
          kind: "edited",
          name: feature.name,
        } as const;
        if (before === undefined) return { ...change, values: [], suppressed: null };
        const old = expressionsOf(before);
        const values = [...expressionsOf(feature)].flatMap(([id, to]) => {
          const from = old.get(id);
          return from === undefined || from === to ? [] : [{ from, to }];
        });
        const suppressed = feature.suppressed ?? false;
        return {
          ...change,
          values:
            before.name === feature.name
              ? values
              : [...values, { from: before.name, to: feature.name }],
          suppressed: suppressed === (before.suppressed ?? false) ? null : suppressed,
        };
      }
    }
  });
}
