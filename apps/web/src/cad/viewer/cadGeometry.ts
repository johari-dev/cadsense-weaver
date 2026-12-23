import type { CadMesh, CadModelHeader, CadPart } from "@t3tools/contracts";

import { add, dot, subtract } from "./cadCamera";
import {
  CadViewerError,
  type CadPick,
  type CadPickMode,
  type CadSection,
  type Vec3,
} from "./cadViewerTypes";

/** "CADM" read as a little-endian integer. */
const MAGIC = 0x4d444143;
/** Triangles that share one bounding box when looking for what a ray hits. */
const CLUSTER = 64;

/** A model file's arrays, viewed in place, and what picking derives from them. */
export type CadGeometry = ReturnType<typeof readCadModel>;

/** Which part, or which face or edge of it by position in the part's ids. */
export interface CadEntity {
  readonly kind: CadPick["kind"];
  readonly part: number;
  readonly index: number;
}

/** Views the file's arrays without copying them. Throws if the bytes are not a model this build reads. */
export function readCadModel(bytes: ArrayBuffer) {
  if (bytes.byteLength < 8 || new DataView(bytes).getUint32(0, true) !== MAGIC)
    throw new CadViewerError({ reason: "invalid-model" });
  const headerLength = new DataView(bytes).getUint32(4, true);
  const header: CadModelHeader = JSON.parse(
    new TextDecoder().decode(new Uint8Array(bytes, 8, headerLength)),
  );
  if (header.formatVersion !== 1) throw new CadViewerError({ reason: "invalid-model" });
  const { sections } = header;
  const start = 8 + headerLength;
  const floats = (s: typeof sections.positions) =>
    new Float32Array(bytes, start + s.byteOffset, s.length);
  const integers = (s: typeof sections.positions) =>
    new Uint32Array(bytes, start + s.byteOffset, s.length);
  const center = middle(header.bounds);
  const diagonal = Math.hypot(...subtract(header.bounds.max, header.bounds.min)) || 1;
  return {
    header,
    center,
    diagonal,
    positions: floats(sections.positions),
    normals: new Int16Array(bytes, start + sections.normals.byteOffset, sections.normals.length),
    indices: integers(sections.indices),
    faceEnds: integers(sections.faceEnds),
    edgePoints: floats(sections.edgePoints),
    edgeEnds: integers(sections.edgeEnds),
    /** How far each part moves when fully exploded. */
    explodeOffsets: header.parts.map((part): Vec3 => {
      const offset = subtract(place(part, middle(header.meshes[part.mesh]!.bounds)), center);
      const length = Math.hypot(...offset);
      // The fixed share separates parts that sit close together, such as a bearing on its shaft.
      return add([0, 0, 0], offset, length > 1e-9 ? 0.8 + (diagonal * 0.2) / length : 0);
    }),
    // Built the first time a ray reaches a mesh.
    triangleBoxes: new Map<number, Float32Array>(),
    edgeBoxes: new Map<number, Float32Array>(),
  };
}

const middle = ({ min, max }: CadModelHeader["bounds"]): Vec3 => [
  (min[0] + max[0]) / 2,
  (min[1] + max[1]) / 2,
  (min[2] + max[2]) / 2,
];

/** From a mesh's own space to the Part Studio's. */
function place({ transform: m }: CadPart, [x, y, z]: Vec3): Vec3 {
  return [
    m[0]! * x + m[4]! * y + m[8]! * z + m[12]!,
    m[1]! * x + m[5]! * y + m[9]! * z + m[13]!,
    m[2]! * x + m[6]! * y + m[10]! * z + m[14]!,
  ];
}

/** Undoes the rotation of `place`, which is all a direction needs. */
const unrotate = ({ transform: m }: CadPart, [x, y, z]: Vec3): Vec3 => [
  m[0]! * x + m[1]! * y + m[2]! * z,
  m[4]! * x + m[5]! * y + m[6]! * z,
  m[8]! * x + m[9]! * y + m[10]! * z,
];

/** Every corner of every part's box, for fitting the camera. */
export function* partCorners(geometry: CadGeometry, explode: number): Generator<Vec3> {
  for (const [index, part] of geometry.header.parts.entries()) {
    const { min, max } = geometry.header.meshes[part.mesh]!.bounds;
    for (const x of [min[0], max[0]])
      for (const y of [min[1], max[1]])
        for (const z of [min[2], max[2]])
          yield add(place(part, [x, y, z]), geometry.explodeOffsets[index]!, explode);
  }
}

/** Where an entity's numbers are, from the start of the mesh's own run of indices or points. */
export function entityRange(geometry: CadGeometry, { kind, part, index }: CadEntity) {
  const mesh = geometry.header.meshes[geometry.header.parts[part]!.mesh]!;
  if (kind === "part") return { start: 0, end: mesh.indices.count };
  const [ends, run] =
    kind === "face" ? [geometry.faceEnds, mesh.faces] : [geometry.edgeEnds, mesh.edges];
  return {
    start: index === 0 ? 0 : ends[run.start + index - 1]!,
    end: ends[run.start + index]!,
  };
}

export function findEntities(geometry: CadGeometry, ids: ReadonlyArray<string>): Array<CadEntity> {
  const wanted = new Set(ids);
  if (wanted.size === 0) return [];
  return geometry.header.parts.flatMap(({ partId, faceIds, edgeIds }, part) => [
    ...(wanted.has(partId) ? [{ kind: "part" as const, part, index: 0 }] : []),
    ...faceIds.flatMap((id, index) =>
      wanted.has(id) ? [{ kind: "face" as const, part, index }] : [],
    ),
    ...edgeIds.flatMap((id, index) =>
      wanted.has(id) ? [{ kind: "edge" as const, part, index }] : [],
    ),
  ]);
}

interface Ray {
  readonly origin: Vec3;
  /** Unit length. */
  readonly direction: Vec3;
}

export interface CadHit {
  readonly entity: CadEntity;
  readonly pick: CadPick;
  /** From the ray's origin. */
  readonly depth: number;
}

/**
 * What a ray meets first in the view as drawn. `edgeReach` is how far from an edge still counts as
 * on it, per unit of depth.
 */
export function pickModel(
  geometry: CadGeometry,
  ray: Ray,
  view: {
    readonly mode: CadPickMode;
    readonly explode: number;
    readonly section: CadSection | null;
    readonly edgeReach: number;
  },
): CadHit | null {
  const { parts, meshes } = geometry.header;
  // The stretch of the ray that a section leaves visible.
  let [near, far] = [0, Infinity];
  if (view.section) {
    const slope = dot(view.section.normal, ray.direction);
    const gap = view.section.offset - dot(view.section.normal, ray.origin);
    if (slope > 0) far = gap / slope;
    else if (slope < 0) near = Math.max(0, gap / slope);
    else if (gap < 0) return null;
  }

  const local = (index: number): Ray => {
    const part = parts[index]!;
    const moved = add(ray.origin, geometry.explodeOffsets[index]!, -view.explode);
    const [x, y, z] = [part.transform[12]!, part.transform[13]!, part.transform[14]!];
    return {
      origin: unrotate(part, subtract(moved, [x, y, z])),
      direction: unrotate(part, ray.direction),
    };
  };
  const reach = view.mode === "geometry" ? view.edgeReach : 0;
  // Grown by the edge reach, so an edge can be picked from just outside its part.
  const candidates = parts
    .flatMap((part, index) => {
      const { min, max } = meshes[part.mesh]!.bounds;
      const { origin, direction } = local(index);
      const pad = reach * Math.hypot(...subtract(origin, middle({ min, max })));
      const enter = enterBox([...min, ...max], 0, pad, origin, direction, near, far);
      return enter === null ? [] : [{ index, enter, origin, direction }];
    })
    .sort((a, b) => a.enter - b.enter);

  let surface: { part: number; triangle: number; depth: number; back: boolean } | null = null;
  for (const { index, enter, origin, direction } of candidates) {
    if (surface && enter > surface.depth) break;
    const hit = hitMesh(
      geometry,
      parts[index]!.mesh,
      origin,
      direction,
      near,
      surface?.depth ?? far,
    );
    if (hit) surface = { part: index, ...hit };
  }

  const answer = (entity: CadEntity, depth: number, onEdge?: Vec3): CadHit => {
    const part = parts[entity.part]!;
    const point = onEdge
      ? place(part, onEdge)
      : add(
          add(ray.origin, ray.direction, depth),
          geometry.explodeOffsets[entity.part]!,
          -view.explode,
        );
    const id =
      entity.kind === "part"
        ? part.partId
        : (entity.kind === "face" ? part.faceIds : part.edgeIds)[entity.index]!;
    return { entity, depth, pick: { kind: entity.kind, id, partId: part.partId, point } };
  };

  if (view.mode === "geometry") {
    let best: ({ part: number } & NonNullable<ReturnType<typeof hitEdges>>) | null = null;
    for (const { index, origin, direction } of candidates) {
      // An edge of the surface under the pointer can be a little behind the point under it.
      const limit = surface ? Math.min(far, surface.depth * (1 + 4 * reach)) : far;
      const hit = hitEdges(geometry, parts[index]!.mesh, origin, direction, near, limit, reach);
      if (hit && (!best || hit.off < best.off)) best = { part: index, ...hit };
    }
    if (best)
      return answer({ kind: "edge", part: best.part, index: best.edge }, best.depth, best.point);
  }
  if (!surface) return null;
  // Meeting the inside of a cut part means the ray came in through its cut face, which has no id.
  if (view.section && near > 0 && surface.back)
    return answer({ kind: "part", part: surface.part, index: 0 }, near);
  if (view.mode === "part")
    return answer({ kind: "part", part: surface.part, index: 0 }, surface.depth);
  const { faces } = meshes[parts[surface.part]!.mesh]!;
  let [low, high] = [0, faces.count - 1];
  while (low < high) {
    const half = (low + high) >> 1;
    if (geometry.faceEnds[faces.start + half]! > surface.triangle * 3) high = half;
    else low = half + 1;
  }
  return answer({ kind: "face", part: surface.part, index: low }, surface.depth);
}

/** Where a ray enters a box grown by `pad`, if it does so between `near` and `far`. */
function enterBox(
  boxes: ArrayLike<number>,
  at: number,
  pad: number,
  origin: Vec3,
  direction: Vec3,
  near: number,
  far: number,
): number | null {
  for (let axis = 0; axis < 3; axis++) {
    const inverse = 1 / direction[axis]!;
    const a = (boxes[at + axis]! - pad - origin[axis]!) * inverse;
    const b = (boxes[at + axis + 3]! + pad - origin[axis]!) * inverse;
    // A ray along a side of the box gives NaN, which these comparisons ignore.
    if (Math.min(a, b) > near) near = Math.min(a, b);
    if (Math.max(a, b) < far) far = Math.max(a, b);
  }
  return near <= far ? near : null;
}

/** Boxes, as min then max, around runs of points. `runs` calls back with each point's offset. */
function boundRuns(
  points: Float32Array,
  count: number,
  runs: (index: number, include: (at: number) => void) => void,
) {
  const boxes = new Float32Array(count * 6);
  for (let index = 0; index < count; index++) {
    const box = index * 6;
    boxes.fill(Infinity, box, box + 3).fill(-Infinity, box + 3, box + 6);
    runs(index, (at) => {
      for (let axis = 0; axis < 3; axis++) {
        const value = points[at + axis]!;
        if (value < boxes[box + axis]!) boxes[box + axis] = value;
        if (value > boxes[box + axis + 3]!) boxes[box + axis + 3] = value;
      }
    });
  }
  return boxes;
}

function cached(
  cache: Map<number, Float32Array>,
  meshIndex: number,
  build: () => Float32Array,
): Float32Array {
  let boxes = cache.get(meshIndex);
  if (!boxes) cache.set(meshIndex, (boxes = build()));
  return boxes;
}

function hitMesh(
  { header, positions, indices, triangleBoxes }: CadGeometry,
  meshIndex: number,
  origin: Vec3,
  direction: Vec3,
  near: number,
  far: number,
) {
  const mesh = header.meshes[meshIndex]!;
  const triangles = mesh.indices.count / 3;
  const base = mesh.positions.start;
  const boxes = cached(triangleBoxes, meshIndex, () =>
    boundRuns(positions, Math.ceil(triangles / CLUSTER), (cluster, include) => {
      const end = Math.min(mesh.indices.count, (cluster + 1) * CLUSTER * 3);
      for (let i = cluster * CLUSTER * 3; i < end; i++)
        include(base + indices[mesh.indices.start + i]! * 3);
    }),
  );
  const [ox, oy, oz] = origin;
  const [dx, dy, dz] = direction;
  let hit: { triangle: number; depth: number; back: boolean } | null = null;
  for (let cluster = 0; cluster * CLUSTER < triangles; cluster++) {
    if (enterBox(boxes, cluster * 6, 0, origin, direction, near, far) === null) continue;
    const end = Math.min(triangles, (cluster + 1) * CLUSTER);
    for (let triangle = cluster * CLUSTER; triangle < end; triangle++) {
      // Moller and Trumbore's ray and triangle test.
      const i = mesh.indices.start + triangle * 3;
      const a = base + indices[i]! * 3;
      const b = base + indices[i + 1]! * 3;
      const c = base + indices[i + 2]! * 3;
      const ax = positions[a]!;
      const ay = positions[a + 1]!;
      const az = positions[a + 2]!;
      const ux = positions[b]! - ax;
      const uy = positions[b + 1]! - ay;
      const uz = positions[b + 2]! - az;
      const vx = positions[c]! - ax;
      const vy = positions[c + 1]! - ay;
      const vz = positions[c + 2]! - az;
      const px = dy * vz - dz * vy;
      const py = dz * vx - dx * vz;
      const pz = dx * vy - dy * vx;
      const determinant = ux * px + uy * py + uz * pz;
      if (determinant === 0) continue;
      const tx = ox - ax;
      const ty = oy - ay;
      const tz = oz - az;
      const u = (tx * px + ty * py + tz * pz) / determinant;
      if (u < 0 || u > 1) continue;
      const qx = ty * uz - tz * uy;
      const qy = tz * ux - tx * uz;
      const qz = tx * uy - ty * ux;
      const v = (dx * qx + dy * qy + dz * qz) / determinant;
      if (v < 0 || u + v > 1) continue;
      const depth = (vx * qx + vy * qy + vz * qz) / determinant;
      if (depth < near || depth > far) continue;
      far = depth;
      hit = { triangle, depth, back: determinant < 0 };
    }
  }
  return hit;
}

/** The edge that passes closest to the ray on screen, within `reach` per unit of depth, and where. */
function hitEdges(
  { header, edgePoints, edgeEnds, edgeBoxes }: CadGeometry,
  meshIndex: number,
  origin: Vec3,
  direction: Vec3,
  near: number,
  far: number,
  reach: number,
) {
  const mesh = header.meshes[meshIndex]!;
  const pointsOf = (edge: number) => [
    mesh.edgePoints.start + (edge === 0 ? 0 : edgeEnds[mesh.edges.start + edge - 1]!) * 3,
    mesh.edgePoints.start + edgeEnds[mesh.edges.start + edge]! * 3,
  ];
  const boxes = cached(edgeBoxes, meshIndex, () =>
    boundRuns(edgePoints, mesh.edges.count, (edge, include) => {
      const [start, end] = pointsOf(edge);
      for (let at = start!; at < end!; at += 3) include(at);
    }),
  );
  // The box test needs one distance for the whole mesh, so it uses the far side.
  const pad =
    reach *
    (Math.hypot(...subtract(origin, middle(mesh.bounds))) +
      Math.hypot(...subtract(mesh.bounds.max, mesh.bounds.min)) / 2);
  const point = (at: number): Vec3 => [edgePoints[at]!, edgePoints[at + 1]!, edgePoints[at + 2]!];
  let best: { edge: number; depth: number; off: number; point: Vec3 } | null = null;
  for (let edge = 0; edge < mesh.edges.count; edge++) {
    if (enterBox(boxes, edge * 6, pad, origin, direction, near, far) === null) continue;
    const [start, end] = pointsOf(edge);
    for (let at = start!; at + 3 < end!; at += 3) {
      const from = subtract(point(at), origin);
      const along = subtract(point(at + 3), point(at));
      const slope = dot(along, direction);
      const spread = dot(along, along) - slope * slope;
      const share =
        spread > 1e-18
          ? Math.min(1, Math.max(0, (slope * dot(direction, from) - dot(along, from)) / spread))
          : 0;
      const nearest = add(from, along, share);
      const depth = dot(nearest, direction);
      if (depth < near || depth > far || depth <= 0) continue;
      const off = Math.hypot(...add(nearest, direction, -depth)) / depth;
      if (off <= reach && (!best || off < best.off))
        best = { edge, depth, off, point: add(point(at), along, share) };
    }
  }
  return best;
}

/** Coordinates of every point an entity draws, assembled: three points per triangle or an edge's polyline. */
export function entityPoints(geometry: CadGeometry, entity: CadEntity): Float64Array {
  const part = geometry.header.parts[entity.part]!;
  const mesh: CadMesh = geometry.header.meshes[part.mesh]!;
  const { start, end } = entityRange(geometry, entity);
  const points = new Float64Array((end - start) * 3);
  for (let i = start; i < end; i++) {
    const [source, at] =
      entity.kind === "edge"
        ? [geometry.edgePoints, mesh.edgePoints.start + i * 3]
        : [
            geometry.positions,
            mesh.positions.start + geometry.indices[mesh.indices.start + i]! * 3,
          ];
    points.set(place(part, [source[at]!, source[at + 1]!, source[at + 2]!]), (i - start) * 3);
  }
  return points;
}
