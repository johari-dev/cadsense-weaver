// oxlint-disable effecttsgo/node-builtin-import -- hashes files, and finds a package the way the worker does
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** The geometry kernel, which the built worker loads and does not contain. */
const KERNEL = "replicad-opencascadejs";

/**
 * Names the engine that builds shapes: the worker, the standard library it reads and its geometry
 * kernel. A shape that another engine built can differ from what this one builds from the same draft.
 */
export const engineIdOf = Effect.fn("engineIdOf")(function* (input: {
  readonly worker: string;
  readonly library: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hash = NodeCrypto.createHash("sha256");
  hash.update(yield* fs.readFile(input.worker));
  for (const name of (yield* fs.readDirectory(input.library)).toSorted()) {
    hash.update(name);
    hash.update(yield* fs.readFile(path.join(input.library, name)));
  }
  let folder = path.dirname(
    yield* Effect.try(() => NodeModule.createRequire(input.worker).resolve(KERNEL)),
  );
  while (path.basename(folder) !== KERNEL && path.dirname(folder) !== folder)
    folder = path.dirname(folder);
  hash.update(yield* fs.readFile(path.join(folder, "package.json")));
  return hash.digest("hex");
});
