import { add, projectPoint } from "./cadCamera";
import type {
  CadViewerCalls,
  CadViewerMessage,
  CadViewerReply,
  FitMargin,
} from "./cadViewerProtocol";
import {
  CAMERA_MOVED_BY_USER,
  CadViewerError,
  type CadViewer,
  type CadViewerFailure,
} from "./cadViewerTypes";

/** Pointer movement, in CSS pixels, that turns a click into a drag. */
const CLICK_SLOP = 4;
/** A line and a page of scrolling, in pixels, for devices that do not report pixels. */
const WHEEL_UNITS = [1, 16, 400];

function createListeners<Arguments extends ReadonlyArray<unknown>>() {
  const listeners = new Set<(...args: Arguments) => void>();
  return {
    emit: (...args: Arguments) => {
      for (const listener of listeners) listener(...args);
    },
    subscribe: (listener: (...args: Arguments) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
type ListenerArguments<Name extends "onHover" | "onSelect" | "onMeasure"> = Parameters<
  Parameters<CadViewer[Name]>[0]
>;

/**
 * Starts the worker that draws, and forwards input to it. Drag with the left or right button to
 * orbit, with the middle button or while holding Ctrl or Shift to pan, and scroll to zoom.
 */
export function createCadViewer(fitMargin?: (canvas: HTMLCanvasElement) => FitMargin): CadViewer {
  const canvas = document.createElement("canvas");
  canvas.style.cssText = "display:block;width:100%;height:100%;touch-action:none;object-fit:none";
  const worker = new Worker(new URL("./cadViewer.worker.ts", import.meta.url), {
    type: "module",
    name: "cad-viewer",
  });
  const send = (message: CadViewerMessage, transfer: Array<Transferable> = []) =>
    worker.postMessage(message, transfer);
  const offscreen = canvas.transferControlToOffscreen();
  send({ type: "start", canvas: offscreen }, [offscreen]);

  type Drawn = Extract<CadViewerReply, { type: "drawn" }>;
  let drawn: Drawn | null = null;
  /** Of the last picture that showed another model than before. */
  let model: Drawn["model"] = null;
  const viewChange = createListeners<[]>();
  const settled = createListeners<[]>();
  const lost = createListeners<[]>();
  const hover = createListeners<ListenerArguments<"onHover">>();
  const select = createListeners<ListenerArguments<"onSelect">>();
  const measure = createListeners<ListenerArguments<"onMeasure">>();

  let ended: CadViewerFailure | null = null;
  let calls = 0;
  let picture = 0;
  let focusReceipt = 0;
  let onPaint: (() => void) | undefined;
  const pending = new Map<
    number,
    { resolve: (output: never) => void; reject: (cause: Error) => void }
  >();
  const call = <Name extends keyof CadViewerCalls>(
    name: Name,
    input: CadViewerCalls[Name]["input"],
    transfer?: Array<Transferable>,
  ) =>
    new Promise<CadViewerCalls[Name]["output"]>((resolve, reject) => {
      if (ended) return reject(new CadViewerError({ reason: ended }));
      const id = ++calls;
      pending.set(id, { resolve, reject });
      send({ type: "call", call: id, name, input } as CadViewerMessage, transfer);
    });
  const end = (reason: CadViewerFailure) => {
    uncover();
    ended ??= reason;
    for (const { reject } of pending.values()) reject(new CadViewerError({ reason }));
    pending.clear();
  };
  const lose = () => {
    if (ended) return;
    end("lost");
    lost.emit();
  };

  worker.addEventListener("error", lose);
  worker.addEventListener("message", ({ data }: MessageEvent<CadViewerReply>) => {
    switch (data.type) {
      case "readSize":
        return flushSize();
      case "answer":
        pending.get(data.call)?.resolve(data.output as never);
        return void pending.delete(data.call);
      case "failure":
        pending
          .get(data.call)
          ?.reject(new CadViewerError({ reason: data.reason, detail: data.detail }));
        return void pending.delete(data.call);
      case "drawn":
        drawn = data;
        model = data.model ?? model;
        cover?.drawn();
        viewChange.emit();
        if (captureAfterResize && sizeIsDrawn()) {
          captureAfterResize = false;
          settled.emit();
        }
        return;
      case "blank":
        uncover();
        drawn = null;
        return viewChange.emit();
      case "focused": {
        if (data.receipt !== focusReceipt) return;
        const done = onPaint;
        onPaint = undefined;
        return done?.();
      }
      case "settled":
        return settled.emit();
      case "hover":
        return hover.emit(data.pick);
      case "select":
        return select.emit(data.pick);
      case "measure":
        return measure.emit(data.measurement);
      case "lost":
        return lose();
    }
  });

  let isClay = false;
  let resizePending = false;
  let captureAfterResize = false;
  let sizes: {
    readonly view: Window;
    readonly observer: ResizeObserver;
    /** The last report, in device pixels. Null while the first is on its way. */
    told: { readonly width: number; readonly height: number; readonly ratio: number } | null;
  } | null = null;
  const sizeIsDrawn = () => {
    const size = sizes?.told;
    return (
      !resizePending &&
      size &&
      drawn?.width === size.width / size.ratio &&
      drawn.height === size.height / size.ratio
    );
  };
  // Chromium can stretch the previous worker surface to the next surface's bounds
  // for one composite, even with object-fit:none. Cover just that handoff with the
  // last native bitmap. Ordinary orbit and zoom still go straight to the compositor.
  let suspended = false;
  let cover: {
    canvas: HTMLCanvasElement;
    snapshot: Drawn;
    model: Drawn["model"];
    finished: PromiseWithResolvers<void>;
    arrived: () => boolean;
    drawn: () => void;
    cancel: () => void;
  } | null = null;
  const visible = () => cover?.snapshot ?? drawn;
  function uncover() {
    if (!cover) return;
    const changed = cover.snapshot !== drawn;
    cover.finished.resolve();
    cover.cancel();
    cover.canvas.remove();
    cover.canvas.width = 0;
    cover = null;
    canvas.style.removeProperty("opacity");
    send({ type: "uncover" });
    if (changed) viewChange.emit();
  }
  function coverResize({ view, told }: NonNullable<typeof sizes>) {
    if (
      !drawn ||
      suspended ||
      !told ||
      !told.width ||
      !told.height ||
      !canvas.parentElement ||
      !canvas.checkVisibility({ visibilityProperty: true })
    )
      return uncover();
    // During a continuous drag, advance the cover as soon as another complete frame is available.
    if (cover?.arrived()) uncover();
    const matches = () => canvas.width === told.width && canvas.height === told.height;
    // Even a round trip to the original width may still have another surface on its way.
    if (!cover && matches()) return;
    const next = cover?.canvas ?? canvas.ownerDocument.createElement("canvas");
    if (!cover) {
      next.dataset.resize = "";
      next.style.cssText =
        "position:absolute;inset:0;width:100%;height:100%;object-fit:none;pointer-events:none";
      next.style.zoom = canvas.style.zoom;
      next.width = canvas.width;
      next.height = canvas.height;
      const context = next.getContext("2d");
      if (!context) return;
      context.drawImage(canvas, 0, 0);
      canvas.after(next);
      canvas.style.setProperty("opacity", "0", "important");
    }
    cover?.cancel();
    // The store hides the shared canvas when leaving a thread, even if no draw follows.
    const visibility = new MutationObserver(() => {
      if (!canvas.checkVisibility({ visibilityProperty: true })) uncover();
    });
    visibility.observe(canvas, { attributes: true, attributeFilter: ["style"] });
    // A failed GPU allocation can leave the worker with no new frame to report.
    const timeout = view.setTimeout(uncover, 10_000);
    let frame = 0;
    const ready = () => {
      if (
        next.parentElement !== canvas.parentElement ||
        !canvas.checkVisibility({ visibilityProperty: true })
      )
        return uncover();
      // The surface can also arrive after the worker's message. Allow it to composite.
      frame = view.requestAnimationFrame(matches() ? uncover : ready);
    };
    cover = {
      canvas: next,
      snapshot: cover?.snapshot ?? drawn,
      model: cover?.model ?? model,
      finished: cover?.finished ?? Promise.withResolvers<void>(),
      arrived: () => !!frame && matches(),
      drawn: () => {
        if (
          !frame &&
          drawn?.width === told.width / told.ratio &&
          drawn.height === told.height / told.ratio
        )
          frame = view.requestAnimationFrame(ready);
      },
      cancel: () => {
        visibility.disconnect();
        view.clearTimeout(timeout);
        view.cancelAnimationFrame(frame);
      },
    };
  }
  const flushSize = () => {
    if (!resizePending || !sizes?.told) return;
    resizePending = false;
    coverResize(sizes);
    send({ type: "resize", ...sizes.told, covered: !!cover, margin: fitMargin?.(canvas) ?? null });
  };
  /** Whether the canvas has the size that was reported last. A report comes only in the next frame. */
  const isAsTold = ({ view, told }: NonNullable<typeof sizes>) => {
    if (told === null) return true;
    const { width, height } = canvas.getBoundingClientRect();
    const off = (now: number, last: number) => Math.abs(now * view.devicePixelRatio - last);
    return off(width, told.width) < 1 && off(height, told.height) < 1;
  };
  /**
   * Follows the canvas to the window it is in now, a thread pop-out's or the main one, because an
   * observer reports only while its own window draws, and to the panel of another size.
   */
  const watchSize = () => {
    const view = canvas.ownerDocument.defaultView ?? window;
    if (sizes?.view === view && isAsTold(sizes)) return;
    // The size it had there does not count, so nothing is drawn, fitted or judged for it.
    if (sizes) send({ type: "resize", width: 0, height: 0, ratio: 1, margin: null });
    sizes?.observer.disconnect();
    // The shared observer misses a move to a display with another pixel ratio.
    const observer = new view.ResizeObserver(() => {
      if (watched !== sizes) return;
      const ratio = view.devicePixelRatio;
      // object-fit:none centers the canvas bitmap at its intrinsic size. One bitmap pixel
      // is one device pixel, even while the panel and the bitmap have different sizes.
      if (watched.told?.ratio !== ratio) canvas.style.zoom = String(1 / ratio);
      const rect = canvas.getBoundingClientRect();
      const told = {
        ratio,
        width: Math.round(rect.width * ratio),
        height: Math.round(rect.height * ratio),
      };
      captureAfterResize = false;
      const first = watched.told === null;
      watched.told = told;
      if (first) {
        resizePending = true;
        return flushSize();
      }
      // The last bitmap has a new position even before the worker draws.
      if (drawn) viewChange.emit();
      // Leave the dimensions here until the worker gets through its current draw.
      if (resizePending) return;
      resizePending = true;
      send({ type: "sizeChanged" });
    });
    const watched: NonNullable<typeof sizes> = { view, observer, told: null };
    sizes = watched;
    try {
      observer.observe(canvas, { box: "device-pixel-content-box" });
    } catch {
      // Safari cannot report device pixels.
      observer.observe(canvas);
    }
  };
  watchSize();

  // The panel and the last complete picture share a center even when their edges differ.
  const pointer = (event: MouseEvent) => {
    const rect = canvas.getBoundingClientRect();
    return [
      event.clientX - rect.left - rect.width / 2,
      event.clientY - rect.top - rect.height / 2,
    ] as const;
  };
  // Translate between panel coordinates and the last complete, centered picture.
  const bitmapOffset = (picture: Drawn) => {
    const size = sizes?.told;
    return size
      ? {
          x: (size.width / size.ratio - picture.width) / 2,
          y: (size.height / size.ratio - picture.height) / 2,
        }
      : { x: 0, y: 0 };
  };
  const centered = (outline: CadViewerCalls["pickInside"]["input"]["outline"]) => {
    const { width, height } = canvas.getBoundingClientRect();
    return outline.map(({ x, y }) => ({ x: x - width / 2, y: y - height / 2 }));
  };
  const tellMoved = () => canvas.dispatchEvent(new Event(CAMERA_MOVED_BY_USER, { bubbles: true }));
  let press: { id: number; x: number; y: number; dragging: boolean } | null = null;
  const release = (event: PointerEvent) => {
    if (event.pointerId !== press?.id) return;
    if (press.dragging) {
      send({ type: "dragEnd" });
      send({ type: "hover", at: pointer(event) });
    } else if (event.type === "pointerup" && event.button === 0)
      send({ type: "click", at: pointer(event) });
    press = null;
  };
  // Chromium redirects touches near buttons to them unless the canvas itself is a click
  // target. Picking still happens on pointerup, where we can tell a tap from a drag.
  canvas.addEventListener("click", (event) => event.preventDefault());
  canvas.addEventListener("pointerdown", (event) => {
    // A second finger. The same pointer again means its release never arrived.
    if (press && press.id !== event.pointerId) return;
    if (press) release(event);
    press = { id: event.pointerId, x: event.clientX, y: event.clientY, dragging: false };
    canvas.setPointerCapture(event.pointerId);
    // Stops the middle button from starting to scroll the page.
    if (event.button === 1) event.preventDefault();
  });
  canvas.addEventListener("pointermove", (event) => {
    if (!press) return send({ type: "hover", at: pointer(event) });
    if (event.pointerId !== press.id) return;
    // Released where the canvas could not see it, such as while it moved to another parent.
    if (event.buttons === 0) return release(event);
    const by = [event.clientX - press.x, event.clientY - press.y] as const;
    if (!press.dragging && Math.hypot(...by) < CLICK_SLOP) return;
    if (!press.dragging) tellMoved();
    press = { id: press.id, x: event.clientX, y: event.clientY, dragging: true };
    const pans = (event.buttons & 4) !== 0 || event.ctrlKey || event.shiftKey;
    send({ type: "drag", action: pans ? "pan" : "orbit", by });
  });
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);
  canvas.addEventListener("pointerleave", () => send({ type: "hover", at: null }));
  canvas.addEventListener("contextmenu", (event) => event.preventDefault());
  canvas.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      // Sideways, on a trackpad.
      if (event.deltaY === 0) return;
      const delta = event.deltaY * WHEEL_UNITS[event.deltaMode]!;
      send({ type: "wheel", at: pointer(event), delta });
      tellMoved();
    },
    { passive: false },
  );

  let selectedParts: readonly string[] = [];
  const animates = () => !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  return {
    canvas,
    load: (modelId, bytes) => call("load", { modelId, bytes }, [bytes]),
    show: async (modelId, camera, wasInView = false, keepSelection = false, estimating = false) => {
      captureAfterResize = false;
      watchSize();
      flushSize();
      if (cover && cover.canvas.parentElement !== canvas.parentElement) uncover();
      const margin = fitMargin?.(canvas) ?? null;
      if (!keepSelection) selectedParts = [];
      const sample = ++picture;
      const owner = canvas.ownerDocument;
      const view = owner.defaultView;
      const report = owner.hidden ? undefined : window.desktopBridge?.reportCadFrame;
      const start = performance.timeOrigin + performance.now();
      const readyAt = await call("show", {
        modelId,
        camera,
        wasInView,
        estimating,
        margin,
        selectedParts,
      });
      // The replacement is ready in the worker but its surface may still be in transit.
      if (cover && !owner.hidden) {
        await cover.finished.promise;
        if (ended || sample !== picture)
          throw new CadViewerError({ reason: ended ?? "superseded" });
      }
      const current = () =>
        !ended && sample === picture && canvas.ownerDocument === owner && !owner.hidden;
      if (!view || !report || readyAt === null || !current()) return;
      // A frame can be presented between two animation callbacks. WebGL does not
      // expose actual presentation time. Never delay showing the canvas for this.
      view.requestAnimationFrame(() => {
        if (!current()) return;
        view.requestAnimationFrame(() => {
          if (!current() || !canvas.checkVisibility({ visibilityProperty: true })) return;
          void report({
            fenceMs: Math.max(0, Math.round(readyAt - start)),
            frameEstimateMs: Math.round(performance.timeOrigin + performance.now() - start),
          }).catch(() => {});
        });
      });
    },
    camera: () => visible()?.camera ?? null,
    model: () => cover?.model ?? (drawn && model),
    pickInside: (outline) => call("pickInside", { outline: centered(outline) }),
    spotsInside: (outline) => call("spotsInside", { outline: centered(outline) }),
    cornersOfPart: (partId) => call("cornersOfPart", { partId }),
    boundsOf: (featureId) => call("boundsOf", { featureId }),
    crossings: (partId, rays) =>
      call("crossings", { partId, rays: rays.map(({ from, toward }) => ({ from, toward })) }),
    capture: () => (captureAfterResize ? Promise.resolve(null) : call("capture", null)),
    suspend: () => {
      suspended = true;
      uncover();
      picture++;
      send({ type: "suspend" });
    },
    resume: () => {
      suspended = false;
      send({ type: "resume" });
    },
    release: (modelId, how) => {
      if (drawn?.modelId === modelId) uncover();
      send({ type: "release", modelId, keepPicture: how === "keep-picture" });
    },
    dispose: () => {
      end("disposed");
      sizes?.observer.disconnect();
      worker.terminate();
      canvas.remove();
    },
    setView: (view) =>
      send({ type: "view", view, animate: animates(), margin: fitMargin?.(canvas) ?? null }),
    followSize: () => {
      // A slow draw can outlast the store's settle timer even in the middle of a drag.
      // Retry capture on the new picture instead of queuing a draw at an obsolete size.
      captureAfterResize = !sizeIsDrawn();
    },
    lookAcross: (normal) => send({ type: "lookAcross", normal, animate: animates() }),
    setPickMode: (mode) => send({ type: "pickMode", mode }),
    setClay: (on) => {
      if (on === isClay) return;
      isClay = on;
      send({ type: "clay", on });
    },
    isClay: () => isClay,
    outlineOf: (faceId, partId) => call("outlineOf", { faceId, partId }),
    select: (ids, partId) => {
      selectedParts = partId === undefined ? ids : [];
      send({ type: "select", ids, partId });
    },
    setFocus: (focus, painted) => {
      onPaint = painted;
      focusReceipt++;
      send({ type: "focus", focus, ...(painted && { receipt: focusReceipt }) });
    },
    setPlaces: (places) => send({ type: "places", places }),
    setHint: (volumes) =>
      send({
        type: "hint",
        volumes: volumes?.map(({ effect, loops, along }) => ({ effect, loops, along })) ?? null,
      }),
    setSection: (section) => send({ type: "section", section }),
    setExplode: (amount) => send({ type: "explode", amount }),
    setMeasuring: (on) => send({ type: "measuring", on }),
    project: (point, partId) => {
      const picture = visible();
      if (!picture) return null;
      const { camera, explode, width, height } = picture;
      const offset = partId === undefined ? null : (cover?.model ?? model)?.partOffsets.get(partId);
      if (offset === undefined || (!offset && explode > 0)) return null;
      const at = projectPoint(camera, offset ? add(point, offset, explode) : point, width, height);
      if (!at) return null;
      const shift = bitmapOffset(picture);
      return { x: at.x + shift.x, y: at.y + shift.y };
    },
    onViewChange: viewChange.subscribe,
    onCameraSettled: settled.subscribe,
    onHover: hover.subscribe,
    onSelect: select.subscribe,
    onMeasure: measure.subscribe,
    onLost: lost.subscribe,
  };
}
