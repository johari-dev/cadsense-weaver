import * as Schema from "effect/Schema";

import { AssistantCitation } from "./assistantCitations.ts";
import {
  EnvironmentId,
  ForwardCompatibleArray,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { CadPartStudioRef, OnshapeElementId, OnshapeFeatureId } from "./cadDocument.ts";
import { CadMillimeters, CadPictureCamera } from "./cadPicture.ts";

/** Image and file records reference `ChatAttachment` ids, never bytes. */

export const COMPOSER_CONTEXT_KINDS = [
  "image",
  "file",
  "mention",
  "skill",
  "thread",
  "response",
  "cad",
] as const;
export type KnownComposerContextKind = (typeof COMPOSER_CONTEXT_KINDS)[number];

const CONTEXT_ID_MAX_CHARS = 128;
const CONTEXT_ID_PATTERN = /^[a-z0-9_-]+$/i;
const CONTEXT_KIND_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const KNOWN_KIND_PATTERN = new RegExp(`^(?!(?:${COMPOSER_CONTEXT_KINDS.join("|")})$)`);

export const COMPOSER_CONTEXT_LABEL_MAX_CHARS = 200;

export const ComposerContextId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CONTEXT_ID_MAX_CHARS),
  Schema.isPattern(CONTEXT_ID_PATTERN),
).pipe(Schema.brand("ComposerContextId"));
export type ComposerContextId = typeof ComposerContextId.Type;

export const ComposerContextReferenceId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CONTEXT_ID_MAX_CHARS),
  Schema.isPattern(CONTEXT_ID_PATTERN),
).pipe(Schema.brand("ComposerContextReferenceId"));
export type ComposerContextReferenceId = typeof ComposerContextReferenceId.Type;

export const ComposerContextKind = TrimmedNonEmptyString.check(
  Schema.isPattern(CONTEXT_KIND_PATTERN),
);
export type ComposerContextKind = typeof ComposerContextKind.Type;

// Duplicates the private ChatAttachmentId rules to avoid an orchestration.ts import cycle.
const ContextAttachmentId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CONTEXT_ID_MAX_CHARS),
  Schema.isPattern(CONTEXT_ID_PATTERN),
);
const ContextLabel = Schema.String.check(Schema.isMaxLength(COMPOSER_CONTEXT_LABEL_MAX_CHARS));

const recordBase = {
  version: Schema.Literal(1),
  contextId: ComposerContextId,
  label: ContextLabel,
} as const;

const attachmentBinding = {
  attachmentId: ContextAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  sizeBytes: NonNegativeInt,
} as const;

export const ImageContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("image"),
  ...attachmentBinding,
});
export type ImageContextRecord = typeof ImageContextRecord.Type;

export const FileContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("file"),
  ...attachmentBinding,
});
export type FileContextRecord = typeof FileContextRecord.Type;

export const MentionContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("mention"),
  path: Schema.NonEmptyString.check(Schema.isMaxLength(2_048)),
});
export type MentionContextRecord = typeof MentionContextRecord.Type;

export const SkillContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("skill"),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
});
export type SkillContextRecord = typeof SkillContextRecord.Type;

export const ThreadContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("thread"),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: ContextLabel,
});
export type ThreadContextRecord = typeof ThreadContextRecord.Type;

/**
 * An earlier assistant response the user is replying to. Only its identity and opening travel:
 * the agent rereads the rest by item id, so a reply costs the same however long the response is.
 */
export const ResponseContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("response"),
  /** Where the response is and how it starts, as the reader saw it. */
  citation: AssistantCitation,
  itemId: TurnItemId,
  /** The subagents whose results that response reported on. */
  subagents: Schema.optional(
    Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        title: ContextLabel,
        /** Set when the subagent's thread lives on a linked environment. */
        environmentId: Schema.optional(EnvironmentId),
      }),
    ).check(Schema.isMaxLength(20)),
  ),
});
export type ResponseContextRecord = typeof ResponseContextRecord.Type;

const CadPickedId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
const CadPickedIds = Schema.Array(CadPickedId).check(Schema.isMaxLength(100));
const CadPieceId = TrimmedNonEmptyString.check(Schema.isMaxLength(1_000));

const CadPickedFeature = Schema.Struct({ featureId: OnshapeFeatureId, name: ContextLabel });

const CadReach = Schema.Tuple([
  Schema.NullOr(Schema.Finite),
  Schema.NullOr(Schema.Finite),
  Schema.NullOr(Schema.Finite),
]);

/**
 * Where an outline that the user drew by hand is on one surface of the model, in mm in the Part Studio's
 * coordinates.
 */
export const CadCircledSpot = Schema.Struct({
  /** Null on this computer's own rebuild, whose ids Onshape does not know. */
  partId: Schema.NullOr(CadPickedId),
  /** Null for the cut face of a section view, which is no face of the model, and with `madeBy`. */
  faceId: Schema.NullOr(CadPickedId),
  /**
   * Set for a face of this computer's own rebuild: the draft's features that made it, in build order.
   * Empty when nobody knows, or none of them is in the draft any more.
   */
  madeBy: Schema.optionalKey(Schema.Array(CadPickedFeature).check(Schema.isMaxLength(5))),
  /** What is behind it was circled as well, and the user may mean that. */
  isSeeThrough: Schema.Boolean,
  middle: CadMillimeters,
  /** False where the surface has a hole there, ends, or was behind something. */
  isMiddleOnIt: Schema.Boolean,
  /** The box around what was circled of the surface. Null along an axis where nobody could tell. */
  min: CadReach,
  max: CadReach,
  /** The same middle in the coordinates of the thread's robot, for the first copies of the part on it. */
  onRobot: Schema.Array(Schema.Struct({ pieceId: CadPieceId, middle: CadMillimeters })).check(
    Schema.isMaxLength(3),
  ),
  moreOnRobot: NonNegativeInt,
});
export type CadCircledSpot = typeof CadCircledSpot.Type;

/**
 * What the user picked or circled on a thread's CAD model. The message is the only way an agent
 * learns of it.
 */
export const CadContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("cad"),
  /**
   * The synced model the ids belong to. The message can outlive it, or be sent in another thread. Null
   * for a part Onshape has never seen. Then there are no face or edge ids, because only this computer
   * knows them.
   */
  source: Schema.NullOr(CadPartStudioRef),
  /** The features that made what is picked, in build order. */
  features: Schema.Array(CadPickedFeature).check(Schema.isMaxLength(50)),
  faceIds: CadPickedIds,
  edgeIds: CadPickedIds,
  /** Set when an area was circled, the largest surfaces first. Messages from before this have none. */
  spots: Schema.optionalKey(Schema.Array(CadCircledSpot).check(Schema.isMaxLength(5))),
  /**
   * Set when it was picked on this computer's own rebuild of the draft (see `CadLocalResult`). There
   * are no face or edge ids then, because Onshape does not know them.
   */
  localShape: Schema.optionalKey(
    Schema.Struct({
      draftRevision: NonNegativeInt,
      /** The draft had later edits when it was picked. */
      isOlder: Schema.Boolean,
      /** How many of the draft's features the shape does not have. */
      missing: NonNegativeInt,
      /**
       * Set when it was Onshape's last shape with only some parts from here (see `partly` there): how many
       * of the others the draft may have made different, and the names of the first.
       */
      inParts: Schema.optionalKey(
        Schema.Struct({
          doubtful: NonNegativeInt,
          names: Schema.Array(Schema.String.check(Schema.isMaxLength(80))).check(
            Schema.isMaxLength(5),
          ),
          missesParts: Schema.Boolean,
        }),
      ),
    }),
  ),
  /**
   * Where a face or edge of this computer's own rebuild was clicked, in mm in the Part Studio's
   * coordinates. For an edge, `features` made the faces that were in sight right around it.
   */
  clicked: Schema.optionalKey(
    Schema.Struct({ kind: Schema.Literals(["face", "edge"]), at: CadMillimeters }),
  ),
  /**
   * Set when it was picked on the thread's robot, an assembly. `source` is that
   * assembly then, and there are no features, faces or edges.
   */
  robotPart: Schema.optionalKey(
    Schema.Struct({
      robot: ContextLabel,
      /** The group that all of them are in, null when that is none or not one. */
      group: Schema.NullOr(ContextLabel),
      /** Where the user can change it, null for a part from another document and for one that is gone. */
      partStudio: Schema.NullOr(OnshapeElementId),
      isLinked: Schema.Boolean,
      /** How many of the same part are picked, and the ids of the first of them. */
      count: PositiveInt,
      pieceIds: Schema.Array(CadPieceId).check(Schema.isMaxLength(20)),
      /** Put on the robot here and not in Onshape yet. The ids are those that `cad_place` takes. */
      isNew: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  /** How many picked features, faces and edges did not fit above. */
  leftOut: NonNegativeInt,
});
export type CadContextRecord = typeof CadContextRecord.Type;

/** Records a chat draft holds whole, because no attachment or message has their data. */
export const DraftContextRecord = Schema.Union([ThreadContextRecord, CadContextRecord]);
export type DraftContextRecord = typeof DraftContextRecord.Type;

const isJson = Schema.is(Schema.Json);

/** Excludes known discriminators so malformed known records fail their own schema. */
export const UnknownContextRecord = Schema.Struct({
  ...recordBase,
  kind: ComposerContextKind.check(Schema.isPattern(KNOWN_KIND_PATTERN)),
  payload: Schema.Unknown.check(
    Schema.makeFilter((payload) => {
      let encoded: string | undefined;
      try {
        encoded = JSON.stringify(payload);
      } catch {
        return false;
      }
      return encoded !== undefined && encoded.length <= 64_000 && isJson(payload);
    }),
  ),
});
export type UnknownContextRecord = typeof UnknownContextRecord.Type;

export const KnownComposerContextRecord = Schema.Union([
  ImageContextRecord,
  FileContextRecord,
  MentionContextRecord,
  SkillContextRecord,
  ThreadContextRecord,
  ResponseContextRecord,
  CadContextRecord,
]);
export type KnownComposerContextRecord = typeof KnownComposerContextRecord.Type;

export const ComposerContextRecord = Schema.Union([
  ...KnownComposerContextRecord.members,
  UnknownContextRecord,
]);
export type ComposerContextRecord = typeof ComposerContextRecord.Type;

export const COMPOSER_CONTEXT_MAX_RECORDS = 200;
const COMPOSER_CONTEXT_MAX_SERIALIZED_CHARS = 16_000_000;

/** Orientation at send, in degrees. No location, zoom or model data. */
export const CadViewDirection = Schema.Struct({
  azimuth: CadPictureCamera.fields.azimuth,
  elevation: CadPictureCamera.fields.elevation,
});
export type CadViewDirection = typeof CadViewDirection.Type;

/** Structured context riding on a user message. Undecodable records are dropped, not fatal. */
export const OrchestrationMessageContext = Schema.Struct({
  cadView: Schema.optionalKey(CadViewDirection),
  version: Schema.Literal(1),
  records: Schema.Array(Schema.Unknown)
    .check(
      Schema.isMaxLength(COMPOSER_CONTEXT_MAX_RECORDS),
      Schema.makeFilter((records) => {
        try {
          return JSON.stringify(records).length <= COMPOSER_CONTEXT_MAX_SERIALIZED_CHARS;
        } catch {
          return false;
        }
      }),
    )
    .pipe(Schema.decodeTo(ForwardCompatibleArray(ComposerContextRecord)))
    .check(
      Schema.makeFilter(
        (records) => new Set(records.map((record) => record.contextId)).size === records.length,
      ),
    ),
});
export type OrchestrationMessageContext = typeof OrchestrationMessageContext.Type;
