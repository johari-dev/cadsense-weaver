import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  type CadModelFile,
  type CadModelSource,
  type CadSizeEstimate,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeMicroversionId,
  OnshapeWorkspaceId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers } from "../../../test/render";
import { randomUUID } from "../../lib/utils";
import {
  type CadCamera,
  type CadKeptCamera,
  type CadViewer,
  CadViewerError,
  type CadViewerFailure,
} from "../viewer/cadViewerTypes";
import type { CadShownSource } from "../panel/slots";
import {
  type CadModelRequest,
  type CadModelState,
  createCadModelStore,
  type OpenCadModel,
} from "./cadModelStore";
import { createCadStills } from "./cadStills";
import { CadServerLostError } from "./downloadModel";

// Failures these guard against: any frame showing another thread's model, or an old one after a sync;
// the picture jumping when the live model replaces its still; more on the graphics card than the
// limit, or the wrong model dropped; quick switching or a lost GPU ending on the wrong picture.

const COLORS = {
  red: [255, 0, 0],
  green: [0, 128, 0],
  blue: [0, 0, 255],
  black: [0, 0, 0],
  /** What every model looks like in the clay view. */
  clay: [200, 200, 200],
} as const;
type Color = keyof typeof COLORS;

const synced: CadModelSource = { _tag: "synced", base: null };
const batch = { _tag: "batch", batchId: "b" } as CadModelSource;
const robot: CadShownSource = { _tag: "assembly" };
// Every frame is looked at, because one frame with the wrong picture is the failure.
// oxlint-disable-next-line t3code/no-frame-waits-in-browser-tests
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const view = (azimuth: number): CadCamera => ({
  target: [0, 0, 0],
  azimuth,
  elevation: 0,
  distance: 1,
});

/** Paints each model as one color. A download's bytes are the color's name. */
function createFakeViewer(
  sizes: ReadonlyMap<string, number>,
  diesOnLoad: () => boolean,
  /** What every load ends with, for as long as this viewer lives. */
  refusal: CadViewerFailure | null,
) {
  const canvas = document.createElement("canvas");
  canvas.style.cssText = "display:block;width:100%;height:100%";
  [canvas.width, canvas.height] = [40, 30];
  const context = canvas.getContext("2d")!;
  const loaded = new Map<string, { readonly color: Color; readonly bytes: number }>();
  const settled = new Set<() => void>();
  const lost = new Set<() => void>();
  let camera: CadCamera | null = null;
  let color: Color | null = null;
  let shown: string | null = null;
  let blank = false;
  let isClay = false;
  let answers: Promise<void> = Promise.resolve();
  const uploads = new Set<string>();
  const heldUploads = new Map<string, Promise<void>>();
  const paint = (painted: Color) => {
    context.fillStyle = `rgb(${COLORS[painted].join()})`;
    context.fillRect(0, 0, canvas.width, canvas.height);
  };
  const when = async (check: () => boolean) => {
    while (!check()) await frame();
  };
  const fake = {
    uploads,
    holdUpload: (modelId: string) => {
      const held = Promise.withResolvers<void>();
      heldUploads.set(modelId, held.promise);
      return held.resolve;
    },
    /** Holds back the news that a model was drawn. */
    holdAnswers: () => {
      let release = () => {};
      answers = new Promise((resolve) => (release = resolve));
      return release;
    },
    drew: (name: Color) => when(() => color === name),
    loaded,
    mostLoaded: 0,
    kept: [] as string[],
    shows: [] as Array<{
      readonly modelId: string;
      readonly camera: CadCamera | CadKeptCamera | null;
      readonly wasInView?: true;
    }>,
    /** Whether all of the model is in the picture. */
    isWhole: true,
    /** How often it was told that the canvas has kept a new size. */
    sizesKept: 0,
    /** Where it moves the camera to then. */
    refitsTo: null as number | null,
    duringOrbit: (next: CadCamera) => {
      camera = next;
    },
    orbit: (azimuth: number) => {
      camera = view(azimuth);
      for (const listener of settled) listener();
    },
    lose: () => {
      for (const listener of lost) listener();
    },
  };
  const viewer = {
    canvas,
    load: async (modelId, bytes) => {
      uploads.add(modelId);
      await heldUploads.get(modelId);
      if (diesOnLoad()) {
        queueMicrotask(fake.lose);
        throw new Error("lost");
      }
      if (refusal !== null) throw new CadViewerError({ reason: refusal });
      for (let frames = 0; frames < 4; frames += 1) await frame();
      const color = new TextDecoder().decode(bytes).trim() as Color;
      const gpuBytes = sizes.get(modelId) ?? bytes.byteLength;
      loaded.set(modelId, { color, bytes: gpuBytes });
      const total = [...loaded.values()].reduce((sum, model) => sum + model.bytes, 0);
      fake.mostLoaded = Math.max(fake.mostLoaded, total);
      return { gpuBytes };
    },
    select: vi.fn<CadViewer["select"]>(),
    setFocus: vi.fn<CadViewer["setFocus"]>(),
    setPlaces: vi.fn<CadViewer["setPlaces"]>(),
    show: async (modelId, next, wasInView, keepSelection) => {
      if (keepSelection) fake.kept.push(modelId);
      fake.shows.push({ modelId, camera: next, ...(wasInView && { wasInView }) });
      await frame();
      const model = loaded.get(modelId);
      if (!model) throw new Error("not loaded");
      camera = (typeof next !== "string" ? next : blank ? null : camera) ?? view(0);
      blank = false;
      shown = modelId;
      color = model.color;
      paint(isClay ? "clay" : color);
      await answers;
    },
    followSize: () => {
      fake.sizesKept += 1;
      if (fake.refitsTo !== null) fake.orbit(fake.refitsTo);
    },
    setSection: vi.fn<CadViewer["setSection"]>(),
    capture: async () => {
      if (camera === null || color === null) return null;
      // A copy, as from the real viewer's worker.
      const [at, { isWhole }] = [structuredClone(camera), fake];
      const taken = (isClay ? [color, "clay" as const] : [color]).map((look) => {
        paint(look);
        return createImageBitmap(canvas);
      });
      const [first, second] = await Promise.all(taken);
      return second
        ? { image: second, inColor: first!, camera: at, isWhole }
        : { image: first!, inColor: null, camera: at, isWhole };
    },
    setClay: (on) => {
      isClay = on;
      if (color === null) return;
      paint(on ? "clay" : color);
      for (const listener of settled) listener();
    },
    isClay: () => isClay,
    suspend: () => {},
    resume: () => {},
    camera: () => camera,
    release: (modelId, how) => {
      loaded.delete(modelId);
      if (modelId !== shown) return;
      if (how !== "keep-picture") context.clearRect(0, 0, canvas.width, canvas.height);
      blank = true;
      void frame().then(() => {
        if (blank) camera = null;
      });
    },
    dispose: () => loaded.clear(),
    onCameraSettled: (listener) => {
      settled.add(listener);
      return () => void settled.delete(listener);
    },
    onLost: (listener) => {
      lost.add(listener);
      return () => void lost.delete(listener);
    },
  } satisfies Partial<CadViewer>;
  return Object.assign(fake, { viewer: viewer as unknown as CadViewer });
}

const MODEL_BYTES = 1_000;

/**
 * Watches every frame until `phase`, and returns each picture seen on the way. Counts frames and not
 * time, because each step takes a few frames and a slow machine draws only a few a second.
 */
async function watchUntil(
  phase: CadModelState["phase"],
  states: ReadonlyArray<CadModelState["phase"]>,
  seen: () => Color | null,
) {
  const pictures = [seen()];
  for (let frames = 0; states.at(-1) !== phase; frames += 1) {
    if (frames > 300) throw new Error(`Still ${states.at(-1)}, not ${phase}.`);
    await frame();
    pictures.push(seen());
  }
  return pictures.filter((picture, index) => index === 0 || picture !== pictures[index - 1]);
}

/** What a person sees in a panel now. */
function seenIn(host: HTMLElement): Color | null {
  const top = [...host.children]
    .filter((element) => getComputedStyle(element).visibility !== "hidden")
    .at(-1) as HTMLCanvasElement | undefined;
  if (!top) return null;
  const pixel = document.createElement("canvas").getContext("2d")!;
  pixel.drawImage(top, 0, 0, 1, 1);
  const [red, green, blue] = pixel.getImageData(0, 0, 1, 1).data;
  return (Object.keys(COLORS) as Array<Color>).find(
    (name) => COLORS[name].join() === [red, green, blue].join(),
  )!;
}

/** Rewrites one saved view to simulate an older version of the app. */
async function changeStill(
  key: string,
  change: (still: Record<string, unknown>) => Record<string, unknown>,
) {
  const done = <T>(request: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      request.addEventListener("success", () => resolve(request.result));
      request.addEventListener("error", () => reject(request.error));
    });
  const database = await done(indexedDB.open("cadsense-weaver:cad-stills"));
  try {
    const stills = database.transaction("stills", "readwrite").objectStore("stills");
    const still = await done<Record<string, unknown> | undefined>(stills.get(key));
    if (!still) throw new Error(`Missing saved view for ${key}`);
    await done(stills.put(change(still)));
  } finally {
    database.close();
  }
}

async function setUp(options: { readonly limit?: number } = {}) {
  // A previous test's encoder can finish after the database is cleared. Keep
  // each test's keys distinct, but reuse them when the app restarts.
  const environmentId = EnvironmentId.make(randomUUID());
  const thread = (id: string) => scopeThreadRef(environmentId, ThreadId.make(id));
  await new Promise((resolve) => {
    const request = indexedDB.deleteDatabase("cadsense-weaver:cad-stills");
    request.addEventListener("success", resolve);
  });
  const host = document.createElement("div");
  host.style.cssText = "position:relative;width:200px;height:150px";
  document.body.append(host);
  const viewers: Array<ReturnType<typeof createFakeViewer>> = [];
  const fakeSizes = new Map<string, number>();
  /**
   * What goes wrong: every viewer dies on its first model, or each new one takes no models, or this
   * many downloads lose the server.
   */
  const broken = { viewer: false, refusal: null as CadViewerFailure | null, downloads: 0 };
  const models = new Map<string, Color>();
  const downloads: Array<string> = [];
  const revoked = new Set<string>();
  /** The threads that the server was asked for a model of. */
  const reads: Array<string> = [];
  let holdReads: Promise<void> | undefined;
  let holdDownloads: Promise<void> = Promise.resolve();
  let answersAtOnce = false;
  /** Pictures on the disk that are never found, nor said to be missing. */
  let lostOnDisk: string | null = null;
  const createStills = () => {
    const stills = createCadStills();
    const never = new Promise<never>(() => {});
    return {
      ...stills,
      get: (key: string) =>
        lostOnDisk !== null && key.endsWith(lostOnDisk) ? never : stills.get(key),
    };
  };
  const createStore = () =>
    createCadModelStore({
      createViewer: async () => {
        const fake = createFakeViewer(fakeSizes, () => broken.viewer, broken.refusal);
        viewers.push(fake);
        return fake.viewer;
      },
      readModel: async ({ threadId }, source) => {
        reads.push(threadId);
        if (holdReads) await holdReads;
        if (!answersAtOnce) await frame();
        const color = models.get(source._tag === "batch" ? `${threadId}:batch` : threadId);
        if (!color) return null;
        return { modelId: color, byteLength: MODEL_BYTES, source } as CadModelFile;
      },
      download: async (_thread, file, signal) => {
        downloads.push(file.modelId);
        if (broken.downloads > 0) {
          broken.downloads -= 1;
          throw new CadServerLostError();
        }
        await holdDownloads;
        await frame();
        signal.throwIfAborted();
        if (revoked.delete(file.modelId)) throw new Error("The model download failed with 404.");
        return new TextEncoder().encode(file.modelId.padEnd(MODEL_BYTES)).buffer;
      },
      stills: createStills(),
      gpuLimitBytes: options.limit ?? MODEL_BYTES * 10,
    });
  let store = createStore();

  const seen = () => seenIn(host);

  let opened: OpenCadModel | null = null;
  const states: Array<CadModelState["phase"]> = [];
  /** The revision that the store says is on screen, and the last one it was asked for. */
  const told: { onScreen: string | null; asked: string } = { onScreen: null, asked: "" };
  let estimating = false;
  const listen = (state: CadModelState) => {
    estimating = state.phase === "loading" && !!state.estimating;
    states.push(state.phase);
    const isAsked = state.phase === "live" || state.phase === "still";
    told.onScreen = isAsked
      ? told.asked
      : state.phase === "loading"
        ? (state.onScreen?.revision ?? null)
        : null;
  };
  const show = (
    source: CadShownSource,
    revision: string,
    isHeld = false,
    earlier?: CadModelRequest["earlier"],
  ) => {
    told.asked = revision;
    opened!.show({
      source,
      revision,
      isHeld,
      earlier,
      drawnFrom: source._tag === "local" ? { key: "a", part: "p" } : undefined,
      modelId: source._tag === "local" ? source.modelId : undefined,
    });
  };
  return {
    thread,
    told,
    get estimating() {
      return estimating;
    },
    estimate: (estimate: CadSizeEstimate, source: CadModelSource = synced) =>
      opened!.show({
        source,
        revision: source._tag === "local" ? source.modelId : "1",
        modelId: "red",
        estimate,
      }),
    replace: (replacesEstimate: CadSizeEstimate) =>
      opened!.show({
        source: { _tag: "local", draftRevision: replacesEstimate.draftRevision, modelId: "blue" },
        revision: "2",
        modelId: "blue",
        replacesEstimate,
      }),
    host,
    models,
    fakeSizes,
    broken,
    viewers,
    downloads,
    revoked,
    reads,
    uploading: async (modelId: string) => {
      while (!viewers.at(-1)?.uploads.has(modelId)) await frame();
    },
    seen,
    states,
    get fake() {
      return viewers.at(-1)!;
    },
    restart: () => {
      opened?.close();
      host.replaceChildren();
      store = createStore();
    },
    prepare: (id: string, source = synced, revision = "1") =>
      store.prepare(thread(id), source, revision),
    /** Opens a thread the way the panel does, within one task. */
    open: (
      id: string,
      source: CadShownSource = synced,
      revision = "1",
      earlier?: CadModelRequest["earlier"],
    ) => {
      // As the panel does when its thread changes.
      opened?.close();
      states.length = 0;
      opened = store.open(thread(id), host, listen);
      show(source, revision, false, earlier);
    },
    /** A second panel in the page, as a popped-out thread has. */
    openBeside: (id: string, page = document) => {
      const beside = page.createElement("div");
      beside.style.cssText = host.style.cssText;
      page.body.append(beside);
      const phases: Array<CadModelState["phase"]> = [];
      const model = store.open(thread(id), beside, ({ phase }) => phases.push(phase));
      model.show({ source: synced, revision: "1" });
      const seen = () => seenIn(beside);
      return {
        until: (phase: CadModelState["phase"]) => watchUntil(phase, phases, seen),
        seen,
        close: () => {
          model.close();
          beside.remove();
        },
      };
    },
    show: (source: CadShownSource, revision = "1", earlier?: CadModelRequest["earlier"]) =>
      show(source, revision, false, earlier),
    confirm: (modelId: string, matches: string, pending = false) => {
      told.asked = modelId;
      opened!.show({
        source: { _tag: "assembly", draftModelId: modelId },
        revision: modelId,
        modelId,
        ...(pending ? { comparing: matches } : { matches }),
      });
    },
    /** As long as a button is held. */
    lookAt: (source: CadModelSource) => show(source, "1", true),
    /** The color of the thread's thumbnail. */
    tile: (id: string, source: CadModelSource = synced, revision = "1") =>
      new Promise<Color | undefined>((resolve) => {
        const stop = store.watchTile(thread(id), source, revision, (tile) => {
          if (tile === null) return;
          const pixel = new OffscreenCanvas(1, 1).getContext("2d")!;
          pixel.drawImage(tile, -tile.width / 2, -tile.height / 2);
          const middle = pixel.getImageData(0, 0, 1, 1).data.slice(0, 3).join();
          stop();
          resolve(
            (Object.keys(COLORS) as Array<Color>).find((name) => COLORS[name].join() === middle),
          );
        });
      }),
    /** Another local drawing, of a draft with this name. */
    ask: (source: CadShownSource, revision: string, draft: string) => {
      opened!.show({ source, revision });
      opened!.label({ key: draft, part: "p" });
    },
    close: () => opened!.close(),
    atSend: (id: string) => store.viewAtSend(thread(id)),
    /** The server's answers no longer take a frame, so nothing has to wait for the page to paint. */
    answerAtOnce: () => void (answersAtOnce = true),
    /** Of the pictures whose key ends like this. */
    loseDisk: (ending: string) => void (lostOnDisk = ending),
    holdReads: () => {
      const held = Promise.withResolvers<void>();
      holdReads = held.promise;
      return held.resolve;
    },
    holdDownloads: () => {
      let release = () => {};
      holdDownloads = new Promise((resolve) => (release = resolve));
      return release;
    },
    until: (phase: CadModelState["phase"]) => watchUntil(phase, states, seen),
    /** Long enough for a capture to reach the database. */
    saved: async () => {
      for (let frames = 0; frames < 12; frames += 1) await frame();
    },
    [Symbol.asyncDispose]: async () => {
      opened?.close();
      host.remove();
    },
  };
}

// A temporary file must never become a saved view, displace a newer result,
// enable picking, or leave an empty frame while handing over to the real file.
const estimateOf = (modelId: Color, draftRevision = 2): CadSizeEstimate => ({
  source: {
    documentId: OnshapeDocumentId.make("1".repeat(24)),
    workspaceId: OnshapeWorkspaceId.make("2".repeat(24)),
    elementId: OnshapeElementId.make("3".repeat(24)),
    microversionId: OnshapeMicroversionId.make("4".repeat(24)),
  },
  draftRevision,
  baseModelId: "red",
  modelId,
  relativeUrl: "/temporary",
  byteLength: MODEL_BYTES,
});

it("captures only the displayed directions at send, even during an orbit, until the panel closes", async () => {
  await using app = await setUp();
  app.models.set("a", "red");
  app.open("a");
  await app.until("live");
  app.fake.duringOrbit({
    azimuth: Math.PI / 2,
    elevation: Math.PI / 2,
    target: [4, 5, 6],
    distance: 7,
  });
  const queued = app.atSend("a");
  app.fake.duringOrbit({ ...view(-Math.PI / 2), elevation: -Math.PI / 2 });
  expect(queued).toEqual({ azimuth: 90, elevation: 90 });
  expect(app.atSend("a")).toEqual({ azimuth: -90, elevation: -90 });
  expect(app.atSend("b")).toBeUndefined();
  app.close();
  expect(app.atSend("a")).toBeUndefined();
});

it("shows an estimate through the real draw, without a blank, a second fit or a saved estimate", async () => {
  await using app = await setUp();
  app.models.set("a", "red");
  app.open("a");
  await app.until("live");
  const estimate = estimateOf("green");
  app.estimate(estimate);
  await app.fake.drew("green");
  expect(app.seen()).toBe("green");
  expect(app.estimating).toBe(true);
  expect(app.reads).toEqual(["a"]);
  app.fake.orbit(3);
  expect(await app.tile("a")).toBe("red");
  app.models.set("a", "blue");
  const release = app.holdReads();
  app.replace(estimate);
  expect(app.estimating).toBe(true);
  release();
  expect(await app.until("live")).toEqual(["green", "blue"]);
  expect(app.fake.shows.map(({ camera }) => camera)).toEqual([null, "in-view", "rebuilt"]);
  expect(app.fake.viewer.camera()).toEqual(view(3));
  expect(app.estimating).toBe(false);
  expect(app.fake.loaded.has("green")).toBe(false);
});

it("drops a slow estimate when another size and then its real file overtake the uploads", async () => {
  await using app = await setUp();
  app.models.set("a", "red");
  app.open("a");
  await app.until("live");
  const second = estimateOf("green", 3);
  const firstUpload = app.fake.holdUpload("black");
  const secondUpload = app.fake.holdUpload("green");
  app.estimate(estimateOf("black"));
  await app.uploading("black");
  app.estimate(second);
  await app.uploading("green");
  app.models.set("a", "blue");
  app.replace(second);
  expect(await app.until("live")).toEqual(["red", "blue"]);
  secondUpload();
  firstUpload();
  await app.saved();
  expect(app.fake.shows.map(({ modelId }) => modelId)).toEqual(["red", "blue"]);
  expect([...app.fake.loaded.keys()]).toEqual(["red", "blue"]);
});

it("returns from a withdrawn estimate to the previous real frame and releases it on close", async () => {
  await using app = await setUp();
  app.models.set("a", "red");
  app.open("a");
  await app.until("live");
  app.estimate(estimateOf("green"));
  await app.fake.drew("green");
  expect(app.seen()).toBe("green");
  app.show(synced);
  expect(await app.until("live")).toEqual(["green", "red"]);
  expect(app.fake.loaded.has("green")).toBe(false);
  app.estimate(estimateOf("blue", 3));
  await app.fake.drew("blue");
  expect(app.seen()).toBe("blue");
  app.close();
  expect(app.fake.loaded.has("blue")).toBe(false);
});

// Reading B changes the server's latest answer before B is drawn. Undo must
// still recover resident A, even when the server no longer has its file.
it("restores the previous local model on Undo while the estimate’s replacement downloads", async () => {
  await using app = await setUp();
  const local = { _tag: "local", draftRevision: 1, modelId: "red" } as const;
  app.models.set("a", "red");
  app.open("a", local, local.modelId);
  await app.until("live");
  const estimate = estimateOf("green");
  app.estimate(estimate, local);
  await app.fake.drew("green");
  app.models.set("a", "blue");
  const release = app.holdDownloads();
  app.replace(estimate);
  await vi.waitFor(() => expect(app.downloads).toContain("blue"));
  app.models.delete("a");
  app.show(local, local.modelId);
  release();
  expect(app.reads).toEqual(["a", "a"]);
  expect(await app.until("live")).toEqual(["green", "red"]);
  expect(app.estimating).toBe(false);
  expect([...app.fake.loaded.keys()]).toEqual(["red"]);
  expect(await app.tile("a", local, local.modelId)).toBe("red");
  expect(app.reads).toEqual(["a", "a"]);
});

it("keeps the real file live after a temporary URL returns 404 until the rebuild draws", async () => {
  await using app = await setUp();
  app.models.set("a", "red");
  app.open("a");
  await app.until("live");
  const estimate = estimateOf("green");
  const release = app.holdDownloads();
  app.estimate(estimate);
  await vi.waitFor(() => expect(app.downloads).toContain("green"));
  app.revoked.add("green");
  release();
  await vi.waitFor(() => expect(app.revoked.size).toBe(0));
  expect(new Set(app.states.slice(app.states.indexOf("live")))).toEqual(new Set(["live"]));
  expect(app.reads).toEqual(["a"]);
  expect(app.seen()).toBe("red");
  app.models.set("a", "blue");
  app.replace(estimate);
  expect(await app.until("live")).toEqual(["red", "blue"]);
  expect(app.fake.shows.map(({ camera }) => camera)).toEqual([null, "in-view"]);
});

it("does not start or restore an estimate on reopen or when a popout takes the viewer", async () => {
  await using app = await setUp();
  app.models.set("a", "red").set("b", "blue");
  const estimate = estimateOf("green");
  app.open("a");
  app.estimate(estimate);
  await vi.waitFor(() => expect(app.states.at(-1)).toBe("live"));
  expect(app.seen()).toBe("red");
  expect(app.downloads).toEqual(["red"]);
  app.estimate(estimate);
  await app.fake.drew("green");
  const other = app.openBeside("b");
  await other.until("live");
  expect(app.fake.loaded.has("green")).toBe(false);
  other.close();
  await vi.waitFor(() => expect(app.states.at(-1)).toBe("live"));
  expect(app.seen()).toBe("red");
  expect(app.downloads).toEqual(["red", "green", "blue"]);
});

it("drops the estimate when its upload evicts the live model", async () => {
  await using app = await setUp({ limit: MODEL_BYTES });
  app.models.set("a", "red");
  app.open("a");
  await app.until("live");
  app.estimate(estimateOf("green"));
  // The panel stays live during the upload. Eviction starts a new load of the real model.
  expect(await app.until("loading")).toEqual(["red"]);
  expect(await app.until("live")).toEqual(["red"]);
  expect(app.downloads).toEqual(["red", "green", "red"]);
  expect(app.fake.shows.map(({ modelId }) => modelId)).toEqual(["red", "red"]);
  expect([...app.fake.loaded.keys()]).toEqual(["red"]);
});

it("restores live tools when an expired estimate cancels a pending switch", async () => {
  await using app = await setUp();
  app.models.set("a", "red");
  app.open("a");
  await app.until("live");
  const release = app.holdReads();
  app.show(batch);
  expect(app.states.at(-1)).toBe("loading");
  app.broken.downloads = 1;
  app.estimate(estimateOf("green"));
  release();
  await vi.waitFor(() => expect(app.downloads).toContain("green"));
  expect(app.states.at(-1)).toBe("live");
  expect(app.seen()).toBe("red");
});

it("never shows another thread's model while switching", async () => {
  await using app = await setUp();
  app.models.set("a", "red").set("b", "blue");
  app.open("a");
  expect(await app.until("live")).toEqual([null, "red"]);
  app.open("b");
  expect(await app.until("live")).toEqual([null, "blue"]);
  // Both are loaded now, and their stills cover the moment before they are drawn again.
  await app.saved();
  app.open("a");
  expect(await app.until("live")).toEqual(["red"]);
  expect(app.downloads).toEqual(["red", "blue"]);
});

it("fades a model in once, and never over a picture that is there already", async () => {
  await using app = await setUp();
  const fades = () => app.fake.viewer.canvas.getAnimations().length;
  app.models.set("a", "red").set("a:batch", "blue");
  app.open("a");
  await app.until("live");
  expect(fades()).toBe(1);
  await vi.waitFor(() => expect(fades()).toBe(0));
  app.show(batch);
  expect(await app.until("live")).toEqual(["red", "blue"]);
  expect(fades()).toBe(0);
  // Neither when a still was there first.
  app.show(synced);
  await app.until("live");
  await app.saved();
  app.open("a");
  await app.until("live");
  expect(app.states).toContain("still");
  expect(fades()).toBe(0);
});

it("shows a prepared still at once and then the live model at the same view", async () => {
  await using app = await setUp({ limit: MODEL_BYTES });
  app.models.set("a", "red").set("b", "blue");
  app.open("a");
  await app.until("live");
  app.fake.orbit(2);
  await app.saved();
  app.open("b");
  await app.until("live");
  await app.prepare("a");
  app.open("a");
  expect(app.seen()).toBe("red");
  expect(await app.until("live")).toEqual(["red"]);
  expect(app.states).toEqual(["loading", "still", "live"]);
  expect(app.fake.shows.at(-1)).toEqual({ modelId: "red", camera: view(2) });
});

// Main must not stand in for a draft whose last drawing is still here, not even for one frame.
it("shows a draft's last drawing and view after a restart until its rebuild is drawn", async () => {
  await using app = await setUp();
  const local = (modelId: Color, draftRevision: number): CadModelSource => ({
    _tag: "local",
    draftRevision,
    modelId,
  });
  app.models.set("a", "red");
  app.open("a");
  await app.until("live");
  await app.saved();
  app.models.set("a", "blue");
  app.show(local("blue", 6), "blue");
  await app.until("live");
  app.fake.orbit(2);
  await app.saved();

  app.restart();
  app.models.set("a", "red");
  app.reads.length = 0;
  app.open("a", synced, "1", { part: "p", draft: null, to: 9 });
  await app.saved();
  expect(app.seen()).toBeNull();
  app.show(synced, "1", { part: "p", draft: "a", to: 9 });
  expect(await app.until("earlier")).toEqual(["blue"]);
  await app.saved();
  expect([app.seen(), app.reads]).toEqual(["blue", []]);
  app.models.set("a", "green");
  app.show(local("green", 9), "green");
  expect(await app.until("live")).toEqual(["blue", "green"]);
  expect(app.fake.shows.at(-1)).toMatchObject({ modelId: "green", camera: view(2) });

  // One from before the last sync, or of another part, is of another draft, so Main is all there is.
  app.restart();
  app.models.set("a", "red");
  app.open("a", synced, "1", { part: "p", draft: "b", to: 11 });
  const pictures = await app.until("live");
  expect(pictures).not.toContain("green");
  expect(pictures.at(-1)).toBe("red");
});

it("shows a prepared Main at once when there is no last drawing of the draft", async () => {
  await using app = await setUp();
  app.models.set("a", "red");
  app.open("a");
  await app.until("live");
  await app.saved();
  app.restart();
  await app.prepare("a");
  const answer = app.holdReads();
  app.open("a", synced, "1", { part: "p", draft: "a", to: 9 });
  expect(await app.until("still")).toContain("red");
  answer();
  await app.until("live");
});

it.each(["the draft's", "Main's"])(
  "draws Main when %s last view cannot be looked up",
  async (whose) => {
    await using app = await setUp();
    app.models.set("a", "red");
    app.loseDisk(whose === "Main's" ? ":synced" : ":local");
    app.open("a", synced, "1", { part: "p", draft: "a", to: 9 });
    await vi.waitFor(() => expect(app.states.at(-1)).toBe("live"), { timeout: 5000 });
    expect(app.seen()).toBe("red");
  },
);

/** A panel that shows the last drawing of draft "a", and then hears of an edit of an unknown draft. */
const inDoubt = async (app: Awaited<ReturnType<typeof setUp>>, isAnew = false) => {
  app.models.set("a", "blue").set("b", "green");
  app.open("a", { _tag: "local", draftRevision: 6, modelId: "blue" } as CadModelSource, "blue");
  await app.until("live");
  await app.saved();
  app.restart();
  app.models.set("a", "red");
  app.open("a", synced, "1", { part: "p", draft: "a", to: 9 });
  await app.until("earlier");
  app.show(synced, "1", { part: "p", draft: null, to: 10, isAnew });
};

it("takes a picture away while its panel is paused, once it may be of another draft for a second", async () => {
  await using app = await setUp();
  await inDoubt(app);
  expect(app.seen()).toBe("blue");
  const beside = app.openBeside("b");
  await beside.until("live");
  await vi.waitFor(() => expect(app.seen()).not.toBe("blue"), { timeout: 3000 });
  beside.close();
  await app.until("live");
  expect(app.seen()).toBe("red");
});

it("does not give a doubtful picture another second with every edit", async () => {
  await using app = await setUp();
  await inDoubt(app);
  // The edits come faster than the wait is long, so with a new wait for each it would never end.
  let to = 11;
  await vi.waitFor(
    () => {
      app.show(synced, "1", { part: "p", draft: null, to: (to += 1) });
      expect(app.seen()).not.toBe("blue");
    },
    { timeout: 4000, interval: 100 },
  );
});

it("takes a picture away at once when the draft began anew, and brings it back if it did not", async () => {
  await using app = await setUp();
  await inDoubt(app, true);
  expect(app.seen()).toBeNull();
  // Only a sync that changed nothing, before an edit of the same draft.
  app.show(synced, "1", { part: "p", draft: "a", to: 10 });
  await app.until("earlier");
  expect(app.seen()).toBe("blue");
});

// The next drawing can be of another draft, and the one on screen until then is still of its own.
it("never saves a drawing as one of the draft that is asked for next", async () => {
  await using app = await setUp();
  const local = (modelId: Color, draftRevision: number): CadModelSource => ({
    _tag: "local",
    draftRevision,
    modelId,
  });
  app.models.set("a", "blue");
  app.open("a", local("blue", 6), "blue");
  await app.until("live");
  await app.saved();
  const answer = app.holdReads();
  app.ask(local("green", 8), "green", "b");
  await app.saved();
  app.close();
  answer();
  app.models.set("a", "red");
  app.open("a", synced, "1", { part: "p", draft: "b", to: 9 });
  const pictures = await app.until("live");
  expect(pictures).not.toContain("blue");
});

it("switches threads without a flash of color in the clay view, and keeps thumbnails in color", async () => {
  await using app = await setUp();
  app.models.set("a", "red").set("b", "blue");
  const visit = async (id: string) => {
    app.open(id);
    const pictures = await app.until("live");
    await app.saved();
    return pictures;
  };
  await visit("b");
  await visit("a");
  app.fake.viewer.setClay(true);
  await app.saved();
  // The one on screen was taken anew at once, and the other's is from before, for this one visit.
  expect(await visit("b")).toEqual(["blue", "clay"]);
  expect(await visit("a")).toEqual(["clay"]);
  expect(await visit("b")).toEqual(["clay"]);
  expect(await visit("a")).toEqual(["clay"]);
  expect([await app.tile("a"), await app.tile("b")]).toEqual(["red", "blue"]);

  // After a restart too, from the database. The new viewer starts out in color.
  app.restart();
  expect(await visit("a")).toEqual([null, "clay", "red"]);
  expect(await visit("a")).toEqual(["red"]);
  app.fake.viewer.setClay(true);
  expect(await visit("b")).toEqual([null, "clay"]);
  await visit("a");
  expect([await app.tile("a"), await app.tile("b")]).toEqual(["red", "blue"]);
  app.fake.viewer.setClay(false);
  await app.saved();
  expect(await visit("b")).toEqual(["clay", "blue"]);
  expect(await visit("a")).toEqual(["red"]);
  expect(await visit("b")).toEqual(["blue"]);
});

it("never shows the still of a model that has changed", async () => {
  await using app = await setUp();
  app.models.set("a", "red").set("b", "blue");
  app.open("a");
  await app.until("live");
  app.fake.orbit(2);
  await app.saved();
  app.open("b");
  await app.until("live");
  app.models.set("a", "green");
  app.open("a", synced, "2");
  expect(await app.until("live")).toEqual([null, "green"]);
  // The user still looks from where they were.
  expect(app.fake.shows.at(-1)!.camera).toEqual(view(2));

  await app.saved();
  app.open("b");
  await app.until("live");
  // Prepared, and then replaced before the thread opens.
  await app.prepare("a", synced, "2");
  app.models.set("a", "black");
  app.open("a", synced, "3");
  expect(app.seen()).toBe(null);
  expect(await app.until("live")).toEqual([null, "black"]);
});

it.each(["open", "restarted"] as const)(
  "G1 G3 G8 says that all of a part was in view before it changed, with the app %s",
  async (state) => {
    await using app = await setUp();
    app.models.set("a", "red").set("b", "blue");
    const leave = async () => {
      await app.saved();
      app.open("b");
      await app.until("live");
      if (state === "restarted") app.restart();
    };
    app.open("a");
    await app.until("live");
    app.fake.orbit(2);
    await leave();
    app.models.set("a", "green");
    app.open("a", synced, "2");
    await app.until("live");
    expect(app.fake.shows.at(-1)).toEqual({ modelId: "green", camera: view(2), wasInView: true });

    // Closer, so that not all of it is in view.
    app.fake.isWhole = false;
    app.fake.orbit(3);
    await leave();
    app.models.set("a", "black");
    app.open("a", synced, "3");
    await app.until("live");
    expect(app.fake.shows.at(-1)).toEqual({ modelId: "black", camera: view(3) });
  },
);

it.each([
  { reason: "the same model", source: synced, modelId: "red" },
  { reason: "a robot", source: robot, modelId: "blue" },
  { reason: "an older still", source: synced, modelId: "green" },
] as const)(
  "G5 G7 G9 leaves the saved view alone for $reason",
  async ({ reason, source, modelId }) => {
    await using app = await setUp();
    // Finish the save before opening a panel. A live panel can capture its size again and
    // replace the older still with one that says the whole model was in view.
    const key = `${scopedThreadKey(app.thread("a"))}:${source._tag}`;
    await createCadStills().put(key, "red", {
      camera: view(2),
      isWhole: true,
      image: await createImageBitmap(new ImageData(40, 30)),
      inColor: null,
    });
    if (reason === "an older still") {
      await changeStill(key, ({ isWhole: _isWhole, ...still }) => still);
    }
    app.models.set("a", modelId);
    app.open("a", source, modelId);
    await app.until("live");
    expect(app.fake.shows.at(-1)).toEqual({ modelId, camera: view(2) });
  },
);

// A robot that arrived in pieces is the baseline for a taller draft. A later
// confirmation must not ask for another fit. Eviction must keep the same rule.
it.each([1, 3])("keeps a growing draft in view with space for %i models", async (count) => {
  await using app = await setUp({ limit: MODEL_BYTES * count });
  app.models.set("a", "red");
  app.open("a", robot, "red");
  await app.until("live");
  app.models.set("a", "blue");
  app.show(robot, "blue");
  await app.until("live");
  app.fake.orbit(2);
  await app.saved();
  app.models.set("a", "green");
  app.show({ _tag: "assembly", draftModelId: "green" }, "green");
  await app.until("live");
  expect(app.fake.shows.at(-1)).toEqual({
    modelId: "green",
    ...(count === 1 ? { camera: view(2), wasInView: true } : { camera: "assembly-draft" }),
  });
  app.models.set("a", "black");
  app.show(robot, "black");
  await app.until("live");
  expect(app.fake.kept).toEqual(["blue", "green", "black"]);
  expect(app.fake.viewer.select).not.toHaveBeenCalled();
  expect(app.fake.shows.at(-1)).toEqual({
    modelId: "black",
    camera: count === 1 ? view(2) : "current",
  });
});

it.each([1, 3])(
  "carries selection through a draft and confirmation with room for %i models",
  async (count) => {
    await using app = await setUp({ limit: MODEL_BYTES * count });
    app.models.set("a", "red");
    app.open("a", robot, "red");
    await app.until("live");
    app.models.set("a", "green");
    app.show({ _tag: "assembly", draftModelId: "green" }, "green");
    await app.until("live");
    app.models.set("a", "black");
    app.show(robot, "black");
    await app.until("live");
    expect(app.fake.kept).toEqual(["green", "black"]);
    const { viewer } = app.fake;
    expect(viewer.select).not.toHaveBeenCalled();
    expect(viewer.setFocus).not.toHaveBeenCalled();
    expect(viewer.setPlaces).not.toHaveBeenCalled();
    // Leaving the assembly for a Part Studio releases all three on the shared viewer.
    app.open("a", synced);
    expect(viewer.select).toHaveBeenCalledExactlyOnceWith([]);
    expect(viewer.setFocus).toHaveBeenCalledExactlyOnceWith(null);
    expect(viewer.setPlaces).toHaveBeenCalledExactlyOnceWith(null);
  },
);

it("keeps only a matching live local drawing when Onshape confirms the robot", async () => {
  await using app = await setUp();
  app.models.set("a", "green");
  app.open("a", { _tag: "assembly", draftModelId: "green" }, "green");
  await app.until("live");
  const shown = app.fake.shows.length;
  app.models.set("a", "blue");
  app.states.length = 0;
  app.confirm("blue", "green", true);
  expect(app.states).toEqual(["live"]);
  expect(app.seen()).toBe("green");
  app.states.length = 0;
  app.confirm("blue", "green");
  expect(app.states).toEqual(["live"]);
  expect(app.fake.shows).toHaveLength(shown);
  expect(app.downloads).toEqual(["green"]);
  // The retained drawing never replaces the checked file on a fresh open.
  app.open("a", { _tag: "assembly", draftModelId: "blue" }, "blue");
  await app.until("live");
  expect(app.seen()).toBe("blue");
  app.models.set("a", "black");
  app.confirm("black", "green");
  await app.until("live");
  expect(app.seen()).toBe("black");
});

it("loads the checked file when the local comparison is inconclusive", async () => {
  await using app = await setUp();
  app.models.set("a", "green");
  app.open("a", { _tag: "assembly", draftModelId: "green" }, "green");
  await app.until("live");
  app.models.set("a", "blue");
  app.confirm("blue", "green", true);
  expect(app.downloads).toEqual(["green"]);
  app.states.length = 0;
  app.confirm("blue", "");
  await app.until("live");
  expect(app.seen()).toBe("blue");
  expect(app.downloads).toEqual(["green", "blue"]);
});

it("shows no newer assembly before the panel has heard of it", async () => {
  await using app = await setUp();
  app.models.set("a", "red");
  app.open("a", robot, "red");
  await app.until("live");
  // The server has the next one but one by now, and its status is still on the way.
  app.models.set("a", "blue");
  app.states.length = 0;
  app.show(robot, "green");
  await app.saved();
  expect(app.states).not.toContain("live");
  expect(app.seen()).toBe("red");
  expect(app.downloads).toEqual(["red"]);
  app.show(robot, "blue");
  await app.until("live");
  expect(app.seen()).toBe("blue");
});

it("asks again for an assembly that the server comes back to, and says the same meanwhile", async () => {
  await using app = await setUp();
  app.models.set("a", "red");
  app.open("a", robot, "red");
  await app.until("live");
  await app.saved();
  // Somebody places a part elsewhere and takes it back. The panel only hears of the end, which it knows already.
  app.models.set("a", "blue");
  app.open("a", robot, "red");
  const before = app.reads.length;
  /** What the panel says in each frame. It draws only the last of what it is told at once. */
  const said = new Set<CadModelState["phase"] | undefined>();
  while (app.reads.length <= before + 2) {
    await frame();
    said.add(app.states.at(-1));
  }
  expect(said).toEqual(new Set(["still"]));
  expect(app.seen()).toBe("red");
  expect(app.downloads).not.toContain("blue");
  app.models.set("a", "red");
  await expect.poll(() => app.states.at(-1), { timeout: 10_000 }).toBe("live");
  expect(app.seen()).toBe("red");
});

it("keeps stills across a restart and lines them up after a resize", async () => {
  await using app = await setUp();
  app.models.set("a", "red");
  app.open("a");
  await app.until("live");
  await app.saved();
  app.restart();
  const release = app.holdDownloads();
  app.open("a");
  expect(await app.until("still")).toEqual([null, "red"]);
  app.host.style.width = "420px";
  const [still, panel] = [app.host.lastElementChild!, app.host].map((element) =>
    element.getBoundingClientRect(),
  );
  expect(still!.height).toBe(panel!.height);
  expect(still!.left + still!.width / 2).toBeCloseTo(panel!.left + panel!.width / 2, 1);
  expect(still!.width / still!.height).toBeCloseTo(40 / 30, 2);
  release();
  expect(await app.until("live")).toEqual(["red"]);
});

it("W1 W3 W8 tells the viewer once that the panel has kept its size, and saves what it makes of it", async () => {
  await using app = await setUp();
  app.models.set("a", "red");
  app.open("a");
  await app.until("live");
  await app.saved();
  const { sizesKept } = app.fake;
  app.fake.refitsTo = 7;
  for (const width of ["180px", "150px", "120px"]) {
    app.host.style.width = width;
    await frame();
  }
  await vi.waitFor(() => expect(app.fake.sizesKept).toBe(sizesKept + 1));
  await app.saved();
  app.restart();
  app.open("a");
  await app.until("live");
  expect(app.fake.shows.at(-1)).toEqual({ modelId: "red", camera: view(7) });
});

it("W11 W15 tells it once the next version is there, if the panel kept its size just before", async () => {
  await using app = await setUp();
  app.models.set("a", "red").set("a:batch", "green");
  // oxlint-disable-next-line t3code/no-frame-waits-in-browser-tests -- steps the panel's own wait, while the stand-in viewer draws in real frames
  using _timers = fakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const resizeTo = async (width: string) => {
    app.host.style.width = width;
    // Observers report within the frame after the one that lays it out.
    await frame();
    await frame();
  };
  const keepSize = () => vi.advanceTimersByTime(400);
  app.open("a");
  await app.until("live");
  await app.saved();
  // The size it opened at.
  keepSize();
  const { sizesKept } = app.fake;
  // Drawn, but the viewer has not said so yet.
  const answerBatch = app.fake.holdAnswers();
  app.show(batch);
  await app.fake.drew("green");
  await resizeTo("150px");
  keepSize();
  expect(app.fake.sizesKept).toBe(sizesKept);
  answerBatch();
  await app.until("live");
  expect(app.fake.sizesKept).toBe(sizesKept + 1);

  // Now it is being moved again when that version is there.
  const answerOwn = app.fake.holdAnswers();
  app.show(synced);
  await app.fake.drew("red");
  await resizeTo("120px");
  keepSize();
  await resizeTo("100px");
  answerOwn();
  await app.until("live");
  expect(app.fake.sizesKept).toBe(sizesKept + 1);
  keepSize();
  expect(app.fake.sizesKept).toBe(sizesKept + 2);
});

it("switches between a thread's own model and its batch's in place", async () => {
  await using app = await setUp();
  app.models.set("a", "red").set("a:batch", "green");
  app.open("a");
  await app.until("live");
  app.fake.orbit(3);
  app.show(batch);
  expect(await app.until("live")).toEqual(["red", "green"]);
  expect(app.fake.shows.at(-1)).toEqual({ modelId: "green", camera: "in-view" });
  app.show(synced);
  expect(await app.until("live")).toEqual(["green", "red"]);
  expect(app.downloads).toEqual(["red", "green"]);
  // V14: looking at it for a moment moves nothing.
  app.lookAt(batch);
  await app.until("live");
  expect(app.fake.shows.at(-1)).toEqual({ modelId: "green", camera: "current" });
  app.show(synced);
  await app.until("live");
  expect(app.fake.shows.at(-1)).toEqual({ modelId: "red", camera: "in-view" });
  // The batch was discarded while its model was on screen.
  app.show(batch);
  await app.until("live");
  app.models.delete("a:batch");
  app.show(batch);
  await app.until("empty");
  expect(app.seen()).toBe(null);
});

it("P4 says which model was drawn last, also when another was asked for before that", async () => {
  await using app = await setUp();
  app.models.set("a", "red").set("a:batch", "green");
  app.open("a", synced, "red");
  await app.until("live");
  const answer = app.fake.holdAnswers();
  app.show(batch, "green");
  await app.fake.drew("green");
  const release = app.holdDownloads();
  app.models.set("a", "blue");
  app.show(synced, "blue");
  answer();
  while (app.told.onScreen !== "green") await frame();
  expect(app.seen()).toBe("green");
  release();
  await app.until("live");
  expect([app.seen(), app.told.onScreen]).toEqual(["blue", "blue"]);
});

it("P5 keeps the old model until download and its pixels while making room for the new one", async () => {
  await using app = await setUp({ limit: MODEL_BYTES });
  app.models.set("a", "red").set("a:batch", "green").set("b", "blue");
  app.open("a", synced, "red");
  await app.until("live");
  const release = app.holdDownloads();
  app.show(batch, "green");
  expect(app.told.onScreen).toBe("red");
  while (!app.downloads.includes("green")) await frame();
  expect(app.fake.loaded.has("red")).toBe(true);
  app.fake.orbit(4);
  release();
  expect(await app.until("live")).toEqual(["red", "green"]);
  expect(app.fake.viewer.camera()).toEqual(view(4));
  expect(app.fake.mostLoaded).toBe(MODEL_BYTES);
  expect(app.told.onScreen).toBe("green");

  const beside = app.openBeside("b");
  await beside.until("live");
  app.models.set("a", "red");
  app.show(synced, "never seen");
  expect([app.seen(), app.told.onScreen]).toEqual([null, null]);
  beside.close();
});

it("P10 keeps a late frame through eviction until the next model draws", async () => {
  await using app = await setUp({ limit: MODEL_BYTES });
  app.models.set("a", "red").set("a:batch", "green");
  app.open("a", synced, "red");
  await app.until("live");
  const answer = app.fake.holdAnswers();
  app.show(batch, "green");
  await app.fake.drew("green");
  const release = app.holdDownloads();
  app.models.set("a", "blue");
  app.show(synced, "blue");
  while (!app.downloads.includes("blue")) await frame();
  release();
  await app.uploading("blue");
  expect(app.fake.loaded.has("green")).toBe(false);
  answer();
  await frame();
  expect(app.told.onScreen).toBe("green");
  expect(await app.until("live")).toEqual(["green", "blue"]);
  expect(app.told.onScreen).toBe("blue");
});

it("keeps the view when a thread's two models do not fit side by side", async () => {
  await using app = await setUp({ limit: MODEL_BYTES });
  app.models.set("a", "red").set("a:batch", "green");
  app.open("a");
  await app.until("live");
  app.fake.orbit(3);
  app.show(batch);
  await app.until("live");
  expect(app.fake.viewer.camera()).toEqual(view(3));
  expect([...app.fake.loaded.keys()]).toEqual(["green"]);
});

it("keeps the view when the switch that dropped the shown model is interrupted", async () => {
  await using app = await setUp({ limit: MODEL_BYTES });
  app.models.set("a", "red").set("a:batch", "green");
  app.open("a");
  await app.until("live");
  app.fake.orbit(3);
  app.show(batch);
  while (app.fake.viewer.camera() !== null) await frame();
  expect(app.told.onScreen).toBe("1");
  app.show(batch, "2");
  expect(await app.until("live")).toEqual(["red", "green"]);
  expect(app.fake.viewer.camera()).toEqual(view(3));
});

it("keeps the view when the next model turns out too large only after its upload", async () => {
  await using app = await setUp({ limit: MODEL_BYTES * 2 });
  app.models.set("a", "red").set("a:batch", "green");
  app.fakeSizes.set("green", MODEL_BYTES * 1.1);
  app.open("a");
  await app.until("live");
  app.fake.orbit(3);
  app.show(batch);
  expect(await app.until("live")).toEqual(["red", "green"]);
  expect([...app.fake.loaded.keys()]).toEqual(["green"]);
  expect(app.fake.viewer.camera()).toEqual(view(3));
});

it("keeps the model on screen when its still cannot be encoded", async () => {
  vi.stubGlobal("Worker", () => {
    throw new Error("no workers");
  });
  using _worker = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  await using app = await setUp();
  app.models.set("a", "red");
  app.open("a");
  await app.until("live");
  await app.saved();
  expect(app.states.at(-1)).toBe("live");
  expect(app.seen()).toBe("red");
});

it("never shows one batch's still for another", async () => {
  await using app = await setUp();
  app.models.set("a:batch", "red").set("b", "blue");
  app.open("a", batch);
  await app.until("live");
  await app.saved();
  app.open("b");
  await app.until("live");
  await app.prepare("a", batch);
  app.models.set("a:batch", "green");
  app.open("a", { _tag: "batch", batchId: "c" } as CadModelSource);
  expect(app.seen()).toBe(null);
  expect(await app.until("live")).toEqual([null, "green"]);
});

it("remembers the view a model was last left at, wherever it came from", async () => {
  await using app = await setUp();
  app.models.set("a", "red").set("a:batch", "green").set("b", "blue");
  app.open("a");
  await app.until("live");
  await app.saved();
  app.show(batch);
  await app.until("live");
  app.fake.orbit(4);
  await app.saved();
  app.show(synced);
  await app.until("live");
  await app.saved();
  app.open("b");
  await app.until("live");
  app.open("a");
  await app.until("live");
  expect(app.fake.shows.at(-1)).toEqual({ modelId: "red", camera: view(4) });
});

it("never saves a picture under another model's name", async () => {
  await using app = await setUp();
  app.models.set("a", "red").set("a:batch", "green");
  app.open("a");
  await app.until("live");
  await app.saved();
  // The viewer has drawn the batch's model but has not said so when a resize asks for a capture.
  const answer = app.fake.holdAnswers();
  app.show(batch);
  await app.fake.drew("green");
  app.host.style.width = "300px";
  // Longer than a resize waits before it captures. That nothing happens has no event to wait for.
  // oxlint-disable-next-line t3code/no-real-time-wait-in-tests, t3code/no-frame-waits-in-browser-tests
  await new Promise((resolve) => setTimeout(resolve, 400));
  const release = app.holdDownloads();
  app.fake.lose();
  answer();
  app.restart();
  app.open("a");
  expect(await app.until("still")).toEqual([null, "red"]);
  // Nor in the batch's place, which would show if its model became the red one.
  app.models.set("a:batch", "red");
  app.open("a", batch);
  await app.saved();
  expect(app.seen()).toBe(null);
  release();
});

// A superseded upload can evict both itself and the model still visible. Its
// rejected promise cannot deliver the camera or identify the pixels left behind.
it("keeps the camera and label when a superseded upload evicts itself", async () => {
  await using app = await setUp({ limit: MODEL_BYTES * 2 });
  app.models.set("a", "red").set("a:batch", "green");
  app.fakeSizes.set("green", MODEL_BYTES * 3);
  app.open("a", synced, "red");
  await app.until("live");
  app.fake.orbit(3);
  app.show(batch, "green");
  await app.uploading("green");
  const release = app.holdDownloads();
  app.models.set("a", "blue");
  app.show(synced, "blue");
  while (app.fake.viewer.camera() !== null) await frame();
  expect([app.seen(), app.told.onScreen]).toEqual(["red", "red"]);
  release();
  expect(await app.until("live")).toEqual(["red", "blue"]);
  expect(app.fake.viewer.camera()).toEqual(view(3));
});

it("keeps the open model when an older upload turns out larger than its file", async () => {
  await using app = await setUp({ limit: MODEL_BYTES * 2 });
  app.models.set("a", "red").set("b", "blue");
  app.fakeSizes.set("red", MODEL_BYTES * 1.1);
  app.open("a");
  await app.uploading("red");
  app.open("b");
  expect(await app.until("live")).toContain("blue");
  expect([...app.fake.loaded.keys()]).toEqual(["blue"]);
});

it("keeps the models shown last within the limit", async () => {
  await using app = await setUp({ limit: MODEL_BYTES * 2 });
  app.models.set("a", "red").set("b", "blue").set("c", "green");
  for (const id of ["a", "b", "a", "c"]) {
    app.open(id);
    await app.until("live");
  }
  expect([...app.fake.loaded.keys()].toSorted()).toEqual(["green", "red"]);
  expect(app.fake.mostLoaded).toBe(MODEL_BYTES * 2);
  expect(app.downloads).toEqual(["red", "blue", "green"]);
});

it("ends on the last thread opened, however fast", async () => {
  await using app = await setUp();
  app.models.set("a", "red").set("b", "blue");
  for (const id of ["a", "b", "a", "b", "a"]) {
    app.open(id);
    await frame();
    await frame();
  }
  expect(await app.until("live")).toContain("red");
  await app.saved();
  expect(app.seen()).toBe("red");
  app.close();
  expect(app.seen()).toBe(null);
});

it("draws the open model again after the GPU is lost", async () => {
  await using app = await setUp();
  app.models.set("a", "red");
  app.open("a", robot, "red");
  await app.until("live");
  await app.saved();
  // Recovery may have the whole file long before the replacement viewer has finished drawing.
  const resume = app.holdDownloads();
  app.fake.lose();
  await app.until("still");
  // The still can appear before the model read that starts the replacement download.
  while (app.downloads.length < 2) {
    expect(app.seen()).toBe("red");
    await frame();
  }
  expect(app.viewers).toHaveLength(2);
  const replacement = app.fake;
  const drawn = replacement.holdAnswers();
  resume();
  await replacement.drew("red");
  expect(app.states.at(-1)).toBe("still");
  expect(app.seen()).toBe("red");
  const picture = app.host.lastElementChild!;
  expect(picture.getAnimations()).toHaveLength(0);
  // Hold the fade even if the next frame takes longer than the entire animation.
  using _fade = vi.spyOn(picture, "animate").mockImplementation((...args) => {
    const animation = Element.prototype.animate.call(picture, ...args);
    animation.pause();
    return animation;
  });
  drawn();
  await app.until("live");
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
    expect(picture.getAnimations()).toHaveLength(1);
    // The saved view must not flash back while the finish event waits to remove it.
    picture.getAnimations()[0]!.finish();
    expect(getComputedStyle(picture).opacity).toBe("0");
  }
  await vi.waitFor(() => expect(picture.isConnected).toBe(false));
  expect(app.seen()).toBe("red");
  expect(app.downloads).toEqual(["red", "red"]);
});

it("gives the viewer to the panel opened last and back when that closes", async () => {
  await using app = await setUp();
  app.models.set("a", "red").set("b", "blue");
  app.open("a");
  await app.until("live");
  await app.saved();
  const popout = app.openBeside("b");
  // At once, because what is told `live` gets picked and measured.
  expect(app.states.at(-1)).toBe("still");
  await popout.until("live");
  expect([app.seen(), popout.seen()]).toEqual(["red", "blue"]);
  // A sync meanwhile: its old still is no longer current.
  app.models.set("a", "green");
  app.show(synced, "2");
  expect(app.seen()).toBe(null);
  expect(app.states).not.toContain("failed");
  popout.close();
  await app.until("live");
  expect(app.seen()).toBe("green");
  // G14: it may have grown.
  expect(app.fake.shows.at(-1)).toEqual({ modelId: "green", camera: view(0), wasInView: true });
});

it.each(["reopening", "another panel"] as const)(
  "keeps the last view across %s even when its picture is still on the way",
  async (interruption) => {
    await using app = await setUp();
    app.models.set("a", "red").set("b", "blue");
    app.open("a");
    await app.until("live");
    // The old view is available before the user turns the model.
    expect(await app.tile("a")).toBe("red");

    const { viewer } = app.fake;
    const capture = viewer.capture;
    const picture = Promise.withResolvers<void>();
    vi.spyOn(viewer, "capture").mockImplementationOnce(async () => {
      const taken = capture();
      await picture.promise;
      return taken;
    });
    app.fake.orbit(5);
    const beside = interruption === "another panel" ? app.openBeside("b") : null;
    const answer = beside ? null : app.holdReads();
    if (!beside) app.open("a");
    // Another thread can draw immediately. This one must not flash the old view.
    await beside?.until("live");
    expect(app.seen()).toBeNull();
    picture.resolve();
    // The new picture is already known to be current, even while reconnecting.
    await app.until("still");
    expect(app.seen()).toBe("red");
    answer?.();
    beside?.close();
    await app.until("live");
    expect(viewer.camera()).toEqual(view(5));
  },
);

it("comes back at the last view after another panel had the viewer", async () => {
  await using app = await setUp();
  app.models.set("a", "red").set("b", "blue");
  app.open("a");
  await app.until("live");
  app.fake.orbit(1);
  // A sync that finds the same model, after which the user turns it further.
  app.show(synced, "2");
  await app.until("live");
  app.fake.orbit(5);
  await app.saved();
  const popout = app.openBeside("b");
  await popout.until("live");
  popout.close();
  await app.until("live");
  expect(app.fake.viewer.camera()).toEqual(view(5));
});

it("leaves no panel's cut to another, and keeps it while one panel changes models", async () => {
  await using app = await setUp();
  app.models.set("a", "red").set("a:batch", "green").set("b", "red");
  app.open("a");
  await app.until("live");
  /** After how many models each cut was cleared. */
  const cleared: Array<number> = [];
  vi.mocked(app.fake.viewer.setSection).mockImplementation((section) => {
    expect(section).toBeNull();
    cleared.push(app.fake.shows.length);
  });
  app.show(batch);
  await app.until("live");
  expect(cleared).toEqual([]);
  // The same model, which the viewer would go on showing as it is.
  const popout = app.openBeside("b");
  // The page may still show the canvas, where the model must not become whole.
  expect(cleared).toEqual([]);
  await popout.until("live");
  expect(cleared).toEqual([2]);
  popout.close();
  await app.until("live");
  expect(cleared).toEqual([2, 3]);
});

it("shows the first model after none as a whole, not from where another one was seen", async () => {
  await using app = await setUp();
  app.models.set("a", "red");
  app.open("a");
  await app.until("live");
  app.fake.orbit(4);
  app.show(batch);
  await app.until("empty");
  app.models.set("a:batch", "green");
  app.show(batch);
  await app.until("live");
  expect(app.fake.shows.at(-1)).toEqual({ modelId: "green", camera: null });
  // The first one is still seen from where the user left it.
  await app.saved();
  app.models.delete("a:batch");
  app.show(batch);
  await app.until("empty");
  app.show(synced);
  await app.until("live");
  expect(app.fake.shows.at(-1)).toEqual({ modelId: "red", camera: view(4) });
});

it("keeps saying a thread has no model while another panel has the viewer", async () => {
  await using app = await setUp();
  app.models.set("b", "blue");
  app.open("a");
  await app.until("empty");
  const popout = app.openBeside("b");
  await popout.until("live");
  expect(app.states.at(-1)).toBe("empty");
  popout.close();
});

it("gives up on viewers that keep dying, and tries again when asked", async () => {
  await using app = await setUp();
  app.models.set("a", "red");
  app.broken.viewer = true;
  // However long each try takes, as a large download on a slow connection does.
  let time = 0;
  using _clock = vi.spyOn(performance, "now").mockImplementation(() => (time += 120_000));
  app.open("a");
  await app.until("failed");
  expect(app.viewers.length).toBe(2);
  app.broken.viewer = false;
  app.open("a");
  await app.until("live");
  expect(app.seen()).toBe("red");
});

it("repeats a download the server dropped, but not forever", async () => {
  await using app = await setUp();
  app.models.set("a", "red").set("b", "blue");
  app.broken.downloads = 2;
  app.open("a");
  await app.until("live");
  expect(app.states).not.toContain("failed");
  expect(app.downloads).toEqual(["red", "red", "red"]);
  app.broken.downloads = 100;
  app.open("b");
  await app.until("failed");
  expect(app.downloads.length).toBe(6);
});

it.each(["another panel", "a lost GPU", "another thread"] as const)(
  "comes back from %s at a view chosen while a newer model was loading",
  async (interruption) => {
    await using app = await setUp();
    app.models.set("a", "red");
    app.open("a");
    await app.until("live");
    app.fake.orbit(1);
    await app.saved();
    const release = app.holdDownloads();
    app.models.set("a", "green");
    app.show(synced, "2");
    // Long enough for the download to begin, during which the red model can still be turned.
    await app.saved();
    app.fake.orbit(5);
    await app.saved();
    if (interruption === "another panel") app.openBeside("b").close();
    if (interruption === "a lost GPU") app.fake.lose();
    if (interruption === "another thread") {
      app.open("b");
      app.open("a", synced, "2");
    }
    release();
    await app.until("live");
    expect(app.seen()).toBe("green");
    expect(app.fake.shows.at(-1)?.camera).toEqual(view(5));
  },
);

it("gives up on a viewer that keeps dying after it has drawn", async () => {
  await using app = await setUp();
  app.models.set("a", "red");
  app.open("a");
  await app.until("live");
  app.fake.lose();
  await app.until("live");
  app.fake.lose();
  expect(app.states.at(-1)).toBe("failed");
  expect(app.seen()).toBe(null);
  // The user asks for it again.
  app.show(synced);
  await app.until("live");
  expect(app.seen()).toBe("red");
  expect(app.viewers.length).toBe(3);
});

it.each(["unsupported", "out-of-memory", "unexpected"] as const)(
  "tries again with a new viewer after one that was %s",
  async (refusal) => {
    await using app = await setUp();
    app.models.set("a", "red");
    app.broken.refusal = refusal;
    app.open("a");
    await app.until("failed");
    app.broken.refusal = null;
    app.show(synced);
    await app.until("live");
    expect(app.seen()).toBe("red");
    expect(app.viewers.length).toBe(2);
    // The one before it is gone from the page.
    expect(app.host.querySelectorAll("canvas").length).toBe(1);
  },
);

it("keeps a view chosen while loading when the turned model is dropped after the upload", async () => {
  await using app = await setUp({ limit: MODEL_BYTES * 2 });
  app.models.set("a", "red");
  // It fits beside the red one by its file, but not by what it really uses.
  app.fakeSizes.set("green", MODEL_BYTES * 1.5);
  app.open("a");
  await app.until("live");
  app.fake.orbit(1);
  await app.saved();
  const release = app.holdDownloads();
  app.models.set("a", "green");
  app.show(synced, "2");
  await app.saved();
  app.fake.orbit(5);
  release();
  await app.until("live");
  expect([...app.fake.loaded.keys()]).toEqual(["green"]);
  expect(app.fake.shows.at(-1)).toEqual({ modelId: "green", camera: view(5) });
});

it.each([
  ["both models fit on the graphics card", 10, false],
  ["showing one drops the other", 1, false],
  // It comes back with the picture it had, so it has to paint the switch first as well.
  ["the window is minimized", 10, true],
])(
  "leaves the canvas alone until the page has painted the switch, when %s",
  async (_, models, hidden) => {
    await using app = await setUp({ limit: MODEL_BYTES * models });
    app.models.set("a", "red").set("b", "blue");
    for (const id of ["a", "b"]) {
      app.open(id);
      await app.until("live");
      await app.saved();
    }
    const [shows, loaded] = [app.fake.shows.length, [...app.fake.loaded.keys()]];
    app.answerAtOnce();
    using _hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
    app.open("a");
    // Everything the store can do while the page is too busy to paint, and while it starts to.
    for (const moment of [Promise.resolve(), frame()]) {
      await moment;
      for (let steps = 0; steps < 200; steps += 1) await Promise.resolve();
      expect(app.fake.shows.length).toBe(shows);
      expect([...app.fake.loaded.keys()]).toEqual(loaded);
    }
    expect(await app.until("live")).toEqual(["red"]);
  },
);

it.each(["then its window", "because its window closes"])(
  "gives the viewer back when a popped-out thread closes, %s",
  async (order) => {
    await using app = await setUp();
    app.models.set("a", "red").set("b", "blue");
    app.open("a");
    await app.until("live");
    const child = window.open("about:blank", "", "popup")!;
    using stack = new DisposableStack();
    stack.defer(() => child.close());
    const popout = app.openBeside("b", child.document);
    await popout.until("live");
    // A closing window draws no more frames, and the store waits for one before it draws again.
    if (order === "then its window") popout.close();
    else child.addEventListener("pagehide", () => popout.close());
    child.close();
    await vi.waitFor(() => expect(child.closed).toBe(true));
    await app.until("live");
    // Not by its picture: the fake's plain 2D canvas, unlike the real one, is lost with the window.
    expect(app.fake.shows.at(-1)?.modelId).toBe("red");
    expect(app.fake.viewer.canvas.parentElement).toBe(app.host);
  },
);
