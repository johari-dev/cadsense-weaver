import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Semaphore from "effect/Semaphore";
import * as Path from "effect/Path";

export const PICTURE_PAGE = "/cad-picture.html";
/** What the built page may ask for besides the model. */
export const PICTURE_FILE = /^\/(?:cad-picture\.html|assets\/[\w.-]+\.js)$/;
export const MODEL_CHUNK = /^\/model\/(\d+)-(\d+)$/;

/** Where a model's file is kept. The id is the hash of its bytes. */
export const cadModelPath = (path: Path.Path, stateDir: string, modelId: string) =>
  path.join(stateDir, "cad-models", `${modelId}.cadm`);

/** Reads through one open file, so a cleanup meanwhile cannot swap or end it halfway. */
export const openPictureModel = Effect.fn("CadPictures.openModel")(function* (
  stateDir: string,
  modelId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* fs.open(cadModelPath(path, stateDir, modelId), { flag: "r" });
  const { size } = yield* file.stat;
  const byteLength = Number(size);
  // The file has one position, which each read moves.
  const reading = yield* Semaphore.make(1);
  const read = Effect.fnUntraced(function* (from: number, to: number) {
    if (!(from >= 0 && from < to && to <= byteLength && to - from <= 16 * 1024 * 1024)) return null;
    const bytes = new Uint8Array(to - from);
    yield* file.seek(BigInt(from), "start");
    for (let filled = 0; filled < bytes.length;) {
      const count = Number(yield* file.read(bytes.subarray(filled)));
      if (count === 0) return null;
      filled += count;
    }
    return { contentType: "application/octet-stream", bytes };
  }, reading.withPermit);
  return { byteLength, read };
});
