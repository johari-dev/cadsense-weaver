import * as Schema from "effect/Schema";

import { IsoDateTime } from "./baseSchemas.ts";

const onshapeId = <Brand extends string>(brand: Parameters<typeof Schema.brand<Brand>>[0]) =>
  Schema.String.check(Schema.isPattern(/^[0-9a-f]{24}$/)).pipe(Schema.brand<Brand>(brand));

export const OnshapeDocumentId = onshapeId("OnshapeDocumentId");
export type OnshapeDocumentId = typeof OnshapeDocumentId.Type;
export const OnshapeWorkspaceId = onshapeId("OnshapeWorkspaceId");
export type OnshapeWorkspaceId = typeof OnshapeWorkspaceId.Type;
export const OnshapeElementId = onshapeId("OnshapeElementId");
export type OnshapeElementId = typeof OnshapeElementId.Type;
export const OnshapeMicroversionId = onshapeId("OnshapeMicroversionId");
export type OnshapeMicroversionId = typeof OnshapeMicroversionId.Type;
/** A named state of a document, which never changes. */
export const OnshapeVersionId = onshapeId("OnshapeVersionId");
export type OnshapeVersionId = typeof OnshapeVersionId.Type;
export const OnshapeUserId = onshapeId("OnshapeUserId");
export type OnshapeUserId = typeof OnshapeUserId.Type;

/** Chosen by Onshape, or by us for a feature that exists only in the draft. May contain `/` and `+`. */
export const OnshapeFeatureId = Schema.NonEmptyString.pipe(Schema.brand("OnshapeFeatureId"));
export type OnshapeFeatureId = typeof OnshapeFeatureId.Type;

/** One Part Studio in one workspace, as it was at one microversion. */
export const CadPartStudioRef = Schema.Struct({
  documentId: OnshapeDocumentId,
  workspaceId: OnshapeWorkspaceId,
  elementId: OnshapeElementId,
  microversionId: OnshapeMicroversionId,
});
export type CadPartStudioRef = typeof CadPartStudioRef.Type;

/** Types the fields we read and keeps every other field of Onshape's JSON for the write back. */
const onshapeJson = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Json)]);

export const OnshapeFeature = onshapeJson({
  featureId: OnshapeFeatureId,
  featureType: Schema.String,
  name: Schema.String,
  suppressed: Schema.optionalKey(Schema.Boolean),
});
export type OnshapeFeature = typeof OnshapeFeature.Type;

export const OnshapeFeatureStatus = Schema.Literals(["OK", "INFO", "WARNING", "ERROR", "UNKNOWN"]);
export type OnshapeFeatureStatus = typeof OnshapeFeatureStatus.Type;

export const OnshapeVariable = onshapeJson({
  name: Schema.String,
  type: Schema.String,
  /** What the user typed, such as `#width / 2`. */
  expression: Schema.String,
  /** What the expression evaluates to. */
  value: Schema.String,
});
export type OnshapeVariable = typeof OnshapeVariable.Type;

/**
 * A variable as a Part Studio lists it. Onshape gives only the value of one that its Variable Studio has
 * from another one inside. Such a row can be read, and never written.
 */
export const OnshapeListedVariable = onshapeJson({
  name: Schema.String,
  type: Schema.String,
  expression: Schema.NullOr(Schema.String),
  value: Schema.NullOr(Schema.String),
});
export type OnshapeListedVariable = typeof OnshapeListedVariable.Type;

/**
 * A Part Studio has one table of its own and one for each Variable Studio it references. Tables are
 * for reading: to change a variable, edit the feature that defines it.
 */
export const OnshapeVariableTable = onshapeJson({
  variables: Schema.Array(OnshapeListedVariable),
});
export type OnshapeVariableTable = typeof OnshapeVariableTable.Type;

/**
 * A Variable Studio the part uses, whole and as its own tab has it. Onshape's write replaces the whole
 * table, so what a Part Studio shows of it, which can be single variables, is not enough to change it.
 */
export const CadVariableStudio = Schema.Struct({
  elementId: OnshapeElementId,
  name: Schema.String,
  variables: Schema.Array(OnshapeVariable),
  /** The other Part Studios that have it, and may use it, by name, as of the last sync. Absent when nobody knows. */
  usedBy: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type CadVariableStudio = typeof CadVariableStudio.Type;

/** Describes a thread's local copy. A copy without one is an unfinished import. */
export const CadManifest = Schema.Struct({
  formatVersion: Schema.Literal(1),
  name: Schema.String,
  /** What the base feature list was read from. */
  source: CadPartStudioRef,
  /**
   * The version of the tab alone, which the document's says nothing about. The same one has the same
   * features and variables. Absent in older copies, and when Onshape did not say.
   */
  tabVersion: Schema.optionalKey(OnshapeMicroversionId),
  /** Apply refuses to run as anyone else. */
  accountId: OnshapeUserId,
  /** Onshape rejects or upgrades a write whose versions differ from the feature list it came from. */
  apiVersion: Schema.String,
  serializationVersion: Schema.String,
  libraryVersion: Schema.Int,
  /** Shows which features were already failing before any edit. */
  featureStatuses: Schema.Record(OnshapeFeatureId, OnshapeFeatureStatus),
  /**
   * Main's rollback bar stood after the last feature. Absent when it did not, and in older copies. Features
   * below the bar are not built, so Apply reads main before it moves the bar on its branch.
   */
  isRolledToEnd: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Onshape's list came without any ids, as it sometimes does. So the base may still show what a sketch was
   * attached to before, and a sync reads main again although its version is the same.
   */
  idsMissing: Schema.optionalKey(Schema.Literal(true)),
  /**
   * By feature, the path of each reference whose ids the draft was made without knowing. What the base
   * shows there by now may be someone else's change, which nobody told the draft's author.
   */
  unseenReferences: Schema.optionalKey(
    Schema.Record(OnshapeFeatureId, Schema.Array(Schema.Array(Schema.String))),
  ),
  syncedAt: IsoDateTime,
  /**
   * It is at least as new as main was then. Reading all of it can take long, so main can have changed again
   * before `syncedAt`. Absent in older copies.
   */
  mainAt: Schema.optionalKey(IsoDateTime),
  /**
   * The names of this document's Variable Studios that the part has variables from and that cannot be
   * changed from here, by their tabs. Absent when there are none, and in older copies.
   */
  fixedStudioNames: Schema.optionalKey(Schema.Record(OnshapeElementId, Schema.String)),
});
export type CadManifest = typeof CadManifest.Type;
