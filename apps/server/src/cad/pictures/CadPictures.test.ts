// oxlint-disable effecttsgo/node-builtin-import -- finds the web build and keeps the pictures for people to look at
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { CadPictureRequest } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import { TestClock } from "effect/testing";

import * as ServerConfig from "../../config.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import { cadModelPath } from "../models/modelPath.ts";
import { robotBodies } from "../models/measure/syntheticRobot.ts";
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

const world = Effect.fn("world")(function* ({
  platform,
  loseModel = false,
}: { platform?: NodeJS.Platform; loseModel?: boolean } = {}) {
  const config = { ...(yield* ServerConfig.ServerConfig), staticDir: WEB_BUILD };
  const path = yield* Path.Path;
  const modelFile = (id: string) => cadModelPath(path, config.stateDir, id);
  NodeFS.mkdirSync(NodePath.dirname(modelFile(MODEL)), { recursive: true });
  const { bodies, edges } = robotBodies(3);
  const file = writeModelFile(bodies, edges, { partColors: {}, faceFeatureIds: {} });
  NodeFS.writeFileSync(modelFile(MODEL), file);
  NodeFS.writeFileSync(modelFile(DAMAGED), file.subarray(0, 5_000));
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
        Layer.succeed(PreviewBrowser.PreviewBrowser)({
          executable: Effect.succeed(BROWSER!),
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

drawing("draws a model with the built page, one picture at a time", () =>
  Effect.gen(function* () {
    const { pictures } = yield* world();
    const all = yield* Effect.forEach(
      [REQUEST, REQUEST, { ...REQUEST, only: ["BODY0"] }],
      (request) => pictures.draw(MODEL, request),
      { concurrency: "unbounded" },
    );
    for (const picture of all) {
      expect(isJpeg(picture.jpeg)).toBe(true);
      expect(picture.cameras).toHaveLength(4);
    }
    expect(all.map(({ parts }) => parts.length)).toEqual([3, 3, 1]);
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
    const { pictures } = yield* world();
    const gone = yield* pictures.draw("c".repeat(64), REQUEST).pipe(Effect.flip);
    expect(gone).toMatchObject({ reason: "model-gone" });
    const damaged = yield* pictures.draw(DAMAGED, REQUEST).pipe(Effect.flip);
    expect(damaged).toMatchObject({ reason: "failed" });
    expect((yield* pictures.draw(MODEL, REQUEST)).parts).toHaveLength(3);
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
  yield* fs.makeDirectory(staticDir, { recursive: true });
  yield* fs.writeFileString(path.join(staticDir, "cad-picture.html"), "");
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
      Layer.provide(
        Layer.succeed(PreviewBrowser.PreviewBrowser)({
          executable: Effect.succeed("stuck-browser"),
          installed: Effect.succeedSome("stuck-browser"),
        }),
      ),
      Layer.provide(Layer.succeed(ServerConfig.ServerConfig)({ ...config, staticDir })),
      Layer.provide(layerSpawner),
      Layer.provide(NodeServices.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeed(HostProcess.Platform)(platform)),
    ),
  );
  const pictures = yield* CadPictures.CadPictures.pipe(Effect.provide(context));
  return { launches, draw: pictures.draw(MODEL, REQUEST).pipe(Effect.flip, Effect.forkChild) };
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
