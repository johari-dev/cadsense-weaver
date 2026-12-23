import type { OnshapeFeatureId } from "@t3tools/contracts";

import type { BuiltDraft, DraftToBuild } from "./buildDraft.ts";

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
  readonly onshape: { readonly path: string | null } | null;
}

/**
 * The shape against Onshape's. `not-compared` also when the build stopped early, because then it is
 * only a part of Onshape's. `failed` when all of it was built, and the comparison went wrong.
 */
export type Comparison =
  | { readonly result: "same" | "not-compared" | "failed" }
  | { readonly result: "differs"; readonly how: string };

/** One line of JSON from the worker on stdout. */
export type BuildAnswer =
  /** The engine is loaded. */
  | { readonly type: "ready" }
  /** Sent before a feature runs, because a feature that never ends cannot say so itself. */
  | { readonly type: "feature"; readonly id: number; readonly featureId: OnshapeFeatureId }
  /** The features are done, and the model file and the comparison are next. */
  | { readonly type: "drawing"; readonly id: number; readonly isComplete: boolean }
  | ({
      readonly type: "built";
      readonly id: number;
      /** The SHA-256 of the file at `modelPath`, null when there is none. */
      readonly modelId: string | null;
      readonly comparison: Comparison;
      /** What the engine holds. It never gives any back, so the server replaces the worker. */
      readonly memoryBytes: number;
    } & Omit<BuiltDraft, "model">);
