import type { CadMesh, CadModelHeader, CadPart } from "@t3tools/contracts";

import { add, cameraFrame, cross, dot, subtract } from "./cadCamera";
import {
  CadViewerError,
  type CadCrossing,
  type CadFeatureBounds,
  type CadFound,
  type CadPick,
  type CadPickMode,
  type CadPlaces,
  type CadSection,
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

/** The header ends where the mesh arrays start. Only the prefix needs to be here. */
export function cadHeaderEnd(bytes: ArrayBuffer) {
  if (bytes.byteLength < 8 || new DataView(bytes).getUint32(0, true) !== MAGIC)
    throw new CadViewerError({ reason: "invalid-model" });
  return 8 + new DataView(bytes).getUint32(4, true);
}

export function readCadHeader(bytes: ArrayBuffer) {
  const start = cadHeaderEnd(bytes);
  const header: CadModelHeader = JSON.parse(
    new TextDecoder().decode(new Uint8Array(bytes, 8, start - 8)),
  );
  if (header.formatVersion !== 1) throw new CadViewerError({ reason: "invalid-model" });
  return { header, start };
}

/** Views the file's arrays without copying them. Throws if the bytes are not a model this build reads. */
export function readCadModel(bytes: ArrayBuffer) {
  const { header, start } = readCadHeader(bytes);
  const { sections } = header;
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
  const sizes = header.meshes.map(({ bounds }) => Math.hypot(...subtract(bounds.max, bounds.min)));
  const level = (part: number) => (header.parts[part]!.color[3] < 255 ? 1 : 0);
  const ranked = header.parts.map((_, part) => part);
  ranked.sort(
    (a, b) =>
      level(a) - level(b) || sizes[header.parts[b]!.mesh]! - sizes[header.parts[a]!.mesh]! || a - b,
  );
  const cutRanks = new Uint32Array(ranked.length);
  for (const [rank, part] of ranked.entries()) cutRanks[part] = rank;
  return {
    header,
    center,
    diagonal,
    ...arrays,
    /** How far each part moves when fully exploded. */
    explodeOffsets: header.parts.map((part) =>
      explodeOffset(part, header.meshes[part.mesh]!, center, diagonal),
    ),
    /** Whether no face of a part can be seen. Its edges still can, because they are drawn regardless. */
    invisible: header.parts.map(({ mesh, color, faceColors }) => {
      const isPainted =
        new Set(faceColors.map(({ face }) => face)).size === header.meshes[mesh]!.faces.count;
      return (isPainted || color[3] === 0) && faceColors.every((paint) => paint.color[3] === 0);
    }),
    /**
     * Of parts that overlap where a section cuts them, the highest shows: a see-through one, which is
     * drawn over the others, and otherwise the smallest.
     */
    cutRanks,
    // Built the first time a ray reaches a mesh.
    triangleBoxes: new Map<number, Float32Array>(),
    edgeBoxes: new Map<number, Float32Array>(),
    // Built the first time a face is picked, by its place among all meshes' faces.
    flatNormals: new Map<number, Vec3 | null>(),
  };
}

function explodeOffset(part: CadPart, mesh: CadMesh, center: Vec3, diagonal: number): Vec3 {
  const offset = subtract(place(part, middle(mesh.bounds)), center);
  const length = Math.hypot(...offset);
  // The fixed share separates parts that sit close together, such as a bearing on its shaft.
  return add([0, 0, 0], offset, length > 1e-9 ? 0.8 + (diagonal * 0.2) / length : 0);
}

/**
 * A model with some parts at other places than its file has them, by id. Gives `last`, or the file's
 * own, if nothing is anywhere else than there, and keeps the parts that did not move since. The center and
 * size stay the file's, so nothing that is measured by them jumps while a part is dragged.
 */
export function withPlaces(
  file: CadGeometry,
  places: CadPlaces | null,
  last: CadGeometry,
): CadGeometry {
  const { header, center, diagonal } = file;
  const explodeOffsets: Array<Vec3> = [];
  const parts = header.parts.map((part, index) => {
    const transform = places?.get(part.partId) ?? part.transform;
    for (const known of [last, file])
      if (known.header.parts[index]!.transform.every((value, i) => value === transform[i])) {
        explodeOffsets.push(known.explodeOffsets[index]!);
        return known.header.parts[index]!;
      }
    const moved = { ...part, transform };
    explodeOffsets.push(explodeOffset(moved, header.meshes[part.mesh]!, center, diagonal));
    return moved;
  });
  for (const known of [last, file])
    if (parts.every((part, index) => part === known.header.parts[index])) return known;
  const moved = { ...file, header: { ...header, parts }, explodeOffsets };
  const { min, max } = boxAround(partCorners(moved, 0));
  return { ...moved, header: { ...moved.header, bounds: { min, max } } };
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
    isSolid: true,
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

/** The corners of a part's box. */
export function* boxCorners(
  geometry: CadGeometry,
  index: number,
  explode: number,
): Generator<Vec3> {
  const part = geometry.header.parts[index]!;
  const { min, max } = geometry.header.meshes[part.mesh]!.bounds;
  for (const x of [min[0], max[0]])
    for (const y of [min[1], max[1]])
      for (const z of [min[2], max[2]])
        yield add(place(part, [x, y, z]), geometry.explodeOffsets[index]!, explode);
}

export function boxAround(points: Iterable<Vec3>) {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const point of points)
    for (const axis of [0, 1, 2] as const) {
      min[axis] = Math.min(min[axis], point[axis]);
      max[axis] = Math.max(max[axis], point[axis]);
    }
  const center: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  return { min, max, center, radius: Math.max(1e-6, Math.hypot(...subtract(max, min)) / 2) };
}

/** Every corner of every part's box, for fitting the camera. */
export function* partCorners(geometry: CadGeometry, explode: number): Generator<Vec3> {
  for (const index of geometry.header.parts.keys()) yield* boxCorners(geometry, index, explode);
}

/** Whether a section shows the inside of a part as solid, in the part's own color. */
const hasCutFace = ({ isSolid, color }: CadPart) => isSolid === true && color[3] > 0;

/** A part that a section goes through, and the rectangle on the plane around its cut face. */
export interface CadCut {
  readonly part: number;
  /** Along the two axes of the plane: from, from, to, to. */
  readonly area: readonly [number, number, number, number];
}

/**
 * The parts that a section goes through, in layers. No rectangles overlap within a layer, and where
 * two do overlap, the part that shows is in the later one.
 */
export function cutLayers(
  geometry: CadGeometry,
  explode: number,
  { normal, offset }: CadSection,
  wanted: (part: CadPart) => boolean,
) {
  const { right: across, up: along } = cameraFrame({
    target: geometry.center,
    azimuth: Math.atan2(normal[1], normal[0]),
    elevation: Math.atan2(normal[2], Math.hypot(normal[0], normal[1])),
    distance: 0,
  });
  const origin = add(geometry.center, normal, offset - dot(normal, geometry.center));
  const cuts = geometry.header.parts.flatMap((part, index): Array<CadCut> => {
    if (!hasCutFace(part) || !wanted(part)) return [];
    const corners = [...boxCorners(geometry, index, explode)].map((at) => subtract(at, origin));
    const reach = (axis: Vec3) => {
      const values = corners.map((corner) => dot(corner, axis));
      return [Math.min(...values), Math.max(...values)] as const;
    };
    const [below, above] = reach(normal);
    if (below >= 0 || above <= 0) return [];
    const [[left, right], [bottom, top]] = [reach(across), reach(along)];
    return [{ part: index, area: [left, bottom, right, top] }];
  });
  cuts.sort((a, b) => geometry.cutRanks[a.part]! - geometry.cutRanks[b.part]!);
  const layers: Array<Array<CadCut>> = [];
  for (const cut of cuts) {
    const [left, bottom, right, top] = cut.area;
    // Rounding must not make neighbors overlap, or a stack of plates would take a layer for each.
    const slack = (right - left + top - bottom) * 1e-4;
    const below = layers.findLastIndex((layer) =>
      layer.some(
        ({ area }) =>
          area[0] < right - slack &&
          area[2] > left + slack &&
          area[1] < top - slack &&
          area[3] > bottom + slack,
      ),
    );
    (layers[below + 1] ??= []).push(cut);
  }
  return { origin, across, along, layers };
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

/**
 * The parts, faces and edges with these ids, and the faces made by features with them. An empty id finds
 * nothing: it is that of every edge that Onshape did not name.
 */
export function findEntities(
  geometry: CadGeometry,
  ids: ReadonlyArray<string>,
  only?: string,
): Array<CadEntity> {
  const wanted = new Set(ids);
  wanted.delete("");
  if (wanted.size === 0) return [];
  return geometry.header.parts.flatMap(({ partId, faceIds, faceFeatureIds, edgeIds }, part) =>
    only !== undefined && partId !== only
      ? []
      : [
          ...(wanted.has(partId) ? [{ kind: "part" as const, part, index: 0 }] : []),
          ...faceIds.flatMap((id, index) =>
            wanted.has(id) || faceFeatureIds[index]!.some((feature) => wanted.has(feature))
              ? [{ kind: "face" as const, part, index }]
              : [],
          ),
          ...edgeIds.flatMap((id, index) =>
            wanted.has(id) ? [{ kind: "edge" as const, part, index }] : [],
          ),
        ],
  );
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
  /** Square to the surface at that spot, of length one, to either side. Null on an edge. */
  readonly square: Vec3 | null;
}

/**
 * What a ray meets first in the view as drawn. `edgeReach` is how far from an edge still counts as
 * on it, per unit of depth. With 0 there are only faces and cut faces.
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
  if (view.mode === "none") return null;
  const { parts, meshes } = geometry.header;
  const { near, far } = uncut(ray, view.section);

  const local = (index: number, { origin, direction }: Ray): Ray => {
    const part = parts[index]!;
    const moved = add(origin, geometry.explodeOffsets[index]!, -view.explode);
    const [x, y, z] = [part.transform[12]!, part.transform[13]!, part.transform[14]!];
    return {
      origin: unrotate(part, subtract(moved, [x, y, z])),
      direction: unrotate(part, direction),
    };
  };
  const geometryOf = (part: number) =>
    view.mode === "geometry" ||
    (typeof view.mode === "object" && view.mode.partId === parts[part]!.partId);
  const reach = view.mode === "part" ? 0 : view.edgeReach;
  /** The parts whose boxes a ray meets between two depths, nearest first. `pad` grows them per unit of depth. */
  const partsAlong = (along: Ray, from: number, to: number, pad: number) =>
    parts
      .flatMap((part, index) => {
        const { min, max } = meshes[part.mesh]!.bounds;
        const { origin, direction } = local(index, along);
        const grown = pad * Math.hypot(...subtract(origin, middle({ min, max })));
        const enter = enterBox([...min, ...max], 0, grown, origin, direction, from, to);
        return enter === null ? [] : [{ index, enter, origin, direction }];
      })
      .sort((a, b) => a.enter - b.enter);
  const firstSurface = (candidates: ReturnType<typeof partsAlong>, from: number, to: number) => {
    let first: ({ part: number } & NonNullable<ReturnType<typeof hitMesh>>) | null = null;
    for (const { index, enter, origin, direction } of candidates) {
      if (first && enter > first.depth) break;
      if (geometry.invisible[index]) continue;
      const { mesh } = parts[index]!;
      const hit = hitMesh(geometry, mesh, origin, direction, from, first?.depth ?? to);
      if (hit) first = { part: index, ...hit };
    }
    return first;
  };
  // Grown by the edge reach, so an edge can be picked from just outside its part.
  const candidates = partsAlong(ray, 0, Infinity, reach);
  const surface = firstSurface(candidates, near, far);
  /**
   * The part whose cut face covers a ray's spot at a depth: its first surface ahead is met from inside.
   * Asked of each part alone, because parts can touch or overlap. Of several, the one that shows.
   */
  const solidAt = (along: Ray, from: number) => {
    const { cutRanks } = geometry;
    let solid: number | null = null;
    for (const { index, enter, origin, direction } of partsAlong(along, from, Infinity, 0)) {
      // From here on the ray starts outside the box, so outside the part too.
      if (enter > from) break;
      if (!hasCutFace(parts[index]!)) continue;
      if (solid !== null && cutRanks[index]! < cutRanks[solid]!) continue;
      if (hitMesh(geometry, parts[index]!.mesh, origin, direction, from, Infinity)?.back)
        solid = index;
    }
    return solid;
  };
  // Where the ray meets the section inside a part, it meets that part's cut face.
  const cutPart = near > 0 ? solidAt(ray, near) : null;

  /** Parts that hid a spot. They mostly hide the ones around it too, so they are asked first. */
  const hiding = new Set<number>();
  /** Whether a spot on an edge is in the picture, not cut away or behind something. */
  const inSight = (spot: Vec3) => {
    const offset = subtract(spot, ray.origin);
    const distance = Math.hypot(...offset);
    // Its own faces can seem to be this far in front of an edge.
    const slack = distance * SIGHT_SLACK;
    const { section } = view;
    const toEdge: Ray = { origin: ray.origin, direction: add([0, 0, 0], offset, 1 / distance) };
    const start = uncut(toEdge, section).near;
    const end = distance - slack;
    for (const index of hiding) {
      const { origin, direction } = local(index, toEdge);
      if (hitMesh(geometry, parts[index]!.mesh, origin, direction, start, end)) return false;
    }
    const hides = firstSurface(partsAlong(toEdge, start, end, 0), start, end);
    if (hides) {
      hiding.add(hides.part);
      return false;
    }
    if (start === 0 || start >= end) return true;
    // Nothing is between the cut and the edge, unless it is the solid that the cut face covers.
    const back = add([0, 0, 0], toEdge.direction, -1);
    return solidAt({ origin: add(spot, back, slack), direction: back }, 0) === null;
  };

  const answer = (entity: CadEntity, depth: number, square: Vec3 | null, onEdge?: Vec3): CadHit => {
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
    return { entity, depth, square, pick };
  };

  // A direct hit on any other part wins over snapping to the edited part.
  // This includes both a shared seam and a part behind the silhouette.
  const direct = cutPart ?? surface?.part;
  if (reach > 0 && (direct === undefined || geometryOf(direct))) {
    // An edge of the surface under the pointer can be a little behind the point under it.
    const front = cutPart === null ? (surface?.depth ?? Infinity) : near;
    const limit = front * (1 + 4 * reach);
    const { section } = view;
    const found = candidates
      .flatMap(({ index, origin, direction }) => {
        if (!geometryOf(index)) return [];
        const part = parts[index]!;
        const from = place(part, [0, 0, 0]);
        const at = add(from, geometry.explodeOffsets[index]!, view.explode);
        const plane = section && {
          normal: unrotate(part, section.normal),
          offset: section.offset - dot(section.normal, at),
        };
        return hitEdges(geometry, part.mesh, origin, direction, plane, limit, reach).map((hit) => ({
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
        return answer(
          { kind: "edge", part: hit.part, index: hit.edge },
          hit.depth,
          null,
          hit.point,
        );
    }
  }
  if (!surface) return null;
  // A cut face has no id.
  if (cutPart !== null)
    return answer({ kind: "part", part: cutPart, index: 0 }, near, view.section!.normal);
  const square = triangleNormal(geometry, parts[surface.part]!, surface.triangle);
  if (!geometryOf(surface.part))
    return answer({ kind: "part", part: surface.part, index: 0 }, surface.depth, square);
  const { faces } = meshes[parts[surface.part]!.mesh]!;
  const index = runOf(geometry.faceEnds, faces, surface.triangle * 3);
  return answer({ kind: "face", part: surface.part, index }, surface.depth, square);
}

function triangleNormal({ header, positions, indices }: CadGeometry, part: CadPart, at: number) {
  const mesh = header.meshes[part.mesh]!;
  const corner = (i: number): Vec3 => {
    const from = mesh.positions.start + indices[mesh.indices.start + at * 3 + i]! * 3;
    return [positions[from]!, positions[from + 1]!, positions[from + 2]!];
  };
  const [a, b, c] = [corner(0), corner(1), corner(2)];
  const normal = cross(subtract(b, a), subtract(c, a));
  return rotate(part, add([0, 0, 0], normal, 1 / Math.hypot(...normal)));
}

/** The stretch of a ray that a section leaves visible, which is empty if `far` is before `near`. */
function uncut({ origin, direction }: Ray, section: CadSection | null) {
  if (!section) return { near: 0, far: Infinity };
  const slope = dot(section.normal, direction);
  const gap = section.offset - dot(section.normal, origin);
  if (slope > 0) return { near: 0, far: gap / slope };
  if (slope < 0) return { near: Math.max(0, gap / slope), far: Infinity };
  return { near: 0, far: gap < 0 ? -1 : Infinity };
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

function cached<Value>(cache: Map<number, Value>, meshIndex: number, build: () => Value): Value {
  let value = cache.get(meshIndex);
  if (value === undefined) cache.set(meshIndex, (value = build()));
  return value;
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
  near: number,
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
      if (u < -SHARED_SIDE || u > 1 + SHARED_SIDE) continue;
      const qx = ty * uz - tz * uy;
      const qy = tz * ux - tx * uz;
      const qz = tx * uy - ty * ux;
      const v = (dx * qx + dy * qy + dz * qz) / determinant;
      if (v < -SHARED_SIDE || u + v > 1 + SHARED_SIDE) continue;
      const depth = (vx * qx + vy * qy + vz * qz) / determinant;
      if (depth < near || depth > far) continue;
      if (all) {
        all.push({ at: depth, enters: determinant > 0 });
        continue;
      }
      far = depth;
      hit = { triangle, depth, back: determinant < 0 };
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
  /** In the mesh's own space. */
  section: CadSection | null,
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
    if (enterBox(boxes, edge * 6, pad, origin, direction, 0, far) === null) continue;
    const [start, end] = pointsOf(edge);
    for (let at = start!; at + 3 < end!; at += 3) {
      const from = subtract(point(at), origin);
      const along = subtract(point(at + 3), point(at));
      // What the section leaves of the segment.
      let [low, high] = [0, 1];
      if (section) {
        const over = dot(section.normal, point(at)) - section.offset;
        const change = dot(section.normal, along);
        if (Math.max(over, over + change) > 0) {
          if (Math.min(over, over + change) > 0) continue;
          if (change > 0) high = -over / change;
          else low = -over / change;
        }
      }
      const slope = dot(along, direction);
      const spread = dot(along, along) - slope * slope;
      const wanted =
        spread > 1e-18 ? (slope * dot(direction, from) - dot(along, from)) / spread : low;
      const share = Math.min(high, Math.max(low, wanted));
      const nearest = add(from, along, share);
      const depth = dot(nearest, direction);
      if (depth > far || depth <= 0) continue;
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
    hitMesh(geometry, part.mesh, origin, unrotate(part, toward), 0, Infinity, crossings);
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
export function faceOutline(geometry: CadGeometry, faceId: string, only?: string) {
  const { parts } = geometry.header;
  const part = parts.findIndex(
    ({ partId, faceIds }) => (only === undefined || partId === only) && faceIds.includes(faceId),
  );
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
      // An edge that Onshape did not name cannot be told to anybody.
      ...inOrder(inPart.edges).flatMap((edge) =>
        edgeIds[edge] === ""
          ? []
          : [{ kind: "edge" as const, id: edgeIds[edge]!, partId, featureIds: [] }],
      ),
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
