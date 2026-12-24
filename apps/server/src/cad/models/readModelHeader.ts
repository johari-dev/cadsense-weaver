import { CadModelHeader } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

const decodeHeader = Schema.decodeUnknownEffect(Schema.fromJsonString(CadModelHeader));

/** What is in a model file, without its triangles, which can take a hundred megabytes. See `cadModel.ts`. */
export const readModelHeader = Effect.fn("cad.readModelHeader")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fs.open(filePath, { flag: "r" });
  const read = (bytes: number) =>
    file.readAlloc(bytes).pipe(
      Effect.flatMap(Effect.fromOption),
      // Cut off, as by a full disk.
      Effect.filterOrFail((found) => found.length === bytes),
    );
  const start = yield* read(8);
  const length = new DataView(start.buffer, start.byteOffset).getUint32(4, true);
  return yield* decodeHeader(new TextDecoder().decode(yield* read(length)));
}, Effect.scoped);
