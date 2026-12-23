import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { CadModelFile, CadModelSource, ScopedThreadRef } from "@t3tools/contracts";

import type { CadStill, CadStills } from "./cadStills";
import { createGpuModels } from "./gpuModels";
import { observeResize } from "../../lib/observeResize";
import type { CadCamera, CadViewer } from "../viewer/cadViewerTypes";

export type CadModelState =
  /** Nothing shown is known to be this model. A model shown before it stays until it is replaced. */
  | { readonly phase: "loading" }
  /** The picture is this model, and cannot be turned yet. */
  | { readonly phase: "still" }
  | { readonly phase: "live"; readonly viewer: CadViewer }
  /** The server has no such model. */
  | { readonly phase: "empty" }
  | { readonly phase: "failed"; readonly error: unknown };

export interface CadModelStoreInput {
  readonly createViewer: () => Promise<CadViewer>;
  /** Asks the server which model this is now. Null for none. With a signal, waits for a connection. */
  readonly readModel: (
    thread: ScopedThreadRef,
    source: CadModelSource,
    signal?: AbortSignal,
  ) => Promise<CadModelFile | null>;
  readonly download: (
    thread: ScopedThreadRef,
    file: CadModelFile,
    signal: AbortSignal,
  ) => Promise<ArrayBuffer>;
  readonly stills: CadStills;
  readonly gpuLimitBytes: number;
}

/** A panel being dragged wider settles before its new size is captured. */
const RESIZE_SETTLE_MS = 300;

/** A batch replaces the one before it, so a thread needs room for one still of each kind. */
const stillKey = (thread: ScopedThreadRef, source: CadModelSource) =>
  `${scopedThreadKey(thread)}:${source._tag}`;

/** The server's answer about one model holds until the panel hears of another revision or batch. */
const versionOf = (source: CadModelSource, revision: string) =>
  JSON.stringify([source._tag === "batch" ? source.batchId : null, revision]);

export interface OpenCadModel {
  /**
   * Shows one of the thread's models. Call it again for another one, or when this one may have
   * changed: the picture stays until the next is ready, then changes in one frame at the same view.
   * `revision` must be what the server last pushed, because a still it matches is shown at once.
   */
  readonly show: (source: CadModelSource, revision: string) => void;
  readonly close: () => void;
}

/**
 * Shows one thread's model at a time in one viewer. After a thread switch, a picture appears only
 * once the server has said it is current at this revision, so a changed model never shows its old
 * still.
 */
export function createCadModelStore(input: CadModelStoreInput) {
  const { stills } = input;
  /** The server's last answer for each still. */
  const known = new Map<string, { readonly version: string; readonly modelId: string | null }>();
  /**
   * The panels open now, a popped-out thread's beside the main one. There is one viewer, so the last
   * one opened has the live model, and gives it back when it closes. The others show their stills.
   */
  const panels: Array<{ readonly resume: () => void; readonly pause: () => void }> = [];
  let loadedViewer: Promise<{
    readonly viewer: CadViewer;
    readonly models: ReturnType<typeof createGpuModels>;
  }> | null = null;

  const getViewer = () => {
    if (loadedViewer) return loadedViewer;
    const created = input.createViewer().then((viewer) => {
      viewer.canvas.style.visibility = "hidden";
      viewer.onLost(() => {
        if (loadedViewer !== created) return;
        loadedViewer = null;
        viewer.dispose();
        viewer.canvas.remove();
        panels.at(-1)?.resume();
      });
      return { viewer, models: createGpuModels(viewer, input.gpuLimitBytes) };
    });
    created.catch(() => {
      if (loadedViewer === created) loadedViewer = null;
    });
    loadedViewer = created;
    return created;
  };

  const ask = async (
    thread: ScopedThreadRef,
    source: CadModelSource,
    revision: string,
    signal?: AbortSignal,
  ) => {
    const file = await input.readModel(thread, source, signal);
    const version = versionOf(source, revision);
    known.set(stillKey(thread, source), { version, modelId: file?.modelId ?? null });
    return file;
  };

  /**
   * Call when a thread is likely to open next, such as when the pointer rests on its row, so its
   * still can appear in the same frame as its text.
   */
  const prepare = async (thread: ScopedThreadRef, source: CadModelSource, revision: string) => {
    if ((await stills.get(stillKey(thread, source))) !== null) await ask(thread, source, revision);
  };

  /** Shows a thread's models in `host`, which must be positioned, until `close`. */
  const open = (
    thread: ScopedThreadRef,
    host: HTMLElement,
    onState: (state: CadModelState) => void,
  ): OpenCadModel => {
    panels.at(-1)?.pause();
    let attempt = new AbortController();
    let asked: { readonly source: CadModelSource; readonly revision: string } | null = null;
    let still: CadStill | null = null;
    /** What the canvas shows, while it is visible. */
    let live: { readonly viewer: CadViewer; readonly modelId: string } | null = null;
    /** Where the user last looked from, kept because the viewer forgets it with a dropped model. */
    let view: CadCamera | null = null;
    /** What a capture would be of. Null from asking the viewer for a model until it is drawn. */
    let drawn: {
      readonly viewer: CadViewer;
      readonly key: string;
      readonly modelId: string;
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
      if (next !== null) onState({ phase: "still" });
    };
    const hideLive = () => {
      if (live) live.viewer.canvas.style.visibility = "hidden";
      live = null;
      drawn = null;
    };

    const capture = async () => {
      if (drawn === null) return;
      const { viewer, key, modelId } = drawn;
      const view = await viewer.capture().catch(() => null);
      if (view) await stills.put(key, modelId, view.camera, view.image);
    };

    const start = async (source: CadModelSource, revision: string, signal: AbortSignal) => {
      const key = stillKey(thread, source);
      const [file, last] = await Promise.all([
        ask(thread, source, revision, signal),
        stills.get(key),
      ]);
      if (signal.aborted) return;
      if (file === null) {
        hideLive();
        setStill(null);
        return onState({ phase: "empty" });
      }
      const hasStill = last?.modelId === file.modelId;
      if (live === null) {
        const current = hasStill ? last : null;
        if (current !== still) setStill(current);
        if (current === null) onState({ phase: "loading" });
      }

      const { viewer, models } = await getViewer();
      if (signal.aborted) return;
      // Loading may have to drop the model on screen to make room.
      if (live) view = viewer.camera() ?? view;
      await models.load(file, (model) => input.download(thread, model, signal), signal);
      if (signal.aborted) return;
      // Laid out but hidden, because it still holds the previous thread's picture.
      if (viewer.canvas.parentElement !== host) host.prepend(viewer.canvas);
      viewer.resume();
      // The thread's other model hands over its view, even mid-motion. Otherwise the last still says
      // where the user was looking, also when it is of an older model.
      const canHandOver = live !== null && models.has(live.modelId);
      const from = canHandOver ? "current" : (view ?? last?.camera ?? null);
      drawn = null;
      await viewer.show(file.modelId, from);
      if (signal.aborted) return;
      viewer.canvas.style.visibility = "";
      setStill(null);
      live = { viewer, modelId: file.modelId };
      drawn = { viewer, key, modelId: file.modelId };
      signal.addEventListener(
        "abort",
        viewer.onCameraSettled(() => void capture()),
      );
      onState({ phase: "live", viewer });
      // The view may also have come from the thread's other model.
      if (!hasStill || from !== last.camera) await capture();
    };

    /** Shows what the server has already said is current, and nothing else. */
    const showKnownStill = () => {
      onState({ phase: "loading" });
      if (live !== null || asked === null) return;
      const key = stillKey(thread, asked.source);
      const answer = known.get(key);
      const recent = stills.peek(key);
      const isCurrent =
        answer?.version === versionOf(asked.source, asked.revision) &&
        answer.modelId === recent?.modelId;
      setStill(isCurrent ? recent : null);
    };
    const run = () => {
      attempt.abort();
      const { signal } = (attempt = new AbortController());
      showKnownStill();
      if (asked === null) return;
      start(asked.source, asked.revision, signal).catch((error: unknown) => {
        if (signal.aborted) return;
        hideLive();
        setStill(null);
        onState({ phase: "failed", error });
      });
    };
    const pause = () => {
      attempt.abort();
      hideLive();
      showKnownStill();
    };

    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const stopObserving = observeResize(host, () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => void capture(), RESIZE_SETTLE_MS);
    });

    const panel = {
      pause,
      resume: () => {
        // The viewer may be another one now.
        hideLive();
        run();
      },
    };
    panels.push(panel);
    const isCurrent = () => panels.at(-1) === panel;
    return {
      show: (source, revision) => {
        if (!panels.includes(panel)) return;
        asked = { source, revision };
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
        hideLive();
        still?.picture.remove();
        still = null;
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

  return { warmUp, prepare, open };
}
