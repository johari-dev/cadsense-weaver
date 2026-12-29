import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { CadShapeSource } from "./cadAssembly.ts";
import {
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeFeatureId,
  OnshapeMicroversionId,
  OnshapeVersionId,
  OnshapeWorkspaceId,
} from "./cadDocument.ts";

/** Never one of Onshape's ids, so it can stand beside those of the assembly's pieces. */
export const CadPlacedId = TrimmedNonEmptyString.pipe(Schema.brand("CadPlacedId"));
export type CadPlacedId = typeof CadPlacedId.Type;

export const CadPlaceablePart = Schema.Union([
  /**
   * As Onshape has it: another copy of what the assembly has, or a bought one. The document's own, or fixed
   * at a version, because Onshape inserts no others.
   */
  Schema.TaggedStruct("known", { source: CadShapeSource, partId: TrimmedNonEmptyString }),
  /**
   * Of the thread's open part, as its draft is now. Named by the feature that made it and its number among
   * that feature's bodies, because Onshape will call it something else than this computer does.
   */
  Schema.TaggedStruct("draft", {
    madeBy: OnshapeFeatureId,
    nth: NonNegativeInt,
    /**
     * The draft's revision that its history began with, when this was placed. A merge gives new features other
     * ids, and somebody may use an old one again, but never within one history.
     */
    since: NonNegativeInt,
  }),
]);
export type CadPlaceablePart = typeof CadPlaceablePart.Type;

/** Column-major 4x4, rotation and translation only, in meters, from the part's space to the assembly's. */
export const CadPlace = Schema.Array(Schema.Finite).check(
  Schema.isMinLength(16),
  Schema.isMaxLength(16),
);
export type CadPlace = typeof CadPlace.Type;

// A draft keeps what the user saw in assembly coordinates. A face number in a
// preview is not an identifier on a different branch.
const Vector = Schema.Array(Schema.Finite).check(Schema.isMinLength(3), Schema.isMaxLength(3));
const seat = { at: Vector, z: Vector };
const Hole = Schema.Struct({ ...seat, kind: Schema.Literal("hole"), radius: Schema.Finite });
const DraftEnd = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  /** The original occurrence, before this mate. */
  place: CadPlace,
  target: Schema.Union([
    Hole,
    Schema.Struct({ ...seat, kind: Schema.Literal("shaft"), radius: Schema.Finite }),
    Schema.Struct({ ...seat, kind: Schema.Literal("flat"), area: Schema.Finite }),
    Schema.Struct({
      ...seat,
      kind: Schema.Literal("connector"),
      x: Vector,
      id: Schema.String,
      side: NonNegativeInt,
    }),
  ]),
  second: Schema.optionalKey(Hole),
});
export const CadDraftMate = Schema.Struct({
  mateId: TrimmedNonEmptyString,
  robotAt: OnshapeMicroversionId,
  kind: Schema.Literals(["fastened", "revolute", "slider"]),
  move: DraftEnd,
  onto: DraftEnd,
  flip: Schema.Boolean,
  offsetMm: Schema.Finite,
  rangeMm: Schema.optionalKey(Schema.Tuple([Schema.Finite, Schema.Finite])),
  /** Only the moving occurrence gets this new pose. */
  place: CadPlace,
});
export type CadDraftMate = typeof CadDraftMate.Type;

const PartName = TrimmedNonEmptyString.check(Schema.isMaxLength(200));

/**
 * What a new part stays with, where it was placed. In Onshape that is a group of the two, and no mate: it asks
 * nothing to move.
 */
export const CadHold = Schema.Struct({
  /** The id of a part at the top of the assembly. */
  to: TrimmedNonEmptyString,
  /** What that is, because another part can be there after a sync. */
  what: Schema.Struct({
    documentId: OnshapeDocumentId,
    elementId: OnshapeElementId,
    versionId: Schema.NullOr(OnshapeVersionId),
    configuration: Schema.String,
    partId: TrimmedNonEmptyString,
  }),
});
export type CadHold = typeof CadHold.Type;

/** One copy of a part that was put on the assembly here, and is not in Onshape. */
export const CadPlacedPart = Schema.Struct({
  placedId: CadPlacedId,
  part: CadPlaceablePart,
  name: PartName,
  place: CadPlace,
  /** Absent for one that is loose. */
  hold: Schema.optionalKey(CadHold),
  /** Who put it there first. */
  placedBy: Schema.Literals(["user", "agent"]),
});
export type CadPlacedPart = typeof CadPlacedPart.Type;

/** One that is in Onshape by now, and was changed here after it was sent. */
export const CadMovedTooLate = Schema.Struct({
  ...CadPlacedPart.fields,
  /** A local id cannot be used again once the part is in Onshape. Keep both
   * versions of a missed mate edit here, outside undo and redo. */
  mateChange: Schema.optionalKey(
    Schema.Struct({ wanted: Schema.Array(CadDraftMate), sent: Schema.Array(CadDraftMate) }),
  ),
  /** What went to Onshape. Absent in older notes, which are all of parts that were moved. */
  sent: Schema.optionalKey(Schema.Struct({ place: CadPlace, hold: Schema.NullOr(CadHold) })),
});
export type CadMovedTooLate = typeof CadMovedTooLate.Type;

/** Which assembly the parts are on. The same after a sync. */
export const CadPlacedOn = Schema.Struct({
  documentId: OnshapeDocumentId,
  workspaceId: OnshapeWorkspaceId,
  elementId: OnshapeElementId,
});
export type CadPlacedOn = typeof CadPlacedOn.Type;

/** All of an assembly's, in the order they were placed. */
export const CadPlacing = Schema.Struct({
  /** Writers send it back with the revision, because each assembly counts its own. */
  on: CadPlacedOn,
  /** Goes up with every change, also with undo. Writers send the one they read. */
  revision: NonNegativeInt,
  parts: Schema.Array(CadPlacedPart),
  /** Shares the placement revision and the undo stack. Absent when empty. */
  mates: Schema.optionalKey(Schema.Array(CadDraftMate)),
  /**
   * In Onshape by now, as they were when they were sent. Somebody moved them here after that, or held them to
   * something else, as these say, and only the user can still do it there. `take-back` removes the note.
   */
  movedTooLate: Schema.Array(CadMovedTooLate),
  /** When an agent last changed the list, missing if never. */
  agentEditedAt: Schema.optionalKey(IsoDateTime),
  canUndo: Schema.Boolean,
  canRedo: Schema.Boolean,
  /** Only when this Weaver holds new parts to others. */
  canHold: Schema.optionalKey(Schema.Literal(true)),
});
export type CadPlacing = typeof CadPlacing.Type;

export const CadPlacingEdit = Schema.Union([
  Schema.TaggedStruct("place", {
    part: CadPlaceablePart,
    name: PartName,
    place: CadPlace,
    /** As in `hold`, so that placing and holding are one step. */
    holdTo: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.TaggedStruct("move", { placedId: CadPlacedId, place: CadPlace }),
  /** Holds it to that piece of the assembly, or lets it go. */
  Schema.TaggedStruct("hold", {
    placedId: CadPlacedId,
    to: Schema.NullOr(TrimmedNonEmptyString),
  }),
  /** Removes this copy. The part itself stays where it is. */
  Schema.TaggedStruct("take-back", { placedId: CadPlacedId }),
]);
export type CadPlacingEdit = typeof CadPlacingEdit.Type;

/** Somebody else's part that the user has loaded from a link, fixed at a version, to place it as often as wanted. */
export const CadBoughtPart = Schema.Struct({
  /** At a version, always: `versionId` is not null here. */
  source: CadShapeSource,
  partId: TrimmedNonEmptyString,
  name: PartName,
  tab: Schema.String,
  /** What its owner called the version. */
  version: Schema.String,
});
export type CadBoughtPart = typeof CadBoughtPart.Type;

/** What a link leads to. Nothing is loaded before the user has chosen among several parts. */
export const CadBoughtAnswer = Schema.Union([
  Schema.TaggedStruct("loaded", { part: CadBoughtPart }),
  Schema.TaggedStruct("choose", {
    /** To the version that these are from, because a newer one can call other parts by these ids. */
    url: Schema.String,
    tab: Schema.String,
    version: Schema.String,
    parts: Schema.Array(CadBoughtPart.mapFields(({ partId, name }) => ({ partId, name }))),
  }),
]);
export type CadBoughtAnswer = typeof CadBoughtAnswer.Type;
