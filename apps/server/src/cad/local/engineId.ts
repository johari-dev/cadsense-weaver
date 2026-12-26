// oxlint-disable effecttsgo/node-builtin-import -- hashes files, as elsewhere in the server
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** The geometry kernel, which the built worker loads and does not contain. */
const KERNEL = "node_modules/replicad-opencascadejs/dist";

/**
 * Names the engine that builds shapes: the worker, the standard library it reads and its geometry
 * kernel. A shape that another engine built can differ from what this one builds from the same
 * draft. Fails when one of them is not found.
 */
export const engineIdOf = Effect.fn("engineIdOf")(function* (input: {
  readonly worker: string;
  readonly library: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hash = NodeCrypto.createHash("sha256");
  hash.update(yield* fs.readFile(input.worker));
  const addFiles = Effect.fnUntraced(function* (
    folder: string,
    isPartOfIt = (_name: string) => true,
  ) {
    for (const name of (yield* fs.readDirectory(folder)).filter(isPartOfIt).toSorted()) {
      hash.update(name);
      hash.update(yield* fs.readFile(path.join(folder, name)));
    }
  });
  yield* addFiles(input.library);
  // The nearest one above the worker, as Node.js finds it.
  let folder = path.dirname(input.worker);
  while (!(yield* fs.exists(path.join(folder, KERNEL))) && path.dirname(folder) !== folder)
    folder = path.dirname(folder);
  yield* addFiles(path.join(folder, KERNEL), (name: string) => /\.(js|wasm)$/.test(name));
  return hash.digest("hex");
});
