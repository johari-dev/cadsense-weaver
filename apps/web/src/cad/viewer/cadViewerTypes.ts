import type { CadPart } from "@t3tools/contracts";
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
  /** Preserved with the saved view so a resize or a larger revision cannot undo a user move. */
  readonly manual?: true;
}

export type CadStandardView = "front" | "back" | "left" | "right" | "top" | "bottom" | "isometric";

/**
 * What the pointer picks: whole parts, or the edge near it and otherwise the face under it.
 * "none" keeps camera controls active while a drawing is not safe to pick.
 * With a part id, only that copy offers faces and edges. The cut
 * face that a section gives a part is no face of the model, so it always picks the part.
 */
export type CadPickMode = "none" | "part" | "geometry" | { readonly partId: string };

export interface CadPick {
  readonly kind: "part" | "face" | "edge";
  /** Onshape's id for the part, face or edge. */
  readonly id: string;
  readonly partId: string;
  /** The picked spot on the assembled model, even while exploded. */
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

/** Where an outline on the canvas is on one surface of the assembled model, in meters. */
export interface CadSpot {
  readonly partId: string;
  /** Null for the cut face that a section gives a part, which is no face of the model. */
  readonly faceId: string | null;
  readonly isSeeThrough: boolean;
  /** Of what can be seen of the surface inside the outline. Beside it only if `isMiddleOnIt` is false. */
  readonly middle: Vec3;
  /** False where the surface has a hole there, ends, or is behind something. */
  readonly isMiddleOnIt: boolean;
  /**
   * The box around what can be seen of it inside the outline. Null along an axis where the picture is too
   * coarse to tell, as across a thin face or along one seen nearly edge-on.
   */
  readonly min: CadReach;
  readonly max: CadReach;
}
type CadReach = readonly [number | null, number | null, number | null];

/** Hides everything on the side of the plane that `normal` points to. */
export interface CadSection {
  /** Of length one. */
  readonly normal: Vec3;
  /** Distance from the origin to the plane, along `normal`. */
  readonly offset: number;
}

/**
 * The model on the canvas, as it is assembled. With parts at other places, turned ones can make its box
 * a little larger than they are.
 */
export interface CadShownModel {
  readonly min: Vec3;
  readonly max: Vec3;
  /** Whether the file does not say of some part if it is a solid, so that a section leaves it open. */
  readonly hasUnknownBodies: boolean;
}

export interface CadCapture {
  readonly image: ImageBitmap;
  /** The same in the parts' own colors, for pictures that outlive the setting. Null if `image` is that. */
  readonly inColor: ImageBitmap | null;
  readonly camera: CadCamera;
  /** Whether all of the model is in it. */
  readonly isWhole: boolean;
}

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

/** The faces that a feature made: the box around them, and the parts they are on, in the file's order. */
export interface CadFeatureBounds {
  readonly min: Vec3;
  readonly max: Vec3;
  readonly partIds: ReadonlyArray<string>;
}

/** Where a line goes through the surface of a part, in meters from where it starts. */
export interface CadCrossing {
  readonly at: number;
  /** Into the material, not out of it. */
  readonly enters: boolean;
}

/** Which parts to look at, by id. The others fade, but solid ones still hide what is behind them. */
export interface CadFocus {
  /** Drawn as usual. With "all", nothing fades. */
  readonly clear: ReadonlyArray<string> | "all";
  /** Parts and faces drawn in a color that asks for attention, also those that `clear` has too. */
  readonly marked?: ReadonlyArray<string>;
  /** Places in the assembled model that get a frame in the same color, also behind other parts. */
  readonly boxes?: ReadonlyArray<{ readonly min: Vec3; readonly max: Vec3 }>;
}

/** Where parts go instead of where the file has them, by id, in the form that it uses. */
export type CadPlaces = ReadonlyMap<string, CadPart["transform"]>;

/** A shape that an edit would cut away or add, or a place to look at: a flat base, moved along a line. */
export interface CadHintVolume {
  readonly effect: "cut" | "add" | "mark";
  /**
   * The base in the assembled model: its outline, then any holes in it. Each is points in order, in
   * either direction, without the first one again at the end. All of them are in one plane. A side line is
   * drawn where the outline turns by more than about 25 degrees, so a circle needs at least 16 points.
   */
  readonly loops: ReadonlyArray<ReadonlyArray<Vec3>>;
  /** How far and where to the base is moved. Not along its own plane. */
  readonly along: Vec3;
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
    /** Nothing the viewer knows of. `detail` has the error. */
    "unexpected",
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
 * Bubbles from the canvas when the user begins to turn or move the camera, or zooms, but not for a click.
 * An event, because the canvas can be used while there is no `CadViewer` to ask.
 */
export const CAMERA_MOVED_BY_USER = "cadcameramovedbyuser";

/**
 * "current" keeps the view. "in-view" fits growth from the last whole automatic view,
 * skipping comparisons shown with "current". "assembly-draft" uses the robot on screen.
 * "rebuilt" also fits growth, except for small corrections to an estimate.
 */
export type CadKeptCamera = "current" | "in-view" | "assembly-draft" | "rebuilt";

/**
 * One canvas and one GPU context, drawn from a worker. It draws only when something changes.
 * Pick mode and clay are settings of the viewer. Selection, section, explode, focus, places and measuring
 * belong to the model on screen and reset when another one is shown, except as `show` says.
 */
export interface CadViewer {
  /** Fills its parent, which shows through around the model. Can move between parents. */
  readonly canvas: HTMLCanvasElement;
  /**
   * Uploads a model file without drawing it. Takes ownership of `bytes`. An id names its content, so
   * loading one that is already loaded, or on its way, keeps the first and resolves the same.
   */
  load(modelId: string, bytes: ArrayBuffer): Promise<{ readonly gpuBytes: number }>;
  /**
   * Resolves once the model is on the canvas, which needs a size; the last picture stays until then. A
   * newer call rejects it. Null fits the model. A `CadKeptCamera`, for another version of the one on
   * screen, keeps the camera and its movement, the section, explode, the focus and the places.
   * With `wasInView`, fit a larger version if the saved camera was automatic.
   */
  show(
    modelId: string,
    camera: CadCamera | CadKeptCamera | null,
    wasInView?: boolean,
    /** Another file of this assembly, even after its meshes were evicted. */
    keepSelection?: boolean,
    /** A temporary picture allows navigation but no picking or capture. */
    estimating?: boolean,
  ): Promise<void>;
  /** Of the last picture drawn. Null before the first, and after the model on screen is released. */
  camera(): CadCamera | null;
  /** Null whenever `camera` is. */
  model(): CadShownModel | null;
  /**
   * The current view at the canvas's resolution and look, of the whole model, without hover, selection,
   * measurements, a focus or a section, and with every part where the file has it. Null when there is no
   * such picture to come back to: nothing is on the canvas yet, the view is exploded, or the camera is
   * still moving.
   */
  capture(): Promise<CadCapture | null>;
  /** Stops drawing and frees everything but the loaded models. */
  suspend(): void;
  resume(): void;
  /** Frees a model. During a swap its last frame can stay until the next draw, without picking. */
  release(modelId: string, how?: "keep-picture"): void;
  dispose(): void;

  /** Moves to a standard view, or with `fit` frames the model from the current direction. */
  setView(view: CadStandardView | "fit"): void;
  /** Defer a still requested during a resize until the viewer reports a settled picture. */
  followSize(): void;
  /** Looks at the same spot from the other side of a plane with this normal, which has length one. */
  lookAcross(normal: Vec3): void;
  setPickMode(mode: CadPickMode): void;
  /**
   * Draws every part in one light, matte material, which shows the shape of dark parts. What has a
   * meaning keeps its color: highlights, marked parts, cut faces and hints. See-through parts stay so.
   */
  setClay(on: boolean): void;
  isClay(): boolean;
  /**
   * Highlights parts, faces and edges by Onshape id, and the faces a feature made by the feature's.
   * With a part id, only that copy is highlighted. Ids the model does not have are ignored.
   */
  select(ids: ReadonlyArray<string>, partId?: string): void;
  /**
   * Fades all but some parts, or none. Ids the model does not have are ignored. Changes nothing about
   * what can be picked, and a selected part looks selected as ever.
   */
  setFocus(focus: CadFocus | null, painted?: () => void): void;
  /**
   * Puts parts at other places than the file has them, until the next call, which replaces all of them.
   * Cheap enough to call for every frame of a drag. Ids the model does not have are ignored. From then
   * on the assembled model is the one with these places: every pick, point, box and measurement here is
   * about it. A measurement of a part that moves is gone.
   */
  setPlaces(places: CadPlaces | null): void;
  /**
   * Every face and edge that is at least partly in sight inside a closed outline on the canvas, in CSS
   * pixels from its top left corner. Whatever the outline goes around counts, however often. A
   * face smaller than a pixel or an edge with only a few in sight can be missed, and an edge can be
   * listed from behind a sheet thinner than about two, or a few far behind the camera's target.
   */
  pickInside(
    outline: ReadonlyArray<{ readonly x: number; readonly y: number }>,
  ): Promise<ReadonlyArray<CadFound>>;
  /**
   * Where such an outline is on each surface in sight inside it, the largest in the picture first. Behind see-through parts, the first other surface is listed as well.
   */
  spotsInside(
    outline: ReadonlyArray<{ readonly x: number; readonly y: number }>,
  ): Promise<ReadonlyArray<CadSpot>>;
  /**
   * The box around the faces a feature made, as the model is assembled. Null if it made none, or
   * no model is shown. Asks the model given to the last `show` that did not fail, so await `show` first.
   * Curved faces are as wide as their triangles.
   */
  boundsOf(featureId: string): Promise<CadFeatureBounds | null>;
  /** The placed box before explosion, for projection with this part's id. Empty when absent. */
  cornersOfPart(partId: string): Promise<ReadonlyArray<Vec3>>;
  /**
   * Where lines go through the surface of one part of the assembled model, for each line in order and
   * only ahead of where it starts. `toward` has length one. Curved walls are as exact as their triangles.
   * A line that starts on the surface may or may not cross it there. Null if there is no such part, or
   * no model is shown. Asks the same model as `boundsOf`.
   */
  crossings(
    partId: string,
    rays: ReadonlyArray<{ readonly from: Vec3; readonly toward: Vec3 }>,
  ): Promise<ReadonlyArray<ReadonlyArray<CadCrossing>> | null>;
  /**
   * The closed lines around a flat face of the assembled model, the outer one first. Points in order,
   * without the first one again at the end. Null for a curved face, one whose lines do not close or
   * touch themselves, and one the requested part or model does not have. Asks the same model as `boundsOf`.
   */
  outlineOf(faceId: string, partId?: string): Promise<ReadonlyArray<ReadonlyArray<Vec3>> | null>;
  /**
   * Shows what an edit would cut away or add, over the model on screen, or nothing. The volumes must
   * not overlap. Gone once another model is shown. Not drawn while exploded, and never part of
   * `capture`, picking, `pickInside` or `boundsOf`.
   */
  setHint(volumes: ReadonlyArray<CadHintVolume> | null): void;
  /**
   * Cuts the model open. Bodies that the file calls solid look solid where they are cut. Others, such as
   * surfaces and every part of an older file, stay open there.
   */
  setSection(section: CadSection | null): void;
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
  /** The answers of `project` may have changed after a picture, a resize or a model release. */
  onViewChange(listener: () => void): Unsubscribe;
  /** The camera came to rest, clay changed, or a deferred resize capture can be retried. */
  onCameraSettled(listener: () => void): Unsubscribe;
  onHover(listener: (pick: CadPick | null) => void): Unsubscribe;
  /** The user clicked. A click on nothing reports null. */
  onSelect(listener: (pick: CadPick | null) => void): Unsubscribe;
  onMeasure(listener: (measurement: CadMeasurement | null) => void): Unsubscribe;
  /** The GPU context or the worker died, and every model with it. Dispose this viewer and make another. */
  onLost(listener: () => void): Unsubscribe;
}
