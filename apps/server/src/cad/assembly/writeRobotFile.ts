import type { CadAssembly, CadAssemblyPiece, CadPart } from "@t3tools/contracts";
import { combined, pieceId } from "@t3tools/shared/cadAssembly";
import * as Schema from "effect/Schema";

import { joinParts, readShapeFile, type ShapeFile } from "../models/joinParts.ts";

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

  const drawn: Array<{ readonly from: ShapeFile; readonly part: CadPart }> = [];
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
    const id = pieceId(piece.path);
    own.set(id, part.transform);
    drawn.push({
      from,
      part: {
        ...part,
        partId: id,
        name: piece.name,
        transform: combined(piece.transform, part.transform),
        // Which feature made a face is a question for the Part Studio.
        faceFeatureIds: part.faceIds.map(() => []),
      },
    });
  }
  return { file: joinParts(drawn), missing, own };
}
