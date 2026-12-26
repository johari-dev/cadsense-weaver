import * as Schema from "effect/Schema";

import { IsoDateTime, MessageId, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { CadDraftAuthor, CadPartLook, CadVariableChange } from "./cadBatch.ts";
import { CadManifest, CadPartStudioRef, OnshapeFeature } from "./cadDocument.ts";

export const CadMilestoneId = TrimmedNonEmptyString.pipe(Schema.brand("CadMilestoneId"));
export type CadMilestoneId = typeof CadMilestoneId.Type;

export const CadMilestoneName = TrimmedNonEmptyString.check(Schema.isMaxLength(80));

export const CadOption = Schema.Struct({
  letter: Schema.Literals(["A", "B", "C", "D"]),
  tradeoff: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  volumeMm3: Schema.NullOr(Schema.Finite.check(Schema.isGreaterThan(0))),
  isCurrent: Schema.Boolean,
  /** The Part Studio has a newer base. Even undo cannot bring this set back. */
  beforeSync: Schema.optionalKey(Schema.Literal(true)),
});

/**
 * A draft someone chose to keep. Unlike the versions in the history, it is never dropped: not by later
 * edits, a restart, a sync, or an import of another part. Options use this summary for previews
 * but are kept separately, only until the next offer and for the same part.
 */
export const CadMilestone = Schema.Struct({
  milestoneId: CadMilestoneId,
  /** Null when Weaver kept the draft by itself, before someone went back to an earlier milestone. */
  name: Schema.NullOr(CadMilestoneName),
  author: CadDraftAuthor,
  savedAt: IsoDateTime,
  /** The draft it was. */
  draftRevision: NonNegativeInt,
  /** The Part Studio it belongs to, and its name then. Null for a part that was never merged. */
  source: Schema.NullOr(CadPartStudioRef),
  partStudio: Schema.NullOr(CadManifest.fields.name),
  featureCount: NonNegativeInt,
  option: Schema.optionalKey(CadOption),
  /**
   * Whether the draft can go back to it. False once a sync or an import brought another Part Studio or
   * feature list: going back would undo what changed in Onshape. It can still be read and compared.
   * A draft made from nothing can always go back to another one made from nothing.
   */
  canRestore: Schema.Boolean,
});
export type CadMilestone = typeof CadMilestone.Type;

/**
 * A message that changed the draft, with the draft from before it. That one can be read, rebuilt and
 * gone back to by its id, like a milestone, but is not among them. The oldest of a long thread are dropped.
 */
export const CadRequestState = Schema.Struct({
  messageId: MessageId,
  before: CadMilestone,
  /**
   * How many features, values, names and colors differed after the agent's last edit for it. Null when a
   * sync came between.
   */
  changes: Schema.NullOr(NonNegativeInt),
  /** False once the user went back to before it, or the draft started over. */
  isInDraft: Schema.Boolean,
  /** The milestone that holds its work since the user went back. */
  keptIn: Schema.NullOr(CadMilestoneId),
});
export type CadRequestState = typeof CadRequestState.Type;

export const CadMilestoneDraft = Schema.Struct({
  /** What the draft was made from. */
  baseFeatures: Schema.Array(OnshapeFeature),
  workingFeatures: Schema.Array(OnshapeFeature),
  /** New values for Variable Studios. An older server leaves them out. */
  variableChanges: Schema.optionalKey(Schema.Array(CadVariableChange)),
  partLooks: Schema.optionalKey(Schema.Array(CadPartLook)),
});
export type CadMilestoneDraft = typeof CadMilestoneDraft.Type;
