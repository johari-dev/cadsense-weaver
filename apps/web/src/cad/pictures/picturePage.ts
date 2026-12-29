import type {
  CadModelHeader,
  CadPart,
  CadPictureCamera,
  CadPictureRequest,
  CadPictureResult,
  CadPictureView,
} from "@t3tools/contracts";

import { cameraFrame, dot, fitCamera, projectPoint, STANDARD_VIEWS } from "../viewer/cadCamera";
import {
  entityPoints,
  featureBounds,
  partCorners,
  readCadModel,
  type CadGeometry,
} from "../viewer/cadGeometry";
import { createCadViewer } from "../viewer/cadViewer";
import { isCadViewerError, type CadCamera, type Vec3 } from "../viewer/cadViewerTypes";

/**
 * Draws with the app's viewer in a private Electron page or the standalone server's
 * headless browser. Both serve the model locally without touching the user's view.
 */

/** Small enough to pass through the browser's debugging pipe. The server answers each separately. */
const CHUNK_BYTES = 16 * 1024 * 1024;
/** Larger pictures are scaled down before a model sees them. */
const TILE = { alone: { width: 1120, height: 840 }, beside: { width: 760, height: 570 } };
const GAP = 4;
const BACKGROUND = "#23262c";
const CAPTION = { size: 17, line: 24, padding: 10, plain: "#f2f4f8", warning: "#ffc14d" };
const MAX_LABELS = 16;
/** A feature is shown with this much around it, as a share of the model, or a hole would fill the picture. */
const FEATURE_SURROUNDINGS = 0.14;

type Bounds = CadModelHeader["bounds"];
type Context2d = CanvasRenderingContext2D;

const mm = (meters: number) => Math.round(meters * 1e5) / 100;
const degrees = (radians: number) => Math.round((radians * 1800) / Math.PI) / 10;
const radians = (value: number) => (value * Math.PI) / 180;
const font = (size: number, weight = 500) => `${weight} ${size}px system-ui, sans-serif`;

async function download(byteLength: number) {
  const bytes = new Uint8Array(byteLength);
  for (let at = 0; at < byteLength; at += CHUNK_BYTES) {
    const response = await fetch(`/model/${at}-${Math.min(byteLength, at + CHUNK_BYTES)}`);
    if (!response.ok) throw new Error("The model file could not be read.");
    bytes.set(new Uint8Array(await response.arrayBuffer()), at);
  }
  return bytes;
}

const boundsOf = (points: Iterable<Vec3>): Bounds => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const point of points)
    for (const axis of [0, 1, 2] as const) {
      min[axis] = Math.min(min[axis], point[axis]);
      max[axis] = Math.max(max[axis], point[axis]);
    }
  return { min, max };
};
const cornersOf = ({ min, max }: Bounds): ReadonlyArray<Vec3> =>
  [min[0], max[0]].flatMap((x) =>
    [min[1], max[1]].flatMap((y) => [min[2], max[2]].map((z): Vec3 => [x, y, z])),
  );
const centerOf = ({ min, max }: Bounds): Vec3 => [
  (min[0] + max[0]) / 2,
  (min[1] + max[1]) / 2,
  (min[2] + max[2]) / 2,
];
const diagonalOf = ({ min, max }: Bounds) =>
  Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);

const withParts = (geometry: CadGeometry, parts: ReadonlyArray<CadPart>): CadGeometry => ({
  ...geometry,
  header: { ...geometry.header, parts },
});
/** How far the parts really reach. A box around a turned part's own box is larger than the part. */
function reachOf(geometry: CadGeometry): Bounds {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const part of geometry.header.parts.keys()) {
    const points = entityPoints(geometry, { kind: "part", part, index: 0 });
    for (let at = 0; at < points.length; at += 3)
      for (const axis of [0, 1, 2] as const) {
        min[axis] = Math.min(min[axis], points[at + axis]!);
        max[axis] = Math.max(max[axis], points[at + axis]!);
      }
  }
  return { min, max };
}
/** Large enough to hold a part, for framing it and placing its name. */
const boxOf = (geometry: CadGeometry, part: CadPart) =>
  boundsOf(partCorners(withParts(geometry, [part]), 0));

/**
 * The model file with other parts in it, because the viewer draws what the file says. In place if there is
 * room, with spaces behind the header as the format allows, so nothing after it moves.
 */
function withHeader(
  bytes: Uint8Array<ArrayBuffer>,
  changed: Pick<CadModelHeader, "parts" | "bounds">,
) {
  const length = new DataView(bytes.buffer).getUint32(4, true);
  const header: CadModelHeader = JSON.parse(
    new TextDecoder().decode(bytes.subarray(8, 8 + length)),
  );
  const json = new TextEncoder().encode(JSON.stringify({ ...header, ...changed }));
  if (json.length <= length) {
    bytes.fill(0x20, 8, 8 + length);
    bytes.set(json, 8);
    return bytes;
  }
  // What follows are numbers of four bytes.
  const room = Math.ceil(json.length / 4) * 4;
  const longer = new Uint8Array(bytes.length - length + room);
  longer.set(bytes.subarray(0, 4));
  new DataView(longer.buffer).setUint32(4, room, true);
  longer.fill(0x20, 8, 8 + room);
  longer.set(json, 8);
  longer.set(bytes.subarray(8 + length), 8 + room);
  return longer;
}

/** Parts that were moved since the file was made are drawn, framed and named where they are now. */
function movedTo(bytes: Uint8Array<ArrayBuffer>, places: NonNullable<CadPictureRequest["places"]>) {
  const model = readCadModel(bytes.buffer);
  const parts = model.header.parts.map((part) => {
    const transform = places[part.partId];
    return transform ? { ...part, transform } : part;
  });
  return withHeader(bytes, { parts, bounds: reachOf(withParts(model, parts)) });
}

/** Splits what was asked for into parts, by id or name, and features that made a face of this shape. */
function find(parts: ReadonlyArray<CadPart>, wanted: ReadonlyArray<string>) {
  const makers = new Set(parts.flatMap(({ faceFeatureIds }) => faceFeatureIds.flat()));
  const found = {
    parts: new Set<CadPart>(),
    features: [] as Array<string>,
    unknown: [] as Array<string>,
  };
  for (const text of wanted) {
    const name = text.trim().toLowerCase();
    const matches = parts.filter(
      (part) => part.partId === text || part.name.trim().toLowerCase() === name,
    );
    for (const part of matches) found.parts.add(part);
    if (matches.length > 0) continue;
    const feature = [...makers].find((id) => id === text);
    if (feature === undefined) found.unknown.push(text);
    else found.features.push(feature);
  }
  return found;
}

function cameraFor(view: CadPictureView, bounds: Bounds, aspect: number): CadCamera {
  const direction =
    typeof view === "string"
      ? STANDARD_VIEWS[view]
      : { azimuth: radians(view.azimuth), elevation: radians(view.elevation) };
  const fitted = fitCamera(direction, centerOf(bounds), cornersOf(bounds), aspect);
  if (typeof view === "string") return fitted;
  const { target, distance } = view;
  return {
    ...fitted,
    ...(target ? { target: [target[0] / 1e3, target[1] / 1e3, target[2] / 1e3] } : {}),
    ...(distance === undefined ? {} : { distance: distance / 1e3 }),
  };
}
const describeCamera = ({ target, azimuth, elevation, distance }: CadCamera): CadPictureCamera => ({
  azimuth: degrees(azimuth),
  elevation: degrees(elevation),
  target: [mm(target[0]), mm(target[1]), mm(target[2])],
  distance: mm(distance),
});

/** Which way X, Y and Z point, in the lower left corner of a view. */
function drawAxes(context: Context2d, camera: CadCamera, x: number, y: number) {
  const { right, up, back } = cameraFrame(camera);
  const axes = [
    { name: "X", color: "#ff7a70", direction: [1, 0, 0] },
    { name: "Y", color: "#7ddc7a", direction: [0, 1, 0] },
    { name: "Z", color: "#7fb0ff", direction: [0, 0, 1] },
  ] as const;
  context.fillStyle = "rgb(8 10 14 / 62%)";
  context.beginPath();
  context.arc(x, y, 44, 0, 2 * Math.PI);
  context.fill();
  context.lineWidth = 3;
  context.font = font(15, 700);
  context.textAlign = "center";
  context.textBaseline = "middle";
  // The one pointing at the viewer is drawn last, over the others.
  for (const { name, color, direction } of axes.toSorted(
    (a, b) => dot(a.direction, back) - dot(b.direction, back),
  )) {
    const [dx, dy] = [dot(direction, right), -dot(direction, up)];
    context.strokeStyle = context.fillStyle = color;
    context.beginPath();
    context.moveTo(x, y);
    context.lineTo(x + dx * 24, y + dy * 24);
    context.stroke();
    // Pointing straight at or away from the viewer it has no length, and its name says nothing.
    if (Math.hypot(dx, dy) > 0.2) context.fillText(name, x + dx * 35, y + dy * 35);
  }
}

function drawTag(context: Context2d, text: string, x: number, y: number, size: number) {
  context.font = font(size, 600);
  const width = context.measureText(text).width + 12;
  context.fillStyle = "rgb(8 10 14 / 78%)";
  context.beginPath();
  context.roundRect(x, y, width, size + 9, 4);
  context.fill();
  context.fillStyle = "#ffffff";
  context.textAlign = "left";
  context.textBaseline = "top";
  context.fillText(text, x + 6, y + 5);
}

/** Largest parts first. One whose name would cover another's goes without. */
function drawNames(
  context: Context2d,
  parts: ReadonlyArray<{ readonly name: string; readonly box: Bounds }>,
  camera: CadCamera,
  tile: { x: number; y: number; width: number; height: number },
) {
  const placed: Array<{ x: number; y: number; width: number }> = [];
  context.font = font(14, 600);
  for (const { name, box } of parts) {
    if (placed.length >= MAX_LABELS) return;
    const at = projectPoint(camera, centerOf(box), tile.width, tile.height);
    if (!at) continue;
    const text = name.length > 28 ? `${name.slice(0, 27)}…` : name;
    const width = context.measureText(text).width + 12;
    const [x, y] = [at.x - width / 2, at.y - 11];
    const inside = x > 0 && y > 30 && x + width < tile.width && y + 24 < tile.height;
    const covers = placed.some(
      (other) => Math.abs(other.y - y) < 25 && x < other.x + other.width && other.x < x + width,
    );
    if (!inside || covers) continue;
    placed.push({ x, y, width });
    drawTag(context, text, tile.x + x, tile.y + y, 14);
  }
}

/** Whether a point is in a view. If so, a ring goes around it, with a dark line so that it shows on anything. */
function drawMark(
  context: Context2d,
  [x, y, z]: NonNullable<CadPictureRequest["mark"]>,
  camera: CadCamera,
  tile: { x: number; y: number; width: number; height: number },
) {
  const at = projectPoint(camera, [x / 1e3, y / 1e3, z / 1e3], tile.width, tile.height);
  const isInside = at && at.x > 0 && at.y > 0 && at.x < tile.width && at.y < tile.height;
  if (!isInside) return false;
  for (const [color, line] of [
    ["#0b0d11", 9],
    ["#ff4fd8", 5],
  ] as const) {
    context.strokeStyle = color;
    context.lineWidth = line;
    context.beginPath();
    context.arc(tile.x + at.x, tile.y + at.y, 15, 0, 2 * Math.PI);
    context.stroke();
  }
  return true;
}

function wrap(context: Context2d, text: string, width: number) {
  const lines: Array<string> = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    const longer = line === "" ? word : `${line} ${word}`;
    if (line !== "" && context.measureText(longer).width > width) {
      lines.push(line);
      line = word;
    } else line = longer;
  }
  return [...lines, line];
}

// Chromium can defer convertToBlob for a second on a hidden page. This page has
// no input to block, so encode the finished sheet immediately at the same quality.
function encode(canvas: HTMLCanvasElement) {
  const url = canvas.toDataURL("image/jpeg", 0.9);
  const prefix = "data:image/jpeg;base64,";
  if (!url.startsWith(prefix)) throw new Error("Could not encode the picture.");
  return url.slice(prefix.length);
}

// Agents read these, in the language of the tools.
const OUT_OF_TIME = "NOT DRAWN: out of time";
const onlySome = (drawn: number, all: number) =>
  `ONLY ${drawn} OF ${all} PARTS ARE DRAWN, as asked.`;
const notMarked = (items: CadPictureRequest["highlight"]) => {
  const names = items.map(({ name }) => name);
  const more = names.length > 5 ? ` and ${names.length - 5} more` : "";
  return `NOT IN BLUE, because it is not known which faces they made: ${names.slice(0, 5).join(", ")}${more}.`;
};

async function draw(request: CadPictureRequest): Promise<CadPictureResult> {
  const started = performance.now();
  // Compile the worker's shaders while the model arrives.
  const viewer = createCadViewer();
  try {
    return await compose(request, viewer, started);
  } finally {
    viewer.dispose();
  }
}

async function compose(
  request: CadPictureRequest,
  viewer: ReturnType<typeof createCadViewer>,
  started: number,
): Promise<CadPictureResult> {
  const file = await download(request.byteLength);
  const isMoved = Object.keys(request.places ?? {}).length > 0;
  let bytes = isMoved ? movedTo(file, request.places!) : file;
  const model = readCadModel(bytes.buffer);
  const all = model.header.parts;

  const [only, hide] = [find(all, request.only), find(all, request.hide)];
  const parts = all.filter(
    (part) => (request.only.length === 0 || only.parts.has(part)) && !hide.parts.has(part),
  );
  // An empty picture would look like an empty model.
  if (parts.length === 0) return { _tag: "failed", reason: "nothing-left", detail: "" };
  const geometry = withParts(model, parts);
  const bounds = parts.length === all.length ? model.header.bounds : reachOf(geometry);
  if (parts.length < all.length) bytes = withHeader(bytes, { parts, bounds });

  const [fit, highlight] = [
    find(parts, request.fit),
    find(
      parts,
      request.highlight.map(({ id }) => id),
    ),
  ];
  const { unknown } = find(all, [...request.fit, ...request.highlight.map(({ id }) => id)]);
  // What is only left out gets no line of its own: the picture says that parts are missing.
  const unmarked = request.highlight.filter(({ id }) => unknown.includes(id));
  const featurePoints = fit.features.flatMap((id) => {
    const box = featureBounds(geometry, id);
    if (!box) return [];
    const [center, room] = [centerOf(box), diagonalOf(bounds) * FEATURE_SURROUNDINGS];
    const around: Bounds = {
      min: [center[0] - room, center[1] - room, center[2] - room],
      max: [center[0] + room, center[1] + room, center[2] + room],
    };
    return [...cornersOf(box), ...cornersOf(around)];
  });
  const fitted = [
    ...[...fit.parts].flatMap((part) => cornersOf(boxOf(geometry, part))),
    ...featurePoints,
  ];
  const framed = fitted.length > 0 ? boundsOf(fitted) : bounds;
  const selected = [...[...highlight.parts].map(({ partId }) => partId), ...highlight.features];
  const named = request.names
    ? parts
        .map((part) => ({ name: part.name, box: boxOf(geometry, part) }))
        .toSorted((a, b) => diagonalOf(b.box) - diagonalOf(a.box))
    : [];

  const tile = request.views.length === 1 ? TILE.alone : TILE.beside;
  const columns = Math.min(2, request.views.length);
  const rows = Math.ceil(request.views.length / columns);
  const width = columns * tile.width + (columns - 1) * GAP;
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d")!;
  context.font = font(CAPTION.size, 600);
  const lines = [
    ...request.caption,
    ...(selected.length === 0 ? [] : [{ text: request.highlightCaption, warning: false }]),
    // Without these, what is not blue would look unchanged, and what is not drawn would look gone.
    ...(unmarked.length === 0 ? [] : [{ text: notMarked(unmarked), warning: true }]),
    ...(parts.length === all.length
      ? []
      : [{ text: onlySome(parts.length, all.length), warning: true }]),
  ];
  const caption = lines.flatMap(({ text, warning }) =>
    wrap(context, text, width - 2 * CAPTION.padding).map((line) => ({ line, warning })),
  );
  const top = caption.length * CAPTION.line + 2 * CAPTION.padding;
  canvas.width = width;
  canvas.height = top + rows * tile.height + (rows - 1) * GAP;
  context.fillStyle = "#0b0d11";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.font = font(CAPTION.size, 600);
  context.textBaseline = "top";
  for (const [index, { line, warning }] of caption.entries()) {
    context.fillStyle = warning ? CAPTION.warning : CAPTION.plain;
    context.fillText(line, CAPTION.padding, CAPTION.padding + index * CAPTION.line + 3);
  }

  const host = document.createElement("div");
  host.style.cssText = `position:absolute;inset:0 auto auto 0;width:${tile.width}px;height:${tile.height}px`;
  host.append(viewer.canvas);
  document.body.append(host);
  const cameras: Array<CadPictureCamera> = [];
  let slowest = 0;
  try {
    await viewer.load("model", bytes.buffer);
    for (const [index, view] of request.views.entries()) {
      const x = (index % columns) * (tile.width + GAP);
      const y = top + Math.floor(index / columns) * (tile.height + GAP);
      const start = performance.now();
      if (index > 0 && start - started + slowest > request.timeForViewsMs) {
        drawTag(context, OUT_OF_TIME, x + 8, y + 8, 16);
        continue;
      }
      const camera = cameraFor(view, framed, tile.width / tile.height);
      const shown = viewer.show("model", camera);
      // Reaches the viewer before it draws, so the first picture has it and none is drawn twice.
      if (index === 0) viewer.select(selected);
      await shown;
      context.fillStyle = BACKGROUND;
      context.fillRect(x, y, tile.width, tile.height);
      context.drawImage(viewer.canvas, x, y, tile.width, tile.height);
      drawNames(context, named, camera, { x, y, ...tile });
      drawAxes(context, camera, x + 52, y + tile.height - 52);
      const pose = describeCamera(camera);
      const isMarked = !request.mark || drawMark(context, request.mark, camera, { x, y, ...tile });
      const name =
        typeof view === "string" ? view : `azimuth ${pose.azimuth}, elevation ${pose.elevation}`;
      drawTag(
        context,
        isMarked ? name : `${name}. THE MARK IS OUTSIDE THIS VIEW`,
        x + 8,
        y + 8,
        16,
      );
      cameras.push(pose);
      slowest = Math.max(slowest, performance.now() - start);
    }
  } finally {
    host.remove();
  }
  return {
    _tag: "drawn",
    jpeg: encode(canvas),
    width: canvas.width,
    height: canvas.height,
    cameras,
    size: [
      mm(bounds.max[0] - bounds.min[0]),
      mm(bounds.max[1] - bounds.min[1]),
      mm(bounds.max[2] - bounds.min[2]),
    ],
    parts: parts.map(({ partId, name }) => ({ partId, name })),
    partsInShape: all.length,
    // A feature makes faces, and only whole parts can be left out.
    unknownParts: [only, hide].flatMap(({ unknown, features }) => [...unknown, ...features]),
    leftOut: [...fit.unknown, ...highlight.unknown].filter((text) => !unknown.includes(text)),
    unknown,
  };
}

/** Never rejects, because the server only sees a rejection as text. */
export const drawCadPicture = (request: CadPictureRequest): Promise<CadPictureResult> =>
  draw(request).catch((cause: unknown) => ({
    _tag: "failed" as const,
    reason: isCadViewerError(cause) ? cause.reason : "page",
    detail: cause instanceof Error ? cause.message : String(cause),
  }));

Object.assign(globalThis, { drawCadPicture });
