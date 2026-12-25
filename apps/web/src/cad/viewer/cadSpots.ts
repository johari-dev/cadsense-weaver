import { add, cameraFrame, cameraRay, dot, subtract } from "./cadCamera";
import { boxAround, type CadGeometry, pickModel } from "./cadGeometry";
import type { CadScene } from "./cadRenderer";
import type { CadSpot, Vec3 } from "./cadViewerTypes";

/** Enough to be within a few percent of an outline's size, and a moment's work on a large model. */
const MOST_RAYS = 1_500;

/**
 * Where an area of a picture is on each surface in sight there, the largest in the picture first. The
 * area is given as runs of pixels per row, from the bottom of the picture.
 */
export function findSpots(
  geometry: CadGeometry,
  { camera, explode, section }: Pick<CadScene, "camera" | "explode" | "section">,
  { width, height }: { readonly width: number; readonly height: number },
  rows: ReadonlyArray<{ readonly y: number; readonly from: number; readonly to: number }>,
): Array<CadSpot> {
  const { eye, back } = cameraFrame(camera);
  const look = (direction: Vec3) => {
    const ray = { origin: eye, direction };
    const hit = pickModel(geometry, ray, { mode: "geometry", explode, section, edgeReach: 0 });
    // A hit without a face is on the cut that a section makes.
    return hit && { ...hit, key: `${hit.entity.kind} ${hit.entity.part} ${hit.entity.index}` };
  };
  type Hit = NonNullable<ReturnType<typeof look>>;

  const pixels = rows.reduce((sum, { from, to }) => sum + to - from, 0);
  const step = Math.ceil(Math.sqrt(pixels / MOST_RAYS));
  const surfaces = new Map<string, Array<{ hit: Hit; direction: Vec3 }>>();
  for (const { y, from, to } of rows) {
    if (y % step !== 0) continue;
    for (let x = Math.ceil(from / step) * step; x < to; x += step) {
      const [across, up] = [((x + 0.5) / width) * 2 - 1, ((y + 0.5) / height) * 2 - 1];
      const { direction } = cameraRay(camera, across, up, width / height);
      const hit = look(direction);
      if (!hit) continue;
      const known = surfaces.get(hit.key);
      if (known) known.push({ hit, direction });
      else surfaces.set(hit.key, [{ hit, direction }]);
    }
  }

  return [...surfaces]
    .sort(([, a], [, b]) => b.length - a.length)
    .map(([key, seen]): CadSpot => {
      const { entity, pick } = seen[0]!.hit;
      const isCut = entity.kind === "part";
      const normal = isCut ? section!.normal : pick.normal;
      let [sum, total]: [Vec3, number] = [[0, 0, 0], 0];
      for (const { hit, direction } of seen) {
        // How much of a flat surface a pixel covers: more the further away and the more tilted it is.
        const share = normal ? (dot(direction, back) / dot(direction, normal)) ** 3 : 1;
        const weight = Math.abs(share);
        sum = add(sum, hit.pick.point, weight);
        total += weight;
      }
      const mean = add([0, 0, 0], sum, 1 / total);
      const points = seen.map(({ hit }) => hit.pick.point);
      const { min, max } = boxAround(points);
      const spot = { partId: pick.partId, faceId: isCut ? null : pick.id, min, max };
      if (!normal) {
        // The mean of a curved surface is beside it.
        const off = (point: Vec3) => Math.hypot(...subtract(point, mean));
        const middle = points.reduce((best, point) => (off(point) < off(best) ? point : best));
        return { ...spot, middle, isMiddleOnIt: true };
      }
      const drawnAt = add(mean, geometry.explodeOffsets[entity.part]!, explode);
      const toMiddle = subtract(drawnAt, eye);
      const direction = add([0, 0, 0], toMiddle, 1 / Math.hypot(...toMiddle));
      return { ...spot, middle: mean, isMiddleOnIt: look(direction)?.key === key };
    });
}
