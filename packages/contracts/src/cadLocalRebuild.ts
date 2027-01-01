import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { CadBatch, CadBatchId, CadFeatureProblem, CadPartLook } from "./cadBatch.ts";
import { CadMateCenter } from "./cadMates.ts";
import { CadPlace } from "./cadPlacing.ts";
import {
  CadPartStudioRef,
  OnshapeElementId,
  OnshapeFeatureId,
  OnshapeMicroversionId,
} from "./cadDocument.ts";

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
  /** This computer has no way to build such a feature, whatever its inputs. So trying others is no use. */
  isFinal: Schema.optionalKey(Schema.Literal(true)),
  /**
   * The name of the feature, when this computer has no way to build it. `message` is then in the words of
   * the engine, which tell an agent more than a person.
   */
  unbuildable: Schema.optionalKey(Schema.String),
  /** Why there is no shape at all, not even of what was built. `message` ends with the same. */
  noShapeWhy: Schema.optionalKey(Schema.String),
});
export type CadLocalStop = typeof CadLocalStop.Type;

/**
 * A face of a shape rebuilt on this computer, as a feature's input names it: by the feature that made it,
 * so that it is the same face in Onshape and after a size changes. `faceId` is the shape's own.
 */
export const CadNamedFace = Schema.Struct({
  faceId: TrimmedNonEmptyString,
  /** Queries, for the face and for the part it is on. */
  face: TrimmedNonEmptyString,
  part: TrimmedNonEmptyString,
});
export type CadNamedFace = typeof CadNamedFace.Type;

const CadShownPart = Schema.Struct({ partId: Schema.String, name: Schema.String });
const CadLeftOut = Schema.Struct({
  featureId: OnshapeFeatureId,
  name: Schema.String,
  change: Schema.Literals(["added", "edited", "deleted"]),
});

const drawnEdit = {
  drawn: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
  /** A retained picture still shows an edit since removed from the draft. */
  removed: Schema.optionalKey(Schema.Literal(true)),
};

/** Which changes the enclosing result or estimate represents at its draftRevision.
 * Only the viewer knows whether that drawing is already on screen. */
export const CadDrawingCoverage = Schema.Struct({
  source: CadPartStudioRef,
  /** Names and colors are separate edits, even when their maker was also changed. */
  looks: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        madeBy: CadPartLook.fields.madeBy,
        nth: CadPartLook.fields.nth,
        name: Schema.String,
        ...drawnEdit,
      }),
    ),
  ),
  features: Schema.Array(
    Schema.Struct({
      featureId: OnshapeFeatureId,
      name: Schema.optionalKey(Schema.String),
      ...drawnEdit,
      /** Applied from a saved selection the current drawing could not verify. */
      unchecked: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  sizes: Schema.Array(
    Schema.Struct({
      elementId: OnshapeElementId,
      name: Schema.String,
      ...drawnEdit,
      /** A partially drawn size. These parts have not followed it yet. */
      missingParts: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
      /** A partial size (drawn: false). These parts may not show it. Unlike
       * missingParts, their origin could not be verified. Name known misses first. */
      uncertainParts: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
    }),
  ),
});
export type CadDrawingCoverage = typeof CadDrawingCoverage.Type;

/**
 * One version of the draft, rebuilt on this computer. Never show it as Onshape's: only the check on a
 * temporary branch says what Onshape makes of the draft.
 */
export const CadLocalResult = Schema.Struct({
  /** The draft it was built from, or that the milestone was. Any other revision has other edits. */
  draftRevision: NonNegativeInt,
  coverage: Schema.optionalKey(CadDrawingCoverage),
  /** Every feature of that draft, in build order. */
  features: Schema.Array(CadLocalFeature),
  /** Null when all of them were built. One that had failed in Onshape too may be an `ERROR` even then. */
  stop: Schema.NullOr(CadLocalStop),
  /**
   * Why no change to this part has a shape here: this computer does not rebuild it as it was synced.
   * Absent when the next rebuild may well have a shape, and when a feature of the draft failed by itself:
   * that is something to do about, and `stop` tells of it.
   */
  originalStop: Schema.optionalKey(CadLocalStop),
  /** The size rebuild stopped at the same unsupported feature as the original
   * before the synced reference arrived. No partial drawing was assessed yet. */
  referencePending: Schema.optionalKey(Schema.Literal(true)),
  /**
   * For a part that this computer does not rebuild as a whole, but some of its solids: Onshape's last shape
   * with what the draft made of those in their place. Only to look at, beside `doubtful`. All else here says
   * what it would without it, so whoever needs a shape that can be relied on finds none.
   */
  partly: Schema.optionalKey(
    Schema.Struct({
      /** Dimensioned sketch points that reversed sides, in sketch metres. */
      sketchMoves: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            featureId: OnshapeFeatureId,
            entityId: Schema.String,
            drawn: Schema.Tuple([Schema.Finite, Schema.Finite]),
            solved: Schema.Tuple([Schema.Finite, Schema.Finite]),
          }),
        ),
      ),
      /** A drawing of whole bodies on the synced mesh. Still request the exact preview. */
      bodyPreview: Schema.optionalKey(Schema.Literal(true)),
      /** Size preview only. A probable result still needs a check for implicit custom feature reads. */
      level: Schema.optionalKey(Schema.Literals(["proven", "probable"])),
      /** For `readModel`. */
      modelId: TrimmedNonEmptyString,
      /** What each feature of the draft came to in it. Here one can be built after one that is not. */
      features: Schema.Array(CadLocalFeature),
      /** The parts in it that were built here. All others are as Onshape had them. */
      made: Schema.Array(
        Schema.Struct({
          ...CadShownPart.fields,
          /** Its id at the last sync, only when this was the only replacement of that operation. */
          syncedPartId: Schema.optionalKey(Schema.String),
        }),
      ),
      /** Circular edges resolved on this rebuild, in Part Studio coordinates. */
      centers: Schema.optionalKey(Schema.Array(CadMateCenter)),
      /** The same picks on the unedited part, with the synced part ids. */
      baseCenters: Schema.optionalKey(Schema.Array(CadMateCenter)),
      /** Of those others, the ones that the draft may have made different. */
      doubtful: Schema.Array(CadShownPart),
      /** Of the draft's changes, the ones that nothing in it shows and no doubtful part tells of. */
      leftOut: Schema.Array(CadLeftOut),
      /** The draft makes a part that is not in it, and nothing above tells of that. */
      missesParts: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  /**
   * The draft's changes that were not built, so no shape can show them. A deleted feature has no place
   * in the draft, so its place before the edits counts: it is one of them when a feature that stood
   * before it is still in the draft and was not built.
   */
  leftOut: Schema.Array(CadLeftOut),
  /**
   * The shape these features are in, for `readModel`. It holds everything up to the stop. Null when
   * nothing solid came out, or when the part without the draft's edits was not found to be the same
   * as Onshape's.
   */
  modelId: Schema.NullOr(TrimmedNonEmptyString),
  /** The parts in the shape that the draft adds. Absent from an older server. */
  ownParts: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        /** Its name in the shape, also when nobody has given it one. */
        label: Schema.String,
        /** To give it a name or a color. */
        madeBy: CadPartLook.fields.madeBy,
        nth: CadPartLook.fields.nth,
        given: CadPartLook.fields.given,
        /** The one that the draft had for it. Another one with the same number is for a part that is gone. */
        look: Schema.optionalKey(CadPartLook),
      }),
    ),
  ),
  /** The faces of that shape a new feature can start from. The rest cannot be named for certain. */
  namedFaces: Schema.optionalKey(Schema.Array(CadNamedFace)),
  /**
   * The same for the faces of Onshape's own shape at the last sync, by Onshape's ids. Only for a part that
   * this computer builds as Onshape does. The draft's changes are not in them.
   */
  syncedFaces: Schema.optionalKey(Schema.Array(CadNamedFace)),
}).check(
  Schema.makeFilter(({ features, stop, leftOut, modelId, partly }) => {
    if (partly !== undefined && (modelId !== null || stop === null)) {
      return "A shape in parts is only for a part that has none as a whole.";
    }
    // What is built is the start of the list, so the first feature that is not ends it.
    const firstNotBuilt = features.findIndex(({ status }) => status === "NOT_BUILT");
    const end = firstNotBuilt === -1 ? features.length : firstNotBuilt;
    if (features.slice(end).some(({ status }) => status !== "NOT_BUILT")) {
      return "A feature is built after one that is not.";
    }
    if (modelId !== null && features.slice(0, end).every(({ status }) => status === "ERROR")) {
      return "Nothing was built, so there is no shape.";
    }
    if (stop === null) {
      return (
        (end === features.length && leftOut.length === 0) ||
        "Something is missing from the shape, so there must be a stop."
      );
    }
    if (
      (stop.reason === "differs-from-onshape" || stop.reason === "not-compared") &&
      modelId !== null
    )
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

/** The branch passed the checks for its applied edits only. It cannot be sent. */
export const CadPartialPreview = Schema.TaggedStruct("partial", {
  draftRevision: NonNegativeInt,
  batchId: CadBatchId,
  modelId: TrimmedNonEmptyString,
  omitted: NonNegativeInt,
  featureIds: CadBatch.fields.featureIds,
});

export const CadReadyPreview = Schema.TaggedStruct("ready", {
  /** The mesh is available before the feature verdict. It never authorizes a merge. */
  checking: Schema.optionalKey(Schema.Literal(true)),
  draftRevision: NonNegativeInt,
  batchId: CadBatchId,
  featureIds: CadBatch.fields.featureIds,
  /** The immutable version that supplied the part and its assembly positions. */
  microversionId: Schema.optionalKey(OnshapeMicroversionId),
  /** The part is ready but the open assembly could not be drawn from it. */
  assemblyUnavailable: Schema.optionalKey(Schema.Literal(true)),
  modelId: TrimmedNonEmptyString,
});
export type CadReadyPreview = typeof CadReadyPreview.Type;

/** A temporary Onshape rebuild of exactly one draft. It gives no permission to merge. */
export const CadDraftPreview = Schema.Union([
  Schema.TaggedStruct("building", {
    draftRevision: NonNegativeInt,
    estimateSeconds: Schema.optionalKey(NonNegativeInt),
  }),
  CadReadyPreview,
  Schema.TaggedStruct("failed", {
    draftRevision: NonNegativeInt,
    problems: Schema.Array(CadFeatureProblem),
    studio: Schema.optionalKey(Schema.String),
    partial: Schema.optionalKey(CadPartialPreview),
  }),
  Schema.TaggedStruct("unavailable", {
    draftRevision: NonNegativeInt,
    reason: Schema.Literals(["offline", "permission", "no-target", "unknown"]),
  }),
]);
export type CadDraftPreview = typeof CadDraftPreview.Type;

/** An assembly drawing for one edit. Unlisted occurrences still use their synced shapes. */
export const CadDraftDrawing = Schema.Struct({
  draftRevision: NonNegativeInt,
  baseModelId: TrimmedNonEmptyString,
  modelId: TrimmedNonEmptyString,
  exact: Schema.Boolean,
  /** For the viewer already showing this local file. Null while comparing, never a merge receipt. */
  comparison: Schema.optionalKey(
    Schema.Struct({ localModelId: TrimmedNonEmptyString, same: Schema.NullOr(Schema.Boolean) }),
  ),
  preview: Schema.optionalKey(OnshapeMicroversionId),
  /** The Part Studio model from which the replacements were drawn. */
  partModelId: TrimmedNonEmptyString,
  /** Mates can move parts from other tabs too. Positions are in assembly space. */
  moved: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String, place: CadPlace }))),
  /** Occurrence path id in the assembly and the body it displays in that Part Studio. */
  replacements: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      partId: Schema.String,
      /** Its extents changed between the synced and preview models. */
      changed: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
});
export type CadDraftDrawing = typeof CadDraftDrawing.Type;

/** A temporary Part Studio picture. Only the panel may display it, with all geometry tools disabled. */
export const CadSizeEstimate = Schema.Struct({
  source: CadPartStudioRef,
  draftRevision: NonNegativeInt,
  coverage: Schema.optionalKey(CadDrawingCoverage),
  baseModelId: TrimmedNonEmptyString,
  /** An incremental estimate depends on this earlier worker drawing. */
  sourceDrawing: Schema.optionalKey(
    Schema.Struct({ draftRevision: NonNegativeInt, modelId: TrimmedNonEmptyString }),
  ),
  /** Viewer identity only. This id cannot be used with readModel. */
  modelId: TrimmedNonEmptyString,
  relativeUrl: TrimmedNonEmptyString,
  byteLength: NonNegativeInt,
});
export type CadSizeEstimate = typeof CadSizeEstimate.Type;

const comparedPart = { partId: TrimmedNonEmptyString, name: TrimmedNonEmptyString };

/** Missing and extra describe Onshape's result relative to the local drawing. */
export const CadDraftCause = Schema.Union([
  Schema.TaggedStruct("failed", { problem: CadFeatureProblem }),
  Schema.TaggedStruct("missing", comparedPart),
  Schema.TaggedStruct("extra", comparedPart),
  Schema.TaggedStruct("different", {
    ...comparedPart,
    /** Surface deviation in metres. */
    off: Schema.Finite.check(Schema.isGreaterThan(0)),
  }),
]);
export type CadDraftCause = typeof CadDraftCause.Type;

const comparedModels = Schema.Struct({
  localModelId: TrimmedNonEmptyString,
  onshapeModelId: TrimmedNonEmptyString,
});

/** The background check of one draft. A failed feature can leave no shape to compare. */
export const CadDraftVerdict = Schema.Union([
  Schema.TaggedStruct("agrees", { draftRevision: NonNegativeInt, models: comparedModels }),
  Schema.TaggedStruct("disagrees", {
    draftRevision: NonNegativeInt,
    models: Schema.optionalKey(comparedModels),
    causes: Schema.Array(CadDraftCause).check(Schema.isMinLength(1)),
  }).check(
    Schema.makeFilter(
      ({ models, causes }) =>
        models !== undefined ||
        causes.every((cause) => cause._tag === "failed") ||
        "A part comparison needs both models.",
    ),
  ),
]);
export type CadDraftVerdict = typeof CadDraftVerdict.Type;

export const CadLocalRebuild = Schema.Struct({
  /** The draft being rebuilt now, null when none is. A newer edit takes its place. */
  rebuilding: Schema.NullOr(NonNegativeInt),
  /**
   * The last one that finished, which can be of an older draft. Null before the first, and again
   * after an import or a sync that changed the features.
   */
  result: Schema.NullOr(CadLocalResult),
  /** Confirmed warnings for this drawing only. A late check can update them without a rebuild. */
  warnings: Schema.optionalKey(
    Schema.Struct({
      draftRevision: NonNegativeInt,
      modelId: TrimmedNonEmptyString,
      overlaps: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
      splits: Schema.Array(
        Schema.Struct({ name: Schema.String, solids: Schema.Int.check(Schema.isGreaterThan(1)) }),
      ),
    }),
  ),
  estimate: Schema.optionalKey(CadSizeEstimate),
  /** Keep this already displayed picture. Its id and revision are the old
   * picture's. Coverage describes the current draft against that picture. */
  retained: Schema.optionalKey(
    Schema.Struct({
      draftRevision: NonNegativeInt,
      modelId: TrimmedNonEmptyString,
      coverage: CadDrawingCoverage,
    }),
  ),
  preview: Schema.optionalKey(CadDraftPreview),
  /** Absent until the check has evidence of agreement or a specific problem. */
  verdict: Schema.optionalKey(CadDraftVerdict),
  /** The part is ready and the assembly is placing its bodies. For a ready preview, no saved assembly matched. */
  placingDraft: Schema.optionalKey(Schema.Literal(true)),
  /** The assembly drawing with the draft's solids substituted, for this assembly and edit only. */
  drawing: Schema.optionalKey(CadDraftDrawing),
  /** Display only. A size drawn on the retained studio, separate from the new base's verdict. */
  partPicture: Schema.optionalKey(
    Schema.Struct({
      source: CadPartStudioRef,
      result: CadLocalResult,
    }),
  ),
  /** Display only. The drawing base can predate this edit's actual Send base. */
  afterSend: Schema.optionalKey(
    Schema.Struct({
      source: CadPartStudioRef,
      robot: OnshapeElementId,
      draftRevision: NonNegativeInt,
      baseModelId: TrimmedNonEmptyString,
      modelId: TrimmedNonEmptyString,
    }),
  ),
});
export type CadLocalRebuild = typeof CadLocalRebuild.Type;
