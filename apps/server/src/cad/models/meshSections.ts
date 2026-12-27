import type { CadMesh, CadModelHeader } from "@t3tools/contracts";

/** What each section of a model file holds, and how it lies there. See `cadModel.ts`. */
export const SECTIONS = {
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
export type SectionName = keyof typeof SECTIONS;

/** A normal has four numbers where a position has three. */
export const spanOf = (name: SectionName, mesh: CadMesh) => {
  const { start, count } = mesh[SECTIONS[name].range];
  return name === "normals" ? { start: (start / 3) * 4, count: (count / 3) * 4 } : { start, count };
};
