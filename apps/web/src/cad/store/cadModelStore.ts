import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { CadViewDirection, ScopedThreadRef } from "@t3tools/contracts";

import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import type { CadStill, CadStills, DraftOfStill } from "./cadStills";
import { CadServerLostError } from "./downloadModel";
import { createGpuModels, type DownloadFile, type ModelFile } from "./gpuModels";
import { observeResize } from "../../lib/observeResize";
import type { CadPictureSource, CadShownSlotProps, CadShownSource } from "../panel/slots";
import { looksSame } from "../viewer/cadCamera";
import {
  type CadCamera,
  type CadViewer,
  CadViewerError,
  type CadViewerFailure,
  isCadViewerError,
} from "../viewer/cadViewerTypes";

/** Whose last drawing may stand in. */
export interface LastDrawing {
  readonly part: string;
  /** Null until it is known. */
  readonly draft: string | null;
  readonly to: number;
  /** The part was synced since the draft that is known, so this one may have begun anew. */
  readonly isAnew?: boolean;
}

/** One model that a panel asked for. */
export interface CadModelRequest extends Pick<
  CadShownSlotProps<CadShownSource, unknown>,
  "estimate" | "replacesEstimate"
> {
  readonly source: CadShownSource;
  /** Of an assembly the id of its file, because only the status with that id says what the file is worth. */
  readonly revision: string;
  /** Content id from the same status as the requested revision. */
  readonly modelId?: string | undefined;
  /** If this local assembly is already live, its visible geometry was confirmed. */
  readonly matches?: string | undefined;
  /** Keep only this already live preview while the surface check runs. */
  readonly comparing?: string | undefined;
  /** Only for as long as a button is held, to compare. */
  readonly isHeld?: boolean;
  /** A version chosen explicitly keeps the camera even when the two sizes differ. */
  readonly keepView?: boolean;
  /**
   * The draft has no drawing yet, and `source` would only stand in for it. Shows the last view of a drawing
   * of `draft` instead, up to edit `to`, if there is one. `draft` is null until it is known.
   */
  readonly earlier?: LastDrawing | undefined;
  /** Of which draft a local `source` is a drawing. See `label`. */
  readonly drawnFrom?: Omit<DraftOfStill, "revision"> | undefined;
}

export type CadModelState =
  /**
   * Nothing shown is known to be this model. A model shown before it stays until it is replaced:
   * `onScreen` is that one, or null when there is none.
   */
  | {
      readonly phase: "loading";
      /** The replacement is already on the GPU. Only the draw is outstanding. */
      readonly resident?: boolean;
      readonly estimating?: boolean;
      readonly onScreen: CadModelRequest | null;
      /** The visible robot can still have a selection while its new file loads. */
      readonly select?: (ids: readonly string[]) => void;
    }
  /** The picture is this model, and cannot be turned yet. */
  | { readonly phase: "still"; readonly modelId: string }
  /** The last view of the draft, from before the app or panel was opened again. See `earlier`. */
  | { readonly phase: "earlier" }
  | { readonly phase: "live"; readonly viewer: CadViewer; readonly modelId: string }
  /** The server has no such model. */
  | { readonly phase: "empty" }
  | { readonly phase: "failed"; readonly error: unknown };

export interface CadModelStoreInput {
  readonly createViewer: () => Promise<CadViewer>;
  /** Asks the server which model this is now. Null for none. With a signal, waits for a connection. */
  readonly readModel: (
    thread: ScopedThreadRef,
    source: CadShownSource,
    signal?: AbortSignal,
  ) => Promise<ModelFile | null>;
  /** Rejects with `CadServerLostError` when the connection failed, and is then asked again. */
  readonly download: (
    thread: ScopedThreadRef,
    file: DownloadFile,
    signal: AbortSignal,
  ) => Promise<ArrayBuffer>;
  readonly stills: CadStills;
  readonly gpuLimitBytes: number;
}

/** Before starting again after the connection dropped in the middle of a download, or for an answer ahead of its status. */
const RETRY_MS = 500;
/** After this many in a row it is not the connection: the question before each download waits for that. */
const MAX_LOST_DOWNLOADS = 3;
/** A viewer that replaced a lost one must draw for this long, or another would go the same way. */
const REPEATED_LOSS_MS = 60_000;
/** After these, asking the same viewer again would be, or may be, in vain. */
const NEEDS_NEW_VIEWER: ReadonlySet<CadViewerFailure> = new Set([
  "unsupported",
  "out-of-memory",
  "unexpected",
]);
/** A last view that is not found, or not known to be of this very draft by then, gives way to Main. */
const LAST_VIEW_WAIT_MS = 1000;
/** Fade in the first model or fade away its saved picture. */
const FADE_MS = 240;
/** A panel being dragged wider settles before its new size is captured. */
const RESIZE_SETTLE_MS = 300;

const isServerLost = Schema.is(CadServerLostError);

/**
 * A batch replaces the one before it, so a thread needs room for one still of each kind, and for one
 * of each milestone.
 */
const stillKey = (thread: ScopedThreadRef, source: CadPictureSource | CadShownSource) =>
  `${scopedThreadKey(thread)}:${source._tag}${source._tag === "milestone" ? `:${source.milestoneId}` : ""}`;

/** The server's answer about one model holds until the panel hears of another revision or batch. */
const versionOf = (source: CadPictureSource | CadShownSource, revision: string) =>
  JSON.stringify([source._tag === "batch" ? source.batchId : null, revision]);

/**
 * Whether the server has answered with a newer assembly than was asked for. It gives the one it has now, and the
 * status that says whether Onshape has confirmed that one is still on its way. It brings another request, unless the
 * server is back at the one that was asked for by then.
 */
const isAheadOf = ({ source, revision }: CadModelRequest, file: { readonly modelId: string }) =>
  source._tag === "assembly" && file.modelId !== revision;

/** Pictures from before only make things quicker, so a database that does not answer holds up nothing. */
const soon = <T>(still: Promise<T>) =>
  Promise.race([
    still,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), LAST_VIEW_WAIT_MS)),
  ]);

/** Resolves once `view` has painted the page as it is now. A hidden window does not paint. */
const painted = (view: Window) =>
  new Promise<void>((resolve) => {
    // The browser starts a second frame only after it has handed over the first.
    view.requestAnimationFrame(() => view.requestAnimationFrame(() => resolve()));
  });

const fade = (canvas: HTMLCanvasElement, direction: "in" | "out") => {
  const view = canvas.ownerDocument.defaultView;
  if (view?.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  return canvas.animate(
    { opacity: direction === "out" ? [1, 0] : [0, 1] },
    { duration: FADE_MS, easing: "ease-out", fill: direction === "out" ? "forwards" : "none" },
  );
};

/** Resolves once `page` cannot be seen, because its window is minimized or closed. */
const outOfSight = (page: Document, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (page.hidden) return resolve();
    page.addEventListener("visibilitychange", () => resolve(), { once: true, signal });
  });

export interface OpenCadModel {
  /**
   * Shows one of the thread's models. Call it again for another one, or when this one may have
   * changed: the picture stays until the next is ready, then changes in one frame at the same view.
   * `revision` must be what the server last pushed, because a still it matches is shown at once.
   */
  readonly show: (request: CadModelRequest) => void;
  /** Says of which draft the drawing is that was asked for last, once that is known. It never changes after. */
  readonly label: (draft: Omit<DraftOfStill, "revision"> | undefined) => void;
  readonly close: () => void;
}

/**
 * Shows one thread's model at a time in one viewer. After a thread switch, a picture appears only
 * once the server has said it is current at this revision, so a changed model never shows its old
 * still.
 */
export function createCadModelStore(input: CadModelStoreInput) {
  const { stills } = input;
  /** A panel can reopen before the viewer hands back its last picture. */
  const capturing = new Map<string, Promise<void>>();
  /** Every drawing of a thread's draft has the same key, whichever edit it is of. */
  const draftKey = (thread: ScopedThreadRef) => `${scopedThreadKey(thread)}:local`;
  const isOneOf = ({ draft, to }: NonNullable<CadModelRequest["earlier"]>, still: CadStill) =>
    still.draft !== undefined && still.draft.key === draft && still.draft.revision <= to;
  const lastStill = async (key: string) => {
    await capturing.get(key);
    return stills.get(key);
  };
  /** The server's last answer for each still. */
  const known = new Map<string, { readonly version: string; readonly modelId: string | null }>();
  /**
   * The panels open now, a popped-out thread's beside the main one. There is one viewer, so the last
   * one opened has the live model, and gives it back when it closes. The others show their stills.
   */
  const panels: Array<{
    readonly thread: ScopedThreadRef;
    readonly camera: () => CadCamera | null;
    readonly resume: () => void;
    readonly pause: () => void;
    readonly dropping: (viewer: CadViewer, modelId: string) => void;
    readonly fail: (error: unknown) => void;
  }> = [];
  /** When a viewer first drew since the last loss, `Infinity` until one does. The first loss is free. */
  let drawingSince = -Infinity;
  /**
   * The page that last hid the live model, and when it has painted that. The viewer draws on its own
   * thread, so before then its next picture would appear beside the text of the thread it left.
   */
  let left: { readonly page: Document; readonly painted: Promise<void> } | null = null;
  const hasLeft = async (next: Document, signal: AbortSignal) => {
    if (left === null) return;
    // A window comes back with its last picture, so only another one may go ahead without it.
    if (left.page === next) await left.painted;
    else await Promise.race([left.painted, outOfSight(left.page, signal)]);
  };
  let loadedViewer: Promise<{
    readonly viewer: CadViewer;
    readonly models: ReturnType<typeof createGpuModels>;
  }> | null = null;

  /** The next model gets a new one, with nothing on the graphics card yet. */
  const dropViewer = () => {
    const dropped = loadedViewer;
    loadedViewer = null;
    void dropped?.then(({ viewer }) => {
      viewer.dispose();
      viewer.canvas.remove();
    });
  };
  const getViewer = () => {
    if (loadedViewer) return loadedViewer;
    const created = input.createViewer().then((viewer) => {
      viewer.canvas.style.visibility = "hidden";
      viewer.onLost(() => {
        if (loadedViewer !== created) return;
        dropViewer();
        const isRepeated = performance.now() - drawingSince < REPEATED_LOSS_MS;
        drawingSince = Infinity;
        if (isRepeated) panels.at(-1)?.fail(new CadViewerError({ reason: "lost" }));
        else panels.at(-1)?.resume();
      });
      const models = createGpuModels(viewer, input.gpuLimitBytes, (id) =>
        panels.at(-1)?.dropping(viewer, id),
      );
      return { viewer, models };
    });
    created.catch(() => {
      if (loadedViewer === created) loadedViewer = null;
    });
    loadedViewer = created;
    return created;
  };

  const ask = async (
    thread: ScopedThreadRef,
    source: CadShownSource,
    revision: string,
    signal?: AbortSignal,
  ) => {
    const file = await input.readModel(thread, source, signal);
    const version = versionOf(source, revision);
    if (!signal?.aborted && (file === null || !isAheadOf({ source, revision }, file)))
      known.set(stillKey(thread, source), { version, modelId: file?.modelId ?? null });
    return file;
  };

  /**
   * Call when a thread is likely to open next, such as when the pointer rests on its row, so its
   * still can appear in the same frame as its text.
   */
  const prepare = async (thread: ScopedThreadRef, source: CadShownSource, revision: string) => {
    if ((await stills.get(stillKey(thread, source))) !== null) await ask(thread, source, revision);
  };

  /**
   * Reports the small picture of a model now and after each capture, until the returned function is
   * called. Null unless the server has said that the picture is of this very model. A milestone never
   * changes, and the server does not keep every shape, so its picture needs no such answer.
   * Never asks the viewer for anything. The receiver closes the picture.
   */
  const watchTile = (
    thread: ScopedThreadRef,
    source: CadPictureSource,
    revision: string,
    onTile: (tile: ImageBitmap | null) => void,
  ) => {
    const key = stillKey(thread, source);
    const isAnswered = () => known.get(key)?.version === versionOf(source, revision);
    let latest: symbol | null = null;
    const report = async () => {
      const turn = (latest = Symbol());
      const isFixed = source._tag === "milestone";
      if (source._tag !== "milestone" && !isAnswered() && (await stills.getTile(key)) !== null) {
        // Without an answer there is no picture, and the next capture brings one.
        await ask(thread, source, revision).catch(() => {});
      }
      const last = await stills.getTile(key);
      const isCurrent =
        last !== null && (isFixed || (isAnswered() && last.modelId === known.get(key)?.modelId));
      const tile = isCurrent ? await createImageBitmap(last.tile).catch(() => null) : null;
      if (turn === latest) onTile(tile);
      else tile?.close();
    };
    const stopWatching = stills.watch(key, () => void report());
    void report();
    return () => {
      latest = null;
      stopWatching();
    };
  };

  /**
   * Shows a thread's models in `host`, which must be positioned, until `close`. A thread can be open
   * only once at a time, because its still is one element.
   */
  const open = (
    thread: ScopedThreadRef,
    host: HTMLElement,
    onState: (state: CadModelState) => void,
  ): OpenCadModel => {
    panels.at(-1)?.pause();
    let attempt = new AbortController();
    let asked: CadModelRequest | null = null;
    /** Once sent to the viewer, a swap cannot be cancelled. */
    let swapping: CadModelRequest | null = null;
    let discardPending: (() => void) | undefined;
    let lostDownloads = 0;
    let still: CadStill | null = null;
    /** The still of the draft that stays until any live model is drawn, whichever that turns out to be. */
    let earlier: CadStill | null = null;
    /**
     * From when the draft is another edit than the one whose history is known, until that is. One time for
     * all of it, which neither another edit nor another panel makes longer.
     */
    let doubt: { readonly timer: ReturnType<typeof setTimeout>; isOver: boolean } | null = null;
    const isInDoubt = ({ part, draft, isAnew }: LastDrawing, still: CadStill) =>
      draft === null && !isAnew && !doubt?.isOver && still.draft?.part === part;
    /** By request, because the drawing on screen can be of another draft than the one that comes next. */
    const labels = new WeakMap<CadModelRequest, Omit<DraftOfStill, "revision">>();
    /** What a picture of this may stand in for later. Onshape's shape of a temporary branch is no drawing. */
    const draftIn = (request: CadModelRequest): DraftOfStill | undefined => {
      const { source } = request;
      const label = labels.get(request) ?? request.drawnFrom;
      return source._tag === "local" && !source.preview && label
        ? { ...label, revision: source.draftRevision }
        : undefined;
    };
    // Only the two versions in this open part, and only as long as the GPU keeps them.
    const versions = new Map<"synced" | "local", { version: string; file: DownloadFile }>();
    const versionOfPart = ({ source, revision, modelId }: CadModelRequest) =>
      JSON.stringify([source, revision, modelId]);
    const remember = (request: CadModelRequest, file: DownloadFile) => {
      const part = request.source._tag;
      if (part === "local" || part === "synced")
        versions.set(part, { version: versionOfPart(request), file });
    };
    /** What the canvas shows, while it is visible. */
    let live: {
      readonly viewer: CadViewer;
      readonly modelId: string;
      readonly request: CadModelRequest;
      /** Once evicted, only the last picture remains. */
      readonly resident: boolean;
      readonly discard?: () => void;
    } | null = null;
    /** Where the user last looked from, kept because the viewer forgets it with a dropped model. */
    let view: CadCamera | null = null;
    /**
     * What a capture would be of. Null from asking the viewer for a model until it is drawn. Kept
     * while a newer model loads, because the user can still turn this one.
     */
    let drawn: {
      readonly viewer: CadViewer;
      readonly key: string;
      readonly file: DownloadFile;
      readonly draft: DraftOfStill | undefined;
      readonly stopCapturing: () => void;
    } | null = null;

    const setStill = (next: CadStill | null) => {
      if (next !== still) {
        still?.picture.remove();
        still = next;
        if (next !== null) {
          // The camera's vertical angle is fixed, so matching the height lines the still up with the
          // live view even after the panel changed width.
          next.picture.style.cssText =
            "position:absolute;top:0;left:50%;height:100%;transform:translateX(-50%);pointer-events:none";
          host.append(next.picture);
        }
      }
      if (next === null) earlier = null;
      else
        onState(
          next === earlier ? { phase: "earlier" } : { phase: "still", modelId: next.modelId },
        );
    };
    const forgetDrawn = () => {
      drawn?.stopCapturing();
      drawn = null;
    };
    const hideLive = () => {
      discardPending?.();
      discardPending = undefined;
      swapping = null;
      versions.clear();
      forgetDrawn();
      if (live === null) return;
      if (!live.request.estimate) view = live.viewer.camera() ?? view;
      live.viewer.canvas.style.visibility = "hidden";
      // The viewer is shared. Release the robot's highlights only when its last
      // frame leaves the panel, not while a replacement file is downloading.
      if (live.request.source._tag === "assembly") {
        live.viewer.select([]);
        live.viewer.setFocus(null);
        live.viewer.setPlaces(null);
      }
      live.discard?.();
      live = null;
      const page = host.ownerDocument;
      left = page.defaultView && { page, painted: painted(page.defaultView) };
    };

    const capture = async () => {
      if (drawn === null) return;
      const { viewer, key, file, draft } = drawn;
      // Take pictures at once, but put them in order even if the worker answers out of order.
      const previous = capturing.get(key);
      const ready = Promise.withResolvers<void>();
      capturing.set(key, ready.promise);
      const [, view] = await Promise.all([previous, viewer.capture().catch(() => null)]);
      // put adds the picture to memory at once. Reopening needn't wait for encoding or disk.
      const saving = view && stills.put(key, file.modelId, view, draft);
      ready.resolve();
      if (capturing.get(key) === ready.promise) capturing.delete(key);
      await saving;
    };

    const waitForNext = (resident = false) => {
      const estimating = !!live?.request.estimate || !!swapping?.estimate;
      onState({
        phase: "loading",
        resident: resident || estimating,
        estimating,
        onScreen: live?.request ?? null,
        select: (ids) => {
          if (live?.request.source._tag === "assembly") live.viewer.select(ids);
        },
      });
    };

    const start = async (request: CadModelRequest, signal: AbortSignal) => {
      const { source, revision, estimate, replacesEstimate } = request;
      const key = stillKey(thread, source);
      if (request.earlier && live === null) {
        const drawing = await soon(lastStill(draftKey(thread)));
        if (signal.aborted) return;
        if (drawing && isOneOf(request.earlier, drawing)) {
          earlier = drawing;
          return setStill(drawing);
        }
        // The draft's history usually comes in a moment, and brings another request. So does the end of the wait.
        if (drawing && request.earlier.draft === null && !doubt?.isOver) {
          if (drawing.draft?.part === request.earlier.part) return;
        }
        view = earlier?.camera ?? view;
        earlier = null;
        showSaved(request);
      }
      const part = source._tag === "local" || source._tag === "synced" ? source._tag : null;
      const previous = part && versions.get(part);
      // Undo can request the exact local version behind an estimate after
      // the server has already replaced it, before its successor is drawn.
      const restoring = live?.request.estimate && source._tag === "local" && !source.preview;
      const reuse =
        live &&
        (request.keepView || live.request.estimate) &&
        !request.isHeld &&
        !live.request.isHeld &&
        previous?.version === versionOfPart(request) &&
        (restoring || previous.file.modelId === known.get(key)?.modelId);
      if (!estimate && reuse && restoring)
        known.set(key, { version: versionOf(source, revision), modelId: previous.file.modelId });
      const [file, last] = estimate
        ? ([estimate, null] as const)
        : reuse
          ? ([previous.file, null] as const)
          : await Promise.all([ask(thread, source, revision, signal), soon(lastStill(key))]);
      if (signal.aborted) return;
      if (file === null) {
        hideLive();
        // What was looked at before is no view of the first shape that comes after nothing.
        view = null;
        setStill(null);
        return onState({ phase: "empty" });
      }
      // What is on screen stays there until then, and so does what was said of it.
      if (isAheadOf(request, file)) return runLater(signal);
      const hasStill = last?.modelId === file.modelId;
      if (live === null) {
        const current =
          earlier ?? (still?.modelId === file.modelId ? still : hasStill ? last : null);
        if (current !== still) setStill(current);
        if (current === null) waitForNext();
      }

      // Wait for the page that last used this canvas to paint without it.
      const [{ viewer, models }] = await Promise.all([
        getViewer(),
        hasLeft(host.ownerDocument, signal),
      ]);
      if (signal.aborted) return;
      const download = (model: DownloadFile) => input.download(thread, model, signal);
      await models.load(file, download, signal);
      const discard = () => {
        if (estimate && live?.modelId !== file.modelId) models.drop(file.modelId, signal);
      };
      if (signal.aborted) return discard();
      if (estimate && !live?.resident) {
        discard();
        return run();
      }
      if (live && part && !estimate) waitForNext(true);
      // It may have been turned meanwhile, and dropped only now that the new one's real size is known.
      if (live && !live.request.estimate) view = viewer.camera() ?? view;
      // Laid out but hidden, because it still holds the previous thread's picture.
      if (viewer.canvas.parentElement !== host) host.prepend(viewer.canvas);
      viewer.resume();
      // The thread's other model hands over its view, even mid-motion. Otherwise the last still says
      // where the user was looking, also when it is of an older model.
      const canHandOver = live?.resident === true && models.has(live.modelId);
      // The panel frames a robot itself, which arrives in pieces.
      // A draft only needs a fit if the previous robot fit and the new one does not.
      const assembling = source._tag === "assembly" && !source.draftModelId;
      const predicted = swapping?.estimate ?? live?.request.estimate;
      const correction =
        predicted &&
        replacesEstimate &&
        predicted.draftRevision === replacesEstimate.draftRevision &&
        predicted.baseModelId === replacesEstimate.baseModelId &&
        Equal.equals(predicted.source, replacesEstimate.source);
      const handOver = correction
        ? "rebuilt"
        : request.isHeld || request.keepView || assembling
          ? "current"
          : source._tag === "assembly"
            ? "assembly-draft"
            : "in-view";
      const lookedFrom = canHandOver ? null : (still?.camera ?? view ?? last?.camera ?? null);
      const from = canHandOver ? handOver : lookedFrom;
      forgetDrawn();
      // A cut belongs to the panel or thread that was here before, and the same model would keep it.
      // Not when that left, or the model would show whole until the page has painted without it.
      if (live === null) viewer.setSection(null);
      const hasChanged = !hasStill && !assembling;
      const wasInView =
        hasChanged &&
        last !== null &&
        last.isWhole &&
        lookedFrom !== null &&
        looksSame(lookedFrom, last.camera);
      const keepSelection = source._tag === "assembly" && live?.request.source._tag === "assembly";
      swapping = request;
      if (estimate) {
        discardPending = discard;
        waitForNext(true);
      }
      try {
        await viewer.show(file.modelId, from, wasInView, keepSelection, !!estimate);
      } catch (error) {
        discard();
        throw error;
      } finally {
        if (discardPending === discard) discardPending = undefined;
        if (swapping === request) swapping = null;
      }
      if (signal.aborted && live?.viewer !== viewer) return discard();
      const first = live === null;
      if (live?.modelId !== file.modelId) live?.discard?.();
      live = {
        viewer,
        modelId: file.modelId,
        request,
        resident: models.has(file.modelId),
        ...(estimate && { discard: () => models.drop(file.modelId, signal) }),
      };
      // Another one was asked for meanwhile, but this one is on the canvas by now.
      if (signal.aborted) return waitForNext();
      viewer.canvas.style.visibility = "";
      if (first && still === null) fade(viewer.canvas, "in");
      // The saved view covers the canvas until the new viewer has drawn, including after GPU loss.
      const leaving = source._tag === "assembly" && still && fade(still.picture, "out");
      if (leaving) {
        const remove = () => {
          signal.removeEventListener("abort", remove);
          leaving.onfinish = null;
          leaving.cancel();
          setStill(null);
        };
        leaving.onfinish = remove;
        signal.addEventListener("abort", remove, { once: true });
      } else setStill(null);
      // No capture, tile, version or live tools belong to an estimate.
      if (estimate) return waitForNext(true);
      remember(request, file);
      view = null;
      lostDownloads = 0;
      drawingSince = Math.min(drawingSince, performance.now());
      drawn = {
        viewer,
        key,
        file,
        draft: draftIn(request),
        stopCapturing: viewer.onCameraSettled(() => void capture()),
      };
      followSize();
      if (asked === request) onState({ phase: "live", viewer, modelId: file.modelId });
      else waitForNext();
      // The view may also have come from the thread's other model, and the still can be from before the
      // clay view was turned on or off. It was shown even so, because an empty panel would be worse, but
      // only this once.
      if (!hasStill || from !== last.camera || last.isClay !== viewer.isClay()) await capture();
    };

    /** Shows what the server has already said about this version, and nothing else. */
    const showKnown = (isStarting = false) => {
      if (live !== null || asked === null) return waitForNext();
      if (earlier) {
        const { source, earlier: wanted, drawnFrom } = asked;
        if (
          wanted
            ? isInDoubt(wanted, earlier) || isOneOf(wanted, earlier)
            : source._tag === "local" &&
              drawnFrom !== undefined &&
              drawnFrom.key === earlier.draft?.key
        )
          return setStill(earlier);
        // The draft, its part or the user's choice is another one now, whose model can take long.
        view = earlier.camera;
        setStill(null);
      }
      if (asked.earlier) {
        const drawing = stills.peek(draftKey(thread));
        if (drawing && isOneOf(asked.earlier, drawing)) {
          earlier = drawing;
          return setStill(drawing);
        }
        // One that is only on the disk is found in a moment, and Main must not come before it.
        const mayFit = drawing?.draft && asked.earlier.draft === null && !doubt?.isOver;
        if (drawing ? mayFit : isStarting) {
          waitForNext();
          return setStill(null);
        }
      }
      showSaved(asked);
    };
    const showSaved = (asked: CadModelRequest) => {
      const key = stillKey(thread, asked.source);
      const answer = known.get(key);
      const isAnswered = answer?.version === versionOf(asked.source, asked.revision);
      // A preview can become Main while the saved image is still covering its download.
      // The new source has a different cache key even when it names the same file.
      if (
        still &&
        still.modelId === asked.modelId &&
        (!isAnswered || answer.modelId === still.modelId)
      )
        return setStill(still);
      const pending = capturing.get(key);
      const recent = pending ? null : stills.peek(key);
      const isCurrent = isAnswered && recent !== null && answer.modelId === recent.modelId;
      if (isAnswered && answer.modelId === null) onState({ phase: "empty" });
      else waitForNext();
      setStill(isCurrent ? recent : null);
      // A paused panel has no fresh server answer coming, and a reopened one may be offline.
      if (pending) {
        const { signal } = attempt;
        void pending.then(() => {
          if (!signal.aborted) showKnown();
        });
      }
    };
    const fail = (error: unknown) => {
      attempt.abort();
      hideLive();
      setStill(null);
      // One that never started stays that way, and a full card may have room without the other models.
      if (isCadViewerError(error) && NEEDS_NEW_VIEWER.has(error.reason)) dropViewer();
      onState({ phase: "failed", error });
    };
    const runLater = (signal: AbortSignal) => {
      setTimeout(() => {
        if (!signal.aborted) run();
      }, RETRY_MS);
    };
    const run = () => {
      attempt.abort();
      const { signal } = (attempt = new AbortController());
      // Temporary pictures are only for edits in an already live panel. A reopen,
      // popout or GPU eviction starts with the real file and its ordinary camera.
      if (asked?.estimate && !live?.resident) asked = { ...asked, estimate: undefined };
      const keepsLive =
        asked?.estimate &&
        live &&
        drawn &&
        (live.modelId === asked.modelId || versionOfPart(live.request) === versionOfPart(asked));
      if (keepsLive && live) onState({ phase: "live", viewer: live.viewer, modelId: live.modelId });
      else showKnown(true);
      if (asked === null) return;
      start(asked, signal).catch((error: unknown) => {
        if (signal.aborted) return;
        if (asked?.estimate) {
          // A temporary file can expire. Return to the real request while it rebuilds.
          if (keepsLive && live && drawn) {
            asked = live.request;
            return;
          }
          asked = { ...asked, estimate: undefined };
          return run();
        }
        lostDownloads += 1;
        if (!isServerLost(error) || lostDownloads >= MAX_LOST_DOWNLOADS) return fail(error);
        // From the start, because the model may have changed while the server was away.
        runLater(signal);
      });
    };
    const pause = () => {
      attempt.abort();
      attempt = new AbortController();
      hideLive();
      showKnown();
    };

    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    /** The panel has kept a new size, and the viewer has not been told because it is handed another version. */
    let hasNewSize = false;
    /** If it moves the camera, there is a picture once that has come to rest. */
    const followSize = () => {
      if (!hasNewSize || drawn === null) return;
      hasNewSize = false;
      drawn.viewer.followSize();
    };
    const stopObserving = observeResize(host, () => {
      clearTimeout(resizeTimer);
      hasNewSize = false;
      resizeTimer = setTimeout(() => {
        hasNewSize = true;
        followSize();
        void capture();
      }, RESIZE_SETTLE_MS);
    });

    const panel = {
      thread,
      // Read the visible frame even mid-orbit, before onCameraSettled takes a still.
      camera: () => (live ? (live.viewer.camera() ?? view) : (still?.camera ?? null)),
      pause,
      fail,
      // Even a superseded upload can make the viewer forget this panel's camera.
      dropping: (viewer: CadViewer, modelId: string) => {
        for (const [part, entry] of versions) {
          if (entry.file.modelId === modelId) versions.delete(part);
        }
        if (live?.viewer !== viewer || !live.resident || live.modelId !== modelId) return;
        if (!live.request.estimate) view = viewer.camera() ?? view;
        forgetDrawn();
        live = { ...live, resident: false };
      },
      resume: () => {
        // The viewer may be another one now.
        hideLive();
        run();
      },
    };
    panels.push(panel);
    const isCurrent = () => panels.at(-1) === panel;
    return {
      label: (draft) => {
        if (draft === undefined || asked === null || asked.drawnFrom || labels.has(asked)) return;
        labels.set(asked, draft);
        // Its picture was taken as soon as it was drawn, when this was not known yet.
        if (drawn === null || live === null || live.request !== asked) return;
        drawn = { ...drawn, draft: draftIn(live.request) };
        if (drawn.draft) void capture();
      },
      show: (request) => {
        if (!panels.includes(panel)) return;
        // Keep the GPU file only while live. Reopening or losing the device
        // must fetch the actual Onshape file with its own face and edge ids.
        if (
          live &&
          drawn &&
          live.request === asked &&
          isCurrent() &&
          request.source._tag === "assembly" &&
          live.request.source._tag === "assembly" &&
          request.modelId &&
          live.modelId !== request.modelId &&
          (live.modelId === request.comparing ||
            live.modelId === request.matches ||
            (!live.request.comparing && live.request.modelId === request.modelId))
        ) {
          asked = request;
          live = { ...live, request };
          onState({ phase: "live", viewer: live.viewer, modelId: live.modelId });
          return;
        }
        // Undo can return to a local file the server already retired while
        // its replacement is downloading. The visible copy is still usable.
        const returning =
          live &&
          live.request !== asked &&
          live.request.source._tag === "local" &&
          !live.request.source.preview &&
          request.source._tag === "local" &&
          !request.source.preview &&
          live.request.source.draftRevision === request.source.draftRevision &&
          live.request.source.modelId === request.source.modelId;
        // A receipt can ask to keep the visible size after the next one has
        // already reached the viewer. Report that frame under its own request
        // when painted, so the panel can retain it without rereading either file.
        if (
          returning &&
          !request.estimate &&
          swapping &&
          !swapping.estimate &&
          swapping === asked &&
          swapping.source._tag === "local" &&
          !swapping.source.preview &&
          isCurrent()
        ) {
          asked = request;
          return waitForNext();
        }
        // A preview can become the checked shape, then Main, without changing a byte.
        // Only hand over a settled live file. An in-flight viewer.show can still replace it.
        if (
          !request.estimate &&
          live &&
          drawn &&
          ((returning && live.resident) ||
            (live.request === asked && live.modelId === request.modelId)) &&
          isCurrent()
        ) {
          if (returning) attempt.abort();
          asked = request;
          live = { ...live, request };
          const key = stillKey(thread, request.source);
          known.set(key, {
            version: versionOf(request.source, request.revision),
            modelId: live.modelId,
          });
          drawn = { ...drawn, key, draft: draftIn(request) };
          remember(request, drawn.file);
          onState({ phase: "live", viewer: live.viewer, modelId: live.modelId });
          return;
        }
        asked = request;
        if (request.earlier?.draft !== null) {
          clearTimeout(doubt?.timer);
          doubt = null;
        } else if (doubt === null) {
          const timer = setTimeout(() => {
            if (doubt?.timer !== timer) return;
            doubt.isOver = true;
            if (live !== null) return;
            if (isCurrent()) run();
            else showKnown();
          }, LAST_VIEW_WAIT_MS);
          doubt = { timer, isOver: false };
        }
        lostDownloads = 0;
        if (isCurrent()) run();
        else pause();
      },
      close: () => {
        if (!panels.includes(panel)) return;
        const wasCurrent = isCurrent();
        panels.splice(panels.indexOf(panel), 1);
        attempt.abort();
        stopObserving();
        clearTimeout(resizeTimer);
        clearTimeout(doubt?.timer);
        doubt = null;
        hideLive();
        still?.picture.remove();
        still = null;
        earlier = null;
        if (wasCurrent) panels.at(-1)?.resume();
        // Another thread usually opens in this same tick.
        queueMicrotask(() => {
          if (panels.length === 0) void loadedViewer?.then(({ viewer }) => viewer.suspend());
        });
      },
    };
  };

  /** Creates the viewer before it is needed, because its first picture has to wait for its setup. */
  const warmUp = async () => void (await getViewer());

  const viewAtSend = (thread: ScopedThreadRef): CadViewDirection | undefined => {
    const camera = panels
      .findLast((panel) => scopedThreadKey(panel.thread) === scopedThreadKey(thread))
      ?.camera();
    if (!camera) return undefined;
    return {
      azimuth: (camera.azimuth * 180) / Math.PI,
      elevation: (camera.elevation * 180) / Math.PI,
    };
  };

  return { warmUp, prepare, watchTile, open, viewAtSend };
}
