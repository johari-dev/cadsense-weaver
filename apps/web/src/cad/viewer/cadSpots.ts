import {
  add,
  cameraFrame,
  cameraRay,
  dot,
  projectPoint,
  subtract,
  TAN_HALF_FOV,
} from "./cadCamera";
import {
  boxAround,
  type CadEntity,
  type CadGeometry,
  entityPoints,
  pickModel,
} from "./cadGeometry";
import type { CadScene } from "./cadRenderer";
import type { CadSpot, Vec3 } from "./cadViewerTypes";

type Rows = ReadonlyArray<{ readonly y: number; readonly from: number; readonly to: number }>;
type Reach = readonly [number, number] | readonly [null, null];

/** Enough to be within a few percent of an outline's size, and a moment's work on a large model. */
const MOST_PIXELS = 1_500;
/** With fewer pixels than this, one of the largest surfaces is looked at again, only where it can be. */
const FEW_PIXELS = 150;
const CLOSER_LOOKS = 5;
const PIXELS_PER_CLOSER_LOOK = 600;
/** Fewer than this, spread over a surface, can miss its ends. */
const ENOUGH_PIXELS = 30;
/** A size of fewer pixels than this is too far off to tell anybody. */
const TELLING_PIXELS = 6;
/** In meters, far less than anybody is told. */
const NO_SIZE = 1e-6;
const AXES = [0, 1, 2] as const;
const GOLDEN_RATIO = (1 + Math.sqrt(5)) / 2;

const count = (rows: Rows) => rows.reduce((sum, { from, to }) => sum + to - from, 0);

/**
 * Pixels spread evenly over an area, or all of a small one. Not on a grid, whose rows and columns could
 * all miss a thin face or show nothing of how thick it is.
 */
function* spread(rows: Rows, most: number) {
  const all = count(rows);
  const wanted = Math.min(all, most);
  let [taken, before] = [0, 0];
  for (const { y, from, to } of rows) {
    const width = to - from;
    for (; ((taken + 0.5) * all) / wanted < before + width; taken++) {
      const across = all === wanted ? taken - before : ((taken * GOLDEN_RATIO) % 1) * width;
      yield { x: from + Math.floor(across), y };
    }
    before += width;
  }
}

const isSeeThrough = (geometry: CadGeometry, part: number) =>
  geometry.header.parts[part]!.color[3] < 255;

/** The same model as if its see-through parts were not there. */
const withoutSeeThrough = (geometry: CadGeometry): CadGeometry => ({
  ...geometry,
  header: {
    ...geometry.header,
    parts: geometry.header.parts.map((part, index) =>
      isSeeThrough(geometry, index) ? { ...part, color: [0, 0, 0, 0] as const } : part,
    ),
  },
  invisible: geometry.invisible.map((is, index) => is || isSeeThrough(geometry, index)),
});

/** The lines around the triangles of a face, or those in which a section cuts a part, as drawn. */
function* linesOf(
  geometry: CadGeometry,
  entity: CadEntity,
  { explode, section }: Pick<CadScene, "explode" | "section">,
) {
  const points = entityPoints(geometry, entity);
  const offset = geometry.explodeOffsets[entity.part]!;
  const corner = (i: number) => add([points[i]!, points[i + 1]!, points[i + 2]!], offset, explode);
  for (let i = 0; i < points.length; i += 9) {
    const [a, b, c] = [corner(i), corner(i + 3), corner(i + 6)];
    const sides: ReadonlyArray<readonly [Vec3, Vec3]> = [
      [a, b],
      [b, c],
      [c, a],
    ];
    if (entity.kind === "face" || !section) {
      yield* sides;
      continue;
    }
    const above = (point: Vec3) => dot(section.normal, point) - section.offset;
    const [start, end] = sides.flatMap(([from, to]) => {
      const [before, after] = [above(from), above(to)];
      if (before > 0 === after > 0) return [];
      return [add(from, subtract(to, from), before / (before - after))];
    });
    if (start && end) yield [start, end] as const;
  }
}

/**
 * The pixels of an area that are between lines, going row by row: something thin that lies across the
 * picture fills little of the box around it.
 */
function between(
  lines: Iterable<readonly [Vec3, Vec3]>,
  { camera }: Pick<CadScene, "camera">,
  { width, height }: { readonly width: number; readonly height: number },
  rows: Rows,
): Rows {
  const left = new Float64Array(height).fill(Infinity);
  const right = new Float64Array(height).fill(-Infinity);
  for (const [from, to] of lines) {
    const a = projectPoint(camera, from, width, height);
    const b = projectPoint(camera, to, width, height);
    // Something that goes past the eye can be anywhere.
    if (!a || !b) return rows;
    const [low, high] = a.y > b.y ? [a, b] : [b, a];
    // Rows count from the bottom, and points from the top.
    const [start, end] = [height - low.y, height - high.y];
    const lean = end > start ? (high.x - low.x) / (end - start) : 0;
    const last = Math.min(height - 1, Math.floor(end));
    for (let y = Math.max(0, Math.floor(start)); y <= last; y++) {
      const one = end > start ? low.x + lean * (Math.max(y, start) - start) : low.x;
      const other = end > start ? low.x + lean * (Math.min(y + 1, end) - start) : high.x;
      left[y] = Math.min(left[y]!, one, other);
      right[y] = Math.max(right[y]!, one, other);
    }
  }
  return rows.flatMap(({ y, from, to }) => {
    const run = {
      y,
      from: Math.max(from, Math.floor(left[y]!)),
      to: Math.min(to, Math.ceil(right[y]!)),
    };
    return run.from < run.to ? [run] : [];
  });
}

/**
 * Where an area of a picture is on each surface in sight there, the largest in the picture first. What is
 * behind a see-through part is in sight too. The area is given as runs of pixels per row, from the bottom.
 */
export function findSpots(
  geometry: CadGeometry,
  scene: Pick<CadScene, "camera" | "explode" | "section">,
  size: { readonly width: number; readonly height: number },
  rows: Rows,
): Array<CadSpot> {
  const { camera, explode, section } = scene;
  const { width, height } = size;
  const { eye, right, up, back } = cameraFrame(camera);
  const solids = withoutSeeThrough(geometry);
  const look = (model: CadGeometry, direction: Vec3) => {
    const ray = { origin: eye, direction };
    const hit = pickModel(model, ray, { mode: "geometry", explode, section, edgeReach: 0 });
    if (!hit?.square) return null;
    // A hit without a face is on the cut that a section makes.
    const key = `${hit.entity.kind} ${hit.entity.part} ${hit.entity.index}`;
    return { ...hit, square: hit.square, key };
  };
  interface Seen {
    readonly hit: NonNullable<ReturnType<typeof look>>;
    readonly direction: Vec3;
  }

  /** What each pixel shows, with what is behind it if that is see-through. */
  function* lookAt(area: Rows, most: number): Generator<Seen> {
    for (const { x, y } of spread(area, most)) {
      const across = ((x + 0.5) / width) * 2 - 1;
      const above = ((y + 0.5) / height) * 2 - 1;
      const { direction } = cameraRay(camera, across, above, width / height);
      const hit = look(geometry, direction);
      if (!hit) continue;
      yield { hit, direction };
      const behind = isSeeThrough(geometry, hit.entity.part) ? look(solids, direction) : null;
      if (behind) yield { hit: behind, direction };
    }
  }

  /** How far along each axis a pixel reaches on the surface that it shows. */
  const pixelOn = ({ hit, direction }: Seen) => {
    const { square, depth } = hit;
    const pixel = (-dot(direction, back) * depth * 2 * TAN_HALF_FOV) / height;
    const along = (way: Vec3) =>
      add(way, direction, -dot(square, way) / dot(square, direction)).map((value) =>
        Math.abs(value * pixel),
      );
    const [one, other] = [along(right), along(up)];
    return AXES.map((axis) => one[axis]! + other[axis]!);
  };

  const surfaces = new Map<string, Array<Seen>>();
  for (const one of lookAt(rows, MOST_PIXELS)) {
    const known = surfaces.get(one.hit.key);
    if (known) known.push(one);
    else surfaces.set(one.hit.key, [one]);
  }

  return [...surfaces]
    .sort(([, a], [, b]) => b.length - a.length)
    .map(([key, first], index): CadSpot => {
      const seen = [...first];
      const { entity, pick } = first[0]!.hit;
      let isAllSeen = count(rows) <= MOST_PIXELS;
      if (!isAllSeen && index < CLOSER_LOOKS && first.length < FEW_PIXELS) {
        const area = between(linesOf(geometry, entity, scene), scene, size, rows);
        isAllSeen = count(area) <= PIXELS_PER_CLOSER_LOOK;
        for (const one of lookAt(area, PIXELS_PER_CLOSER_LOOK))
          if (one.hit.key === key) seen.push(one);
      }

      const points = seen.map(({ hit }) => hit.pick.point);
      let [sum, total]: [Vec3, number] = [[0, 0, 0], 0];
      for (const { hit, direction } of seen) {
        // How much of the surface a pixel covers: more the further away and the more tilted it is.
        const tilt = Math.max(0.01, Math.abs(dot(direction, hit.square)));
        const share = (hit.depth ** 2 * Math.abs(dot(direction, back)) ** 3) / tilt;
        sum = add(sum, hit.pick.point, share);
        total += share;
      }
      const mean = add([0, 0, 0], sum, 1 / total);
      const seeThrough = isSeeThrough(geometry, entity.part);
      const toMean = subtract(add(mean, geometry.explodeOffsets[entity.part]!, explode), eye);
      const atMean = look(
        seeThrough ? geometry : solids,
        add([0, 0, 0], toMean, 1 / Math.hypot(...toMean)),
      );
      const isMiddleOnIt = atMean?.key === key;
      const isCurved = entity.kind === "face" && pick.normal === null;
      const off = (point: Vec3) => Math.hypot(...subtract(point, mean));

      const box = boxAround(points);
      const pixels = seen.map(pixelOn);
      const canTell = isAllSeen || seen.length >= ENOUGH_PIXELS;
      const [x, y, z] = AXES.map((axis): Reach => {
        const [min, max] = [box.min[axis], box.max[axis]];
        const pixel = pixels.map((one) => one[axis]!).sort((a, b) => a - b)[pixels.length >> 1]!;
        // A flat surface has no size along the way it faces, however coarse the picture is.
        const isFine = pixel < NO_SIZE || max - min + pixel >= TELLING_PIXELS * pixel;
        // It goes on for about half a pixel beyond the middle of the last one.
        return canTell && isFine ? [min - pixel / 2, max + pixel / 2] : [null, null];
      }) as [Reach, Reach, Reach];
      return {
        partId: pick.partId,
        faceId: entity.kind === "part" ? null : pick.id,
        isSeeThrough: seeThrough,
        // The mean of a curved surface is a little beside it.
        middle:
          isMiddleOnIt && isCurved
            ? points.reduce((best, point) => (off(point) < off(best) ? point : best))
            : mean,
        isMiddleOnIt,
        min: [x[0], y[0], z[0]],
        max: [x[1], y[1], z[1]],
      };
    });
}
