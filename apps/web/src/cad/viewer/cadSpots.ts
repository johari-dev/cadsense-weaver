import { add, cameraFrame, cameraRay, dot, projectPoint, subtract } from "./cadCamera";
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

/** Enough to be within a few percent of an outline's size, and a moment's work on a large model. */
const MOST_PIXELS = 1_500;
/** With fewer pixels than this, one of the largest surfaces is looked at again, only where it can be. */
const FEW_PIXELS = 150;
const CLOSER_LOOKS = 5;
const PIXELS_PER_CLOSER_LOOK = 600;
const GOLDEN_RATIO = (1 + Math.sqrt(5)) / 2;

/**
 * Pixels spread evenly over an area, or all of a small one. Not on a grid, whose rows and columns could
 * all miss a thin face or show nothing of how thick it is.
 */
function* spread(rows: Rows, most: number) {
  const all = rows.reduce((sum, { from, to }) => sum + to - from, 0);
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

/**
 * Where an area of a picture is on each surface in sight there, the largest in the picture first. What is
 * behind a see-through part is in sight too. The area is given as runs of pixels per row, from the bottom.
 */
export function findSpots(
  geometry: CadGeometry,
  { camera, explode, section }: Pick<CadScene, "camera" | "explode" | "section">,
  { width, height }: { readonly width: number; readonly height: number },
  rows: Rows,
): Array<CadSpot> {
  const { eye, back } = cameraFrame(camera);
  const solids = withoutSeeThrough(geometry);
  const look = (model: CadGeometry, direction: Vec3) => {
    const ray = { origin: eye, direction };
    const hit = pickModel(model, ray, { mode: "geometry", explode, section, edgeReach: 0 });
    // A hit without a face is on the cut that a section makes.
    return hit && { ...hit, key: `${hit.entity.kind} ${hit.entity.part} ${hit.entity.index}` };
  };
  type Hit = NonNullable<ReturnType<typeof look>>;

  /** What each pixel shows, with what is behind it if that is see-through. */
  function* lookAt(area: Rows, most: number) {
    for (const { x, y } of spread(area, most)) {
      const across = ((x + 0.5) / width) * 2 - 1;
      const up = ((y + 0.5) / height) * 2 - 1;
      const { direction } = cameraRay(camera, across, up, width / height);
      const hit = look(geometry, direction);
      if (!hit) continue;
      yield { hit, direction };
      const behind = isSeeThrough(geometry, hit.entity.part) ? look(solids, direction) : null;
      if (behind) yield { hit: behind, direction };
    }
  }

  /** The pixels of the area that a face or part can be in, seen or not. */
  const within = (entity: CadEntity) => {
    const points = entityPoints(geometry, entity);
    const offset = geometry.explodeOffsets[entity.part]!;
    let [left, right, bottom, top] = [Infinity, -Infinity, Infinity, -Infinity];
    for (let i = 0; i < points.length; i += 3) {
      const drawnAt = add([points[i]!, points[i + 1]!, points[i + 2]!], offset, explode);
      const at = projectPoint(camera, drawnAt, width, height);
      // It goes past the eye, so it can be anywhere.
      if (!at) return rows;
      [left, right] = [Math.min(left, at.x), Math.max(right, at.x)];
      [bottom, top] = [Math.min(bottom, height - at.y), Math.max(top, height - at.y)];
    }
    return rows.flatMap(({ y, from, to }) => {
      const run = {
        y,
        from: Math.max(from, Math.floor(left)),
        to: Math.min(to, Math.ceil(right)),
      };
      return y >= Math.floor(bottom) && y < Math.ceil(top) && run.from < run.to ? [run] : [];
    });
  };

  const surfaces = new Map<string, Array<{ hit: Hit; direction: Vec3 }>>();
  for (const one of lookAt(rows, MOST_PIXELS)) {
    const known = surfaces.get(one.hit.key);
    if (known) known.push(one);
    else surfaces.set(one.hit.key, [one]);
  }
  const all = rows.reduce((sum, { from, to }) => sum + to - from, 0);
  const isAllSeen = all <= MOST_PIXELS;

  return [...surfaces]
    .sort(([, a], [, b]) => b.length - a.length)
    .map(([key, first], index): CadSpot => {
      const seen = [...first];
      if (!isAllSeen && index < CLOSER_LOOKS && first.length < FEW_PIXELS)
        for (const one of lookAt(within(first[0]!.hit.entity), PIXELS_PER_CLOSER_LOOK))
          if (one.hit.key === key) seen.push(one);
      const { entity, pick } = seen[0]!.hit;
      const isCut = entity.kind === "part";
      const normal = isCut ? section!.normal : pick.normal;
      let [sum, total]: [Vec3, number] = [[0, 0, 0], 0];
      for (const { hit, direction } of seen) {
        // How much of a flat surface a pixel covers: more the further away and the more tilted it is.
        const share = normal ? (dot(direction, back) / dot(direction, normal)) ** 3 : 1;
        sum = add(sum, hit.pick.point, Math.abs(share));
        total += Math.abs(share);
      }
      const mean = add([0, 0, 0], sum, 1 / total);
      const seeThrough = isSeeThrough(geometry, entity.part);
      const toMean = subtract(add(mean, geometry.explodeOffsets[entity.part]!, explode), eye);
      const atMean = look(
        seeThrough ? geometry : solids,
        add([0, 0, 0], toMean, 1 / Math.hypot(...toMean)),
      );
      const isMiddleOnIt = atMean?.key === key;
      const { min, max } = boxAround(seen.map(({ hit }) => hit.pick.point));
      return {
        partId: pick.partId,
        faceId: isCut ? null : pick.id,
        isSeeThrough: seeThrough,
        // The mean of a curved surface is a little beside it.
        middle: isMiddleOnIt ? atMean.pick.point : mean,
        isMiddleOnIt,
        min,
        max,
      };
    });
}
