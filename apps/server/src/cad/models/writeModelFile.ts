import type {
  CadColor,
  CadMesh,
  CadModelHeader,
  CadPart,
  OnshapeFeatureId,
} from "@t3tools/contracts";

import {
  createMeshMatcher,
  farther,
  fingerprint,
  NORMAL_TOLERANCE,
  type Placement,
  type Shape,
  vectorAt,
} from "./meshMatching.ts";
import { edgesFromFaces, type TessellatedBody, type TessellatedEdges } from "./readTessellation.ts";

/** For a part whose color Onshape chose and we were not told. */
const DEFAULT_COLOR: CadColor = [184, 184, 184, 255];

/**
 * Joins vertices of a face that are the same but for rounding, which Onshape lists twice in some
 * copies of a part and once in others, and finds which vertices of different faces share a point.
 */
function shapeOf(body: TessellatedBody, edges: TessellatedEdges): Shape {
  const points: Array<number> = [];
  const vertexPoints: Array<number> = [];
  const normals: Array<number> = [];
  const faceVertexEnds: Array<number> = [];
  const pointAt = new Map<string, number>();
  const joined: Array<number> = [];
  let source = 0;
  for (const sourceEnd of body.faceVertexEnds) {
    const verticesAt = new Map<number, Array<number>>();
    for (; source < sourceEnd; source += 1) {
      const [x, y, z] = vectorAt(body.positions, source);
      const key = `${x},${y},${z}`;
      let point = pointAt.get(key);
      if (point === undefined) {
        point = points.length / 3;
        pointAt.set(key, point);
        points.push(x, y, z);
      }
      const normal = vectorAt(body.normals, source);
      const here = verticesAt.get(point) ?? [];
      let vertex = here.find(
        (other) => !farther(vectorAt(normals, other), normal, NORMAL_TOLERANCE),
      );
      if (vertex === undefined) {
        vertex = vertexPoints.length;
        vertexPoints.push(point);
        normals.push(...normal);
        here.push(vertex);
        verticesAt.set(point, here);
      }
      joined.push(vertex);
    }
    faceVertexEnds.push(vertexPoints.length);
  }
  return {
    points,
    vertexPoints,
    normals,
    faceVertexEnds,
    indices: body.indices.map((vertex) => joined[vertex]!),
    faceEnds: body.faceEnds,
    edgePoints: edges.points,
    edgeEnds: edges.ends,
  };
}

const sameColor = (a: CadColor, b: CadColor) => a.every((channel, at) => channel === b[at]);
const WHITE: CadColor = [255, 255, 255, 255];

/**
 * A body's own color, and which of its faces show another. In Onshape's glTF an unpainted face has
 * its part's color, or white if nobody chose one. So white is paint only on a part with a color.
 */
function colorsOf({ faces }: TessellatedBody, partColor: CadColor | undefined) {
  const counts = new Map<string, { readonly color: CadColor; count: number }>();
  for (const { color } of faces) {
    const entry = counts.get(color.join()) ?? { color, count: 0 };
    entry.count += 1;
    counts.set(color.join(), entry);
  }
  const common = [...counts.values()].toSorted((a, b) => b.count - a.count)[0]?.color ?? WHITE;
  const isChosen = partColor
    ? faces.some((face) => sameColor(face.color, partColor))
    : !sameColor(common, WHITE);
  const color = partColor ?? (isChosen ? common : DEFAULT_COLOR);
  const isPainted = (face: CadColor) =>
    !sameColor(face, color) && (isChosen || !sameColor(face, WHITE));
  return { color, isPainted };
}

interface Box {
  readonly min: [number, number, number];
  readonly max: [number, number, number];
}

function grow(box: Box | null, positions: ReadonlyArray<number>): Box {
  const { min, max } = box ?? {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  };
  for (let index = 0; index < positions.length; index += 1) {
    const axis = (index % 3) as 0 | 1 | 2;
    min[axis] = Math.min(min[axis], positions[index]!);
    max[axis] = Math.max(max[axis], positions[index]!);
  }
  return { min, max };
}

interface SharedMesh {
  readonly shape: Shape;
  /** Moved to the origin in the file, where 32-bit floats are most precise. */
  readonly center: readonly [number, number, number];
  readonly mesh: number;
}

const UNMOVED: Pick<Placement, "rotation" | "translation"> = {
  rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  translation: [0, 0, 0],
};

function transformOf(
  [x, y, z]: SharedMesh["center"],
  { rotation: r, translation }: Pick<Placement, "rotation" | "translation">,
) {
  const moved = (row: 0 | 1 | 2) =>
    r[row]! * x + r[3 + row]! * y + r[6 + row]! * z + translation[row];
  return [
    [r[0]!, r[1]!, r[2]!, 0],
    [r[3]!, r[4]!, r[5]!, 0],
    [r[6]!, r[7]!, r[8]!, 0],
    [moved(0), moved(1), moved(2), 1],
  ].flat();
}

/** What the geometry does not say, by part id and by face id. */
export interface ModelDetails {
  readonly bodyQueries?: CadModelHeader["bodyQueries"];
  readonly partColors: Readonly<Record<string, CadColor>>;
  /** Whether each part is a solid and not a surface. Unknown parts are left out. */
  readonly solidParts: Readonly<Record<string, boolean>>;
  readonly faceFeatureIds: Readonly<Record<string, ReadonlyArray<OnshapeFeatureId>>>;
}

/**
 * Builds the file described in `cadModel.ts` from one Part Studio at one microversion. The lines of a body
 * that has none in `edges` are worked out from its faces.
 */
export function writeModelFile(
  bodies: ReadonlyArray<TessellatedBody>,
  edges: ReadonlyMap<string, TessellatedEdges>,
  { partColors, solidParts, faceFeatureIds, bodyQueries }: ModelDetails,
): Uint8Array {
  const parts: Array<CadPart> = [];
  const meshes: Array<SharedMesh> = [];
  const matcher = createMeshMatcher<SharedMesh>();
  let bounds: Box | null = null;

  // Onshape lists the same bodies in another order each time. Sorted, the same model is always the
  // same file, which is what tells clients that nothing changed.
  for (const body of bodies.toSorted((a, b) => (a.id < b.id ? -1 : 1))) {
    const told = edges.get(body.id);
    const areTold = told !== undefined && told.ids.length > 0;
    const bodyEdges = areTold ? told : edgesFromFaces(body);
    const shape = shapeOf(body, bodyEdges);
    bounds = grow(bounds, shape.points);

    // Edges that come from the faces can start elsewhere in a copy, and say nothing that those do not.
    const known = fingerprint(areTold ? shape : { ...shape, edgePoints: [], edgeEnds: [] });
    const match = matcher.find(known);
    let shared = match?.mesh;
    if (shared === undefined) {
      const { min, max } = grow(null, shape.points);
      shared = {
        shape,
        center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
        mesh: meshes.length,
      };
      meshes.push(shared);
      matcher.add(known, shared);
    }
    // The mesh fixes the order of faces and edges; a copy's own ids and colors follow it.
    const faces = match ? match.placement.faces.map((index) => body.faces[index]!) : body.faces;
    const toldIds = match
      ? match.placement.edges.map((index) => bodyEdges.ids[index]!)
      : bodyEdges.ids;
    const edgeIds = areTold ? toldIds : shared.shape.edgeEnds.map(() => "");

    const { color, isPainted } = colorsOf(body, partColors[body.id]);
    const isSolid = solidParts[body.id];
    parts.push({
      partId: body.id,
      name: body.name,
      mesh: shared.mesh,
      transform: transformOf(shared.center, match?.placement ?? UNMOVED),
      color,
      ...(isSolid !== undefined && { isSolid }),
      faceColors: faces.flatMap((entry, face) =>
        isPainted(entry.color) ? [{ face, color: entry.color }] : [],
      ),
      faceIds: faces.map(({ id }) => id),
      faceFeatureIds: faces.map(({ id }) => faceFeatureIds[id] ?? []),
      edgeIds,
    });
  }

  return layOut(parts, meshes, bounds ?? { min: [0, 0, 0], max: [0, 0, 0] }, bodyQueries);
}

function layOut(
  parts: ReadonlyArray<CadPart>,
  shared: ReadonlyArray<SharedMesh>,
  bounds: Box,
  bodyQueries: CadModelHeader["bodyQueries"],
): Uint8Array {
  const total = (key: keyof Shape) =>
    shared.reduce((length, { shape }) => length + shape[key].length, 0);
  let byteOffset = 0;
  const section = (length: number, bytesPerNumber: number) => {
    const start = byteOffset;
    byteOffset += length * bytesPerNumber;
    return { byteOffset: start, length };
  };
  const sections = {
    positions: section(total("vertexPoints") * 3, 4),
    normals: section(total("vertexPoints") * 4, 2),
    indices: section(total("indices"), 4),
    faceEnds: section(total("faceEnds"), 4),
    edgePoints: section(total("edgePoints"), 4),
    edgeEnds: section(total("edgeEnds"), 4),
  };

  const next = { positions: 0, indices: 0, faceEnds: 0, edgePoints: 0, edgeEnds: 0 };
  const range = (key: keyof typeof next, count: number) => {
    const start = next[key];
    next[key] += count;
    return { start, count };
  };
  const meshes = shared.map(({ shape, center }): CadMesh => {
    const { min, max } = grow(null, shape.points);
    return {
      positions: range("positions", shape.vertexPoints.length * 3),
      indices: range("indices", shape.indices.length),
      faces: range("faceEnds", shape.faceEnds.length),
      edgePoints: range("edgePoints", shape.edgePoints.length),
      edges: range("edgeEnds", shape.edgeEnds.length),
      bounds: {
        min: [min[0] - center[0], min[1] - center[1], min[2] - center[2]],
        max: [max[0] - center[0], max[1] - center[1], max[2] - center[2]],
      },
    };
  });
  const header: CadModelHeader = {
    formatVersion: 1,
    bounds,
    meshes,
    parts,
    sections,
    ...(bodyQueries && { bodyQueries }),
  };
  const json = Buffer.from(JSON.stringify(header));
  const headerLength = Math.ceil(json.length / 4) * 4;
  const start = 8 + headerLength;

  // Typed arrays write in the machine's byte order; every platform we ship on is little-endian.
  const file = new Uint8Array(start + byteOffset);
  file.set(Buffer.from("CADM"));
  new DataView(file.buffer).setUint32(4, headerLength, true);
  file.fill(0x20, 8, start);
  file.set(json, 8);
  const floats = (at: { readonly byteOffset: number; readonly length: number }) =>
    new Float32Array(file.buffer, start + at.byteOffset, at.length);
  const integers = (at: { readonly byteOffset: number; readonly length: number }) =>
    new Uint32Array(file.buffer, start + at.byteOffset, at.length);
  const positions = floats(sections.positions);
  const edgePoints = floats(sections.edgePoints);
  const normals = new Int16Array(
    file.buffer,
    start + sections.normals.byteOffset,
    sections.normals.length,
  );
  const indices = integers(sections.indices);
  const faceEnds = integers(sections.faceEnds);
  const edgeEnds = integers(sections.edgeEnds);
  for (const [index, { shape, center }] of shared.entries()) {
    const mesh = meshes[index]!;
    const centered = (value: number, at: number) => value - center[(at % 3) as 0 | 1 | 2];
    let position = mesh.positions.start;
    for (const point of shape.vertexPoints) {
      for (let axis = 0; axis < 3; axis += 1) {
        positions[position++] = centered(shape.points[point * 3 + axis]!, axis);
      }
    }
    edgePoints.set(shape.edgePoints.map(centered), mesh.edgePoints.start);
    let normal = (mesh.positions.start / 3) * 4;
    for (let at = 0; at < shape.normals.length; at += 3, normal += 4) {
      for (let axis = 0; axis < 3; axis += 1) {
        normals[normal + axis] = Math.round(
          Math.min(1, Math.max(-1, shape.normals[at + axis]!)) * 32_767,
        );
      }
    }
    indices.set(shape.indices, mesh.indices.start);
    faceEnds.set(shape.faceEnds, mesh.faces.start);
    edgeEnds.set(shape.edgeEnds, mesh.edges.start);
  }
  return file;
}
