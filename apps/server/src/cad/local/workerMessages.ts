import type { CadNamedFace, OnshapeFeatureId } from "@t3tools/contracts";

import type { BuiltDraft, DraftToBuild } from "./buildDraft.ts";
import type { Differs } from "./differingPlaces.ts";

/** One line of JSON to the worker on stdin. It takes one at a time. */
export interface BuildRequest extends Omit<DraftToBuild, "references"> {
  /** Where the text of what sketches refer to is, and which of those references may take theirs from it. */
  readonly sketchText: { readonly path: string; readonly keys: ReadonlyArray<string> } | null;
  readonly id: number;
  /** Where to put the model file. */
  readonly modelPath: string;
  /**
   * Onshape's own shape of these very features, to compare with. Its `path` is null when Onshape has
   * nothing to draw. Null to compare with nothing.
   */
  readonly onshape: {
    readonly path: string | null;
    /** Every place where they differ is wanted, and not only that they do. */
    readonly asksWhere?: true;
  } | null;
}

/** The shape against Onshape's. Only one that was built and drawn to its end is compared. */
export type Comparison =
  | {
      readonly result: "same";
      /**
       * Our names for Onshape's faces, by its ids. Absent where nothing was compared face by face, as for a
       * part without a shape.
       */
      readonly names?: ReadonlyArray<CadNamedFace>;
    }
  | { readonly result: "not-compared" }
  | {
      readonly result: "differs";
      readonly how: string;
      /** Null when nobody asked. */
      readonly places: Differs | null;
    };

/** One line of JSON from the worker on stdout. */
export type BuildAnswer =
  /** The engine is loaded. */
  | { readonly type: "ready" }
  /** Sent before a feature runs, because a feature that never ends cannot say so itself. */
  | { readonly type: "feature"; readonly id: number; readonly featureId: OnshapeFeatureId }
  /** The features are done, and the model file and the comparison are next. */
  | { readonly type: "drawing"; readonly id: number }
  | ({
      readonly type: "built";
      readonly id: number;
      /** The SHA-256 of the file at `modelPath`, null when there is none. */
      readonly modelId: string | null;
      readonly comparison: Comparison;
      /** What the engine holds. It never gives any back, so the server replaces the worker. */
      readonly memoryBytes: number;
    } & Omit<BuiltDraft, "model">);
