import {
  type CadLocalError,
  type CadModelFile,
  CadNotAvailableError,
  type CadThreadInput,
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
    readonly read: (input: CadThreadInput) => Effect.Effect<CadModelFile, CadLocalError>;
    /** Builds and keeps a thread's model from Onshape's tessellated faces and edges, as they arrived. */
    readonly save: (input: {
      readonly threadId: ThreadId;
      readonly microversionId: OnshapeMicroversionId;
      readonly faces: unknown;
      readonly edges: unknown;
    }) => Effect.Effect<CadModelFile, CadLocalError>;
  }
>()("t3/cad/models/CadModels") {}

const notAvailable = () => Effect.fail(new CadNotAvailableError());

export const layer = Layer.succeed(CadModels)({ read: notAvailable, save: notAvailable });
