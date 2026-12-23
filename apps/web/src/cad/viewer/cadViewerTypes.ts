import * as Schema from "effect/Schema";

/** Meters, in the Part Studio's axes. Z is up. */
export type Vec3 = readonly [number, number, number];

/**
 * Where the viewer looks from. Plain JSON that does not depend on the canvas size: the vertical
 * field of view is fixed, so a taller panel scales the picture and a wider one only shows more.
 */
export interface CadCamera {
  readonly target: Vec3;
  /** Radians around Z, from +X toward +Y, of the direction from the target to the eye. */
  readonly azimuth: number;
  /** Radians above the XY plane, from -PI/2 to PI/2. */
  readonly elevation: number;
  /** From the target to the eye. */
  readonly distance: number;
}

export type CadStandardView = "front" | "back" | "left" | "right" | "top" | "bottom" | "isometric";

/** What the pointer picks: whole parts, or the edge near it and otherwise the face under it. */
export type CadPickMode = "part" | "geometry";

export interface CadPick {
  readonly kind: "part" | "face" | "edge";
  /** Onshape's id for the part, face or edge. */
  readonly id: string;
  readonly partId: string;
  /** The picked spot on the model as Onshape places it, even while exploded. */
  readonly point: Vec3;
  /** Of a flat face, one long and pointing out of the part. Null for anything else. */
  readonly normal: Vec3 | null;
  /** The features that made a face, earliest first. Empty when unknown, and for anything else. */
  readonly featureIds: ReadonlyArray<string>;
}

/** A face or edge found by `pickInside`. */
export type CadFound = Pick<CadPick, "id" | "partId" | "featureIds"> & {
  readonly kind: "face" | "edge";
};

/** Lengths come from the file's triangles and polylines, so on curves they are approximate. */
export interface CadMeasurement {
  /** One pick measures itself, two measure between them. */
  readonly picks: readonly [CadPick] | readonly [CadPick, CadPick];
  /** Of a single edge. */
  readonly length: number | null;
  /** Of a single edge that is a circle or an arc. */
  readonly radius: number | null;
  /** Of a single face or part. */
  readonly area: number | null;
  /** The shortest distance between two picks, and the points it spans. */
  readonly distance: { readonly value: number; readonly from: Vec3; readonly to: Vec3 } | null;
  /** Between the centers of two picks that are both circles or arcs. */
  readonly centerDistance: number | null;
}

type Unsubscribe = () => void;

/** What the viewer's calls reject with. */
export class CadViewerError extends Schema.TaggedError<CadViewerError>()("CadViewerError", {
  reason: Schema.Literals([
    /** The device has no WebGL 2, or too little of it. */
    "unsupported",
    /** The bytes are not a model file this build reads. */
    "invalid-model",
    /** The graphics device has no room for the model or the picture. */
    "out-of-memory",
    "not-loaded",
    /** A newer `show` or a `release` took its place. */
    "superseded",
    /** See `onLost`. */
    "lost",
    "disposed",
  ]),
  detail: Schema.optionalKey(Schema.String),
}) {
  /** For logs, not for the user. */
  override get message() {
    return `CAD viewer: ${this.reason}. ${this.detail ?? ""}`;
  }
}
export const isCadViewerError = Schema.is(CadViewerError);
export type CadViewerFailure = CadViewerError["reason"];

/**
 * One canvas and one GPU context, drawn from a worker. It draws only when something changes.
 * Pick mode is a setting of the viewer. Selection, explode and measuring belong to the
 * model on screen and reset when another one is shown, except as `show` says.
 */
export interface CadViewer {
  /** Fills its parent, with the look's background before the first picture. Can move between parents. */
  readonly canvas: HTMLCanvasElement;
  /**
   * Uploads a model file without drawing it. Takes ownership of `bytes`. An id names its content, so
   * loading one that is already loaded, or on its way, keeps the first and resolves the same.
   */
  load(modelId: string, bytes: ArrayBuffer): Promise<{ readonly gpuBytes: number }>;
  /**
   * Resolves once the model is on the canvas, which needs a size; the last picture stays until then. A
   * newer call rejects it. Null fits the model. "current", for another version of the one on screen,
   * keeps the camera and its movement, and explode.
   */
  show(modelId: string, camera: CadCamera | "current" | null): Promise<void>;
  /** Of the last picture drawn. Null before the first, and after the model on screen is released. */
  camera(): CadCamera | null;
  /**
   * The current view at the canvas's resolution and look, without hover, selection or measurements.
   * Null when `camera` alone would not bring the same picture back: nothing is on the canvas yet, the
   * view is exploded, or the camera is still moving.
   */
  capture(): Promise<{ readonly image: ImageBitmap; readonly camera: CadCamera } | null>;
  /** Stops drawing and frees everything but the loaded models. */
  suspend(): void;
  resume(): void;
  /** Frees a model. The canvas goes blank if it was showing. */
  release(modelId: string): void;
  dispose(): void;

  /** Moves to a standard view, or with `fit` frames the model from the current direction. */
  setView(view: CadStandardView | "fit"): void;
  setPickMode(mode: CadPickMode): void;
  /**
   * Highlights parts, faces and edges by Onshape id, and the faces a feature made by the feature's.
   * Ids the model does not have are ignored.
   */
  select(ids: ReadonlyArray<string>): void;
  /**
   * Every face and edge that is at least partly in sight inside a closed outline on the canvas, in CSS
   * pixels from its top left corner. Whatever the outline goes around counts, however often. A
   * face smaller than a pixel or an edge with only a few in sight can be missed, and an edge can be
   * listed from behind a sheet thinner than about two.
   */
  pickInside(
    outline: ReadonlyArray<{ readonly x: number; readonly y: number }>,
  ): Promise<ReadonlyArray<CadFound>>;
  /**
   * The box around the faces a feature made, as the model is assembled. Null if it made none, or
   * no model is shown. Asks the model given to the last `show` that did not fail, so await `show` first.
   * Curved faces are as wide as their triangles.
   */
  boundsOf(featureId: string): Promise<{ readonly min: Vec3; readonly max: Vec3 } | null>;
  /** From 0, assembled, to 1. */
  setExplode(amount: number): void;
  /** While on, clicks collect up to two picks to measure instead of selecting. */
  setMeasuring(on: boolean): void;

  /**
   * Where a point of the assembled model was in the last picture drawn, in CSS pixels from the
   * canvas's top left corner. With a part's id the point moves with that part while exploded, and is
   * null if the model has no such part. Without one it is null while exploded. Also null behind the
   * camera, before the first picture, and after the model on screen is released.
   */
  project(point: Vec3, partId?: string): { readonly x: number; readonly y: number } | null;
  /** The answers of `project` may have changed. At most once per picture, and when the model on screen is released. */
  onViewChange(listener: () => void): Unsubscribe;
  /** The camera came to rest after the user or `setView` moved it. */
  onCameraSettled(listener: () => void): Unsubscribe;
  onHover(listener: (pick: CadPick | null) => void): Unsubscribe;
  /** The user clicked. A click on nothing reports null. */
  onSelect(listener: (pick: CadPick | null) => void): Unsubscribe;
  onMeasure(listener: (measurement: CadMeasurement | null) => void): Unsubscribe;
  /** The GPU context or the worker died, and every model with it. Dispose this viewer and make another. */
  onLost(listener: () => void): Unsubscribe;
}
