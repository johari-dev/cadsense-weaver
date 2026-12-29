import type {
  CadCamera,
  CadKeptCamera,
  CadCapture,
  CadCrossing,
  CadFeatureBounds,
  CadFocus,
  CadFound,
  CadHintVolume,
  CadMeasurement,
  CadPick,
  CadPickMode,
  CadPlaces,
  CadSection,
  CadShownModel,
  CadSpot,
  CadStandardView,
  CadViewerFailure,
  Vec3,
} from "./cadViewerTypes";

/** Clearance for controls in CSS pixels, only when fitting the model. */
export type FitMargin = { x: number; y: number } | null;

/** Requests the worker answers, by name. */
export interface CadViewerCalls {
  load: { input: { modelId: string; bytes: ArrayBuffer }; output: { gpuBytes: number } };
  show: {
    input: {
      modelId: string;
      camera: CadCamera | CadKeptCamera | null;
      wasInView: boolean;
      estimating: boolean;
      selectedParts: readonly string[];
      margin: FitMargin;
    };
    /** First observation of a completed GPU fence in the worker's absolute performance clock. */
    output: number | null;
  };
  /** Outlines use CSS pixels relative to the center, like point picks. */
  pickInside: {
    input: { outline: ReadonlyArray<{ x: number; y: number }> };
    output: ReadonlyArray<CadFound>;
  };
  spotsInside: {
    input: { outline: ReadonlyArray<{ x: number; y: number }> };
    output: ReadonlyArray<CadSpot>;
  };
  cornersOfPart: { input: { partId: string }; output: ReadonlyArray<Vec3> };
  boundsOf: { input: { featureId: string }; output: CadFeatureBounds | null };
  crossings: {
    input: { partId: string; rays: ReadonlyArray<{ from: Vec3; toward: Vec3 }> };
    output: ReadonlyArray<ReadonlyArray<CadCrossing>> | null;
  };
  outlineOf: {
    input: { faceId: string; partId: string | undefined };
    output: ReadonlyArray<ReadonlyArray<Vec3>> | null;
  };
  capture: { input: null; output: CadCapture | null };
}
export type CadViewerCall = {
  [Name in keyof CadViewerCalls]: {
    type: "call";
    call: number;
    name: Name;
    input: CadViewerCalls[Name]["input"];
  };
}[keyof CadViewerCalls];

/** Pointer positions are in CSS pixels from the canvas center, positive down and right. */
export type CadViewerMessage =
  | CadViewerCall
  | { type: "start"; canvas: OffscreenCanvas }
  | { type: "sizeChanged" }
  | { type: "uncover" }
  /** In device pixels. `ratio` is how many make a CSS pixel. */
  | {
      type: "resize";
      covered?: boolean;
      width: number;
      height: number;
      ratio: number;
      margin: FitMargin;
    }
  | { type: "suspend" }
  | { type: "resume" }
  | { type: "release"; modelId: string; keepPicture: boolean }
  | { type: "view"; view: CadStandardView | "fit"; animate: boolean; margin: FitMargin }
  | { type: "lookAcross"; normal: Vec3; animate: boolean }
  | { type: "pickMode"; mode: CadPickMode }
  | { type: "clay"; on: boolean }
  | { type: "select"; ids: ReadonlyArray<string>; partId: string | undefined }
  | { type: "focus"; focus: CadFocus | null; receipt?: number }
  | { type: "places"; places: CadPlaces | null }
  | { type: "hint"; volumes: ReadonlyArray<CadHintVolume> | null }
  | { type: "section"; section: CadSection | null }
  | { type: "explode"; amount: number }
  | { type: "measuring"; on: boolean }
  /** Null when the pointer left. */
  | { type: "hover"; at: readonly [number, number] | null }
  | { type: "click"; at: readonly [number, number] }
  | { type: "drag"; action: "orbit" | "pan"; by: readonly [number, number] }
  | { type: "dragEnd" }
  | { type: "wheel"; at: readonly [number, number]; delta: number };

export type CadViewerReply =
  | { type: "readSize" }
  | { type: "answer"; call: number; output: CadViewerCalls[keyof CadViewerCalls]["output"] }
  | { type: "failure"; call: number; reason: CadViewerFailure; detail: string }
  /** The picture now on the canvas, whose size is in CSS pixels. */
  | {
      type: "drawn";
      modelId: string;
      camera: CadCamera;
      explode: number;
      width: number;
      height: number;
      /** Null if the model is still the same. */
      model:
        | (CadShownModel & {
            /** How far each part moves when fully exploded, by id. */
            readonly partOffsets: ReadonlyMap<string, Vec3>;
          })
        | null;
    }
  /** The canvas shows nothing. */
  | { type: "blank" }
  | { type: "settled" }
  | { type: "focused"; receipt: number }
  | { type: "hover"; pick: CadPick | null }
  | { type: "select"; pick: CadPick | null }
  | { type: "measure"; measurement: CadMeasurement | null }
  | { type: "lost" };
