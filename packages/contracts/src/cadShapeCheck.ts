import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";
import { OnshapeFeatureId } from "./cadDocument.ts";

/** In meters, as the Part Studio has it. */
const Point = Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite]);

/** A place where Onshape's shape is not the one that this computer built of the same draft. */
export const CadShapePlace = Schema.Struct({
  /** The box around it. */
  min: Point,
  max: Point,
  /** How far one of the two surfaces is from the other there, at most. In meters. */
  off: Schema.Finite,
  /** What Onshape has there, compared with this computer. `other` when it is neither, or not known. */
  material: Schema.Literals(["less", "more", "other"]),
  /** Faces of Onshape's shape that this computer's does not have. Empty where only something is missing. */
  faceIds: Schema.Array(Schema.String),
  /** The features that made what is there in only one of the two, by Onshape's ids, as far as it is known. */
  featureIds: Schema.Array(OnshapeFeatureId),
});
export type CadShapePlace = typeof CadShapePlace.Type;

/** What Onshape built of a send, held against what this computer built of the very same draft. */
export const CadShapeCheck = Schema.Union([
  Schema.TaggedStruct("same", {}),
  /** Nobody knows whether they are the same. Never say that they are. The reason is for looking into it. */
  Schema.TaggedStruct("not-compared", {
    reason: Schema.Literals([
      /** There is no shape from this computer to rely on, or it could not be read or drawn. */
      "not-built-here",
      /** Nobody knows whether all of the branch's shape is here. */
      "no-shape",
      "out-of-time",
      /** The local copy was synced or replaced since, so the draft that was sent cannot be built any more. */
      "copy-changed",
      /** Onshape put the changes on a newer version than the draft was made from, which is not here. */
      "newer-main",
    ]),
  }),
  Schema.TaggedStruct("differs", {
    /** The largest first, and not all when there are very many. */
    places: Schema.Array(CadShapePlace),
    placeCount: NonNegativeInt,
    /** How many parts each of them has. */
    parts: Schema.Struct({ here: NonNegativeInt, onshape: NonNegativeInt }),
  }),
]);
export type CadShapeCheck = typeof CadShapeCheck.Type;
