import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeMicroversionId,
  OnshapeVersionId,
  OnshapeWorkspaceId,
} from "./cadDocument.ts";
import { CadMates } from "./cadMates.ts";
import { OnshapeError } from "./cadOnshape.ts";

/** One assembly in one workspace, as it was at one microversion. */
const CadAssemblyRef = Schema.Struct({
  documentId: OnshapeDocumentId,
  workspaceId: OnshapeWorkspaceId,
  elementId: OnshapeElementId,
  microversionId: OnshapeMicroversionId,
});

/**
 * A Part Studio that pieces get their shape from, as it is in the assembly. The same one at another
 * version or in another configuration has other shapes, so it is another source.
 */
export const CadShapeSource = Schema.Struct({
  documentId: OnshapeDocumentId,
  elementId: OnshapeElementId,
  microversionId: OnshapeMicroversionId,
  /** Set for a linked part, such as a bought one: it is fixed there until somebody updates the link. */
  versionId: Schema.NullOr(OnshapeVersionId),
  /** As Onshape writes it, `default` for a Part Studio without any. */
  configuration: Schema.String,
});
export type CadShapeSource = typeof CadShapeSource.Type;

/**
 * - `shown`, `hidden` and `suppressed` are as someone set them in Onshape, and also hold for what is in
 *   a hidden group. What is in a suppressed group is not listed.
 * - `lost`: its part is gone from the Part Studio. Onshape keeps the piece in its place, without a shape.
 * - `unreadable`: Onshape does not say enough to draw it.
 */
export const CadPieceState = Schema.Literals([
  "shown",
  "hidden",
  "suppressed",
  "lost",
  "unreadable",
]);
export type CadPieceState = typeof CadPieceState.Type;

/** One copy of a part, or of a group of parts, which Onshape calls a subassembly. */
export const CadAssemblyPiece = Schema.Struct({
  /** Onshape's ids of the groups it is in and then its own. No two pieces have the same. */
  path: Schema.Array(TrimmedNonEmptyString),
  /** Such as `Spacer <2>`. */
  name: Schema.String,
  kind: Schema.Literals(["part", "group"]),
  state: CadPieceState,
  /** Whether it is hidden itself. Showing its group again does not show it. */
  isHidden: Schema.Boolean,
  /**
   * Column-major 4x4, rotation and translation only, in meters, from the source's space to the
   * assembly's. The groups it is in are part of it already. Null when Onshape gives no usable place.
   */
  transform: Schema.NullOr(
    Schema.Array(Schema.Finite).check(Schema.isMinLength(16), Schema.isMaxLength(16)),
  ),
  /** Null for a group, and for a piece whose shape is not known. `source` counts into `sources`. */
  shape: Schema.NullOr(Schema.Struct({ source: NonNegativeInt, partId: TrimmedNonEmptyString })),
});
export type CadAssemblyPiece = typeof CadAssemblyPiece.Type;

/** What an assembly is made of, where everything is, and what holds it. */
export const CadAssembly = Schema.Struct({
  formatVersion: Schema.Literal(1),
  name: Schema.String,
  ref: CadAssemblyRef,
  /** Each once, in the order in which the pieces first need them. */
  sources: Schema.Array(CadShapeSource),
  /** As Onshape lists them, each group followed by what is in it. */
  pieces: Schema.Array(CadAssemblyPiece),
  /** Absent when they were not read, as in what an older Weaver saved. */
  mates: Schema.optionalKey(CadMates),
});
export type CadAssembly = typeof CadAssembly.Type;

/**
 * How far the shapes of one source are. `empty` has nothing to draw. `failed` could not be read or drawn,
 * and is tried again when the assembly is synced.
 */
export const CadShapeState = Schema.Literals(["waiting", "ready", "empty", "failed"]);
export type CadShapeState = typeof CadShapeState.Type;

/** The assembly a thread has open. Small, because it changes with every shape that arrives. */
export const CadAssemblyStatus = Schema.Struct({
  /** The link it was opened with. */
  url: Schema.String,
  name: Schema.String,
  ref: CadAssemblyRef,
  /** Another one when the pieces are to be read again. */
  revision: NonNegativeInt,
  syncedAt: IsoDateTime,
  /** The open part shows a newer state of itself, and the robot could not be brought up to it, or not yet. */
  isOlderThanPart: Schema.optionalKey(Schema.Boolean),
  /** Whether shapes are still being read. Without it, those that are `waiting` need a sync. */
  isLoading: Schema.Boolean,
  /** One for each of its sources, in the same order. */
  shapes: Schema.Array(CadShapeState),
  /**
   * What can be drawn, null until the reading has ended. `modelId` changes with every new file. Of an older
   * `revision` it is the robot from before a sync, which stays until every shape of the new one is here, or
   * something that it most likely still is. Then it is not `isWhole`.
   * `missing` are the ids of pieces at that revision whose part Onshape names and does not draw.
   */
  robot: Schema.NullOr(
    Schema.Struct({
      modelId: Schema.String,
      revision: NonNegativeInt,
      missing: Schema.Array(Schema.String),
      /** Every shape had come or failed when it was put together. */
      isWhole: Schema.Boolean,
      /**
       * Some of the shapes in it are what they most likely still are, and Onshape had not said so by then. Good to
       * look at, but it proves nothing: neither how large a part is nor that one is `missing`.
       */
      isUnconfirmed: Schema.optionalKey(Schema.Boolean),
      /**
       * The parts in it that were placed here and are not in Onshape, by `CadPlacedPart.placedId`. A move
       * makes no new file, so where one is now is its place times `own`, column by column: that is how the
       * part lies in its own shape.
       */
      placed: Schema.Array(
        Schema.Struct({ placedId: TrimmedNonEmptyString, own: Schema.Array(Schema.Finite) }),
      ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    }),
  ),
  /** The shapes there are could not be put together on this computer. `robot` is the last that could. */
  isDrawingBroken: Schema.Boolean,
  /**
   * What ended the reading before it was done, such as Onshape's limit. Without a shape that is `waiting`,
   * it is why one of those that `failed` never came.
   */
  stoppedBy: Schema.NullOr(OnshapeError),
});
export type CadAssemblyStatus = typeof CadAssemblyStatus.Type;
