import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";
import { OnshapeFeatureId } from "./cadDocument.ts";

/** How one feature of the draft came out on this computer. Onshape has not seen it. */
export const CadLocalFeature = Schema.Struct({
  featureId: OnshapeFeatureId,
  /**
   * `NOT_BUILT` for the feature where the rebuild stopped and all after it. With the reason `failed`,
   * that one is an `ERROR` instead. A suppressed feature before the stop is `OK`.
   */
  status: Schema.Literals(["OK", "INFO", "WARNING", "ERROR", "NOT_BUILT"]),
  /** Readable, null when there is nothing to say. */
  message: Schema.NullOr(Schema.String),
  /** The parameter at fault, when it is known. */
  parameterId: Schema.NullOr(Schema.String),
});
export type CadLocalFeature = typeof CadLocalFeature.Type;

/** Why a rebuild on this computer ended before the last feature. */
export const CadLocalStop = Schema.Struct({
  /** The first feature that is not in the shape. Null when the reason is not about one feature. */
  featureId: Schema.NullOr(OnshapeFeatureId),
  reason: Schema.Literals([
    /** This computer cannot build the feature the way Onshape would. Says nothing about whether Onshape can. */
    "not-supported",
    /** The feature ran and failed. It may well fail in Onshape too, but only Onshape can tell. */
    "failed",
    /** Without the draft's edits, the part does not come out as Onshape has it. So there is no shape. */
    "differs-from-onshape",
    /** Without the draft's edits, the part could not be compared with Onshape's. So there is no shape. */
    "not-compared",
    "out-of-time",
    "out-of-memory",
    "crashed",
  ]),
  /** Readable, for the user and for agents. */
  message: Schema.String,
});
export type CadLocalStop = typeof CadLocalStop.Type;

/**
 * One version of the draft, rebuilt on this computer. Never show it as Onshape's: only the check on a
 * temporary branch says what Onshape makes of the draft.
 */
export const CadLocalResult = Schema.Struct({
  /** The draft it was built from. Any other revision has edits that are not in here. */
  draftRevision: NonNegativeInt,
  /** Every feature of that draft, in build order. */
  features: Schema.Array(CadLocalFeature),
  /** Null when all of them are in the shape. */
  stop: Schema.NullOr(CadLocalStop),
  /**
   * The draft's changes that the shape does not show. An added or edited feature is one of them when
   * it is not in the shape. A deleted one has no place in the draft, so its place before the edits
   * counts: it is one of them when a feature that stood before it is still in the draft and not in
   * the shape. With `differs-from-onshape`, it is every change. With `not-compared`, all were built.
   */
  leftOut: Schema.Array(
    Schema.Struct({
      featureId: OnshapeFeatureId,
      name: Schema.String,
      change: Schema.Literals(["added", "edited", "deleted"]),
    }),
  ),
  /**
   * Whether `readModel` has the shape, as `{ _tag: "local", draftRevision }`. It holds everything up
   * to the stop. False when nothing solid came out, or when the part without the
   * draft's edits was not found to be the same as Onshape's.
   */
  hasModel: Schema.Boolean,
}).check(
  Schema.makeFilter(({ features, stop, leftOut, hasModel }) => {
    // What is built is the start of the list, so the first feature that is not ends it.
    const firstNotBuilt = features.findIndex(({ status }) => status === "NOT_BUILT");
    const end = firstNotBuilt === -1 ? features.length : firstNotBuilt;
    if (features.slice(end).some(({ status }) => status !== "NOT_BUILT")) {
      return "A feature is built after one that is not.";
    }
    if (hasModel && features.slice(0, end).every(({ status }) => status === "ERROR")) {
      return "Nothing was built, so there is no shape.";
    }
    if (stop === null) {
      return (
        (end === features.length && leftOut.length === 0) ||
        "Something is missing from the shape, so there must be a stop."
      );
    }
    if ((stop.reason === "differs-from-onshape" || stop.reason === "not-compared") && hasModel)
      return "This shape cannot be trusted.";
    if (stop.featureId === null) return true;
    const last = features[end - 1];
    return (
      (stop.reason === "failed"
        ? last?.status === "ERROR" && last.featureId === stop.featureId
        : features[end]?.featureId === stop.featureId) ||
      "The stop is not where the built features end."
    );
  }),
);
export type CadLocalResult = typeof CadLocalResult.Type;

export const CadLocalRebuild = Schema.Struct({
  /** The draft being rebuilt now, null when none is. A newer edit takes its place. */
  rebuilding: Schema.NullOr(NonNegativeInt),
  /**
   * The last one that finished, which can be of an older draft. Null before the first, and again
   * after an import or a sync that changed the features.
   */
  result: Schema.NullOr(CadLocalResult),
});
export type CadLocalRebuild = typeof CadLocalRebuild.Type;
