import type { CadMesh, CadModelHeader, CadPart } from "@t3tools/contracts";

import { add, cross, dot, subtract } from "./cadCamera";
import {
  CadViewerError,
  type CadCrossing,
  type CadFeatureBounds,
  type CadFound,
  type CadPick,
  type CadPickMode,
  type Vec3,
} from "./cadViewerTypes";

/** "CADM" read as a little-endian integer. */
const MAGIC = 0x4d444143;
/** Triangles that share one bounding box when looking for what a ray hits. */
const CLUSTER = 64;
/** How far apart equal directions can be stored, in the file's units of 1/32767. */
const NORMAL_ROUNDING = 2;
/** A share of the distance to the eye, small enough to tell the sides of a thin plate apart. */
const SIGHT_SLACK = 2e-4;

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
  return describeModel(header, {
    positions: floats(sections.positions),
    normals: new Int16Array(bytes, start + sections.normals.byteOffset, sections.normals.length),
    indices: integers(sections.indices),
    faceEnds: integers(sections.faceEnds),
    edgePoints: floats(sections.edgePoints),
    edgeEnds: integers(sections.edgeEnds),
  });
}

interface ModelArrays {
  readonly positions: Float32Array<ArrayBuffer>;
  readonly normals: Int16Array<ArrayBuffer>;
  readonly indices: Uint32Array<ArrayBuffer>;
  readonly faceEnds: Uint32Array<ArrayBuffer>;
  readonly edgePoints: Float32Array<ArrayBuffer>;
  readonly edgeEnds: Uint32Array<ArrayBuffer>;
}

function describeModel(
  header: Pick<CadModelHeader, "bounds" | "meshes" | "parts">,
  arrays: ModelArrays,
) {
  const center = middle(header.bounds);
  const diagonal = Math.hypot(...subtract(header.bounds.max, header.bounds.min)) || 1;
  return {
    header,
    center,
    diagonal,
    ...arrays,
    /** How far each part moves when fully exploded. */
    explodeOffsets: header.parts.map((part): Vec3 => {
      const offset = subtract(place(part, middle(header.meshes[part.mesh]!.bounds)), center);
      const length = Math.hypot(...offset);
      // The fixed share separates parts that sit close together, such as a bearing on its shaft.
      return add([0, 0, 0], offset, length > 1e-9 ? 0.8 + (diagonal * 0.2) / length : 0);
    }),
    /** Whether no face of a part can be seen. Its edges still can, because they are drawn regardless. */
    invisible: header.parts.map(({ mesh, color, faceColors }) => {
      const isPainted =
        new Set(faceColors.map(({ face }) => face)).size === header.meshes[mesh]!.faces.count;
      return (isPainted || color[3] === 0) && faceColors.every((paint) => paint.color[3] === 0);
    }),
    // Built the first time a ray reaches a mesh.
    triangleBoxes: new Map<number, Float32Array>(),
    edgeBoxes: new Map<number, Float32Array>(),
    // Built the first time a face is picked, by its place among all meshes' faces.
    flatNormals: new Map<number, Vec3 | null>(),
  };
}

/** One triangle with one edge, in a solid part and a see-through one: enough to use every way of drawing. */
export function sampleModel(): CadGeometry {
  const all = (count: number) => ({ start: 0, count });
  const bounds = { min: [0, 0, 0], max: [1, 1, 0] } as const;
  const part = (opacity: number): CadPart => ({
    partId: "",
    name: "",
    mesh: 0,
    transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    color: [128, 128, 128, opacity],
    faceColors: [],
    faceIds: [""],
    faceFeatureIds: [[]],
    edgeIds: [""],
  });
  const mesh: CadMesh = {
    positions: all(9),
    indices: all(3),
    faces: all(1),
    edgePoints: all(6),
    edges: all(1),
    bounds,
  };
  return describeModel(
    { bounds, meshes: [mesh], parts: [part(255), part(128)] },
    {
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      normals: new Int16Array([0, 0, 32767, 0, 0, 0, 32767, 0, 0, 0, 32767, 0]),
      indices: new Uint32Array([0, 1, 2]),
      faceEnds: new Uint32Array([3]),
      edgePoints: new Float32Array([0, 0, 0, 1, 0, 0]),
      edgeEnds: new Uint32Array([2]),
    },
  );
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

/** Only the rotation of `place`, which is all a direction needs. */
const rotate = ({ transform: m }: CadPart, [x, y, z]: Vec3): Vec3 => [
  m[0]! * x + m[4]! * y + m[8]! * z,
  m[1]! * x + m[5]! * y + m[9]! * z,
  m[2]! * x + m[6]! * y + m[10]! * z,
];

/** Undoes `rotate`. */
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

/** The parts, faces and edges with these ids, and the faces made by features with them. */
export function findEntities(geometry: CadGeometry, ids: ReadonlyArray<string>): Array<CadEntity> {
  const wanted = new Set(ids);
  if (wanted.size === 0) return [];
  return geometry.header.parts.flatMap(({ partId, faceIds, faceFeatureIds, edgeIds }, part) => [
    ...(wanted.has(partId) ? [{ kind: "part" as const, part, index: 0 }] : []),
    ...faceIds.flatMap((id, index) =>
      wanted.has(id) || faceFeatureIds[index]!.some((feature) => wanted.has(feature))
        ? [{ kind: "face" as const, part, index }]
        : [],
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
    readonly edgeReach: number;
  },
): CadHit | null {
  const { parts, meshes } = geometry.header;

  const local = (index: number, { origin, direction }: Ray): Ray => {
    const part = parts[index]!;
    const moved = add(origin, geometry.explodeOffsets[index]!, -view.explode);
    const [x, y, z] = [part.transform[12]!, part.transform[13]!, part.transform[14]!];
    return {
      origin: unrotate(part, subtract(moved, [x, y, z])),
      direction: unrotate(part, direction),
    };
  };
  const reach = view.mode === "geometry" ? view.edgeReach : 0;
  /** The parts whose boxes a ray meets up to a depth, nearest first. `pad` grows them per unit of depth. */
  const partsAlong = (along: Ray, to: number, pad: number) =>
    parts
      .flatMap((part, index) => {
        const { min, max } = meshes[part.mesh]!.bounds;
        const { origin, direction } = local(index, along);
        const grown = pad * Math.hypot(...subtract(origin, middle({ min, max })));
        const enter = enterBox([...min, ...max], 0, grown, origin, direction, to);
        return enter === null ? [] : [{ index, enter, origin, direction }];
      })
      .sort((a, b) => a.enter - b.enter);
  const firstSurface = (candidates: ReturnType<typeof partsAlong>, to: number) => {
    let first: ({ part: number } & NonNullable<ReturnType<typeof hitMesh>>) | null = null;
    for (const { index, enter, origin, direction } of candidates) {
      if (first && enter > first.depth) break;
      if (geometry.invisible[index]) continue;
      const { mesh } = parts[index]!;
      const hit = hitMesh(geometry, mesh, origin, direction, first?.depth ?? to);
      if (hit) first = { part: index, ...hit };
    }
    return first;
  };
  // Grown by the edge reach, so an edge can be picked from just outside its part.
  const candidates = partsAlong(ray, Infinity, reach);
  const surface = firstSurface(candidates, Infinity);
  /** Parts that hid a spot. They mostly hide the ones around it too, so they are asked first. */
  const hiding = new Set<number>();
  /** Whether nothing hides a spot on an edge, as the top of a thin plate hides the edges below it. */
  const inSight = (spot: Vec3) => {
    const offset = subtract(spot, ray.origin);
    const distance = Math.hypot(...offset);
    const toEdge: Ray = { origin: ray.origin, direction: add([0, 0, 0], offset, 1 / distance) };
    // Its own faces can seem to be slightly in front of an edge.
    const end = distance * (1 - SIGHT_SLACK);
    for (const index of hiding) {
      const { origin, direction } = local(index, toEdge);
      if (hitMesh(geometry, parts[index]!.mesh, origin, direction, end)) return false;
    }
    const hides = firstSurface(partsAlong(toEdge, end, 0), end);
    if (hides) hiding.add(hides.part);
    return hides === null;
  };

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
    const face = entity.kind === "face" ? entity.index : null;
    const normal = face === null ? null : flatNormal(geometry, part.mesh, face);
    const pick: CadPick = {
      kind: entity.kind,
      id,
      partId: part.partId,
      point,
      normal: normal && rotate(part, normal),
      featureIds: face === null ? [] : part.faceFeatureIds[face]!,
    };
    return { entity, depth, pick };
  };

  if (view.mode === "geometry") {
    // An edge of the surface under the pointer can be a little behind the point under it.
    const limit = (surface?.depth ?? Infinity) * (1 + 4 * reach);
    const found = candidates
      .flatMap(({ index, origin, direction }) => {
        const { mesh } = parts[index]!;
        return hitEdges(geometry, mesh, origin, direction, limit, reach).map((hit) => ({
          ...hit,
          part: index,
        }));
      })
      .sort((a, b) => a.off - b.off);
    for (const hit of found) {
      const spot = add(
        place(parts[hit.part]!, hit.point),
        geometry.explodeOffsets[hit.part]!,
        view.explode,
      );
      if (inSight(spot))
        return answer({ kind: "edge", part: hit.part, index: hit.edge }, hit.depth, hit.point);
    }
  }
  if (!surface) return null;
  if (view.mode === "part")
    return answer({ kind: "part", part: surface.part, index: 0 }, surface.depth);
  const { faces } = meshes[parts[surface.part]!.mesh]!;
  const index = runOf(geometry.faceEnds, faces, surface.triangle * 3);
  return answer({ kind: "face", part: surface.part, index }, surface.depth);
}

/** Where a ray enters a box grown by `pad`, if it does so before `far`. */
function enterBox(
  boxes: ArrayLike<number>,
  at: number,
  pad: number,
  origin: Vec3,
  direction: Vec3,
  far: number,
): number | null {
  let near = 0;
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

/**
 * How far beside a triangle a ray still meets it, as a share of its size. Without it, rounding can let a
 * ray through between two triangles that share a side.
 */
const SHARED_SIDE = 1e-9;

/** The first triangle a ray meets up to `far`, or with `all`, every one of them. */
function hitMesh(
  { header, positions, indices, triangleBoxes }: CadGeometry,
  meshIndex: number,
  origin: Vec3,
  direction: Vec3,
  far: number,
  all?: Array<CadCrossing>,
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
  let hit: { triangle: number; depth: number } | null = null;
  for (let cluster = 0; cluster * CLUSTER < triangles; cluster++) {
    if (enterBox(boxes, cluster * 6, 0, origin, direction, far) === null) continue;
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
      if (u < -SHARED_SIDE || u > 1 + SHARED_SIDE) continue;
      const qx = ty * uz - tz * uy;
      const qy = tz * ux - tx * uz;
      const qz = tx * uy - ty * ux;
      const v = (dx * qx + dy * qy + dz * qz) / determinant;
      if (v < -SHARED_SIDE || u + v > 1 + SHARED_SIDE) continue;
      const depth = (vx * qx + vy * qy + vz * qz) / determinant;
      if (depth < 0 || depth > far) continue;
      if (all) {
        all.push({ at: depth, enters: determinant > 0 });
        continue;
      }
      far = depth;
      hit = { triangle, depth };
    }
  }
  return hit;
}

/**
 * Where every segment of an edge comes closest to a ray on screen, if within `reach` per unit of depth.
 * All of them, because the closest can be hidden, as on the back of a round edge.
 */
function hitEdges(
  { header, edgePoints, edgeEnds, edgeBoxes }: CadGeometry,
  meshIndex: number,
  origin: Vec3,
  direction: Vec3,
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
  const hits: Array<{ edge: number; depth: number; off: number; point: Vec3 }> = [];
  for (let edge = 0; edge < mesh.edges.count; edge++) {
    if (enterBox(boxes, edge * 6, pad, origin, direction, far) === null) continue;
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
      if (depth <= 0 || depth > far) continue;
      const off = Math.hypot(...add(nearest, direction, -depth)) / depth;
      if (off <= reach) hits.push({ edge, depth, off, point: add(point(at), along, share) });
    }
  }
  return hits;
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

/** How far apart two triangles that share a side can seem to be crossed, as a share of the part's size. */
const SAME_CROSSING = 1e-6;

/** Where rays go through the surface of an assembled part, or null if there is no such part. */
export function partCrossings(
  geometry: CadGeometry,
  partId: string,
  rays: ReadonlyArray<{ readonly from: Vec3; readonly toward: Vec3 }>,
) {
  const part = geometry.header.parts.find((each) => each.partId === partId);
  if (!part) return null;
  const { min, max } = geometry.header.meshes[part.mesh]!.bounds;
  const same = Math.hypot(...subtract(max, min)) * SAME_CROSSING;
  const position: Vec3 = [part.transform[12]!, part.transform[13]!, part.transform[14]!];
  return rays.map(({ from, toward }) => {
    const crossings: Array<CadCrossing> = [];
    const origin = unrotate(part, subtract(from, position));
    hitMesh(geometry, part.mesh, origin, unrotate(part, toward), Infinity, crossings);
    crossings.sort((a, b) => a.at - b.at);
    // A ray through a side or corner meets every triangle there.
    return crossings.filter(
      ({ at, enters }, index) =>
        !crossings.slice(0, index).some((other) => other.enters === enters && at - other.at < same),
    );
  });
}

/**
 * The closed lines around an assembled flat face, the outer one first, or null if it has none. They are
 * the sides of triangles that no neighbor in the face shares.
 */
export function faceOutline(geometry: CadGeometry, faceId: string) {
  const { parts } = geometry.header;
  const part = parts.findIndex(({ faceIds }) => faceIds.includes(faceId));
  if (part < 0) return null;
  const index = parts[part]!.faceIds.indexOf(faceId);
  const normal = flatNormal(geometry, parts[part]!.mesh, index);
  if (!normal) return null;
  const flat = entityPoints(geometry, { kind: "face", part, index });
  const pointOf = new Map<string, Vec3>();
  const corner = (at: number) => {
    const point: Vec3 = [flat[at * 3]!, flat[at * 3 + 1]!, flat[at * 3 + 2]!];
    const key = point.join();
    pointOf.set(key, point);
    return key;
  };
  /** Where each side that is still alone leads. */
  const sides = new Map<string, Set<string>>();
  for (let at = 0; at * 3 < flat.length; at += 3) {
    const corners = [corner(at), corner(at + 1), corner(at + 2)];
    for (const [i, from] of corners.entries()) {
      const to = corners[(i + 1) % 3]!;
      if (from === to || sides.get(to)?.delete(from)) continue;
      sides.set(from, (sides.get(from) ?? new Set()).add(to));
    }
  }
  const loops: Array<{ points: Array<Vec3>; area: number }> = [];
  for (const start of sides.keys()) {
    const points: Array<Vec3> = [];
    let sum: Vec3 = [0, 0, 0];
    for (let from = start; sides.get(from)?.size;) {
      const [to, another] = sides.get(from)!;
      if (another !== undefined) return null;
      sides.get(from)!.clear();
      points.push(pointOf.get(from)!);
      sum = add(sum, cross(pointOf.get(from)!, pointOf.get(to!)!));
      from = to!;
      if (from !== start && !sides.get(from)?.size) return null;
    }
    if (points.length > 0) loops.push({ points, area: Math.hypot(...sum) });
  }
  if (loops.length === 0) return null;
  return loops.sort((a, b) => b.area - a.area).map(({ points }) => points);
}

/** Where the assembled faces that a feature made are, if it made any. */
export function featureBounds(geometry: CadGeometry, featureId: string): CadFeatureBounds | null {
  const partIds = new Set<string>();
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const [part, { partId, faceFeatureIds }] of geometry.header.parts.entries())
    for (const [index, makers] of faceFeatureIds.entries()) {
      if (!makers.some((maker) => maker === featureId)) continue;
      partIds.add(partId);
      const points = entityPoints(geometry, { kind: "face", part, index });
      for (let at = 0; at < points.length; at += 3)
        for (const axis of [0, 1, 2] as const) {
          min[axis] = Math.min(min[axis], points[at + axis]!);
          max[axis] = Math.max(max[axis], points[at + axis]!);
        }
    }
  return partIds.size > 0 ? { min, max, partIds: [...partIds] } : null;
}

/**
 * Which way a mesh's face points, out of the part, or null if it is not flat. The file has the
 * direction of Onshape's own surface at every corner, and on a flat face they are all the same.
 */
function flatNormal(geometry: CadGeometry, meshIndex: number, face: number): Vec3 | null {
  const { header, normals, indices, faceEnds, flatNormals } = geometry;
  const mesh = header.meshes[meshIndex]!;
  const key = mesh.faces.start + face;
  const known = flatNormals.get(key);
  if (known !== undefined) return known;

  const from = mesh.indices.start + (face === 0 ? 0 : faceEnds[key - 1]!);
  const to = mesh.indices.start + faceEnds[key]!;
  const stored = (corner: number): Vec3 => {
    const at = (mesh.positions.start / 3 + indices[corner]!) * 4;
    return [normals[at]!, normals[at + 1]!, normals[at + 2]!];
  };
  const first = stored(from);
  const length = Math.hypot(...first);
  let normal: Vec3 | null = length > 0 ? add([0, 0, 0], first, 1 / length) : null;
  for (let corner = from + 1; corner < to && normal; corner++)
    if (Math.hypot(...subtract(stored(corner), first)) > NORMAL_ROUNDING) normal = null;
  flatNormals.set(key, normal);
  return normal;
}

/** For each part, how many pixels show each corner of its mesh. */
type Corners = ReadonlyArray<{
  readonly part: number;
  readonly corners: ReadonlyMap<number, number>;
}>;

/** Hidden edges end at corners that are in sight, so a few pixels do not make an edge count. */
const EDGE_PIXELS = 4;

/**
 * The faces and edges that corners of the parts' meshes belong to, in the file's order. Edges come
 * from several looks at the same picture, and one look is enough to count.
 */
export function describeCorners(
  geometry: CadGeometry,
  { faces, edges }: { readonly faces: Corners; readonly edges: ReadonlyArray<Corners> },
): Array<CadFound> {
  const { parts, meshes } = geometry.header;
  /** Which face each corner of a mesh is in. Faces never share corners. */
  const faceOf = new Map<number, Uint32Array>();
  const facesOf = (meshIndex: number) => {
    let owners = faceOf.get(meshIndex);
    if (!owners) {
      const mesh = meshes[meshIndex]!;
      owners = new Uint32Array(mesh.positions.count / 3);
      let i = 0;
      for (let face = 0; face < mesh.faces.count; face++)
        for (const end = geometry.faceEnds[mesh.faces.start + face]!; i < end; i++)
          owners[geometry.indices[mesh.indices.start + i]!] = face;
      faceOf.set(meshIndex, owners);
    }
    return owners;
  };
  const found = parts.map(() => ({ faces: new Set<number>(), edges: new Set<number>() }));
  for (const { part, corners } of faces) {
    const owners = facesOf(parts[part]!.mesh);
    for (const corner of corners.keys()) found[part]!.faces.add(owners[corner]!);
  }
  for (const { part, corners } of edges.flat()) {
    const mesh = meshes[parts[part]!.mesh]!;
    const pixels = new Map<number, number>();
    for (const [corner, count] of corners) {
      const edge = runOf(geometry.edgeEnds, mesh.edges, corner);
      const total = (pixels.get(edge) ?? 0) + count;
      pixels.set(edge, total);
      if (total >= EDGE_PIXELS) found[part]!.edges.add(edge);
    }
  }
  const inOrder = (indices: Iterable<number>) => [...indices].sort((a, b) => a - b);
  return found.flatMap((inPart, index) => {
    const { partId, faceIds, faceFeatureIds, edgeIds } = parts[index]!;
    return [
      ...inOrder(inPart.faces).map((face) => ({
        kind: "face" as const,
        id: faceIds[face]!,
        partId,
        featureIds: faceFeatureIds[face]!,
      })),
      ...inOrder(inPart.edges).map((edge) => ({
        kind: "edge" as const,
        id: edgeIds[edge]!,
        partId,
        featureIds: [],
      })),
    ];
  });
}

/** Which of a mesh's faces or edges a place in its indices or points is in, given where each ends. */
function runOf(ends: Uint32Array, run: CadMesh["faces"], place: number) {
  let [low, high] = [0, run.count - 1];
  while (low < high) {
    const half = (low + high) >> 1;
    if (ends[run.start + half]! > place) high = half;
    else low = half + 1;
  }
  return low;
}
