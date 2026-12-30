import type {
  CadDraftCause,
  CadLocalResult,
  CadNamedFace,
  OnshapeFeatureId,
} from "@t3tools/contracts";

import type { BuiltDraft, BuiltPartly, DraftToBuild } from "./buildDraft.ts";
import type { Differs } from "./differingPlaces.ts";

/** One line of JSON to the worker on stdin. It takes one at a time. */
export interface BuildRequest extends Omit<DraftToBuild, "references"> {
  /** Where the text of what sketches refer to is, and which of those references may take theirs from it. */
  readonly sketchText: { readonly path: string; readonly keys: ReadonlyArray<string> } | null;
  readonly id: number;
  /** Prepare the unedited comparison only. No draft model is written. */
  readonly prepareOnly?: true | "assembly" | { readonly whileExists: string };
  readonly cache?: { readonly path: string; readonly engineId: string };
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
    /** The complete preview of this very draft. Rebuild if the file has gone or changed. */
    readonly preview?: SavedModel;
  } | null;
  /**
   * For a part that this computer does not rebuild as Onshape has it: the features before the draft, and
   * Onshape's shape of them. The draft is then built part by part, and nothing is compared.
   */
  readonly original?: Pick<
    BuildRequest,
    | "features"
    | "variables"
    | "mayFail"
    | "sketchText"
    | "customFeatures"
    | "mateQueries"
    | "okMoves"
  > & {
    readonly onshapePath: string;
  };
}

interface SavedModel {
  readonly path: string;
  readonly modelId: string;
}

/** Compare two saved Part Studios without running features or writing a shape. */
export interface CompareRequest {
  readonly id: number;
  readonly draft: string;
  readonly comparePreview: {
    readonly local: SavedModel;
    readonly onshape: SavedModel;
    readonly made: NonNullable<CadLocalResult["partly"]>["made"];
    readonly bodyPreview?: true;
    /** Advisory comparison of drawn bodies only. Never certifies a preview for Send. */
    readonly drawn?: {
      readonly whole?: true;
      readonly partIds?: readonly string[];
      /** Local ids whose geometry still omits an edit, even after a move or copy. */
      readonly doubtful?: readonly string[];
    };
  };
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
      readonly causes?: readonly CadDraftCause[];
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
      readonly usedOriginal?: boolean;
      /** A queued edit interrupted a cold comparison. Its finished prefix is still in this worker. */
      readonly yielded?: true;
      /** Only for a request with an `original`, and null when none of its parts is known here. */
      readonly partly?: Omit<BuiltPartly, "file"> | null;
      /** What the engine holds. It never gives any back, so the server replaces the worker. */
      readonly memoryBytes: number;
    } & Omit<BuiltDraft, "model">);
