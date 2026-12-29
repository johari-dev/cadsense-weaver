import { OnshapeFeatureId } from "@t3tools/contracts";

import type { TessellatedBody } from "../models/readTessellation.ts";
import { writeModelFile } from "../models/writeModelFile.ts";

export function strip(id: string, levels: number[], slope = 0): TessellatedBody {
  return {
    id,
    name: id,
    faces: [{ id, color: [10, 20, 30, 255] }],
    positions: levels.flatMap((z) => [0, z * slope, z, 0.1, z * slope, z]),
    normals: levels.flatMap(() => [0, -1, 0, 0, -1, 0]),
    indices: levels.slice(1).flatMap((_, i) => {
      const j = 2 * i;
      return [j, j + 1, j + 2, j + 2, j + 1, j + 3];
    }),
    faceVertexEnds: [levels.length * 2],
    faceEnds: [(levels.length - 1) * 6],
  };
}
export const withSeat = (seat: number, ...extra: TessellatedBody[]) =>
  writeModelFile(
    [
      strip("fixed", [0, 0.1]),
      strip("post", [0, 0.2, 0.95, 1]),
      strip("bar", [1, 1.1]),
      strip("cap", [Math.min(seat, 1), Math.max(seat, 1)]),
      ...extra,
    ],
    new Map(),
    { partColors: {}, solidParts: {}, faceFeatureIds: {} },
  );
export const model = (...extra: TessellatedBody[]) => withSeat(0.96, ...extra);
export const context = (target: number) => ({
  original: [
    { name: "height", value: "1 meter" },
    { name: "seat", value: "0.96 meter" },
  ],
  variables: [
    { name: "height", formula: target * 1000 + " mm", type: "LENGTH", shownAs: "height" },
    {
      name: "seat",
      formula: "floor(#height / (100 mm)) * 100 mm - 40 mm",
      type: "LENGTH",
      shownAs: "seat",
    },
  ],
  features: [
    {
      featureType: "cPlane",
      name: "plane",
      featureId: OnshapeFeatureId.make("plane"),
      parameters: [{ parameterId: "offset", expression: "#height" }],
    },
    {
      featureType: "extrude",
      name: "cap",
      featureId: OnshapeFeatureId.make("cap"),
      parameters: [{ parameterId: "depth", expression: "#height - #seat" }],
    },
  ],
});
