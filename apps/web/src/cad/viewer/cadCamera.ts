import type { CadCamera, CadStandardView, Vec3 } from "./cadViewerTypes";

/** Vertical field of view. Part of what a saved camera means, so changing it moves saved views. */
const FIELD_OF_VIEW = (24 * Math.PI) / 180;
export const TAN_HALF_FOV = Math.tan(FIELD_OF_VIEW / 2);
const QUARTER_TURN = Math.PI / 2;
/** How much of the frame a fitted model leaves free around it. */
const FIT_MARGIN = 1.12;

export const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const add = (a: Vec3, b: Vec3, scale = 1): Vec3 => [
  a[0] + b[0] * scale,
  a[1] + b[1] * scale,
  a[2] + b[2] * scale,
];
export const subtract = (a: Vec3, b: Vec3) => add(a, b, -1);
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

export const STANDARD_VIEWS: Record<CadStandardView, Pick<CadCamera, "azimuth" | "elevation">> = {
  front: { azimuth: -QUARTER_TURN, elevation: 0 },
  back: { azimuth: QUARTER_TURN, elevation: 0 },
  left: { azimuth: Math.PI, elevation: 0 },
  right: { azimuth: 0, elevation: 0 },
  top: { azimuth: -QUARTER_TURN, elevation: QUARTER_TURN },
  bottom: { azimuth: -QUARTER_TURN, elevation: -QUARTER_TURN },
  isometric: { azimuth: -QUARTER_TURN / 2, elevation: Math.atan(Math.SQRT1_2) },
};

/** The eye and the unit axes of the picture. `back` points from the target to the eye. */
export function cameraFrame({ target, azimuth, elevation, distance }: CadCamera) {
  const [ca, sa, ce, se] = [
    Math.cos(azimuth),
    Math.sin(azimuth),
    Math.cos(elevation),
    Math.sin(elevation),
  ];
  const back: Vec3 = [ce * ca, ce * sa, se];
  const right: Vec3 = [-sa, ca, 0];
  const up: Vec3 = [-se * ca, -se * sa, ce];
  return { eye: add(target, back, distance), right, up, back };
}

export function orbit(camera: CadCamera, dx: number, dy: number): CadCamera {
  return {
    ...camera,
    azimuth: camera.azimuth - dx * 0.007,
    elevation: Math.min(QUARTER_TURN, Math.max(-QUARTER_TURN, camera.elevation + dy * 0.007)),
  };
}

/** Looks at the same target from the other side of a plane, given by its normal of length one. */
export function lookAcross(camera: CadCamera, normal: Vec3): CadCamera {
  const reflect = (axis: Vec3) => add(axis, normal, -2 * dot(axis, normal));
  const back = reflect(cameraFrame(camera).back);
  // Looking straight up or down, only the azimuth says which way the picture is turned.
  const level =
    Math.hypot(back[0], back[1]) > 1e-6
      ? back
      : reflect([Math.cos(camera.azimuth), Math.sin(camera.azimuth), 0]);
  return {
    ...camera,
    azimuth: Math.atan2(level[1], level[0]),
    elevation: Math.asin(Math.min(1, Math.max(-1, back[2]))),
  };
}

/** Pixels are measured on a canvas `height` pixels tall. What sits at the target's depth follows the pointer. */
export function pan(camera: CadCamera, dx: number, dy: number, height: number): CadCamera {
  const { right, up } = cameraFrame(camera);
  const scale = (2 * TAN_HALF_FOV * camera.distance) / height;
  return { ...camera, target: add(add(camera.target, right, -dx * scale), up, dy * scale) };
}

/** Scales the distance and keeps `anchor`, a point at the target's depth, where it is on screen. */
export function zoom(camera: CadCamera, factor: number, anchor: Vec3): CadCamera {
  return {
    ...camera,
    distance: camera.distance * factor,
    target: add(anchor, subtract(camera.target, anchor), factor),
  };
}

/** The same picture with the target moved along the view to `depth` from the eye. */
export function retarget(camera: CadCamera, depth: number): CadCamera {
  const { back } = cameraFrame(camera);
  return { ...camera, target: add(camera.target, back, camera.distance - depth), distance: depth };
}

/** The ray through a point of the picture, given as -1 to 1 from left to right and bottom to top. */
export function cameraRay(camera: CadCamera, x: number, y: number, aspect: number) {
  const { eye, right, up, back } = cameraFrame(camera);
  const direction = add(
    add([-back[0], -back[1], -back[2]], right, x * TAN_HALF_FOV * aspect),
    up,
    y * TAN_HALF_FOV,
  );
  const length = Math.hypot(...direction);
  return {
    origin: eye,
    direction: [direction[0] / length, direction[1] / length, direction[2] / length] as Vec3,
  };
}

/** Where a point lands in a picture of this size, from its top left. Null behind the eye. */
export function projectPoint(camera: CadCamera, point: Vec3, width: number, height: number) {
  const { eye, right, up, back } = cameraFrame(camera);
  const offset = subtract(point, eye);
  const depth = -dot(offset, back);
  if (depth <= 0) return null;
  const scale = height / (2 * TAN_HALF_FOV * depth);
  return { x: width / 2 + dot(offset, right) * scale, y: height / 2 - dot(offset, up) * scale };
}

/** The closest camera looking this way that keeps every point in the picture, with the points centered. */
export function fitCamera(
  { azimuth, elevation }: Pick<CadCamera, "azimuth" | "elevation">,
  center: Vec3,
  points: Iterable<Vec3>,
  aspect: number,
  margin: { x: number; y: number } | null = null,
): CadCamera {
  const { right, up, back } = cameraFrame({ target: center, azimuth, elevation, distance: 0 });
  // Keep the pivot centered. Count the usual margin toward the controls' share of the
  // frame, and leave at least half of even a very small frame for the model.
  const span = (edge: number) => Math.max(0.5, Math.min(1 / FIT_MARGIN, 1 - 2 * edge));
  const tall = TAN_HALF_FOV * span(margin?.y ?? 0);
  const wide = TAN_HALF_FOV * aspect * span(margin?.x ?? 0);
  // How far each side of the picture has to reach, on the plane through the center, to take in
  // every point.
  const reach = { left: -Infinity, right: -Infinity, bottom: -Infinity, top: -Infinity };
  for (const point of points) {
    const offset = subtract(point, center);
    const [x, y, z] = [dot(offset, right), dot(offset, up), dot(offset, back)];
    reach.left = Math.max(reach.left, z * wide - x);
    reach.right = Math.max(reach.right, z * wide + x);
    reach.bottom = Math.max(reach.bottom, z * tall - y);
    reach.top = Math.max(reach.top, z * tall + y);
  }
  return {
    target: add(
      add(center, right, (reach.right - reach.left) / 2),
      up,
      (reach.top - reach.bottom) / 2,
    ),
    azimuth,
    elevation,
    distance: Math.max(
      1e-4,
      (reach.left + reach.right) / (2 * wide),
      (reach.bottom + reach.top) / (2 * tall),
    ),
  };
}

/** Moves `share` of the way to `goal`, turning the short way around. */
export function approach(from: CadCamera, goal: CadCamera, share: number): CadCamera {
  const turn = goal.azimuth - from.azimuth;
  return {
    target: add(from.target, subtract(goal.target, from.target), share),
    azimuth: from.azimuth + (turn - Math.round(turn / (2 * Math.PI)) * 2 * Math.PI) * share,
    elevation: from.elevation + (goal.elevation - from.elevation) * share,
    distance: from.distance * (goal.distance / from.distance) ** share,
  };
}

/** Whether the two draw the same picture to within about a quarter of a pixel. */
export function looksSame(a: CadCamera, b: CadCamera): boolean {
  const near = 1e-4;
  return (
    Math.abs(Math.sin((a.azimuth - b.azimuth) / 2)) < near &&
    Math.abs(a.elevation - b.elevation) < near &&
    Math.abs(a.distance / b.distance - 1) < near &&
    Math.hypot(...subtract(a.target, b.target)) < near * b.distance
  );
}

/** Column-major view and projection in one, for a depth range measured from the eye. */
export function viewProjection(camera: CadCamera, aspect: number, near: number, far: number) {
  const { eye, right, up, back } = cameraFrame(camera);
  const sx = 1 / (TAN_HALF_FOV * aspect);
  const sy = 1 / TAN_HALF_FOV;
  const a = (far + near) / (far - near);
  const b = (2 * far * near) / (far - near);
  const [x, y, z] = [-dot(right, eye), -dot(up, eye), -dot(back, eye)];
  const column = (axis: 0 | 1 | 2) => [
    sx * right[axis],
    sy * up[axis],
    -a * back[axis],
    -back[axis],
  ];
  return new Float32Array([
    ...column(0),
    ...column(1),
    ...column(2),
    sx * x,
    sy * y,
    -a * z - b,
    -z,
  ]);
}

/**
 * The pixels inside a closed outline, as runs per row counted from the bottom of a picture `ratio`
 * times as large as the outline's units. A pixel is inside if the outline goes around its center.
 */
export function pixelsInside(
  outline: ReadonlyArray<{ readonly x: number; readonly y: number }>,
  { width, height, ratio }: { width: number; height: number; ratio: number },
) {
  const rows: Array<{ y: number; from: number; to: number }> = [];
  for (let y = 0; y < height; y++) {
    const line = height - y - 0.5;
    const crossings = outline.flatMap((point, i) => {
      const next = outline[(i + 1) % outline.length]!;
      const [a, b] = [point.y * ratio, next.y * ratio];
      if (a <= line === b <= line) return [];
      const x = (point.x + ((next.x - point.x) * (line - a)) / (b - a)) * ratio;
      return [{ x, turn: a < b ? 1 : -1 }];
    });
    crossings.sort((a, b) => a.x - b.x);
    let turns = 0;
    for (const [i, { x, turn }] of crossings.entries()) {
      turns += turn;
      const next = crossings[i + 1];
      if (turns === 0 || !next) continue;
      const from = Math.max(0, Math.ceil(x - 0.5));
      const to = Math.min(width, Math.ceil(next.x - 0.5));
      const last = rows.at(-1);
      if (last?.y === y && last.to >= from) last.to = Math.max(last.to, to);
      else if (from < to) rows.push({ y, from, to });
    }
  }
  return rows;
}
