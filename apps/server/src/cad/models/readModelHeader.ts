import { type CadMesh, CadModelHeader } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { type SectionName, SECTIONS, spanOf } from "./meshSections.ts";

const decodeHeader = Schema.decodeUnknownEffect(Schema.fromJsonString(CadModelHeader));

/** What is in a model file, without its triangles, which can take a hundred megabytes. See `cadModel.ts`. */
export const openModel = Effect.fn("cad.openModel")(function* (filePath: string) {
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
  const header = yield* decodeHeader(new TextDecoder().decode(yield* read(length)));
  return { file, header, start: 8 + length };
});

export const readModelHeader = (filePath: string) =>
  openModel(filePath).pipe(
    Effect.map(({ header }) => header),
    Effect.scoped,
  );

/** One occurrence can share its mesh with many others. Read just that mesh, in its own coordinates. */
export const readMesh = Effect.fn("cad.readMesh")(function* (
  { file, header, start }: Effect.Success<ReturnType<typeof openModel>>,
  mesh: CadMesh,
) {
  const read = Effect.fnUntraced(function* <K extends SectionName>(key: K) {
    const { start: offset, count } = spanOf(key, mesh);
    const { byteOffset, length } = header.sections[key];
    const Type = SECTIONS[key].array;
    const invalid = Effect.fail({ _tag: "IncompleteMesh", section: key } as const);
    if (offset + count > length) return yield* invalid;
    const values = new Type(count);
    if (count > 0) {
      yield* file.seek(BigInt(start + byteOffset + offset * Type.BYTES_PER_ELEMENT), "start");
      const bytes = new Uint8Array(values.buffer);
      for (let filled = 0; filled < bytes.length;) {
        const size = Number(yield* file.read(bytes.subarray(filled)));
        if (size === 0) return yield* invalid;
        filled += size;
      }
    }
    return values as InstanceType<(typeof SECTIONS)[K]["array"]>;
  });
  return {
    positions: yield* read("positions"),
    normals: yield* read("normals"),
    indices: yield* read("indices"),
    faceEnds: yield* read("faceEnds"),
    edgePoints: yield* read("edgePoints"),
    edgeEnds: yield* read("edgeEnds"),
  };
});
