import {
  type CadLocalError,
  type CadModelFile,
  CadNotAvailableError,
  type CadBatchInput,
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
     * Builds a model from Onshape's tessellated faces and edges, as they arrived. A thread keeps one
     * synced model and one batch model side by side; each save replaces only its own kind.
     */
    readonly save: (input: {
      readonly threadId: ThreadId;
      readonly source: CadModelSource;
      readonly microversionId: OnshapeMicroversionId;
      readonly faces: unknown;
      readonly edges: unknown;
      /** By face id, the features that made the face, earliest first. Unknown faces are left out. */
      readonly faceFeatureIds: ReadonlyMap<string, ReadonlyArray<OnshapeFeatureId>>;
    }) => Effect.Effect<CadModelFile, CadLocalError>;
    /** Drops a merged or discarded batch's model. Does nothing when it has none. */
    readonly dropBatch: (input: CadBatchInput) => Effect.Effect<void, CadLocalError>;
  }
>()("t3/cad/models/CadModels") {}

const notAvailable = () => Effect.fail(new CadNotAvailableError());

export const layer = Layer.succeed(CadModels)({
  read: notAvailable,
  save: notAvailable,
  dropBatch: notAvailable,
});
