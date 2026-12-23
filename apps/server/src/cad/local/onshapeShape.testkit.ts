import type { CadLocalError, OnshapeFeature, ThreadId } from "@t3tools/contracts";
import { FeatureScriptRuntime, sketchReferences } from "@t3tools/featurescript";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { CadMirror } from "../mirror/CadMirror.ts";
import { makeBuilder } from "./buildDraft.ts";

/** The same for the same part, whoever read it. */
const keyOf = (features: ReadonlyArray<OnshapeFeature>, sketchText: string | null) =>
  JSON.stringify([features, sketchText]);
let engine: Promise<FeatureScriptRuntime> | undefined;
const builtHere = async (features: ReadonlyArray<OnshapeFeature>, sketchText: string | null) => {
  const build = makeBuilder(await (engine ??= FeatureScriptRuntime.withGeometry()), {
    onFeature: () => undefined,
    onDrawing: () => undefined,
  });
  const references = () => {
    try {
      return sketchText === null ? [] : [...sketchReferences(JSON.parse(sketchText))];
    } catch {
      return []; // Text that cannot be read counts as none.
    }
  };
  return build({ draft: "onshape", features, references: references(), mayFail: [] }).model;
};

/**
 * Stands in for the `onshapePath` of `CadModels.shapesOf` where the engine is right: Onshape's shape is what this
 * computer builds of the unedited part. So the comparison really runs, and passes.
 */
export const makeOnshapeShape = Effect.fn("makeOnshapeShape")(function* (
  mirror: Pick<CadMirror["Service"], "readDraft">,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cad-onshape-" });
  const files = new Map<string, string | null>();
  let count = 0;
  return (
    threadId: ThreadId,
    sketchText: string | null = null,
  ): Effect.Effect<string | null, CadLocalError> =>
    Effect.gen(function* () {
      const { baseFeatures } = yield* mirror.readDraft({ threadId });
      const key = keyOf(baseFeatures, sketchText);
      const known = files.get(key);
      if (known !== undefined) return known;
      const model = yield* Effect.promise(() => builtHere(baseFeatures, sketchText));
      const file = model && path.join(folder, `${++count}.cadm`);
      if (file !== null) yield* fs.writeFile(file, model!).pipe(Effect.orDie);
      files.set(key, file);
      return file;
    });
});
