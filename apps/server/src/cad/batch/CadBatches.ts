import {
  type CadApplyInput,
  type CadBatch,
  type CadBatchInput,
  type CadError,
  type CadLocalError,
  CadNotAvailableError,
  type CadThreadInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

/** Sends a thread's draft to a temporary Onshape branch, checks it, then merges or discards it. */
export class CadBatches extends Context.Service<
  CadBatches,
  {
    readonly apply: (input: CadApplyInput) => Effect.Effect<CadBatch, CadError>;
    readonly merge: (input: CadBatchInput) => Effect.Effect<CadBatch, CadError>;
    readonly discard: (input: CadBatchInput) => Effect.Effect<CadBatch, CadError>;
    readonly latest: (input: CadThreadInput) => Stream.Stream<CadBatch | null, CadLocalError>;
  }
>()("t3/cad/batch/CadBatches") {}

const notAvailable = () => Effect.fail(new CadNotAvailableError());

export const layer = Layer.succeed(CadBatches)({
  apply: notAvailable,
  merge: notAvailable,
  discard: notAvailable,
  latest: () => Stream.fail(new CadNotAvailableError()),
});
