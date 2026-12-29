// oxlint-disable effecttsgo/node-builtin-import -- finds the web build and keeps the pictures for people to look at
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeStream from "@effect/platform-node/NodeStream";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { type CadPictureRequest, OnshapeFeatureId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import { TestClock } from "effect/testing";

import { chromium } from "playwright-core";

import * as ServerConfig from "../../config.ts";
import * as DesktopBrowserChannel from "../../preview/DesktopBrowserChannel.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import { cadModelPath } from "../models/modelPath.ts";
import { robotBodies } from "../models/measure/syntheticRobot.ts";
import { readEdges, readFaces } from "../models/readTessellation.ts";
import { syntheticGlb, syntheticTessellation } from "../models/syntheticTessellation.ts";
import { writeModelFile } from "../models/writeModelFile.ts";
import * as CadPictures from "./CadPictures.ts";

// The built page in the real headless browser, as in the packaged app. Needs a web build and
// T3CODE_TEST_HEADLESS_SHELL, which CI has where it builds the app. Set T3CODE_TEST_PICTURES to a
// folder to keep the pictures.

const BROWSER = process.env.T3CODE_TEST_HEADLESS_SHELL;
const WEB_BUILD = NodeURL.fileURLToPath(new URL("../../../../web/dist", import.meta.url));
const KEEP_IN = process.env.T3CODE_TEST_PICTURES;

const MODEL = "a".repeat(64);
const DAMAGED = "b".repeat(64);
const PLATES = "d".repeat(64);
const TURNED = "f".repeat(64);
const REQUEST: Omit<CadPictureRequest, "byteLength" | "timeForViewsMs"> = {
  views: ["isometric", { azimuth: 135, elevation: -35 }, "top", "front"],
  fit: [],
  only: [],
  hide: [],
  highlight: [{ id: "BODY1", name: "BODY1" }],
  highlightCaption: "Blue: highlighted.",
  names: true,
  caption: [
    { text: "The Part Studio as Onshape built it", warning: false },
    { text: "NOT SHOWN, 1 draft change: Added hole", warning: true },
  ],
};

const plate = { size: [0.08, 0.06, 0.03], holes: 0, segments: 8 } as const;
/** Two plates side by side, a red one and a green one whose faces were made by "F1". */
const SIDE_BY_SIDE = syntheticTessellation([
  { ...plate, id: "R", name: "Red plate", position: [0, 0, 0], color: [230, 20, 20] },
  { ...plate, id: "G", name: "Green plate", position: [0.1, 0, 0], color: [20, 200, 20] },
]);
/** Two copies of a triangle, which leaves half of the box around it empty, and one is turned. */
const TRIANGLES = [
  { id: "S", angle: 0, x: 0 },
  { id: "T", angle: Math.PI / 4, x: 0.05 },
].map(({ id, angle, x }) => {
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const corners = [
    [0, 0],
    [0.02, 0],
    [0, 0.02],
  ].map(([u, v]) => [x + u! * cos - v! * sin, u! * sin + v! * cos, 0] as const);
  return { id, corners };
});
const trianglesFile = () =>
  writeModelFile(
    TRIANGLES.map(({ id, corners }) => ({
      id,
      name: id,
      faces: [{ id: `${id}F`, color: [157, 207, 237, 255] }],
      positions: corners.flat(),
      normals: corners.flatMap(() => [0, 0, 1]),
      faceVertexEnds: [3],
      indices: [0, 1, 2],
      faceEnds: [3],
    })),
    new Map(
      TRIANGLES.map(({ id, corners }) => [
        id,
        { ids: [`${id}E`], points: [...corners, corners[0]!].flat(), ends: [4] },
      ]),
    ),
    { partColors: {}, solidParts: {}, faceFeatureIds: {} },
  );

function modelOf(raw: ReturnType<typeof syntheticTessellation>, folder: string) {
  const [faces, edges] = ["faces.glb", "edges.json"].map((name) => NodePath.join(folder, name)) as [
    string,
    string,
  ];
  NodeFS.writeFileSync(faces, syntheticGlb(raw.faces));
  NodeFS.writeFileSync(edges, JSON.stringify(raw.edges));
  const green = raw.faces.bodies.find(({ id }) => id === "G");
  return writeModelFile(readFaces(faces), readEdges(edges), {
    partColors: {},
    solidParts: {},
    faceFeatureIds: Object.fromEntries(
      (green?.faces ?? []).map(({ id }) => [id, [OnshapeFeatureId.make("F1")]]),
    ),
  });
}

const world = Effect.fn("world")(function* ({
  platform,
  loseModel = false,
  channel,
}: {
  channel?: DesktopBrowserChannel.DesktopBrowserChannel["Service"];
  platform?: NodeJS.Platform;
  loseModel?: boolean;
} = {}) {
  const config = { ...(yield* ServerConfig.ServerConfig), staticDir: WEB_BUILD };
  const path = yield* Path.Path;
  const modelFile = (id: string) => cadModelPath(path, config.stateDir, id);
  NodeFS.mkdirSync(NodePath.dirname(modelFile(MODEL)), { recursive: true });
  const { bodies, edges } = robotBodies(3);
  const file = writeModelFile(bodies, edges, {
    partColors: {},
    solidParts: {},
    faceFeatureIds: {},
  });
  NodeFS.writeFileSync(modelFile(MODEL), file);
  NodeFS.writeFileSync(modelFile(DAMAGED), file.subarray(0, 5_000));
  NodeFS.writeFileSync(modelFile(PLATES), modelOf(SIDE_BY_SIDE, config.stateDir));
  NodeFS.writeFileSync(modelFile(TURNED), trianglesFile());
  const fs = yield* FileSystem.FileSystem;
  const layerFileSystem = Layer.succeed(FileSystem.FileSystem)({
    ...fs,
    // The page is read after the model was opened, and before it asks for any of the model.
    readFile: (name) =>
      loseModel && name.endsWith("cad-picture.html")
        ? fs.remove(modelFile(MODEL), { force: true }).pipe(Effect.andThen(fs.readFile(name)))
        : fs.readFile(name),
  });
  const context = yield* Layer.build(
    CadPictures.layer.pipe(
      Layer.provide(
        channel
          ? Layer.succeed(DesktopBrowserChannel.DesktopBrowserChannel)(channel)
          : DesktopBrowserChannel.layer,
      ),
      Layer.provide(
        Layer.succeed(PreviewBrowser.PreviewBrowser)({
          executable: channel
            ? Effect.die("Desktop tried to install Chrome")
            : Effect.succeed(BROWSER!),
          installed: Effect.succeedSome(BROWSER!),
        }),
      ),
      Layer.provide(Layer.succeed(ServerConfig.ServerConfig)(config)),
      Layer.provide(layerFileSystem),
      Layer.provide(NodeServices.layer),
      Layer.provide(FetchHttpClient.layer),
      // CI's Ubuntu blocks Chrome's sandbox, and these pages are the app's own.
      Layer.provide(Layer.succeed(HostProcess.Environment)({ T3CODE_SERVER_BROWSER_SANDBOX: "0" })),
      Layer.provide(
        platform === undefined ? Layer.empty : Layer.succeed(HostProcess.Platform)(platform),
      ),
    ),
  );
  const pictures = yield* CadPictures.CadPictures.pipe(Effect.provide(context));
  return { pictures, modelFile };
});
const drawing = <A, E>(
  name: string,
  test: () => Effect.Effect<A, E, Effect.Services<ReturnType<typeof world>>>,
) =>
  it.live.skipIf(!BROWSER)(name, () =>
    Effect.scoped(test()).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "cad-pictures-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

const isJpeg = (base64: string) =>
  Buffer.from(base64, "base64").subarray(0, 3).toString("hex") === "ffd8ff";

// Check before the server layer or the separate Electron process shuts down.
const expectClosed = (pid: number, modelFile: (id: string) => string) => {
  if (!NodeFS.existsSync("/proc/self/fd")) return;
  const directory = `/proc/${pid}/fd`;
  const files = NodeFS.readdirSync(directory).flatMap((fd) => {
    try {
      return [NodeFS.readlinkSync(NodePath.join(directory, fd))];
    } catch {
      // An unrelated descriptor can close between listing it and reading it.
      return [];
    }
  });
  expect(
    files.filter((file) => [MODEL, DAMAGED, PLATES].some((id) => file === modelFile(id))),
  ).toEqual([]);
};

drawing("draws a model with the built page, one picture at a time", () =>
  Effect.gen(function* () {
    const { pictures } = yield* world();
    const all = yield* Effect.forEach(
      [REQUEST, { ...REQUEST, only: ["BODY0"] }],
      (request) => pictures.draw(MODEL, request),
      { concurrency: "unbounded" },
    );
    for (const picture of all) {
      expect(isJpeg(picture.jpeg)).toBe(true);
      expect(picture.cameras).toHaveLength(4);
    }
    expect(all.map(({ parts }) => parts.length)).toEqual([3, 1]);
    if (KEEP_IN)
      for (const [index, { jpeg }] of all.entries())
        NodeFS.writeFileSync(
          NodePath.join(KEEP_IN, `picture-${index}.jpg`),
          Buffer.from(jpeg, "base64"),
        );
  }),
);

drawing("says when the model is gone or cannot be read, and goes on drawing others", () =>
  Effect.gen(function* () {
    const { pictures, modelFile } = yield* world();
    const gone = yield* pictures.draw("c".repeat(64), REQUEST).pipe(Effect.flip);
    expect(gone).toMatchObject({ reason: "model-gone" });
    const damaged = yield* pictures.draw(DAMAGED, REQUEST).pipe(Effect.flip);
    expect(damaged).toMatchObject({ reason: "failed" });
    expect((yield* pictures.draw(MODEL, REQUEST)).parts).toHaveLength(3);
    expectClosed(process.pid, modelFile);
  }),
);

drawing("finishes a picture whose model file is cleaned up meanwhile", () =>
  Effect.gen(function* () {
    const { pictures, modelFile } = yield* world({ loseModel: true });
    const picture = yield* pictures.draw(MODEL, REQUEST);
    expect(NodeFS.existsSync(modelFile(MODEL))).toBe(false);
    expect(picture.parts).toHaveLength(3);
  }),
);

/** How much of a picture is each color, in thousandths, below its caption and beside the axes. */
const COUNT_COLORS = `async (jpeg) => {
  const image = new Image();
  image.src = "data:image/jpeg;base64," + jpeg;
  await image.decode();
  const context = new OffscreenCanvas(image.width, image.height).getContext("2d");
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(110, 90, image.width - 110, image.height - 90);
  const count = { red: 0, green: 0, blue: 0 };
  for (let at = 0; at < data.length; at += 4) {
    const [r, g, b] = data.subarray(at, at + 3);
    if (r > 90 && r > 2 * g && r > 2 * b) count.red += 1;
    if (g > 90 && g > 2 * r && g > 2 * b) count.green += 1;
    if (b > 90 && b > 1.6 * r && b > 1.3 * g) count.blue += 1;
  }
  const share = (pixels) => Math.round((pixels * 4000) / data.length);
  return { red: share(count.red), green: share(count.green), blue: share(count.blue) };
}`;
const mark = (id: string) => ({ id, name: `"${id}"` });

/** Draws the two plates, and looks at the picture. */
const plates = Effect.fn("plates")(function* () {
  const { pictures } = yield* world();
  const browser = yield* Effect.acquireRelease(
    Effect.promise(() => chromium.launch({ executablePath: BROWSER!, args: ["--no-sandbox"] })),
    (launched) => Effect.promise(() => launched.close()),
  );
  const page = yield* Effect.promise(() => browser.newPage());
  const colorsOf = (jpeg: string) =>
    Effect.promise(() =>
      page.evaluate<{ red: number; green: number; blue: number }>(
        `(${COUNT_COLORS})(${JSON.stringify(jpeg)})`,
      ),
    );
  const plain = {
    ...REQUEST,
    views: ["isometric"],
    highlight: [],
    names: false,
    caption: [{ text: "As synced", warning: false }],
  } satisfies typeof REQUEST;
  return Effect.fn("plates.draw")(function* (change: Partial<typeof REQUEST> = {}) {
    const picture = yield* pictures.draw(PLATES, { ...plain, ...change });
    return { ...picture, colors: yield* colorsOf(picture.jpeg) };
  });
});

drawing("draws every part, or only the ones asked for", () =>
  Effect.gen(function* () {
    const draw = yield* plates();
    const both = yield* draw();
    expect(both.colors.red).toBeGreaterThan(10);
    expect(both.colors.green).toBeGreaterThan(10);

    const hidden = yield* draw({ hide: ["green PLATE"] });
    expect(hidden.colors.green).toBe(0);
    // It fills the picture now that the other is gone.
    expect(hidden.colors.red).toBeGreaterThan(both.colors.red * 1.5);
    expect(hidden.size[0]).toBeLessThan(both.size[0]);

    const only = yield* draw({ only: ["G"] });
    expect(only.colors.red).toBe(0);
    expect(only.parts.map(({ partId }) => partId)).toEqual(["G"]);
  }),
);

/** How far these triangles reach along X, Y and Z, in mm. */
const reachOf = (ids: ReadonlyArray<string>) => {
  const corners = TRIANGLES.filter(({ id }) => ids.includes(id)).flatMap((one) => one.corners);
  return ([0, 1, 2] as const).map((axis) => {
    const along = corners.map((corner) => corner[axis]);
    return (Math.max(...along) - Math.min(...along)) * 1000;
  });
};

drawing("measures turned parts by their points, not by a box around a box", () =>
  Effect.gen(function* () {
    const { pictures } = yield* world();
    const views = ["front"] as const;
    for (const [only, ids] of [
      [[], ["S", "T"]],
      [["T"], ["T"]],
      [["S"], ["S"]],
    ] as const) {
      const { size } = yield* pictures.draw(TURNED, { ...REQUEST, views, highlight: [], only });
      for (const [axis, reach] of reachOf(ids).entries())
        expect(size[axis], `${ids.join()} along ${axis}`).toBeCloseTo(reach, 1);
    }
  }),
);

drawing("draws nothing rather than everything when `only` names no part", () =>
  Effect.gen(function* () {
    const { pictures } = yield* world();
    const request = { ...REQUEST, highlight: [], only: ["Lid"] };
    const error = yield* pictures.draw(PLATES, request).pipe(Effect.flip);
    expect(error).toMatchObject({ reason: "nothing-left" });
  }),
);

drawing("marks and zooms in on what a feature made", () =>
  Effect.gen(function* () {
    const draw = yield* plates();
    const marked = yield* draw({ highlight: [mark("F1")] });
    expect(marked.colors.blue).toBeGreaterThan(10);
    expect(marked.colors.green).toBe(0);
    expect(marked.colors.red).toBeGreaterThan(10);

    const whole = yield* draw({ views: ["front"] });
    const zoomed = yield* draw({ views: ["front"], fit: ["F1"] });
    expect(zoomed.colors.green).toBeGreaterThan(whole.colors.green * 1.5);

    // A camera it gave back leads to the same picture, as far as its rounded numbers go.
    const again = yield* draw({ views: zoomed.cameras });
    expect(again.cameras).toEqual(zoomed.cameras);
    expect(Math.abs(again.colors.green - zoomed.colors.green)).toBeLessThanOrEqual(5);
  }),
);

drawing("says what it does not know, leaves out or cannot mark", () =>
  Effect.gen(function* () {
    const draw = yield* plates();
    const { unknown, unknownParts, colors } = yield* draw({
      fit: ["F9"],
      // A feature's faces cannot be left out, so its id is no part here.
      hide: ["Lid", "F1"],
      highlight: [mark("R"), mark("F8")],
    });
    expect({ unknown, unknownParts }).toEqual({
      unknown: ["F9", "F8"],
      unknownParts: ["Lid", "F1"],
    });
    expect(colors.green).toBeGreaterThan(10);

    // Hidden is not the same as unknown.
    const hidden = yield* draw({ hide: ["G"], fit: ["F1"], highlight: [mark("G")] });
    expect(hidden).toMatchObject({ unknown: [], leftOut: ["F1", "G"], partsInShape: 2 });

    // One more line on the picture for the hidden part, and one for F8.
    const all = yield* draw({ highlight: [mark("F1")] });
    const some = yield* draw({ hide: ["R"], highlight: [mark("F1"), mark("F8")] });
    expect(some.height).toBe(all.height + 48);

    const none = yield* draw({ hide: ["R", "G"] }).pipe(Effect.flip);
    expect(none).toMatchObject({ reason: "nothing-left" });
  }),
);

drawing("draws fewer views rather than run past the caller's deadline", () =>
  Effect.gen(function* () {
    const { pictures } = yield* world();
    // Less than the margin, so only the first view may start.
    const deadline = (yield* Clock.currentTimeMillis) + 4_900;
    const picture = yield* pictures.draw(MODEL, REQUEST, deadline);
    expect(picture.cameras).toHaveLength(1);
  }),
);

drawing("draws in software when the graphics card cannot", () =>
  Effect.gen(function* () {
    // Asks for a Mac's graphics, which no other system has.
    const { pictures } = yield* world({ platform: "darwin" });
    expect((yield* pictures.draw(MODEL, REQUEST)).parts).toHaveLength(3);
  }),
);

/** A browser that starts and never answers. `launches` has the switches it was started with. */
const stuckBrowser = Effect.fn("stuckBrowser")(function* (platform: NodeJS.Platform) {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const staticDir = path.join(config.stateDir, "page");
  const modelFile = cadModelPath(path, config.stateDir, MODEL);
  yield* fs.makeDirectory(path.dirname(modelFile), { recursive: true });
  yield* fs.writeFileString(modelFile, "CADM");
  const launches = yield* Queue.unbounded<ReadonlyArray<string>>();
  const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
    ChildProcessSpawner.make((command) =>
      Queue.offer(
        launches,
        command._tag === "StandardCommand" ? command.args.map(String) : [],
      ).pipe(Effect.andThen(Effect.never)),
    ),
  );
  const context = yield* Layer.build(
    CadPictures.layer.pipe(
      Layer.provide(DesktopBrowserChannel.layer),
      Layer.provide(
        Layer.succeed(PreviewBrowser.PreviewBrowser)({
          executable: Effect.succeed("stuck-browser"),
          installed: Effect.succeedSome("stuck-browser"),
        }),
      ),
      Layer.provide(Layer.succeed(ServerConfig.ServerConfig)({ ...config, staticDir })),
      Layer.provide(layerSpawner),
      // A picture looks for its page before it waits for its turn. Without the disk, one yield is
      // enough to get it there; with it, the clock could move before the wait has begun.
      Layer.provide(
        Layer.succeed(FileSystem.FileSystem)({ ...fs, exists: () => Effect.succeed(true) }),
      ),
      Layer.provide(NodeServices.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeed(HostProcess.Platform)(platform)),
    ),
  );
  const pictures = yield* CadPictures.CadPictures.pipe(Effect.provide(context));
  const drawing = pictures.draw(MODEL, REQUEST);
  return { launches, drawing, draw: drawing.pipe(Effect.flip, Effect.forkChild) };
});
const layerStuck = ServerConfig.layerTest(process.cwd(), { prefix: "cad-pictures-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

it.effect("gives up on a stuck browser, and tells whoever waits behind it to try again", () =>
  Effect.gen(function* () {
    const { launches, draw } = yield* stuckBrowser("linux");
    const first = yield* draw;
    yield* Queue.take(launches);
    const second = yield* draw;
    yield* Effect.yieldNow;
    yield* TestClock.adjust("20 seconds");
    expect(yield* Fiber.join(second)).toMatchObject({ reason: "busy" });
    yield* TestClock.adjust("15 seconds");
    expect(yield* Fiber.join(first)).toMatchObject({ reason: "too-slow" });
    // Its turn is over, so the next one starts.
    yield* draw;
    yield* Queue.take(launches);
  }).pipe(Effect.scoped, Effect.provide(layerStuck)),
);

it.effect("lets a caller leave the queue at once, and nobody after it wait longer", () =>
  Effect.gen(function* () {
    const { launches, drawing, draw } = yield* stuckBrowser("linux");
    const first = yield* draw;
    yield* Queue.take(launches);
    const second = yield* drawing.pipe(Effect.timeoutOption("5 seconds"), Effect.forkChild);
    yield* Effect.yieldNow;
    yield* TestClock.adjust("5 seconds");
    expect(second.pollUnsafe()).toBeDefined();
    yield* TestClock.adjust("30 seconds");
    expect(yield* Fiber.join(first)).toMatchObject({ reason: "too-slow" });
    yield* draw;
    yield* Queue.take(launches);
  }).pipe(Effect.scoped, Effect.provide(layerStuck)),
);

it.effect("leaves a stuck graphics card alone after the first time", () =>
  Effect.gen(function* () {
    const { launches, draw } = yield* stuckBrowser("win32");
    const first = yield* draw;
    expect(yield* Queue.take(launches)).toContain("--use-angle=d3d11");
    yield* TestClock.adjust("12 seconds");
    expect(yield* Queue.take(launches)).toContain("--disable-gpu");
    yield* TestClock.adjust("23 seconds");
    expect(yield* Fiber.join(first)).toMatchObject({ reason: "too-slow" });
    yield* draw;
    expect(yield* Queue.take(launches)).toContain("--disable-gpu");
  }).pipe(Effect.scoped, Effect.provide(layerStuck)),
);

// An isolated Electron with no network or Chrome installation. Exercise the same two streams as
// the desktop backend and the real picture page. The fixtures also run through standalone Chrome.
const electron = process.env.T3CODE_TEST_ELECTRON;
it.live.skipIf(!electron)("draws offline on the desktop and never looks for Chrome", () =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        NodeChildProcess.spawn(
          electron!,
          [
            "--ozone-platform=headless",
            "--disable-setuid-sandbox",
            "--disable-gpu",
            "--enable-unsafe-swiftshader",
            "--host-resolver-rules=MAP * ~NOTFOUND",
            `--user-data-dir=${NodePath.join(stateDir, "profile")}`,
            NodePath.resolve(WEB_BUILD, "../../desktop/src/preview/testing/pictures.ts"),
            `--assets=${WEB_BUILD}`,
            `--state=${stateDir}`,
          ],
          { stdio: ["pipe", "pipe", "inherit"] },
        ),
      ),
      (child) =>
        Effect.gen(function* () {
          // Let Electron flush its profile before the test removes stateDir.
          if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
          const closed = NodeEvents.EventEmitter.once(child, "close", {
            signal: AbortSignal.timeout(5_000),
          });
          child.stdin.end();
          const wait = Effect.promise(() => closed);
          yield* wait.pipe(
            Effect.interruptible,
            Effect.timeoutOrElse({
              duration: "2 seconds",
              orElse: () => Effect.sync(() => child.kill("SIGKILL")).pipe(Effect.andThen(wait)),
            }),
          );
        }),
    );
    const channel = yield* DesktopBrowserChannel.makeFromInput(
      NodeStream.fromReadable({
        evaluate: () => child.stdout,
        onError: (cause) => new Error(String(cause)),
      }),
      (line) =>
        Effect.sync(() => {
          child.stdin.write(line);
        }),
    );
    const { pictures, modelFile } = yield* world({ channel });
    const request = {
      ...REQUEST,
      mark: [0, 0, 0] as const,
      highlight: [{ id: "F1", name: "Edge" }],
    };
    const first = yield* pictures.draw(PLATES, request);
    expect(first.cameras).toHaveLength(4);
    expect(first.unknown).toEqual([]);
    expect(first.parts).toHaveLength(2);
    expect(isJpeg(first.jpeg)).toBe(true);
    if (KEEP_IN)
      NodeFS.writeFileSync(
        NodePath.join(KEEP_IN, "desktop.jpg"),
        Buffer.from(first.jpeg, "base64"),
      );
    expect(yield* pictures.draw("c".repeat(64), request).pipe(Effect.flip)).toMatchObject({
      reason: "model-gone",
    });
    expect(yield* pictures.draw(DAMAGED, request).pipe(Effect.flip)).toMatchObject({
      reason: "failed",
    });
    expect(
      yield* pictures.draw(MODEL, request).pipe(Effect.timeoutOption("5 millis")),
    ).toMatchObject({ _tag: "None" });
    const next = yield* pictures.draw(MODEL, { ...REQUEST, only: ["BODY0"] });
    expect(next.parts.map((part) => part.partId)).toEqual(["BODY0"]);
    expect(next.partsInShape).toBe(3);
    expectClosed(child.pid!, modelFile);
  }).pipe(Effect.scoped, Effect.provide(layerStuck)),
);
