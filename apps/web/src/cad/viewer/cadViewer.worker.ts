import {
  CadViewerError,
  isCadViewerError,
  type CadCamera,
  type CadPickMode,
} from "./cadViewerTypes";
import type { CadViewerCall, CadViewerMessage, CadViewerReply } from "./cadViewerProtocol";
import {
  approach,
  cameraFrame,
  cameraRay,
  add,
  dot,
  fitCamera,
  looksSame,
  orbit,
  pan,
  retarget,
  STANDARD_VIEWS,
  TAN_HALF_FOV,
  zoom,
} from "./cadCamera";
import { findEntities, partCorners, pickModel, readCadModel, type CadHit } from "./cadGeometry";
import { measure } from "./cadMeasure";
import { createCadRenderer, NO_HIGHLIGHTS, type CadGpuModel, type CadScene } from "./cadRenderer";

/** How long, in milliseconds, the camera takes to cover most of the way to where it is headed. */
const EASE = { drag: 22, wheel: 45, view: 90 };
/** How close to an edge, in CSS pixels, still picks it. */
const EDGE_REACH = 5;
/** A pause this long, in milliseconds, starts a new scroll gesture. */
const WHEEL_PAUSE = 200;

const post = (reply: CadViewerReply, transfer: Array<Transferable> = []) =>
  self.postMessage(reply, { transfer });

let renderer: ReturnType<typeof createCadRenderer> | null = null;
/** Why there is no renderer. */
let unavailable: CadViewerError | null = null;
const models = new Map<string, CadGpuModel>();
let canvas: OffscreenCanvas;
/** What the canvas should measure. It is resized just before drawing, so it never shows blank. */
let size = { width: 0, height: 0, ratio: 1 };
let suspended = false;
let pickMode: CadPickMode = "geometry";

/** The model on screen. */
let shown: (CadScene & { modelId: string; model: CadGpuModel }) | null = null;
/** Where the camera is headed. The scene's own camera follows it. */
let goal: CadCamera | null = null;
let ease = EASE.view;
let dragging = false;
let hoverAt: readonly [number, number] | null = null;
let hoverPending = false;
let measuring = false;
let measured: ReadonlyArray<CadHit> = [];
let lastWheel = 0;

/** What the main thread was last told is on the canvas. */
let reported: { camera: CadCamera; size: typeof size } | null = null;
let frame = 0;
/** When the camera last moved, or when it started to. */
let movedAt = 0;
let dirty = false;
/** A `show` waiting for its picture to reach the canvas. */
let showing: { call: number; drawn: boolean } | null = null;

const moving = () => goal !== null;
const aspect = () => size.width / size.height;

/** Every change ends up here, and no change means no frame. */
function requestFrame(redraw = true) {
  dirty ||= redraw;
  if (frame === 0 && !suspended) frame = requestAnimationFrame(onFrame);
}

function onFrame(now: number) {
  frame = 0;
  if (showing?.drawn) {
    // A new frame begins once the last one was handed over for display.
    post({ type: "answer", call: showing.call, output: null });
    showing = null;
  }
  if (!renderer || !shown || size.width === 0) return;

  let settled = false;
  if (goal) {
    const next = approach(shown.camera, goal, 1 - Math.exp((movedAt - now) / ease));
    const arrived = looksSame(next, goal);
    shown = { ...shown, camera: arrived ? goal : next };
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
    if (canvas.width !== size.width) canvas.width = size.width;
    if (canvas.height !== size.height) canvas.height = size.height;
    renderer.draw(shown.model, shown, size.ratio);
    if (showing) showing.drawn = true;
    if (reported?.camera !== shown.camera || reported.size !== size) {
      reported = { camera: shown.camera, size };
      const [width, height] = [size.width / size.ratio, size.height / size.ratio];
      post({ type: "drawn", camera: shown.camera, width, height });
    }
  }
  if (settled) post({ type: "settled" });
  movedAt = now;
  if (moving() || showing?.drawn) requestFrame(false);
}

function pick([x, y]: readonly [number, number]): CadHit | null {
  if (!shown || size.width === 0) return null;
  const [width, height] = [size.width / size.ratio, size.height / size.ratio];
  const ray = cameraRay(shown.camera, (x / width) * 2 - 1, 1 - (y / height) * 2, aspect());
  return pickModel(shown.model.geometry, ray, {
    mode: pickMode,
    explode: shown.explode,
    section: shown.section,
    edgeReach: (EDGE_REACH * 2 * TAN_HALF_FOV) / height,
  });
}

function fitted(
  model: CadGpuModel,
  direction: Pick<CadCamera, "azimuth" | "elevation">,
  explode = 0,
) {
  return fitCamera(
    direction,
    model.geometry.center,
    partCorners(model.geometry, explode),
    aspect(),
  );
}

function moveTo(camera: CadCamera, milliseconds: number) {
  // A frame is about 16 ms. Counting from now would leave the first one still.
  if (!moving()) movedAt = performance.now() - 16;
  goal = camera;
  ease = milliseconds;
  requestFrame();
}

function clearHover() {
  if (!shown?.highlights.hovered) return;
  shown = { ...shown, highlights: { ...shown.highlights, hovered: null } };
  post({ type: "hover", pick: null });
  requestFrame();
}

function setMeasured(hits: typeof measured) {
  if (!shown) return;
  measured = hits;
  const [first, second] = hits;
  const measurement = first
    ? measure(shown.model.geometry, second ? [first, second] : [first])
    : null;
  shown = {
    ...shown,
    highlights: {
      ...shown.highlights,
      selected: hits.map(({ entity }) => entity),
      measured: measurement?.distance ?? null,
    },
  };
  post({ type: "measure", measurement });
  requestFrame();
}

function show(modelId: string, camera: CadCamera | null, call: number) {
  const model = models.get(modelId);
  if (!model) throw new CadViewerError({ reason: "not-loaded" });
  if (showing) fail(showing.call)(new CadViewerError({ reason: "superseded" }));
  showing = { call, drawn: false };
  goal = null;
  if (shown?.modelId !== modelId) {
    clearHover();
    measured = [];
    measuring = false;
    shown = {
      modelId,
      model,
      explode: 0,
      section: null,
      highlights: NO_HIGHLIGHTS,
      camera: camera ?? defaultCamera(model),
    };
  } else shown = { ...shown, camera: camera ?? defaultCamera(model, shown.explode) };
  hoverPending = true;
  requestFrame();
}

/** The fit depends on the canvas's shape. Before the canvas has one, a square stands in for it. */
const defaultCamera = (model: CadGpuModel, explode = 0) =>
  size.width === 0
    ? fitCamera(
        STANDARD_VIEWS.isometric,
        model.geometry.center,
        partCorners(model.geometry, explode),
        1,
      )
    : fitted(model, STANDARD_VIEWS.isometric, explode);

function answer(message: CadViewerCall) {
  const { call } = message;
  if (!renderer) throw unavailable ?? new CadViewerError({ reason: "unsupported" });
  switch (message.name) {
    case "load": {
      const { modelId, bytes } = message.input;
      if (!models.has(modelId)) models.set(modelId, renderer.upload(readCadModel(bytes)));
      const { gpuBytes } = models.get(modelId)!;
      return post({ type: "answer", call, output: { gpuBytes } });
    }
    case "show":
      return show(message.input.modelId, message.input.camera, call);
    case "capture": {
      if (!shown || size.width === 0 || shown.section || shown.explode > 0 || moving() || dragging)
        return post({ type: "answer", call, output: null });
      const { camera } = shown;
      canvas.width = size.width;
      canvas.height = size.height;
      renderer.draw(shown.model, { ...shown, highlights: NO_HIGHLIGHTS }, size.ratio);
      const captured = createImageBitmap(canvas);
      // Put the live picture back in the same task, so the one without highlights never shows.
      renderer.draw(shown.model, shown, size.ratio);
      if (suspended) renderer.freeTargets();
      return void captured.then(
        (image) => post({ type: "answer", call, output: { image, camera } }, [image]),
        fail(call),
      );
    }
  }
}

const fail = (call: number) => (cause: unknown) => {
  // Reading past the end of a cut-off file throws a RangeError, and a damaged header a SyntaxError.
  const { reason, detail = "" } = isCadViewerError(cause)
    ? cause
    : { reason: "invalid-model" as const, detail: String(cause) };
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
        unavailable = isCadViewerError(cause)
          ? cause
          : new CadViewerError({ reason: "unsupported", detail: String(cause) });
      }
      return;
    case "call":
      try {
        answer(message);
      } catch (cause) {
        fail(message.call)(cause);
      }
      return;
    case "resize":
      size = message;
      return requestFrame();
    case "suspend":
      suspended = true;
      cancelAnimationFrame(frame);
      frame = 0;
      renderer?.freeTargets();
      return;
    case "resume":
      suspended = false;
      return requestFrame();
    case "release": {
      const model = models.get(message.modelId);
      if (!model) return;
      models.delete(message.modelId);
      renderer?.forget(model);
      if (shown?.model !== model) return;
      clearHover();
      shown = null;
      goal = null;
      if (showing) fail(showing.call)(new CadViewerError({ reason: "superseded" }));
      showing = null;
      renderer?.clear();
      return;
    }
    case "pickMode":
      pickMode = message.mode;
      hoverPending = true;
      return requestFrame(false);
    case "hover":
      hoverAt = message.at;
      hoverPending = true;
      return requestFrame(false);
  }
  // The rest act on the model on screen.
  if (!shown || size.width === 0) return;
  switch (message.type) {
    case "view": {
      const direction =
        message.view === "fit" ? (goal ?? shown.camera) : STANDARD_VIEWS[message.view];
      return moveTo(
        fitted(shown.model, direction, shown.explode),
        message.animate ? EASE.view : 1e-3,
      );
    }
    case "select":
      shown = {
        ...shown,
        highlights: {
          ...shown.highlights,
          selected: findEntities(shown.model.geometry, message.ids),
        },
      };
      return requestFrame();
    case "section":
      shown = { ...shown, section: message.section };
      hoverPending = true;
      return requestFrame();
    case "explode":
      shown = { ...shown, explode: message.amount };
      hoverPending = true;
      return requestFrame();
    case "measuring":
      measuring = message.on;
      return setMeasured([]);
    case "click": {
      const hit = pick(message.at);
      if (measuring)
        return setMeasured(hit ? [...(measured.length === 1 ? measured : []), hit] : []);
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
    case "dragEnd":
      dragging = false;
      // Already at rest when the button came up, so nothing else would report it.
      if (!moving()) post({ type: "settled" });
      hoverPending = true;
      return requestFrame(false);
    case "wheel": {
      const now = performance.now();
      let from = goal ?? shown.camera;
      if (now - lastWheel > WHEEL_PAUSE) {
        // Zoom toward the surface under the pointer, by bringing the target to its depth.
        const hit = pick(message.at);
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
      const { diagonal } = shown.model.geometry;
      const distance = Math.min(
        diagonal * 20,
        Math.max(diagonal * 1e-3, from.distance * Math.exp(message.delta * 0.0015)),
      );
      const [x, y] = message.at;
      const { right, up } = cameraFrame(from);
      const half = TAN_HALF_FOV * from.distance;
      const [width, height] = [size.width / size.ratio, size.height / size.ratio];
      const anchor = add(
        add(from.target, right, ((x / width) * 2 - 1) * half * aspect()),
        up,
        (1 - (y / height) * 2) * half,
      );
      return moveTo(zoom(from, distance / from.distance, anchor), EASE.wheel);
    }
  }
}

self.addEventListener("message", (event: MessageEvent<CadViewerMessage>) => receive(event.data));
