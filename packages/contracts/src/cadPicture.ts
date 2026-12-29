import * as Schema from "effect/Schema";

/** Along X, Y and Z. */
export const CadMillimeters = Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite]);

/** Where a picture is taken from. What a camera leaves out is chosen to fit what is drawn. */
export const CadPictureCamera = Schema.Struct({
  azimuth: Schema.Finite.annotate({
    description: "Degrees. -90 looks from the front, 0 from the right, 90 from the back.",
  }),
  elevation: Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })).annotate({
    description: "Degrees above the horizon. 90 looks straight down.",
  }),
  target: Schema.optionalKey(
    CadMillimeters.annotate({ description: "Point in the middle of the picture, in mm." }),
  ),
  distance: Schema.optionalKey(
    Schema.Finite.check(Schema.isGreaterThan(0)).annotate({
      description: "From the target to the eye, in mm. Smaller is closer.",
    }),
  ),
});
export type CadPictureCamera = typeof CadPictureCamera.Type;

export const CadPictureView = Schema.Union([
  Schema.Literals(["isometric", "front", "back", "left", "right", "top", "bottom"]),
  CadPictureCamera,
]);
export type CadPictureView = typeof CadPictureView.Type;

export const CAD_PICTURE_MAX_VIEWS = 4;

/** What the server asks the picture page (apps/web/src/cad/pictures) to draw. */
export const CadPictureOptions = Schema.Struct({
  views: Schema.Array(CadPictureView).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CAD_PICTURE_MAX_VIEWS),
  ),
  /** Part ids, part names or feature ids. Empty fits everything drawn. */
  fit: Schema.Array(Schema.String),
  /** Part ids or names. Empty draws every part. */
  only: Schema.Array(Schema.String),
  hide: Schema.Array(Schema.String),
  /** By part id, the whole `CadPart.transform` of parts that are somewhere else by now than in the file. */
  places: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.Finite))),
  /** Part ids, part names or feature ids, drawn in blue. The picture lists the `name` of any it cannot find. */
  highlight: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  /** Says what blue stands for. Printed only when something is. */
  highlightCaption: Schema.String,
  names: Schema.Boolean,
  /** A point in mm to draw a ring around, over whatever is in front of it. */
  mark: Schema.optionalKey(CadMillimeters),
  /** Printed above the views, so the picture says what it is wherever it ends up. */
  caption: Schema.Array(Schema.Struct({ text: Schema.String, warning: Schema.Boolean })),
  /** No view after the first starts unless it should be done by then, so a huge model still gets an answer. */
  timeForViewsMs: Schema.Finite,
});
export type CadPictureOptions = typeof CadPictureOptions.Type;
export interface CadPictureRequest extends CadPictureOptions {
  readonly byteLength: number;
}

export const CadPictureResult = Schema.Union([
  Schema.TaggedStruct("drawn", {
    /** Base64. */
    jpeg: Schema.String,
    width: Schema.Int,
    height: Schema.Int,
    /** One for each view drawn. Fewer than asked when a large model ran out of time. */
    cameras: Schema.Array(CadPictureCamera),
    /** Of everything drawn, along X, Y and Z, in mm. */
    size: CadMillimeters,
    parts: Schema.Array(Schema.Struct({ partId: Schema.String, name: Schema.String })),
    /** How many parts the shape has, drawn or not. */
    partsInShape: Schema.Int,
    /** From `only` and `hide`, what is no part of this shape. */
    unknownParts: Schema.Array(Schema.String),
    /** From `fit` and `highlight`, what this shape has and `only` or `hide` left out. */
    leftOut: Schema.Array(Schema.String),
    /** From `fit` and `highlight`, what is no part and has no faces this shape knows of. */
    unknown: Schema.Array(Schema.String),
  }),
  Schema.TaggedStruct("failed", {
    /** The viewer's own reason when it gave one. "unsupported" and "lost" are the graphics' fault. */
    reason: Schema.String,
    detail: Schema.String,
  }),
]);
export type CadPictureResult = typeof CadPictureResult.Type;
