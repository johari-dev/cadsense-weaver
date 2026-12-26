// The page half of measure.ts beside it, which says how to run it.
// Threads are switched with the real store, stills and viewer. Only the thread's text is a stand-in.
import { type CadModelFile, EnvironmentId, ThreadId } from "@t3tools/contracts";

import { createCadViewer } from "../../viewer/cadViewer";
import { type CadModelState, createCadModelStore, type OpenCadModel } from "../cadModelStore";
import { createCadStills } from "../cadStills";
import { downloadModel } from "../downloadModel";

const text = document.querySelector<HTMLElement>("#text")!;
const host = document.querySelector<HTMLElement>("#model")!;
const environmentId = EnvironmentId.make("measure");
const refOf = (id: string) => ({ environmentId, threadId: ThreadId.make(id) });
const synced = { _tag: "synced", base: null } as const;
const nextFrame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
/** Resolves right after the browser has drawn the next frame. */
const painted = async () => {
  await nextFrame();
  await new Promise<void>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.addEventListener("message", () => resolve(), { once: true });
    port1.start();
    port2.postMessage(null);
  });
  return performance.now();
};

let frames = 0;
const count = () => {
  frames += 1;
  requestAnimationFrame(count);
};
requestAnimationFrame(count);

let held: Promise<void> = Promise.resolve();
/** Where the time of the current switch went, in milliseconds. */
let spent = { download: 0, upload: 0, blocked: 0 };
const timed = async <T>(name: "download" | "upload", work: () => Promise<T>) => {
  const start = performance.now();
  const result = await work();
  spent[name] = performance.now() - start;
  return result;
};
let switchedAt = 0;
new PerformanceObserver((list) => {
  // Reports come late, so some are about work from before the switch.
  for (const { startTime, duration } of list.getEntries()) {
    if (startTime >= switchedAt) spent.blocked = Math.max(spent.blocked, duration);
  }
}).observe({ type: "longtask" });
const createStore = (gpuLimitBytes: number) => {
  const stills = createCadStills();
  const store = createCadModelStore({
    createViewer: async () => {
      const viewer = createCadViewer();
      return {
        ...viewer,
        load: (modelId, bytes) => timed("upload", () => viewer.load(modelId, bytes)),
      };
    },
    readModel: async ({ threadId }) => {
      const response = await fetch(`/read-model/${threadId}`, { cache: "no-store" });
      return (await response.json()) as CadModelFile;
    },
    download: async (_thread, file, signal) => {
      await held;
      const url = new URL(file.relativeUrl, location.href).href;
      return timed("download", () => downloadModel(url, file.byteLength, signal));
    },
    stills,
    gpuLimitBytes,
  });
  return { ...store, readStills: stills.warmUp };
};
let store = createStore(1024 ** 3);

export interface Switch {
  /** Milliseconds from the switch until the frame with the thread's text was drawn. */
  readonly text: number;
  /** Until a frame with a correct picture of the model was drawn. */
  readonly picture: number;
  /** How many frames after the text that was. 0 is the same frame. */
  readonly framesLate: number;
  /** Until the live model was on screen and could be turned. */
  readonly interactive: number;
  /** Longest gap between two frames meanwhile. */
  readonly longestFrame: number;
  /** Longest the app's own thread was busy, 0 for under 50 ms. The rest of a long frame is the GPU. */
  readonly blocked: number;
  readonly download: number;
  readonly upload: number;
}

let opened: OpenCadModel | null = null;

const switchTo = (id: string) =>
  new Promise<Switch>((resolve, reject) => {
    spent = { download: 0, upload: 0, blocked: 0 };
    const start = performance.now();
    const firstFrame = frames;
    switchedAt = start;
    let picture: Promise<readonly [time: number, frame: number]> | undefined;
    const stamp = async () => [await painted(), frames] as const;
    let watching = true;
    let longestFrame = 0;
    void (async () => {
      for (let last = await nextFrame(); watching;) {
        const now = await nextFrame();
        longestFrame = Math.max(longestFrame, now - last);
        last = now;
      }
    })();
    const textDrawn = stamp();
    text.textContent = `Thread ${id}`;
    const onState = async (state: CadModelState) => {
      if (state.phase === "failed") return reject(state.error);
      if (state.phase === "still" || state.phase === "live") picture ??= stamp();
      if (state.phase !== "live") return;
      const interactive = await painted();
      const [textTime, textFrame] = await textDrawn;
      const [pictureTime, pictureFrame] = await picture!;
      watching = false;
      if (textFrame <= firstFrame)
        return reject(new Error("The text was drawn before the switch."));
      resolve({
        text: textTime - start,
        picture: pictureTime - start,
        framesLate: pictureFrame - textFrame,
        interactive: interactive - start,
        longestFrame,
        ...spent,
      });
    };
    opened?.close();
    opened = store.open(refOf(id), host, (state) => void onState(state));
    opened.show({ source: synced, revision: "" });
  });

/** Long enough for the still to be captured, encoded and saved. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 1_200));

const page = {
  gpu: () => {
    const context = document.createElement("canvas").getContext("webgl2")!;
    const info = context.getExtension("WEBGL_debug_renderer_info");
    return info ? String(context.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "unknown";
  },
  /** Starts with an empty graphics card, and with whatever stills the browser has saved. */
  restart: async (gpuLimitBytes: number, warm: boolean) => {
    opened?.close();
    opened = null;
    store = createStore(gpuLimitBytes);
    host.replaceChildren();
    if (warm) await store.readStills();
  },
  /** What the app does when it is idle after startup. */
  createViewer: () => store.warmUp(),
  switchTo,
  settle,
  prepare: (id: string) => store.prepare(refOf(id), synced, ""),
  /** Opens a thread and stops at its still, for a screenshot. `release` lets the live model in. */
  holdAtStill: async (id: string) => {
    let release = () => {};
    held = new Promise((resolve) => (release = resolve));
    const live = switchTo(id);
    while (host.querySelectorAll("canvas").length === 0) await nextFrame();
    await painted();
    Object.assign(page, { release: () => (release(), live) });
  },
  release: (): Promise<unknown> => Promise.resolve(),
};
export type MeasurePage = typeof page;
Object.assign(globalThis, { measure: page });
