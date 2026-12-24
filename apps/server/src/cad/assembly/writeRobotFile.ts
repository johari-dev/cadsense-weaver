import type {
  CadAssembly,
  CadAssemblyPiece,
  CadMesh,
  CadModelHeader,
  CadPart,
} from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";
import * as Schema from "effect/Schema";

/**
 * For the model worker. `shapes` are the sources' model files by path, null for one that is not there.
 * `movable` are ids of pieces whose place can change without a new file.
 */
export interface RobotRequest extends Pick<CadAssembly, "pieces"> {
  readonly shapes: ReadonlyArray<string | null>;
  readonly movable: ReadonlyArray<string>;
}
/**
 * `modelId` is the hash of the file, null when there is nothing to draw. `missing` are ids of pieces. `own`
 * is how each movable piece in the file lies in its own shape, column by column.
 */
export const RobotAnswer = Schema.Struct({
  modelId: Schema.NullOr(Schema.String),
  missing: Schema.Array(Schema.String),
  own: Schema.Record(Schema.String, Schema.Array(Schema.Finite)),
});
export type RobotAnswer = typeof RobotAnswer.Type;

/** What each section of a model file holds, and how it lies there. See `cadModel.ts`. */
const SECTIONS = {
  positions: { range: "positions", array: Float32Array },
  normals: { range: "positions", array: Int16Array },
  indices: { range: "indices", array: Uint32Array },
  faceEnds: { range: "faces", array: Uint32Array },
  edgePoints: { range: "edgePoints", array: Float32Array },
  edgeEnds: { range: "edges", array: Uint32Array },
} as const satisfies Record<
  keyof CadModelHeader["sections"],
  { readonly range: keyof CadMesh; readonly array: unknown }
>;
type SectionName = keyof typeof SECTIONS;
const NAMES = Object.keys(SECTIONS) as ReadonlyArray<SectionName>;

/** A normal has four numbers where a position has three. */
const spanOf = (name: SectionName, mesh: CadMesh) => {
  const { start, count } = mesh[SECTIONS[name].range];
  return name === "normals" ? { start: (start / 3) * 4, count: (count / 3) * 4 } : { start, count };
};

const readShapeFile = (file: Uint8Array) => {
  const headerLength = new DataView(file.buffer, file.byteOffset).getUint32(4, true);
  const start = 8 + headerLength;
  const header = JSON.parse(new TextDecoder().decode(file.subarray(8, start))) as CadModelHeader;
  /** The bytes of one mesh in one section. */
  const bytesOf = (name: SectionName, mesh: CadMesh) => {
    const span = spanOf(name, mesh);
    const size = SECTIONS[name].array.BYTES_PER_ELEMENT;
    const from = start + header.sections[name].byteOffset + span.start * size;
    return file.subarray(from, from + span.count * size);
  };
  return { header, bytesOf };
};
type ShapeFile = ReturnType<typeof readShapeFile>;

/** Both column by column: first `inner`, then `outer`. */
export const combined = (outer: ReadonlyArray<number>, inner: ReadonlyArray<number>) =>
  Array.from({ length: 16 }, (_, at) => {
    const column = at - (at % 4);
    return [0, 1, 2, 3].reduce((sum, k) => sum + outer[k * 4 + (at % 4)]! * inner[column + k]!, 0);
  });

/**
 * One model file of all shown pieces, or null without any: every mesh once, and a copy for each piece,
 * named by its path. Faces and edges have the same ids in all copies, so only whole parts can be picked.
 * `shapeOf` is null while a source's file is not there. `missing` are pieces their file has no part for.
 * `own` has the transform that each drawn piece's part has in that file, by the piece's id.
 */
export function writeRobotFile(
  { pieces }: Pick<CadAssembly, "pieces">,
  shapeOf: (source: number) => Uint8Array | null,
): {
  readonly file: Uint8Array | null;
  readonly missing: ReadonlyArray<CadAssemblyPiece>;
  readonly own: ReadonlyMap<string, CadPart["transform"]>;
} {
  const files = new Map<number, ShapeFile | null>();
  const fileOf = (source: number) => {
    const known = files.get(source);
    if (known !== undefined) return known;
    const bytes = shapeOf(source);
    const file = bytes && readShapeFile(bytes);
    files.set(source, file);
    return file;
  };

  const meshes: Array<{ readonly from: ShapeFile; readonly mesh: CadMesh }> = [];
  const meshAt = new Map<CadMesh, number>();
  const parts: Array<CadPart> = [];
  const missing: Array<CadAssemblyPiece> = [];
  const own = new Map<string, CadPart["transform"]>();
  for (const piece of pieces) {
    if (piece.state !== "shown" || piece.shape === null || piece.transform === null) continue;
    const { source, partId } = piece.shape;
    const from = fileOf(source);
    if (from === null) continue;
    const part = from.header.parts.find((one) => one.partId === partId);
    if (part === undefined) {
      missing.push(piece);
      continue;
    }
    const mesh = from.header.meshes[part.mesh]!;
    const at = meshAt.get(mesh) ?? meshes.length;
    if (at === meshes.length) {
      meshAt.set(mesh, at);
      meshes.push({ from, mesh });
    }
    const id = pieceId(piece.path);
    own.set(id, part.transform);
    parts.push({
      ...part,
      partId: id,
      name: piece.name,
      mesh: at,
      transform: combined(piece.transform, part.transform),
      // Which feature made a face is a question for the Part Studio.
      faceFeatureIds: part.faceIds.map(() => []),
    });
  }
  if (parts.length === 0) return { file: null, missing, own };

  const next = { positions: 0, indices: 0, faces: 0, edgePoints: 0, edges: 0 };
  const laidOut = meshes.map(({ mesh }): CadMesh => {
    const range = (key: keyof typeof next) => {
      const { count } = mesh[key];
      const start = next[key];
      next[key] += count;
      return { start, count };
    };
    return {
      positions: range("positions"),
      indices: range("indices"),
      faces: range("faces"),
      edgePoints: range("edgePoints"),
      edges: range("edges"),
      bounds: mesh.bounds,
    };
  });
  let byteOffset = 0;
  const section = (name: SectionName) => {
    const count = next[SECTIONS[name].range];
    const length = name === "normals" ? (count / 3) * 4 : count;
    const from = byteOffset;
    byteOffset += length * SECTIONS[name].array.BYTES_PER_ELEMENT;
    return { byteOffset: from, length };
  };
  const sections = {
    positions: section("positions"),
    normals: section("normals"),
    indices: section("indices"),
    faceEnds: section("faceEnds"),
    edgePoints: section("edgePoints"),
    edgeEnds: section("edgeEnds"),
  };
  const header: CadModelHeader = {
    formatVersion: 1,
    bounds: boundsOf(parts, meshes),
    meshes: laidOut,
    parts,
    sections,
  };
  const json = Buffer.from(JSON.stringify(header));
  const start = 8 + Math.ceil(json.length / 4) * 4;
  const file = new Uint8Array(start + byteOffset);
  file.set(Buffer.from("CADM"));
  new DataView(file.buffer).setUint32(4, start - 8, true);
  file.fill(0x20, 8, start);
  file.set(json, 8);
  for (const [index, { from, mesh }] of meshes.entries())
    for (const name of NAMES) {
      const { BYTES_PER_ELEMENT } = SECTIONS[name].array;
      const to =
        sections[name].byteOffset + spanOf(name, laidOut[index]!).start * BYTES_PER_ELEMENT;
      file.set(from.bytesOf(name, mesh), start + to);
    }
  return { file, missing, own };
}

/** Around the points themselves. A box around a turned part's own box would be too large to frame. */
function boundsOf(
  parts: ReadonlyArray<CadPart>,
  meshes: ReadonlyArray<{ readonly from: ShapeFile; readonly mesh: CadMesh }>,
): CadModelHeader["bounds"] {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const points = meshes.map(({ from, mesh }) => {
    // Copied, because the file need not start where a number may. `slice` of a Buffer copies nothing.
    const bytes = new Uint8Array(from.bytesOf("positions", mesh));
    return new Float32Array(bytes.buffer);
  });
  for (const { mesh, transform: t } of parts) {
    const all = points[mesh]!;
    for (let at = 0; at < all.length; at += 3)
      for (const axis of [0, 1, 2] as const) {
        const value =
          t[axis]! * all[at]! +
          t[4 + axis]! * all[at + 1]! +
          t[8 + axis]! * all[at + 2]! +
          t[12 + axis]!;
        if (value < min[axis]) min[axis] = value;
        if (value > max[axis]) max[axis] = value;
      }
  }
  return { min, max };
}
