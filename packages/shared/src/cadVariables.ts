import {
  type CadVariableStudio,
  OnshapeElementId,
  type OnshapeVariableTable,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** One of another document or version is fixed, and one with a configuration has other values for each. */
const ChangeableReference = Schema.Struct({
  referenceElementId: OnshapeElementId,
  referenceDocumentId: Schema.optionalKey(Schema.NullOr(Schema.Literal(""))),
  referenceVersionId: Schema.optionalKey(Schema.NullOr(Schema.Literal(""))),
  configurationIdToValue: Schema.optionalKey(Schema.Null),
});
const decodeReference = Schema.decodeUnknownOption(ChangeableReference);

/** The tab of the Variable Studio a part's table comes from, or null when it cannot be changed from here. */
export const changeableStudioOf = ({
  variableStudioReference,
}: OnshapeVariableTable): CadVariableStudio["elementId"] | null =>
  Option.match(decodeReference(variableStudioReference), {
    onNone: () => null,
    onSome: ({ referenceElementId }) => referenceElementId,
  });
