import type * as Path from "effect/Path";

/** Where a model's file is kept. The id is the hash of its bytes. */
export const cadModelPath = (path: Path.Path, stateDir: string, modelId: string) =>
  path.join(stateDir, "cad-models", `${modelId}.cadm`);
