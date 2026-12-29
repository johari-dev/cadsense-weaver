import { type CadPictureRequest, CadPictureResult } from "@t3tools/contracts";
import {
  PICTURE_PAGE,
  PICTURE_FILE,
  MODEL_CHUNK,
  openPictureModel,
} from "@t3tools/shared/CadPictureModel";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../../config.ts";
import * as HeadlessChrome from "../../htmlRender/headlessChrome.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../../preview/PreviewBrowserHost.ts";
import * as DesktopBrowserChannel from "../../preview/DesktopBrowserChannel.ts";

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
        return "That leaves no part to draw: `only` names none of this shape's parts, or `hide` names all that are left. Nothing was drawn.";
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
    /**
     * `modelId` must come from `CadModels`, which knows whose model it is. Draws fewer views rather than
     * run past `deadline`, in milliseconds as `Clock` gives them.
     */
    readonly draw: (
      modelId: string,
      request: PictureRequest,
      deadline?: number,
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

const DRAW_TIMEOUT_MS = 35_000;
const TURN_TIMEOUT = "20 seconds";
/** Even a whole robot takes a few seconds on a graphics card, so past this the card is stuck. */
const GRAPHICS_CARD_TIMEOUT = "12 seconds";
/** Kept free before `DRAW_TIMEOUT_MS`, to start the browser and to pack the picture. */
const DRAW_MARGIN_MS = 5_000;
/** What may be trouble with the graphics, as opposed to the model, so drawing in software may help. */
const GRAPHICS_TROUBLE = new Set(["unsupported", "lost", "out-of-memory", "unexpected"]);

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
  const desktop = yield* DesktopBrowserChannel.DesktopBrowserChannel;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  // Never provide the layer's scope to a draw. Its file and browser belong to that attempt.
  const services = Context.pick(
    FileSystem.FileSystem,
    Path.Path,
    ChildProcessSpawner.ChildProcessSpawner,
  )(
    yield* Effect.context<
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
    >(),
  );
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
      if (!PICTURE_FILE.test(requested)) return null;
      return { contentType, bytes: yield* fs.readFile(path.join(staticDir, requested)) };
    }
    if (devUrl === undefined) return null;
    const response = yield* http.get(new URL(requested, devUrl));
    return {
      contentType: response.headers["content-type"] ?? contentType,
      bytes: new Uint8Array(yield* response.arrayBuffer),
    };
  });

  const attempt = Effect.fn("CadPictures.attempt")(function* (
    executable: string,
    modelId: string,
    request: PictureRequest,
    graphics: ReadonlyArray<string>,
    mustEndAt: number,
  ) {
    const model = yield* openPictureModel(stateDir, modelId).pipe(
      Effect.mapError((cause) => new CadPictureError({ reason: "model-gone", cause })),
      Effect.provideContext(services),
    );
    // A graphics card that failed first has used some of the time.
    const left = mustEndAt - (yield* Clock.currentTimeMillis);
    const timeForViewsMs = Math.max(0, left - DRAW_MARGIN_MS);
    const json = encodeRequest({ ...request, byteLength: model.byteLength, timeForViewsMs });
    const result = yield* HeadlessChrome.runAppPage({
      executable,
      noSandbox,
      graphics,
      path: PICTURE_PAGE,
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
    return yield* readPicture(result);
  }, Effect.scoped);

  const readPicture = Effect.fn("CadPictures.readPicture")(function* (result: unknown) {
    const picture = yield* decodeResult(result).pipe(
      Effect.mapError(
        (cause) => new CadPictureError({ reason: "failed", detail: cause.message, cause }),
      ),
    );
    if (picture._tag === "drawn") return picture;
    if (picture.reason === "model-gone")
      return yield* new CadPictureError({ reason: "model-gone" });
    if (picture.reason === "nothing-left")
      return yield* new CadPictureError({ reason: "nothing-left" });
    return yield* new CadPictureError({
      reason: GRAPHICS_TROUBLE.has(picture.reason) ? "graphics" : "failed",
      detail: `${picture.reason}: ${picture.detail}`,
    });
  });

  const draw: CadPictures["Service"]["draw"] = Effect.fn("CadPictures.draw")(function* (
    modelId,
    request,
    deadline = Infinity,
  ) {
    if (
      !desktop.available &&
      (staticDir === undefined ? devUrl === undefined : !(yield* hasPage(staticDir)))
    )
      return yield* new CadPictureError({ reason: "page-missing" });
    const executable = desktop.available ? null : yield* previewBrowser.executable;
    // Decided when its turn comes: a picture ahead of this one may find out that the card fails.
    const drawing = Effect.flatMap(Clock.currentTimeMillis, (since) => {
      const mustEndAt = Math.min(since + DRAW_TIMEOUT_MS, deadline);
      if (executable === null) {
        return desktop
          .drawCadPicture(modelId, {
            ...request,
            timeForViewsMs: Math.max(0, mustEndAt - since - DRAW_MARGIN_MS),
          })
          .pipe(Effect.flatMap(readPicture));
      }
      const inSoftware = attempt(executable, modelId, request, SOFTWARE, mustEndAt);
      return graphicsCard === undefined || !useGraphicsCard
        ? inSoftware
        : attempt(executable, modelId, request, graphicsCard, mustEndAt).pipe(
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
                  Effect.andThen(inSoftware),
                  Effect.tap(() =>
                    Effect.sync(() => {
                      // A model too large for the card says nothing about the next one.
                      if (!cause.message.includes("out-of-memory")) useGraphicsCard = false;
                    }),
                  ),
                ),
            ),
          );
    });
    // Not `acquireUseRelease`, which would let nobody interrupt the wait.
    yield* turns.takeScoped(1).pipe(
      Effect.timeoutOrElse({
        duration: TURN_TIMEOUT,
        orElse: () => Effect.fail(new CadPictureError({ reason: "busy" })),
      }),
    );
    return yield* drawing.pipe(
      Effect.timeoutOrElse({
        duration: DRAW_TIMEOUT_MS,
        orElse: () => Effect.fail(new CadPictureError({ reason: "too-slow" })),
      }),
    );
  }, Effect.scoped);
  const hasPage = (directory: string) =>
    fs.exists(path.join(directory, PICTURE_PAGE)).pipe(Effect.orElseSucceed(() => false));

  return CadPictures.of({ draw });
});

export const layer = Layer.effect(CadPictures, make);
