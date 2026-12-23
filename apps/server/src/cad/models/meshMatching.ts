/** One body's geometry where it stands in the Part Studio. */
export interface Shape {
  /** The body's distinct points. */
  readonly points: Array<number>;
  /** The point each vertex sits at. A vertex belongs to one face, so faces can be colored alone. */
  readonly vertexPoints: Array<number>;
  readonly normals: Array<number>;
  /** Where each face's vertices end. */
  readonly faceVertexEnds: Array<number>;
  readonly indices: Array<number>;
  /** Where each face's indices end. */
  readonly faceEnds: Array<number>;
  readonly edgePoints: Array<number>;
  /** Where each edge ends, in points. */
  readonly edgeEnds: Array<number>;
}

/** How a mesh covers another body. */
export interface Placement {
  /** Three columns. */
  readonly rotation: ReadonlyArray<number>;
  readonly translation: readonly [number, number, number];
  /** For each of the mesh's faces and edges, the body's own that lies there. */
  readonly faces: ReadonlyArray<number>;
  readonly edges: ReadonlyArray<number>;
}

export const NORMAL_TOLERANCE = 1e-5;
/** Three vertex numbers below this fit in one exact number. */
const MAX_VERTICES = 200_000;
/** Bodies whose points are less exact than this never share a mesh. */
const MAX_TOLERANCE = 2e-6;
/**
 * How many points one file may spend on looking for copies. A round part fits its copy in every turn
 * until an edge says otherwise, so a model full of them could take minutes. Past this, bodies get
 * meshes of their own. Counted, not timed, so that the same model always gives the same file.
 */
const MAX_COMPARED_POINTS = 40_000_000;
/** Nor do bodies this many times smaller than their points are exact. */
const MIN_SIZE_IN_TOLERANCES = 1_000;

type Vector = readonly [number, number, number];

export const vectorAt = (values: ReadonlyArray<number>, index: number): Vector => [
  values[index * 3]!,
  values[index * 3 + 1]!,
  values[index * 3 + 2]!,
];
const minus = (a: Vector, b: Vector): Vector => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vector, b: Vector): Vector => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const length = (a: Vector) => Math.hypot(a[0], a[1], a[2]);
export const farther = (a: Vector, b: Vector, tolerance: number) =>
  // Negated, so a NaN counts as far.
  !(
    Math.abs(a[0] - b[0]) <= tolerance &&
    Math.abs(a[1] - b[1]) <= tolerance &&
    Math.abs(a[2] - b[2]) <= tolerance
  );
const turn = (r: ReadonlyArray<number>, [x, y, z]: Vector): Vector => [
  r[0]! * x + r[3]! * y + r[6]! * z,
  r[1]! * x + r[4]! * y + r[7]! * z,
  r[2]! * x + r[5]! * y + r[8]! * z,
];

/**
 * How far apart two points may be and still be the same, in meters. Onshape sends 32-bit numbers,
 * which are less exact far from the origin, and that is all recorded copies differ by.
 */
const toleranceAt = (farthest: number) => 1e-7 + farthest * 2 ** -22;

/** What survives any move and any order of the lists. */
interface Fingerprint {
  readonly shape: Shape;
  /** Bodies with different counts cannot match. */
  readonly counts: string;
  readonly center: Vector;
  /** The largest coordinate. */
  readonly farthest: number;
  /** Each point's distance from the center. */
  readonly distances: ReadonlyArray<number>;
  readonly sortedDistances: Float64Array;
}

const start = (ends: ReadonlyArray<number>, index: number) => (index === 0 ? 0 : ends[index - 1]!);
const sizes = (ends: ReadonlyArray<number>) =>
  ends.map((end, index) => end - start(ends, index)).toSorted((a, b) => a - b);

export function fingerprint(shape: Shape): Fingerprint {
  const count = shape.points.length / 3;
  let [x, y, z] = [0, 0, 0];
  let farthest = 0;
  for (const value of shape.points) farthest = Math.max(farthest, Math.abs(value));
  for (let index = 0; index < shape.points.length; index += 3) {
    x += shape.points[index]!;
    y += shape.points[index + 1]!;
    z += shape.points[index + 2]!;
  }
  const center: Vector = [x / count, y / count, z / count];
  const distances = Array.from({ length: count }, (_, index) =>
    length(minus(vectorAt(shape.points, index), center)),
  );
  return {
    shape,
    center,
    farthest,
    distances,
    sortedDistances: Float64Array.from(distances).sort(),
    counts: [count, sizes(shape.faceEnds), sizes(shape.faceVertexEnds), sizes(shape.edgeEnds)].join(
      "|",
    ),
  };
}

/** Finds points by where they are. */
function pointGrid(points: ReadonlyArray<Vector>, tolerance: number) {
  const cell = tolerance * 16;
  const cells = new Map<string, Array<number>>();
  for (const [index, [x, y, z]] of points.entries()) {
    const key = `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
    const found = cells.get(key);
    if (found) found.push(index);
    else cells.set(key, [index]);
  }
  /** The one point at `position` that `accept` agrees to, or -1 if there is none or a choice. */
  return (position: Vector, accept: (index: number) => boolean = () => true) => {
    // Usually one cell; more only when the position is within the tolerance of a border.
    const [low, high] = [-tolerance, tolerance].map((by) =>
      position.map((value) => Math.floor((value + by) / cell)),
    ) as [Array<number>, Array<number>];
    let only = -1;
    for (let x = low[0]!; x <= high[0]!; x += 1) {
      for (let y = low[1]!; y <= high[1]!; y += 1) {
        for (let z = low[2]!; z <= high[2]!; z += 1) {
          for (const index of cells.get(`${x},${y},${z}`) ?? []) {
            if (farther(points[index]!, position, tolerance) || !accept(index)) continue;
            if (only !== -1) return -1;
            only = index;
          }
        }
      }
    }
    return only;
  };
}

/** Right-handed axes from two directions, so a mirrored body gives axes that do not fit. */
function axes(first: Vector, second: Vector): ReadonlyArray<Vector> {
  const unit = (vector: Vector): Vector => {
    const size = length(vector);
    return [vector[0] / size, vector[1] / size, vector[2] / size];
  };
  const x = unit(first);
  const z = unit(cross(first, second));
  return [x, cross(z, x), z];
}

/**
 * Two points that, with the center, fix how the body is turned. The first is one of few at its
 * distance, so few turns have to be tried.
 */
function anchorsOf({ shape, center, farthest, distances, sortedDistances }: Fingerprint) {
  const tolerance = toleranceAt(farthest);
  const size = sortedDistances.at(-1) ?? 0;
  let rarest = Infinity;
  let rare = -1;
  for (let from = 0; from < sortedDistances.length;) {
    let to = from + 1;
    while (
      to < sortedDistances.length &&
      sortedDistances[to]! - sortedDistances[to - 1]! <= tolerance
    ) {
      to += 1;
    }
    if (sortedDistances[from]! > size / 4 && to - from < rarest) {
      rarest = to - from;
      rare = sortedDistances[from]!;
    }
    from = to;
  }
  const first = distances.indexOf(rare);
  if (first === -1) return null;
  const toFirst = minus(vectorAt(shape.points, first), center);
  let second = -1;
  let widest = 0;
  for (let index = 0; index < distances.length; index += 1) {
    const area = length(cross(toFirst, minus(vectorAt(shape.points, index), center)));
    if (area > widest) [widest, second] = [area, index];
  }
  return second === -1 ? null : { first, second };
}

/** A face's corners, three per triangle, as whatever numbers `of` gives their vertices. */
const cornersOf = (shape: Shape, face: number, of: (vertex: number) => number) =>
  shape.indices.slice(start(shape.faceEnds, face), shape.faceEnds[face]).map(of);

/** Each triangle as one number that keeps its winding but not its starting corner. */
function triangles(corners: ReadonlyArray<number>) {
  const found: Array<number> = [];
  for (let at = 0; at < corners.length; at += 3) {
    const [a, b, c] = [corners[at]!, corners[at + 1]!, corners[at + 2]!];
    const [p, q, r] = a < b && a < c ? [a, b, c] : b < c ? [b, c, a] : [c, a, b];
    found.push((p * MAX_VERTICES + q) * MAX_VERTICES + r);
  }
  return found.sort((a, b) => a - b);
}

/** The directed sides that no neighboring triangle shares. They alone define a flat face's shape. */
function outline(corners: ReadonlyArray<number>) {
  const sides = new Map<number, number>();
  for (let at = 0; at < corners.length; at += 1) {
    const from = corners[at]!;
    const to = corners[at % 3 === 2 ? at - 2 : at + 1]!;
    const [side, back] = [from * MAX_VERTICES + to, to * MAX_VERTICES + from];
    const opposite = sides.get(back) ?? 0;
    if (opposite > 1) sides.set(back, opposite - 1);
    else if (opposite === 1) sides.delete(back);
    else sides.set(side, (sides.get(side) ?? 0) + 1);
  }
  return [...sides]
    .flatMap(([side, count]) => Array<number>(count).fill(side))
    .sort((a, b) => a - b);
}

const sameNumbers = (a: ReadonlyArray<number>, b: ReadonlyArray<number>) =>
  a.length === b.length && a.every((value, at) => value === b[at]);

function isFlat(shape: Shape, face: number, tolerance: number) {
  const first = start(shape.faceVertexEnds, face);
  const normal = vectorAt(shape.normals, first);
  const origin = vectorAt(shape.points, shape.vertexPoints[first]!);
  for (let v = first; v < shape.faceVertexEnds[face]!; v += 1) {
    if (farther(vectorAt(shape.normals, v), normal, NORMAL_TOLERANCE)) return false;
    const away = minus(vectorAt(shape.points, shape.vertexPoints[v]!), origin);
    if (Math.abs(dot(away, normal)) > tolerance * 2) return false;
  }
  return true;
}

/** The numbers, sorted, of the points a face touches. */
function facePoints(shape: Shape, face: number, pointOf: (point: number) => number) {
  return shape.vertexPoints
    .slice(start(shape.faceVertexEnds, face), shape.faceVertexEnds[face])
    .map(pointOf)
    .sort((a, b) => a - b)
    .join();
}

/**
 * Lays `mesh` over `body`, or returns null if it does not fit exactly. Onshape lists a copy's faces,
 * triangles and edges in another order and may split its flat faces differently, so everything is
 * matched by where it is.
 */
function placeOver(
  { shape: mesh, center, farthest, distances, sortedDistances }: Fingerprint,
  anchors: NonNullable<ReturnType<typeof anchorsOf>>,
  body: Fingerprint,
  budget: { points: number },
): Placement | null {
  const copy = body.shape;
  const tolerance = toleranceAt(Math.max(farthest, body.farthest));
  const count = distances.length;
  const size = sortedDistances.at(-1) ?? 0;
  if (tolerance > MAX_TOLERANCE || tolerance * MIN_SIZE_IN_TOLERANCES > size) return null;
  // As for the second anchor below, a distance costs far less than a point.
  budget.points -= count / 16;
  if (budget.points <= 0) return null;
  for (let index = 0; index < count; index += 1) {
    if (Math.abs(sortedDistances[index]! - body.sortedDistances[index]!) > tolerance) {
      return null;
    }
  }

  budget.points -= count;
  if (budget.points <= 0) return null;
  const copyPoints = Array.from({ length: count }, (_, index) => vectorAt(copy.points, index));
  const copyPointAt = pointGrid(copyPoints, tolerance);
  const copyEdgeFrom = pointGrid(
    copy.edgeEnds.map((_, edge) => vectorAt(copy.edgePoints, start(copy.edgeEnds, edge))),
    tolerance,
  );
  const toFirst = minus(vectorAt(mesh.points, anchors.first), center);
  const toSecond = minus(vectorAt(mesh.points, anchors.second), center);
  const between = length(minus(toFirst, toSecond));
  const from = axes(toFirst, toSecond);
  const like = (anchor: number) =>
    copyPoints.flatMap((point, index) =>
      Math.abs(body.distances[index]! - distances[anchor]!) <= tolerance
        ? [minus(point, body.center)]
        : [],
    );
  const seconds = like(anchors.second);

  for (const first of like(anchors.first)) {
    // Ruling out a second anchor by its distance costs far less than comparing a point.
    budget.points -= seconds.length / 16;
    for (const second of seconds) {
      if (Math.abs(length(minus(first, second)) - between) > tolerance * 2) continue;
      const to = axes(first, second);
      const rotation = [0, 1, 2].flatMap((column) =>
        [0, 1, 2].map((row) =>
          [0, 1, 2].reduce((sum, axis) => sum + to[axis]![row]! * from[axis]![column]!, 0),
        ),
      );
      const place = (point: Vector): Vector => {
        const [x, y, z] = turn(rotation, minus(point, center));
        return [x + body.center[0], y + body.center[1], z + body.center[2]];
      };
      if (budget.points <= 0) return null;
      // Edges first: they are few, and tell a round part's turns apart at once.
      const edges = matchEdges(mesh, copy, place, tolerance, copyEdgeFrom, budget);
      if (edges === null) continue;
      const pointOf = matchPoints(mesh, count, place, copyPointAt, budget);
      if (pointOf === null) continue;
      budget.points -= mesh.vertexPoints.length + mesh.indices.length;
      const faces = matchFaces(mesh, copy, rotation, pointOf, tolerance);
      if (faces === null) continue;
      return { rotation, translation: place([0, 0, 0]), faces, edges };
    }
  }
  return null;
}

/** For each of the mesh's points, the copy's point there. */
function matchPoints(
  mesh: Shape,
  count: number,
  place: (point: Vector) => Vector,
  copyPointAt: ReturnType<typeof pointGrid>,
  budget: { points: number },
) {
  const matched: Array<number> = [];
  const taken = new Set<number>();
  for (let point = 0; point < count; point += 1) {
    budget.points -= 1;
    const found = copyPointAt(place(vectorAt(mesh.points, point)));
    if (found === -1 || taken.has(found)) return null;
    taken.add(found);
    matched.push(found);
  }
  return matched;
}

/** For each vertex of a face, the other face's vertex with the same point and normal. */
function matchVertices(
  mesh: Shape,
  face: number,
  copy: Shape,
  other: number,
  rotation: ReadonlyArray<number>,
  placed: (point: number) => number,
) {
  const at = new Map<number, Array<number>>();
  for (let v = start(copy.faceVertexEnds, other); v < copy.faceVertexEnds[other]!; v += 1) {
    const point = copy.vertexPoints[v]!;
    at.set(point, [...(at.get(point) ?? []), v]);
  }
  const matched: Array<number> = [];
  for (let v = start(mesh.faceVertexEnds, face); v < mesh.faceVertexEnds[face]!; v += 1) {
    const normal = turn(rotation, vectorAt(mesh.normals, v));
    const there = (at.get(placed(mesh.vertexPoints[v]!)) ?? []).filter(
      (vertex) => !farther(vectorAt(copy.normals, vertex), normal, NORMAL_TOLERANCE * 2),
    );
    if (there.length !== 1) return null;
    matched.push(there[0]!);
  }
  return new Set(matched).size === matched.length ? matched : null;
}

function matchFaces(
  mesh: Shape,
  copy: Shape,
  rotation: ReadonlyArray<number>,
  pointOf: ReadonlyArray<number>,
  tolerance: number,
): ReadonlyArray<number> | null {
  const same = (point: number) => point;
  const placed = (point: number) => pointOf[point]!;
  const byPoints = new Map<string, Array<number>>();
  for (const face of copy.faceEnds.keys()) {
    const key = facePoints(copy, face, same);
    byPoints.set(key, [...(byPoints.get(key) ?? []), face]);
  }
  const matched: Array<number> = [];
  const taken = new Set<number>();
  for (const face of mesh.faceEnds.keys()) {
    const candidates = byPoints.get(facePoints(mesh, face, placed)) ?? [];
    const fitting = candidates.filter((other) => {
      const vertexOf = matchVertices(mesh, face, copy, other, rotation, placed);
      if (vertexOf === null) return false;
      const first = start(mesh.faceVertexEnds, face);
      const [corners, otherCorners] = [
        cornersOf(mesh, face, (vertex) => vertexOf[vertex - first]!),
        cornersOf(copy, other, same),
      ];
      if (corners.length !== otherCorners.length) return false;
      if (sameNumbers(triangles(corners), triangles(otherCorners))) return true;
      if (!isFlat(mesh, face, tolerance) || !isFlat(copy, other, tolerance)) return false;
      return sameNumbers(outline(corners), outline(otherCorners));
    });
    // With a choice, a face could get another one's id.
    if (fitting.length !== 1 || taken.has(fitting[0]!)) return null;
    taken.add(fitting[0]!);
    matched.push(fitting[0]!);
  }
  return matched;
}

function matchEdges(
  mesh: Shape,
  copy: Shape,
  place: (point: Vector) => Vector,
  tolerance: number,
  edgeFrom: ReturnType<typeof pointGrid>,
  budget: { points: number },
) {
  const taken = new Set<number>();
  const matched: Array<number> = [];
  for (const [edge, end] of mesh.edgeEnds.entries()) {
    const first = start(mesh.edgeEnds, edge);
    budget.points -= end - first;
    const points = Array.from({ length: end - first }, (_, index) =>
      place(vectorAt(mesh.edgePoints, first + index)),
    );
    const found = edgeFrom(points[0]!, (other) => {
      const otherFirst = start(copy.edgeEnds, other);
      return (
        copy.edgeEnds[other]! - otherFirst === points.length &&
        points.every(
          (point, index) =>
            !farther(point, vectorAt(copy.edgePoints, otherFirst + index), tolerance),
        )
      );
    });
    if (found === -1 || taken.has(found)) return null;
    taken.add(found);
    matched.push(found);
  }
  return matched;
}

/** Finds, among the bodies seen so far, a mesh that draws the next one exactly. */
export function createMeshMatcher<Mesh>() {
  const budget = { points: MAX_COMPARED_POINTS };
  const byCounts = new Map<
    string,
    Array<{
      readonly mesh: Mesh;
      readonly known: Fingerprint;
      readonly anchors: NonNullable<ReturnType<typeof anchorsOf>>;
    }>
  >();
  return {
    find: (body: Fingerprint) => {
      for (const { mesh, known, anchors } of byCounts.get(body.counts) ?? []) {
        const placement = placeOver(known, anchors, body, budget);
        if (placement) return { mesh, placement };
      }
      return null;
    },
    add: (known: Fingerprint, mesh: Mesh) => {
      const anchors = known.shape.vertexPoints.length < MAX_VERTICES ? anchorsOf(known) : null;
      if (anchors === null) return;
      const alike = byCounts.get(known.counts) ?? [];
      alike.push({ mesh, known, anchors });
      byCounts.set(known.counts, alike);
    },
  };
}
