import { type CadPictureRequest, CadPictureResult } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../../config.ts";
import * as HeadlessChrome from "../../htmlRender/headlessChrome.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../../preview/PreviewBrowserHost.ts";
import { cadModelPath } from "../models/modelPath.ts";

export class CadPictureError extends Schema.TaggedError<CadPictureError>()("CadPictureError", {
  reason: Schema.Literals([
    /** The model file went away between finding it and opening it. */
    "model-gone",
    "nothing-left",
    "busy",
    "too-slow",
    "page-missing",
    /** The browser started, and could not draw with the graphics it was given. */
    "graphics",
    "failed",
  ]),
  detail: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "model-gone":
        return "The shape was replaced just now. Try again.";
      case "nothing-left":
        return "That hides every part, so there is nothing to draw. Change `only` or `hide`.";
      case "busy":
        return "Other pictures are being drawn. Try again in a moment.";
      case "too-slow":
        return "The picture took too long. Ask for one view, or for fewer parts with `only`.";
      case "page-missing":
        return "This build of the app cannot draw CAD pictures: its picture page is missing.";
      case "graphics":
      case "failed":
        return `The picture could not be drawn. ${this.detail ?? ""}`.trim();
    }
  }
}
const isCadPictureError = Schema.is(CadPictureError);

type Drawn = Extract<CadPictureResult, { readonly _tag: "drawn" }>;

type PictureRequest = Omit<CadPictureRequest, "byteLength" | "timeForViewsMs">;

/** Draws saved model files, away from every window: nobody's camera, selection or focus changes. */
export class CadPictures extends Context.Service<
  CadPictures,
  {
    /** `modelId` must come from `CadModels`, which knows whose model it is. */
    readonly draw: (
      modelId: string,
      request: PictureRequest,
    ) => Effect.Effect<
      Drawn,
      | CadPictureError
      | HeadlessChrome.HtmlRenderBrowserError
      | PreviewBrowser.PreviewBrowserInstallError
      | PreviewBrowser.PreviewBrowserInstallingError
      | PreviewBrowser.PreviewBrowserUnsupportedError
      | PreviewBrowserHost.PreviewBrowserHostError
    >;
  }
>()("t3/cad/pictures/CadPictures") {}

const PAGE = "/cad-picture.html";
/** What the built page may ask for besides the model. */
const BUILT_FILE = /^\/(?:cad-picture\.html|assets\/[\w.-]+\.js)$/;
const MODEL_CHUNK = /^\/model\/(\d+)-(\d+)$/;

/** Agents' tool calls end at about 60 seconds. This also covers waiting for the browser's install. */
const CALL_TIMEOUT = "55 seconds";
const DRAW_TIMEOUT = "35 seconds";
const TURN_TIMEOUT = "20 seconds";
/** Even a whole robot takes a few seconds on a graphics card, so past this the card is stuck. */
const GRAPHICS_CARD_TIMEOUT = "12 seconds";
/** Leaves a margin before `DRAW_TIMEOUT`, also when the card used up some of it first. */
const TIME_FOR_VIEWS_MS = 30_000;
const TIME_FOR_VIEWS_AFTER_CARD_MS = 18_000;
/** What the viewer calls trouble with the graphics, as opposed to the model. */
const GRAPHICS_TROUBLE = new Set(["unsupported", "lost", "out-of-memory"]);

/** Works on every machine, at about 10 seconds a view for a whole robot instead of a fraction of one. */
const SOFTWARE = ["--disable-gpu", "--enable-unsafe-swiftshader"];
/** The headless browser draws in software unless told otherwise. */
const GRAPHICS_CARD: Partial<Record<NodeJS.Platform, ReadonlyArray<string>>> = {
  win32: ["--enable-gpu", "--use-angle=d3d11"],
  darwin: ["--enable-gpu", "--use-angle=metal"],
};

const decodeResult = Schema.decodeUnknownEffect(CadPictureResult);
const encodeRequest = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const make = Effect.gen(function* () {
  const { stateDir, staticDir, devUrl } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const noSandbox = PreviewBrowserHost.sandboxDisabled(yield* HostProcess.Environment);
  const graphicsCard = GRAPHICS_CARD[yield* HostProcess.Platform];
  /** Off once the graphics card has failed, so later pictures do not wait for it to fail again. */
  let useGraphicsCard = graphicsCard !== undefined;
  // A robot-sized model takes over a gigabyte while it is drawn, and in software every core.
  const turns = yield* Semaphore.make(1);

  const readPageFile = Effect.fn("CadPictures.readPageFile")(function* (requested: string) {
    const contentType = requested.endsWith(".html")
      ? "text/html; charset=utf-8"
      : "text/javascript; charset=utf-8";
    if (staticDir !== undefined) {
      if (!BUILT_FILE.test(requested)) return null;
      return { contentType, bytes: yield* fs.readFile(path.join(staticDir, requested)) };
    }
    if (devUrl === undefined) return null;
    const response = yield* http.get(new URL(requested, devUrl));
    return {
      contentType: response.headers["content-type"] ?? contentType,
      bytes: new Uint8Array(yield* response.arrayBuffer),
    };
  });

  /** Reads through one open file, so a cleanup meanwhile cannot swap or end it halfway. */
  const openModel = Effect.fn("CadPictures.openModel")(function* (modelId: string) {
    const file = yield* fs
      .open(cadModelPath(path, stateDir, modelId), { flag: "r" })
      .pipe(Effect.mapError((cause) => new CadPictureError({ reason: "model-gone", cause })));
    const { size } = yield* file.stat.pipe(
      Effect.mapError((cause) => new CadPictureError({ reason: "model-gone", cause })),
    );
    const byteLength = Number(size);
    // The file has one position, which each read moves.
    const reading = yield* Semaphore.make(1);
    const read = Effect.fnUntraced(function* (from: number, to: number) {
      const bytes = new Uint8Array(Math.min(to, byteLength) - from);
      yield* file.seek(BigInt(from), "start");
      for (let filled = 0; filled < bytes.length;) {
        const count = Number(yield* file.read(bytes.subarray(filled)));
        if (count === 0) return null;
        filled += count;
      }
      return { contentType: "application/octet-stream", bytes };
    }, reading.withPermit);
    return { byteLength, read };
  });

  const attempt = Effect.fn("CadPictures.attempt")(function* (
    executable: string,
    modelId: string,
    request: PictureRequest,
    graphics: ReadonlyArray<string>,
    timeForViewsMs = TIME_FOR_VIEWS_MS,
  ) {
    const model = yield* openModel(modelId);
    const json = encodeRequest({ ...request, byteLength: model.byteLength, timeForViewsMs });
    const result = yield* HeadlessChrome.runAppPage({
      executable,
      noSandbox,
      graphics,
      path: PAGE,
      files: (requested) => {
        const chunk = MODEL_CHUNK.exec(requested);
        return (
          chunk ? model.read(Number(chunk[1]), Number(chunk[2])) : readPageFile(requested)
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("A CAD picture's page could not read a file.", { cause }).pipe(
              Effect.as(null),
            ),
          ),
        );
      },
      expression: `drawCadPicture(${json})`,
    }).pipe(HeadlessChrome.explainLaunchFailure(executable), Effect.provideContext(services));
    const picture = yield* decodeResult(result).pipe(
      Effect.mapError(
        (cause) => new CadPictureError({ reason: "failed", detail: cause.message, cause }),
      ),
    );
    if (picture._tag === "drawn") return picture;
    if (picture.reason === "nothing-left")
      return yield* new CadPictureError({ reason: "nothing-left" });
    return yield* new CadPictureError({
      reason: GRAPHICS_TROUBLE.has(picture.reason) ? "graphics" : "failed",
      detail: `${picture.reason}: ${picture.detail}`,
    });
  }, Effect.scoped);

  const draw: CadPictures["Service"]["draw"] = Effect.fn("CadPictures.draw")(
    function* (modelId, request) {
      if (staticDir === undefined ? devUrl === undefined : !(yield* hasPage(staticDir)))
        return yield* new CadPictureError({ reason: "page-missing" });
      const executable = yield* previewBrowser.executable;
      const inSoftware = (timeForViewsMs?: number) =>
        attempt(executable, modelId, request, SOFTWARE, timeForViewsMs);
      // Suspended, because a picture ahead of this one may find out that the graphics card fails.
      const drawing = Effect.suspend(() =>
        graphicsCard === undefined || !useGraphicsCard
          ? inSoftware()
          : attempt(executable, modelId, request, graphicsCard).pipe(
              Effect.timeoutOrElse({
                duration: GRAPHICS_CARD_TIMEOUT,
                orElse: () => {
                  // At once, because software may now run out of time as well.
                  useGraphicsCard = false;
                  return Effect.fail(
                    new CadPictureError({ reason: "graphics", detail: "timed out" }),
                  );
                },
              }),
              Effect.catchIf(
                (error) =>
                  error._tag === "HtmlRenderBrowserError" ||
                  (isCadPictureError(error) && error.reason === "graphics"),
                (cause) =>
                  Effect.logWarning("Drawing a CAD picture in software instead.", { cause }).pipe(
                    Effect.andThen(
                      // Already off means that it timed out, which took time from the software.
                      inSoftware(useGraphicsCard ? undefined : TIME_FOR_VIEWS_AFTER_CARD_MS),
                    ),
                    Effect.tap(() =>
                      Effect.sync(() => {
                        // A model too large for the card says nothing about the next one.
                        if (!cause.message.includes("out-of-memory")) useGraphicsCard = false;
                      }),
                    ),
                  ),
              ),
            ),
      );
      return yield* Effect.acquireUseRelease(
        turns.take(1).pipe(
          Effect.timeoutOrElse({
            duration: TURN_TIMEOUT,
            orElse: () => Effect.fail(new CadPictureError({ reason: "busy" })),
          }),
        ),
        () =>
          drawing.pipe(
            Effect.timeoutOrElse({
              duration: DRAW_TIMEOUT,
              orElse: () => Effect.fail(new CadPictureError({ reason: "too-slow" })),
            }),
          ),
        () => turns.release(1),
      );
    },
    Effect.timeoutOrElse({
      duration: CALL_TIMEOUT,
      orElse: () => Effect.fail(new CadPictureError({ reason: "too-slow" })),
    }),
  );
  const hasPage = (directory: string) =>
    fs.exists(path.join(directory, PAGE)).pipe(Effect.orElseSucceed(() => false));

  return CadPictures.of({ draw });
});

export const layer = Layer.effect(CadPictures, make);
