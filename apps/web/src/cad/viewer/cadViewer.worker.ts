import {
  CadViewerError,
  isCadViewerError,
  type CadCamera,
  type CadFocus,
  type CadHintVolume,
  type CadPickMode,
  type CadPlaces,
  type CadSection,
  type Vec3,
} from "./cadViewerTypes";
import type {
  CadViewerCall,
  CadViewerCalls,
  CadViewerMessage,
  CadViewerReply,
  FitMargin,
} from "./cadViewerProtocol";
import {
  approach,
  cameraFrame,
  cameraRay,
  add,
  dot,
  fitCamera,
  lookAcross,
  looksSame,
  orbit,
  pan,
  pixelsInside,
  projectPoint,
  retarget,
  STANDARD_VIEWS,
  TAN_HALF_FOV,
  zoom,
} from "./cadCamera";
import {
  boxAround,
  describeCorners,
  faceOutline,
  featureBounds,
  findEntities,
  boxCorners,
  partCorners,
  partCrossings,
  pickModel,
  readCadModel,
  withPlaces,
  type CadGeometry,
  type CadHit,
} from "./cadGeometry";
import { measure } from "./cadMeasure";
import {
  createCadRenderer,
  finish,
  LOOKS,
  NO_HIGHLIGHTS,
  type CadGpuModel,
  type CadScene,
} from "./cadRenderer";
import { findSpots } from "./cadSpots";

/** How long, in milliseconds, the camera takes to cover most of the way to where it is headed. */
const EASE = { drag: 22, wheel: 45, view: 90 };
/** In meters, how far around a place its frame is drawn. */
const BOX_MARGIN = 3e-4;
/** How close to an edge, in CSS pixels, still picks it. */
const EDGE_REACH = 5;
/** A pause this long, in milliseconds, starts a new scroll gesture. */
const WHEEL_PAUSE = 200;

const post = (reply: CadViewerReply, transfer: Array<Transferable> = []) =>
  self.postMessage(reply, { transfer });

type CadRenderer = ReturnType<typeof createCadRenderer>;
let renderer: CadRenderer | null = null;
/** Why there is no renderer. */
let unavailable: CadViewerError | null = null;
const models = new Map<string, CadGpuModel>();
/** Models on their way to the GPU, and the `load` calls that wait for them. */
const loading = new Map<string, { steps: Generator<void, CadGpuModel>; calls: Array<number> }>();
let canvas: OffscreenCanvas;
/** What the canvas should measure. It is resized just before drawing, so it never shows blank. */
let size: Extract<CadViewerMessage, { type: "resize" }> = {
  type: "resize",
  width: 0,
  height: 0,
  ratio: 1,
  margin: null,
};
let suspended = false;
let pickMode: CadPickMode = "geometry";
let clay = false;

interface Shown extends Omit<CadScene, "clay"> {
  readonly modelId: string;
  /** Keeps the previous reference for fitting later growth. */
  readonly isLookedAt: boolean;
  readonly estimating: boolean;
  /** With its parts at `places`. */
  readonly model: CadGpuModel;
  readonly places: CadPlaces | null;
  readonly focus: CadFocus | null;
  /** The automatic camera before a narrower window needed more room. */
  readonly original: CadCamera | null;
  /** Of an edit, without the frames that a focus adds. */
  readonly hint: ReadonlyArray<CadHintVolume> | null;
  readonly measuring: boolean;
  /** Up to two picks being measured. */
  readonly measured: ReadonlyArray<CadHit>;
}
/** What was asked for. The next frame draws it. */
let shown: Shown | null = null;
/** What `show` replaced and where its camera was headed, to go back to if the new one is never drawn. */
let replaced: {
  scene: Shown;
  goal: CadCamera | null;
  nextView: typeof nextView;
} | null = null;
/** What the canvas holds, and the size it was drawn for. */
type Picture = Omit<CadScene, "highlights" | "clay"> &
  Pick<Shown, "modelId" | "model" | "estimating"> & { readonly size: typeof size };
let onCanvas: Picture | null = null;
/** When a rebuild needs the estimate's GPU space, keep just its framing until the next show. */
let evictedEstimate: {
  camera: CadCamera;
  bounds: CadGeometry["header"]["bounds"];
  whole: boolean;
} | null = null;
/** The surface still visible on the page during a resize. */
let covered: Picture | "released" | null = null;
// The old bitmap can outlast a model replacement. Its part indices only belong to that model.
const visiblePicture = () => {
  if (shown?.estimating || covered === "released" || (covered && covered.model !== shown?.model))
    return null;
  const picture = covered ?? onCanvas;
  return picture?.estimating ? null : picture;
};
/** Where the camera is headed. The scene's own camera follows it. */
let goal: CadCamera | null = null;
let ease = EASE.view;
let dragging = false;
let hoverAt: readonly [number, number] | null = null;
let hoverPending = false;
let lastWheel = 0;

let frame = 0;
/** The frame that last moved the camera. Null when it is about to start. */
let movedAt: number | null = null;
let dirty = false;
/** A `show` waiting for its picture to reach the canvas. `keeps` is whether it keeps the camera. */
let showing: {
  call: number;
  drawn: boolean;
  keeps: boolean;
  fence?: ReturnType<CadRenderer["fencePicture"]>;
} | null = null;
/** A `setView` waiting for the canvas to have a size and for `show` to have drawn its own camera. */
let nextView: Extract<CadViewerMessage, { type: "view" }> | null = null;

/** The corners of the one before, leaving out those that were only looked at. */
let grewFrom: ReadonlyArray<Vec3> | null = null;

/** A new model waiting to fit once the canvas has a size, with `camera` only if it is not in view from there. */
let fitFrom: { margin: FitMargin; camera: CadCamera | null } | null = null;

const moving = () => goal !== null;
const hasSize = () => size.width > 0 && size.height > 0;
const aspect = () => size.width / size.height;

/** Every change ends up here, and no change means no frame. */
function requestFrame(redraw = true) {
  dirty ||= redraw;
  if (frame === 0 && !suspended) frame = requestAnimationFrame(onFrame);
}

function acknowledgePicture(readyAt: number | null) {
  if (!showing?.drawn) return;
  showing.fence?.dispose();
  post({ type: "answer", call: showing.call, output: readyAt });
  showing = null;
}

/** Only the latest highlight needs a receipt. Keep drawing and taking input while it renders. */
let focusing: { receipt: number; fence?: ReturnType<CadRenderer["fencePicture"]> } | null = null;
function clearFocusReceipt() {
  focusing?.fence?.dispose();
  focusing = null;
}

// A draw can return while the GPU is still working. Keep the next size replaceable on
// the main thread until that picture finishes, without blocking input or a new model.
let sizing: ReturnType<CadRenderer["fencePicture"]> | null = null;
let wantsSize = false;
function readSize() {
  try {
    if (sizing && !suspended && !sizing.ready()) {
      wantsSize = true;
      return requestFrame(false);
    }
  } catch {
    // A lost context gets a new viewer. A failed fence must not stop future resizes.
  }
  sizing?.dispose();
  sizing = null;
  wantsSize = false;
  post({ type: "readSize" });
}

function onFrame(now: number) {
  frame = 0;
  if (wantsSize) readSize();
  // Leave the thumbnail or saved view in place until the first picture is ready.
  // Poll without blocking input, replacement or context loss on this worker.
  if (showing?.fence) {
    try {
      if (!showing.fence.ready()) return requestFrame(false);
    } catch (cause) {
      // webglcontextlost restarts the viewer. A failure here would dismiss the picture first.
      if (isCadViewerError(cause) && cause.reason === "lost") return;
      return abandonShow(cause);
    }
  }
  acknowledgePicture(showing?.fence ? performance.timeOrigin + performance.now() : null);
  if (focusing?.fence) {
    try {
      if (focusing.fence.ready()) {
        post({ type: "focused", receipt: focusing.receipt });
        clearFocusReceipt();
      } else requestFrame(false);
    } catch {
      // A lost context gets another viewer. Never leave an untimed mark on a working one.
      post({ type: "focused", receipt: focusing.receipt });
      clearFocusReceipt();
    }
  }
  if (!renderer || !shown || !hasSize()) return;

  fitSize();
  let settled = false;
  if (fitFrom) {
    const { margin, camera } = fitFrom;
    if (
      !camera ||
      !isInView(cornersOf(shown), camera) ||
      (goal && !isInView(cornersOf(shown), shown.camera))
    ) {
      goal = null;
      const direction = camera ?? STANDARD_VIEWS.isometric;
      shown = {
        ...shown,
        original: null,
        camera: fitted(shown.model, direction, shown.explode, margin),
      };
    }
    fitFrom = null;
    dirty = true;
  }
  if (nextView && !showing) {
    const view = nextView;
    nextView = null;
    receive(view);
  }
  // `show` promises its own camera's picture, so nothing moves before that is drawn.
  if (goal && !showing) {
    // Counted between frames, because a frame's own time can be older than the input that led to it.
    const elapsed = movedAt === null ? 16 : now - movedAt;
    const next = approach(shown.camera, goal, 1 - Math.exp(-elapsed / ease));
    const arrived = looksSame(next, goal);
    shown = { ...shown, camera: arrived ? goal : goal.manual ? { ...next, manual: true } : next };
    if (arrived) goal = null;
    settled = arrived && !dragging;
    // What is under a resting pointer changed.
    if (settled) hoverPending = true;
    dirty = true;
  }
  if (hoverPending && !moving() && !dragging) {
    hoverPending = false;
    const hit = hoverAt && pick(hoverAt);
    const { highlights } = shown;
    if (
      hit?.entity.kind !== highlights.hovered?.kind ||
      hit?.entity.part !== highlights.hovered?.part ||
      hit?.entity.index !== highlights.hovered?.index
    ) {
      shown = { ...shown, highlights: { ...highlights, hovered: hit?.entity ?? null } };
      post({ type: "hover", pick: hit?.pick ?? null });
      dirty = true;
    }
  }
  if (dirty) {
    dirty = false;
    try {
      renderer.draw(shown.model, { ...shown, clay }, size);
      // Live also clears the progress line over an older assembly. Wait for the
      // new mesh to reach the GPU even when it inherits the previous camera.
      if (showing && (!showing.keeps || shown.model !== onCanvas?.model))
        showing.fence = renderer.fencePicture();
    } catch (cause) {
      if (isCadViewerError(cause) && cause.reason === "lost") return;
      const outOfMemory = isCadViewerError(cause) && cause.reason === "out-of-memory";
      if (!showing && !outOfMemory) throw cause;
      // The last picture stays, and the next change tries again.
      goal = null;
      if (showing) abandonShow(cause);
      return;
    }
    if (focusing && !focusing.fence) {
      try {
        focusing.fence = renderer.fencePicture();
        requestFrame(false);
      } catch {
        post({ type: "focused", receipt: focusing.receipt });
        clearFocusReceipt();
      }
    }
    if (onCanvas && onCanvas.size !== size && !showing) {
      sizing?.dispose();
      try {
        sizing = renderer.fencePicture();
      } catch {
        sizing = null;
      }
    }
    if (showing) showing.drawn = true;
    replaced = null;
    reportPicture(shown);
  }
  if (settled) post({ type: "settled" });
  movedAt = now;
  if (moving() || nextView || showing?.drawn) requestFrame(false);
}

/** To be called with what was just drawn, because it decides what the canvas is asked about. */
function reportPicture({ modelId, model, camera, explode, section, estimating }: Shown) {
  const newModel = onCanvas?.model !== model;
  const news =
    newModel ||
    onCanvas?.camera !== camera ||
    onCanvas.explode !== explode ||
    onCanvas.size !== size;
  onCanvas = { modelId, model, camera, explode, section, estimating, size };
  if (!news) return;
  const [width, height] = [size.width / size.ratio, size.height / size.ratio];
  const { header, explodeOffsets } = model.geometry;
  const described = newModel
    ? {
        ...header.bounds,
        hasUnknownBodies: header.parts.some(({ isSolid }) => isSolid === undefined),
        partOffsets: new Map(
          header.parts.map(({ partId }, index) => [partId, explodeOffsets[index]!]),
        ),
      }
    : null;
  post({ type: "drawn", modelId, camera, explode, width, height, model: described });
}

/** Goes back to what `show` replaced, because what it asked for will never be drawn. */
function abandonShow(cause: unknown) {
  showing?.fence?.dispose();
  if (showing) fail(showing.call)(cause);
  showing = null;
  goal = replaced?.goal ?? null;
  movedAt = null;
  fitFrom = null;
  nextView = replaced?.nextView ?? null;
  shown = replaced?.scene ?? null;
  replaced = null;
  hoverPending = true;
  requestFrame();
}

function pick(
  [x, y]: readonly [number, number],
  frame = size,
  picture: Pick<Shown, "camera" | "explode" | "model" | "section"> | null = shown,
): CadHit | null {
  if (shown?.estimating || !picture || !hasSize()) return null;
  const [width, height] = [frame.width / frame.ratio, frame.height / frame.ratio];
  const ray = cameraRay(picture.camera, (x / width) * 2, (-y / height) * 2, width / height);
  return pickModel(picture.model.geometry, ray, {
    mode: pickMode,
    explode: picture.explode,
    section: picture.section,
    edgeReach: (EDGE_REACH * 2 * TAN_HALF_FOV) / height,
  });
}

function fitted(
  model: CadGpuModel,
  direction: Pick<CadCamera, "azimuth" | "elevation">,
  explode: number,
  margin: FitMargin,
  corners = [...partCorners(model.geometry, explode)],
) {
  return fitCamera(
    direction,
    boxAround(corners).center,
    corners,
    aspect(),
    margin && {
      x: (margin.x * size.ratio) / size.width,
      y: (margin.y * size.ratio) / size.height,
    },
  );
}

const cornersOf = ({ model, explode }: Pick<Shown, "model" | "explode">) => [
  ...partCorners(model.geometry, explode),
];

const isInView = (
  corners: ReadonlyArray<Vec3>,
  camera: CadCamera,
  { width, height }: Pick<typeof size, "width" | "height"> = size,
) =>
  corners.every((corner) => {
    const at = projectPoint(camera, corner, width, height);
    return at !== null && at.x >= 0 && at.y >= 0 && at.x <= width && at.y <= height;
  });

/** Use the new aspect before drawing. Never accumulate zoom across a drag or enlarge past the original fit. */
function fitSize() {
  if (!shown || !onCanvas || size === onCanvas.size || dragging || nextView) return;
  // A revision that inherits an automatic view must also inherit a pending resize.
  // Explicit cameras and comparisons keep the view that was requested.
  if (showing && !showing.drawn && !(showing.keeps && fitFrom)) return;
  if (size.width === onCanvas.size.width && size.height === onCanvas.size.height && !shown.original)
    return;
  const camera = goal ?? shown.camera;
  if (camera.manual) return;
  const original = shown.original ?? camera;
  const corners = cornersOf(shown);
  if (!fitFrom && !isInView(corners, goal ?? onCanvas.camera, onCanvas.size)) return;
  const fit = fitted(shown.model, original, shown.explode, size.margin, corners);
  const narrow = fit.distance > original.distance || !isInView(corners, original);
  const next = narrow ? fit : original;
  if (goal) goal = next;
  else fitFrom = null;
  shown = { ...shown, camera: goal ? shown.camera : next, original: narrow ? original : null };
}

function moveTo(camera: CadCamera, milliseconds: number, manual = true) {
  if (!moving()) movedAt = null;
  if (shown) shown = { ...shown, original: null };
  goal = manual ? { ...camera, manual: true } : camera;
  ease = milliseconds;
  requestFrame();
}

function clearHover() {
  if (!shown?.highlights.hovered) return;
  shown = { ...shown, highlights: { ...shown.highlights, hovered: null } };
  post({ type: "hover", pick: null });
  requestFrame();
}

function setMeasured(measuring: boolean, hits: Shown["measured"]) {
  if (!shown) return;
  const [first, second] = hits;
  const measurement = first
    ? measure(shown.model.geometry, second ? [first, second] : [first])
    : null;
  shown = {
    ...shown,
    measuring,
    measured: hits,
    highlights: {
      ...shown.highlights,
      selected: hits.map(({ entity }) => entity),
      measured:
        first && second && measurement?.distance
          ? [
              { point: measurement.distance.from, part: first.entity.part },
              { point: measurement.distance.to, part: second.entity.part },
            ]
          : null,
    },
  };
  post({ type: "measure", measurement });
  requestFrame();
}

/** Starts a new task for each piece. Timers would wait a few milliseconds every time. */
const nextPiece = new MessageChannel();
nextPiece.port2.onmessage = ({ data }: MessageEvent<string>) => upload(data);

/** Uploads the next piece of a model, or with `whole` all that is left. Frames fit in between pieces. */
function upload(modelId: string, whole = false) {
  const { steps, calls } = loading.get(modelId) ?? {};
  if (!steps || !calls) return;
  try {
    if (!renderer) throw unavailable ?? new CadViewerError({ reason: "lost" });
    const step = whole ? { done: true as const, value: finish(steps) } : steps.next();
    if (!step.done) return nextPiece.port1.postMessage(modelId);
    models.set(modelId, step.value);
    const { gpuBytes } = step.value;
    for (const call of calls) post({ type: "answer", call, output: { gpuBytes } });
  } catch (cause) {
    for (const call of calls) fail(call)(cause);
  }
  loading.delete(modelId);
}

/**
 * Surfaces exactly on a section belong to either side by rounding alone, as where two halves meet.
 * Moving it in by a millionth of the model removes them all, and the cut face takes their place.
 */
function inward({ normal, offset }: CadSection, { geometry }: CadGpuModel): CadSection {
  const reach = geometry.diagonal + Math.hypot(...geometry.center);
  return { normal, offset: offset - reach * 1e-6 };
}

/** A loaded model with its parts at `places`. The one from `last` or the loaded one if they are there. */
function placed(file: CadGpuModel, places: CadPlaces | null, last = file): CadGpuModel {
  const geometry = withPlaces(file.geometry, places, last.geometry);
  return [last, file].find((known) => known.geometry === geometry) ?? { ...file, geometry };
}

/** A frame around a place, which has to be seen even where it is as flat as a face. */
function frameOf({ min, max }: NonNullable<CadFocus["boxes"]>[number]): CadHintVolume {
  const [left, front, low] = min.map((value) => value - BOX_MARGIN) as [number, number, number];
  const [right, back, high] = max.map((value) => value + BOX_MARGIN) as [number, number, number];
  const base: ReadonlyArray<Vec3> = [
    [left, front, low],
    [right, front, low],
    [right, back, low],
    [left, back, low],
  ];
  return { effect: "mark", loops: [base], along: [0, 0, high - low] };
}

/** What a focus makes of a model's highlights. A hint of an edit is drawn beside its frames. */
function focused(
  geometry: CadGeometry,
  focus: CadFocus | null,
  hint: ReadonlyArray<CadHintVolume> | null,
) {
  const boxes = focus?.boxes?.map(frameOf) ?? [];
  if (!focus) return { looks: null, marked: [], hint };
  const [clear, marked] = [
    focus.clear === "all" ? null : new Set(focus.clear),
    new Set(focus.marked),
  ];
  return {
    looks: Uint8Array.from(geometry.header.parts, ({ partId }) =>
      marked.has(partId)
        ? LOOKS.marked
        : clear === null || clear.has(partId)
          ? LOOKS.clear
          : LOOKS.faded,
    ),
    marked: findEntities(geometry, focus.marked ?? []).filter(({ kind }) => kind === "face"),
    hint: boxes.length === 0 ? hint : [...(hint ?? []), ...boxes],
  };
}

/** A small correction at an edge of the viewport must not cause a second camera jump. */
function closeToEstimate({ min, max }: CadGeometry["header"]["bounds"], actual: CadGpuModel) {
  const bounds = actual.geometry.header.bounds;
  return min.every((low, i) => {
    const tolerance = (max[i]! - low) * 0.02;
    return (
      Math.abs(bounds.min[i]! - low) <= tolerance && Math.abs(bounds.max[i]! - max[i]!) <= tolerance
    );
  });
}

function show(input: CadViewerCalls["show"]["input"], call: number) {
  const { modelId, camera: asked, wasInView, margin } = input;
  const keeps = typeof asked === "string";
  const model = models.get(modelId);
  if (!model) throw new CadViewerError({ reason: "not-loaded" });
  showing?.fence?.dispose();
  if (showing) fail(showing.call)(new CadViewerError({ reason: "superseded" }));
  const neverDrawn = showing !== null && !showing.drawn;
  if (!neverDrawn) {
    clearHover();
    replaced = shown && { scene: shown, goal, nextView };
    if (shown && !shown.isLookedAt) grewFrom = cornersOf(shown);
  }
  // A model that was never drawn has no view to carry on from, unless it was itself carrying one on.
  const last = neverDrawn && !showing?.keeps ? (replaced?.scene ?? null) : shown;
  const kept = keeps ? last : null;
  const evicted = !kept && asked === "rebuilt" ? evictedEstimate : null;
  evictedEstimate = null;
  const camera = keeps ? (evicted?.camera ?? null) : asked;
  const estimatedBounds =
    kept?.estimating && onCanvas?.model === kept.model
      ? kept.model.geometry.header.bounds
      : evicted?.bounds;
  const corrected =
    asked === "rebuilt" && !!estimatedBounds && closeToEstimate(estimatedBounds, model);
  // A tiny correction can cross the edge. Keep judging later growth against the
  // estimate that fit until a new edit or the user's own movement replaces it.
  const isLookedAt = (kept !== null && asked === "current") || corrected;
  const { estimating } = input;
  showing = { call, drawn: false, keeps: kept !== null };
  fitFrom = null;
  if (!kept || kept !== shown) {
    goal = kept ? (replaced?.goal ?? null) : null;
    nextView = kept ? (replaced?.nextView ?? null) : null;
    movedAt = null;
    const whole = evicted?.whole ?? wasInView;
    fitFrom =
      kept || corrected || (camera && (!whole || camera.manual)) ? null : { margin, camera };
  }
  const before = kept ?? shown;
  if (before?.modelId !== modelId) {
    const places = estimating ? null : (kept?.places ?? null);
    const focus = estimating ? null : (kept?.focus ?? null);
    shown = {
      modelId,
      isLookedAt,
      estimating,
      original: kept?.original ?? null,
      model: placed(model, places),
      places,
      focus,
      explode: kept?.explode ?? 0,
      section: estimating ? null : (kept?.section ?? null),
      hint: null,
      highlights: {
        ...NO_HIGHLIGHTS,
        ...focused(model.geometry, focus, null),
        selected: findEntities(model.geometry, input.selectedParts).filter(
          ({ kind }) => kind === "part",
        ),
      },
      measuring: false,
      measured: [],
      // Until the next frame, which fits it.
      camera: kept?.camera ?? camera ?? NO_CAMERA,
    };
  } else
    shown = {
      ...before,
      isLookedAt,
      estimating,
      original: kept?.original ?? null,
      camera: camera ?? before.camera,
    };
  // Local and assembly drafts can be replaced again immediately. Fit the first frame, never
  // a later animation. A comparison ("current") does not replace the last working version.
  if (kept && !isLookedAt && !dragging && !nextView) {
    const from = goal ?? kept.camera;
    // Judge the camera and geometry of the same finished frame. Either may already
    // have changed for a pending resize or a draft that never made it to the canvas.
    const previous = asked === "assembly-draft" ? cornersOf(onCanvas ?? kept) : grewFrom;
    if (
      !from.manual &&
      previous &&
      isInView(previous, goal ?? onCanvas?.camera ?? from, onCanvas?.size ?? size)
    ) {
      fitFrom = { camera: from, margin };
    }
  }
  hoverPending = true;
  requestFrame();
}

const NO_CAMERA: CadCamera = { target: [0, 0, 0], azimuth: 0, elevation: 0, distance: 1 };

function read(bytes: ArrayBuffer) {
  try {
    return readCadModel(bytes);
  } catch (cause) {
    // Reading past the end of a cut-off file throws a RangeError, and a damaged header a SyntaxError.
    throw isCadViewerError(cause)
      ? cause
      : new CadViewerError({ reason: "invalid-model", detail: String(cause) });
  }
}

// An outline can cross a redraw on the way here. Resolve its center against the
// same picture used for the hit test.
function outlineRows(
  outline: CadViewerCalls["pickInside"]["input"]["outline"],
  frame: typeof size,
) {
  const x = frame.width / (2 * frame.ratio);
  const y = frame.height / (2 * frame.ratio);
  return pixelsInside(
    outline.map((point) => ({ x: point.x + x, y: point.y + y })),
    frame,
  );
}

function answer(message: CadViewerCall) {
  const { call } = message;
  if (!renderer) throw unavailable ?? new CadViewerError({ reason: "unsupported" });
  if (shown?.estimating) {
    switch (message.name) {
      case "capture":
      case "boundsOf":
      case "crossings":
      case "outlineOf":
        return post({ type: "answer", call, output: null });
      case "cornersOfPart":
      case "pickInside":
      case "spotsInside":
        return post({ type: "answer", call, output: [] });
    }
  }
  switch (message.name) {
    case "load": {
      const { modelId, bytes } = message.input;
      const loaded = models.get(modelId);
      if (loaded) {
        const { gpuBytes } = loaded;
        return post({ type: "answer", call, output: { gpuBytes } });
      }
      const onItsWay = loading.get(modelId);
      if (onItsWay) return void onItsWay.calls.push(call);
      loading.set(modelId, { steps: renderer.upload(read(bytes)), calls: [call] });
      return upload(modelId);
    }
    case "show":
      upload(message.input.modelId, true);
      return show(message.input, call);
    case "pickInside": {
      // The outline was drawn over the picture on the canvas, which `shown` can already be ahead of.
      const picture = visiblePicture();
      const rows = picture && outlineRows(message.input.outline, picture.size);
      if (!picture || !rows?.length) return post({ type: "answer", call, output: [] });
      const { model, size: drawn } = picture;
      const output = describeCorners(model.geometry, renderer.look(model, picture, drawn, rows));
      return post({ type: "answer", call, output });
    }
    case "spotsInside": {
      const picture = visiblePicture();
      const rows = picture && outlineRows(message.input.outline, picture.size);
      const output =
        picture && rows?.length
          ? findSpots(picture.model.geometry, picture, picture.size, rows)
          : [];
      return post({ type: "answer", call, output });
    }
    case "cornersOfPart": {
      const geometry = shown?.model.geometry;
      const index =
        geometry?.header.parts.findIndex(({ partId }) => partId === message.input.partId) ?? -1;
      const output = geometry && index >= 0 ? [...boxCorners(geometry, index, 0)] : [];
      return post({ type: "answer", call, output });
    }
    case "boundsOf": {
      const output = shown && featureBounds(shown.model.geometry, message.input.featureId);
      return post({ type: "answer", call, output });
    }
    case "crossings": {
      const { partId, rays } = message.input;
      const output = shown && partCrossings(shown.model.geometry, partId, rays);
      return post({ type: "answer", call, output });
    }
    case "outlineOf": {
      const output =
        shown && faceOutline(shown.model.geometry, message.input.faceId, message.input.partId);
      return post({ type: "answer", call, output });
    }
    case "capture": {
      // A picture that `show` has yet to draw is not the current one.
      const waiting = (showing && !showing.drawn) || nextView || moving() || dragging;
      if (!shown || !hasSize() || waiting || shown.explode > 0)
        return post({ type: "answer", call, output: null });
      fitSize();
      const { modelId, camera, highlights, section, places } = shown;
      const { hovered, selected, hint, looks } = highlights;
      const plain = { ...shown, section: null, highlights: NO_HIGHLIGHTS };
      const model = models.get(modelId)!;
      const isWhole = isInView(cornersOf({ ...shown, model }), camera);
      const taken = (clay ? [true, false] : [false]).map((clay) => {
        renderer!.draw(model, { ...plain, clay }, size);
        return createImageBitmap(canvas);
      });
      // Put the live picture back in the same task, so the one of the whole model never shows.
      if (clay || section || places || hovered || selected.length > 0 || hint || looks)
        renderer.draw(shown.model, { ...shown, clay }, size);
      // While suspended it can be ahead of the last frame.
      reportPicture(shown);
      if (suspended) renderer.freeTargets();
      return void Promise.all(taken).then((images) => {
        const [image, inColor] = images as [ImageBitmap, ImageBitmap?];
        const output = { image, inColor: inColor ?? null, camera, isWhole };
        post({ type: "answer", call, output }, images);
      }, fail(call));
    }
  }
}

/** An error that the viewer did not throw itself says nothing about the graphics or the file. */
const asViewerError = (cause: unknown) =>
  isCadViewerError(cause)
    ? cause
    : new CadViewerError({ reason: "unexpected", detail: String(cause) });

const fail = (call: number) => (cause: unknown) => {
  const { reason, detail = "" } = asViewerError(cause);
  post({ type: "failure", call, reason, detail });
};

function receive(message: CadViewerMessage) {
  switch (message.type) {
    case "start":
      canvas = message.canvas;
      canvas.addEventListener("webglcontextlost", () => {
        renderer = null;
        unavailable = new CadViewerError({ reason: "lost" });
        post({ type: "lost" });
      });
      try {
        renderer = createCadRenderer(canvas);
      } catch (cause) {
        unavailable = asViewerError(cause);
      }
      return;
    case "call":
      try {
        answer(message);
      } catch (cause) {
        fail(message.call)(cause);
      }
      return;
    case "sizeChanged":
      return readSize();
    case "uncover":
      covered = null;
      return;
    case "resize":
      if (message.covered) covered ??= onCanvas;
      size = message;
      return requestFrame();
    case "suspend":
      clearFocusReceipt();
      suspended = true;
      if (sizing) readSize();
      cancelAnimationFrame(frame);
      frame = 0;
      renderer?.freeTargets();
      return;
    case "resume":
      suspended = false;
      return requestFrame();
    case "release": {
      upload(message.modelId, true);
      const model = models.get(message.modelId);
      if (!model) return;
      // The bitmap is still on screen. Free its geometry without accepting picks behind it.
      if (covered !== "released" && covered?.modelId === message.modelId) covered = "released";
      models.delete(message.modelId);
      renderer?.forget(model);
      if (replaced?.scene.modelId === message.modelId) replaced = null;
      if (onCanvas?.modelId === message.modelId) {
        if (message.keepPicture && onCanvas.estimating) {
          grewFrom = cornersOf(onCanvas);
          evictedEstimate = {
            camera: onCanvas.camera,
            bounds: onCanvas.model.geometry.header.bounds,
            whole: isInView(grewFrom, onCanvas.camera, onCanvas.size),
          };
        }
        onCanvas = null;
        // The canvas can keep the last frame without any of the old geometry.
        if (!message.keepPicture) renderer?.clear();
        post({ type: "blank" });
      }
      if (shown?.modelId !== message.modelId) return;
      // Eviction between drawing and the next frame still leaves that picture on screen.
      if (message.keepPicture) acknowledgePicture(null);
      clearHover();
      return abandonShow(new CadViewerError({ reason: "superseded" }));
    }
    case "clay":
      clay = message.on;
      requestFrame();
      // For whoever keeps a picture of every view, because the last one now has the other look.
      if (shown && !showing && !moving() && !dragging) post({ type: "settled" });
      return;
    case "pickMode":
      pickMode = message.mode;
      hoverPending = true;
      return requestFrame(false);
    case "hover":
      hoverAt = message.at;
      hoverPending = true;
      return requestFrame(false);
    case "dragEnd":
      dragging = false;
      hoverPending = true;
      requestFrame(false);
      // Already at rest when the button came up, so nothing else would report it.
      if (shown && !moving()) post({ type: "settled" });
      return;
  }
  // The rest act on the model on screen. Temporary shapes allow navigation only.
  if (!shown) return;
  if (
    shown.estimating &&
    message.type !== "view" &&
    message.type !== "drag" &&
    message.type !== "wheel"
  )
    return;
  switch (message.type) {
    case "view": {
      if (!hasSize() || showing) {
        goal = null;
        // A standard view that is waiting fits the model already.
        if (message.view !== "fit" || !nextView) nextView = message;
        return requestFrame(false);
      }
      const direction =
        message.view === "fit" ? (goal ?? shown.camera) : STANDARD_VIEWS[message.view];
      return moveTo(
        fitted(shown.model, direction, shown.explode, message.margin),
        message.animate ? EASE.view : 1e-3,
        message.view !== "fit",
      );
    }
    case "select":
      shown = {
        ...shown,
        highlights: {
          ...shown.highlights,
          selected: findEntities(shown.model.geometry, message.ids, message.partId),
        },
      };
      return requestFrame();
    case "focus": {
      clearFocusReceipt();
      if (message.receipt !== undefined) focusing = { receipt: message.receipt };
      const { focus } = message;
      const looks = focused(shown.model.geometry, focus, shown.hint);
      shown = { ...shown, focus, highlights: { ...shown.highlights, ...looks } };
      return requestFrame();
    }
    case "places": {
      const { places } = message;
      const last = shown.model;
      const model = placed(models.get(shown.modelId)!, places, last);
      shown = { ...shown, places, model };
      if (model === last) return;
      const moved = shown.measured.some(
        ({ entity: { part } }) =>
          model.geometry.header.parts[part] !== last.geometry.header.parts[part],
      );
      if (moved) setMeasured(shown.measuring, []);
      hoverPending = true;
      return requestFrame();
    }
    case "hint":
      shown = {
        ...shown,
        hint: message.volumes,
        highlights: {
          ...shown.highlights,
          ...focused(shown.model.geometry, shown.focus, message.volumes),
        },
      };
      return requestFrame();
    case "lookAcross": {
      // Nothing to turn to while another model or view is on its way.
      if (!hasSize() || showing || nextView) return;
      const across = lookAcross(goal ?? shown.camera, message.normal);
      return moveTo(across, message.animate ? EASE.view : 1e-3);
    }
    case "section":
      shown = { ...shown, section: message.section && inward(message.section, shown.model) };
      hoverPending = true;
      return requestFrame();
    case "explode":
      shown = { ...shown, explode: message.amount };
      hoverPending = true;
      return requestFrame();
    case "measuring":
      return setMeasured(message.on, []);
  }
  // And these say where the pointer is on it, which takes a picture to point at.
  if (!hasSize() || (fitFrom && !fitFrom.camera)) return;
  if (fitFrom && (message.type === "drag" || message.type === "wheel")) fitFrom = null;
  switch (message.type) {
    case "click": {
      if (showing && !showing.drawn) return;
      const picture = visiblePicture();
      if (!picture) return;
      const hit = pick(message.at, picture.size, covered ? picture : shown);
      if (shown.measuring) {
        const first = shown.measured.length === 1 ? shown.measured : [];
        return setMeasured(true, hit ? [...first, hit] : []);
      }
      shown = { ...shown, highlights: { ...shown.highlights, selected: hit ? [hit.entity] : [] } };
      post({ type: "select", pick: hit?.pick ?? null });
      return requestFrame();
    }
    case "drag": {
      clearHover();
      dragging = true;
      const [dx, dy] = message.by;
      const from = goal ?? shown.camera;
      return moveTo(
        message.action === "orbit"
          ? orbit(from, dx, dy)
          : pan(from, dx, dy, size.height / size.ratio),
        EASE.drag,
      );
    }
    case "wheel": {
      const now = performance.now();
      let from = goal ?? shown.camera;
      if (now - lastWheel > WHEEL_PAUSE) {
        // Zoom toward the surface under the pointer, by bringing the target to its depth.
        const hit = pick(message.at, onCanvas?.size);
        if (hit) {
          const { eye, back } = cameraFrame(shown.camera);
          const point = add(
            hit.pick.point,
            shown.model.geometry.explodeOffsets[hit.entity.part]!,
            shown.explode,
          );
          shown = { ...shown, camera: retarget(shown.camera, dot(add(eye, point, -1), back)) };
          from = shown.camera;
        }
      }
      lastWheel = now;
      const { diagonal, header } = shown.model.geometry;
      const { min, max } = header.bounds;
      const distance = Math.min(
        // Parts at other places can reach much farther than the file's. Once they are back, the camera
        // can already be farther out than this, and zooming out must not bring it closer.
        Math.max(diagonal * 20, Math.hypot(...add(max, min, -1)) * 20, from.distance),
        Math.max(diagonal * 1e-3, from.distance * Math.exp(message.delta * 0.0015)),
      );
      const [x, y] = message.at;
      const { right, up } = cameraFrame(from);
      const half = TAN_HALF_FOV * from.distance;
      const [width, height] = [size.width / size.ratio, size.height / size.ratio];
      const anchor = add(
        add(from.target, right, (x / width) * 2 * half * aspect()),
        up,
        (-y / height) * 2 * half,
      );
      return moveTo(zoom(from, distance / from.distance, anchor), EASE.wheel);
    }
  }
}

self.addEventListener("message", (event: MessageEvent<CadViewerMessage>) => receive(event.data));
