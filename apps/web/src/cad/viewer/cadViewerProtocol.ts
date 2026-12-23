import type {
  CadCamera,
  CadMeasurement,
  CadPick,
  CadPickMode,
  CadSection,
  CadStandardView,
  CadViewerFailure,
} from "./cadViewerTypes";

/** Requests the worker answers, by name. */
export interface CadViewerCalls {
  load: { input: { modelId: string; bytes: ArrayBuffer }; output: { gpuBytes: number } };
  show: { input: { modelId: string; camera: CadCamera | "current" | null }; output: null };
  capture: { input: null; output: { image: ImageBitmap; camera: CadCamera } | null };
}
export type CadViewerCall = {
  [Name in keyof CadViewerCalls]: {
    type: "call";
    call: number;
    name: Name;
    input: CadViewerCalls[Name]["input"];
  };
}[keyof CadViewerCalls];

/** Pointer positions and movements are in CSS pixels from the canvas's top left corner. */
export type CadViewerMessage =
  | CadViewerCall
  | { type: "start"; canvas: OffscreenCanvas }
  /** In device pixels. `ratio` is how many make a CSS pixel. */
  | { type: "resize"; width: number; height: number; ratio: number }
  | { type: "suspend" }
  | { type: "resume" }
  | { type: "release"; modelId: string }
  | { type: "view"; view: CadStandardView | "fit"; animate: boolean }
  | { type: "pickMode"; mode: CadPickMode }
  | { type: "select"; ids: ReadonlyArray<string> }
  | { type: "section"; section: CadSection | null }
  | { type: "explode"; amount: number }
  | { type: "measuring"; on: boolean }
  /** Null when the pointer is gone or dragging. */
  | { type: "hover"; at: readonly [number, number] | null }
  | { type: "click"; at: readonly [number, number] }
  | { type: "drag"; action: "orbit" | "pan"; by: readonly [number, number] }
  | { type: "dragEnd" }
  | { type: "wheel"; at: readonly [number, number]; delta: number };

export type CadViewerReply =
  | { type: "answer"; call: number; output: CadViewerCalls[keyof CadViewerCalls]["output"] }
  | { type: "failure"; call: number; reason: CadViewerFailure; detail: string }
  /** The picture now on the canvas, whose size is in CSS pixels. */
  | { type: "drawn"; camera: CadCamera; width: number; height: number }
  /** The canvas shows nothing. */
  | { type: "blank" }
  | { type: "settled" }
  | { type: "hover"; pick: CadPick | null }
  | { type: "select"; pick: CadPick | null }
  | { type: "measure"; measurement: CadMeasurement | null }
  | { type: "lost" };
