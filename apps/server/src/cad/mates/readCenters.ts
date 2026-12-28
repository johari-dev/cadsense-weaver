import type { Mate } from "@t3tools/shared/cadHolds";
import { pieceId } from "@t3tools/shared/cadAssembly";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const value = <T extends string | boolean>(id: string, literal: T) =>
  Schema.Struct({ parameterId: Schema.Literal(id), value: Schema.Literal(literal) });
const reference = Schema.Struct({
  btType: Schema.Literal("BTMFeatureQueryWithOccurrence-157"),
  path: Schema.Tuple([]),
  featureId: Schema.NonEmptyString,
});
const explicitMate = Schema.decodeUnknownOption(
  Schema.Struct({
    namespace: Schema.Literal(""),
    suppressed: Schema.Literal(false),
    featureType: Schema.Literal("mate"),
    parameters: Schema.Tuple([
      value("mateType", "REVOLUTE"),
      Schema.Struct({
        parameterId: Schema.Literal("mateConnectorsQuery"),
        queries: Schema.Tuple([reference, reference]),
      }),
    ]),
  }),
);
const origin = value("originType", "ON_ENTITY");
const onEntity = Schema.Struct({
  parameterId: Schema.Literal("originQuery"),
  queries: Schema.Tuple([
    Schema.Struct({
      btType: Schema.Literal("BTMInferenceQueryWithOccurrence-1083"),
      path: Schema.Array(Schema.NonEmptyString),
      inferenceType: Schema.Literal("CENTER"),
      entityQuery: Schema.String,
      secondEntityQuery: Schema.Literal(""),
      secondDeterministicId: Schema.Literal(""),
      deterministicIds: Schema.Tuple([Schema.NonEmptyString]),
    }),
  ]),
});
const zero = (id: string, expression: string) =>
  Schema.Struct({
    parameterId: Schema.Literal(id),
    expression: Schema.Literal(expression),
  });
// Accept only the forms whose entire transform is known. Quantity.value can be zero for a nonzero expression.
const explicitCenter = Schema.decodeUnknownOption(
  Schema.Struct({
    namespace: Schema.Literal(""),
    suppressed: Schema.Literal(false),
    featureType: Schema.Literal("mateConnector"),
    implicit: Schema.Literal(false),
    parameters: Schema.Union([
      Schema.Tuple([origin, onEntity]),
      Schema.Tuple([origin, onEntity, value("flipPrimary", true)]),
      Schema.Tuple([
        origin,
        onEntity,
        value("transform", true),
        zero("translationX", "0 m"),
        zero("translationY", "0 m"),
        Schema.Struct({ parameterId: Schema.Literal("translationZ"), expression: Schema.String }),
        value("rotationType", "ABOUT_Z"),
        zero("rotation", "0 rad"),
      ]),
    ]),
  }),
);

/** Follow both picks only in a complete, version-matched list. Their order must agree with the definition. */
export function withCenters(mate: Mate, active: ReadonlyMap<string, unknown>): Mate {
  const read = Option.getOrNull(explicitMate(active.get(mate.id)));
  if (!read || mate.kind !== "revolute") return mate;
  const endAt = (index: 0 | 1) => {
    const end = mate.ends[index];
    const ref = read.parameters[1].queries[index];
    const connector = Option.getOrNull(explicitCenter(active.get(ref.featureId)));
    if (!connector) return null;
    const parameters = connector.parameters;
    const pick = parameters[1].queries[0];
    if (pieceId(pick.path) !== pieceId(end.path)) return null;
    const query = /^query=(qCompressed\(1\.0,"[^"\\]+",id\));$/.exec(pick.entityQuery)?.[1];
    if (!query) return null;
    const distance = /^(-?\d+(?:\.\d+)?) (m|mm)$/.exec(parameters[5]?.expression ?? "0 m");
    if (!distance) return null;
    const offset = Number(distance[1]) * (distance[2] === "mm" ? 0.001 : 1);
    return Number.isFinite(offset) ? { ...end, center: { query, offset } } : null;
  };
  const first = endAt(0);
  const second = endAt(1);
  return first && second ? { ...mate, ends: [first, second] } : mate;
}
