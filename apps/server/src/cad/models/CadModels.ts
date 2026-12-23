import {
  type CadLocalError,
  type CadModelFile,
  CadNotAvailableError,
  type CadBatchInput,
  type CadColor,
  type CadModelSource,
  type CadReadModelInput,
  type OnshapeFeatureId,
  type OnshapeMicroversionId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** Ready-to-draw model files. */
export class CadModels extends Context.Service<
  CadModels,
  {
    readonly read: (input: CadReadModelInput) => Effect.Effect<CadModelFile, CadLocalError>;
    /**
     * Builds a model from Onshape's answers, unparsed and both at the same level of detail. A thread
     * keeps one synced model and one batch model side by side; each save replaces only its own kind.
     */
    readonly save: (input: {
      readonly threadId: ThreadId;
      readonly source: CadModelSource;
      readonly microversionId: OnshapeMicroversionId;
      /** Binary glTF with a node per face and face appearances. */
      readonly facesGlb: Uint8Array;
      /** The tessellated edges, as JSON. */
      readonly edgesJson: Uint8Array;
      /** By part id, used where the glTF is white, as it is for parts on Onshape's automatic color. */
      readonly partColors: ReadonlyMap<string, CadColor>;
      /** By face id, the features that made the face, earliest first. Unknown faces are left out. */
      readonly faceFeatureIds: ReadonlyMap<string, ReadonlyArray<OnshapeFeatureId>>;
    }) => Effect.Effect<CadModelFile, CadLocalError>;
    /** Call when a batch is merged or discarded, and before it rebuilds on a new branch. Does nothing without a model. */
    readonly dropBatch: (input: CadBatchInput) => Effect.Effect<void, CadLocalError>;
  }
>()("t3/cad/models/CadModels") {}

const notAvailable = () => Effect.fail(new CadNotAvailableError());

export const layer = Layer.succeed(CadModels)({
  read: notAvailable,
  save: notAvailable,
  dropBatch: notAvailable,
});
