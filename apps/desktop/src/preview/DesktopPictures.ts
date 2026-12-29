import { type CadPictureOptions, CadPictureResult } from "@t3tools/contracts";
import {
  PICTURE_PAGE,
  PICTURE_FILE,
  MODEL_CHUNK,
  openPictureModel,
} from "@t3tools/shared/CadPictureModel";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Electron from "electron";

import type { DesktopEnvironment } from "../app/DesktopEnvironment.ts";
import { proxyRequest, serveDesktopAsset } from "../electron/ElectronProtocol.ts";

const encodeRequest = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeResult = Schema.decodeUnknownEffect(CadPictureResult);
const origin = "https://app";

/** A fresh, unattached page for each file. No app preload, browser tabs or sign-in session. */
export const makePictureRenderer = Effect.fn("desktop.makePictureRenderer")(function* ({
  stateDir,
  clientAssetsDir,
  devServerUrl,
}: Pick<DesktopEnvironment["Service"], "stateDir" | "clientAssetsDir" | "devServerUrl">) {
  // Leave the file in the draw's scope, not the lifetime of the desktop.
  const services = Context.pick(
    FileSystem.FileSystem,
    Path.Path,
  )(yield* Effect.context<FileSystem.FileSystem | Path.Path>());
  const run = Effect.runPromiseWith(services);
  // A cancelled drawing must release the session handler before the next one can register it.
  const turns = yield* Semaphore.make(1);
  return Effect.fn("desktop.drawCadPicture")(
    function* (modelId: string, options: CadPictureOptions) {
      const model = yield* openPictureModel(stateDir, modelId).pipe(
        Effect.provideContext(services),
        Effect.mapError((): CadPictureResult => ({
          _tag: "failed",
          reason: "model-gone",
          detail: "The shape is no longer available.",
        })),
      );
      const serve = async (request: Request) => {
        const url = new URL(request.url);
        if (url.origin !== origin || request.method !== "GET") return Response.error();
        const match = MODEL_CHUNK.exec(url.pathname);
        if (match) {
          const part = await run(model.read(Number(match[1]), Number(match[2])));
          return part
            ? new Response(part.bytes, {
                headers: { "content-type": part.contentType, "cache-control": "no-store" },
              })
            : Response.error();
        }
        if (Option.isNone(devServerUrl) && !PICTURE_FILE.test(url.pathname))
          return Response.error();
        const file = Option.isSome(devServerUrl)
          ? await run(proxyRequest(request, devServerUrl.value))
          : await run(serveDesktopAsset(request, clientAssetsDir));
        const headers = new Headers(file.headers);
        headers.set(
          "Content-Security-Policy",
          "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; worker-src 'self' blob:; connect-src 'self'",
        );
        return new Response(file.body, { status: file.status, headers });
      };
      const session = Electron.session.fromPartition("cad-pictures", { cache: false });
      session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
      yield* Effect.acquireRelease(
        Effect.sync(() => session.protocol.handle("https", serve)),
        () => Effect.sync(() => session.protocol.unhandle("https")),
      );
      const view = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new Electron.WebContentsView({
              webPreferences: {
                session,
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
                backgroundThrottling: false,
                // An unattached page otherwise gets no animation frames for the viewer worker.
                offscreen: true,
              },
            }),
        ),
        (view) =>
          Effect.sync(() => {
            if (!view.webContents.isDestroyed()) view.webContents.close();
          }),
      );
      const contents = view.webContents;
      contents.setWindowOpenHandler(() => ({ action: "deny" }));
      contents.on("will-navigate", (event) => event.preventDefault());
      yield* Effect.promise(() => contents.loadURL(origin + PICTURE_PAGE));
      const json = encodeRequest({ ...options, byteLength: model.byteLength });
      const result: unknown = yield* Effect.promise(() =>
        contents.executeJavaScript(`drawCadPicture(${json})`),
      );
      return yield* decodeResult(result).pipe(Effect.orDie);
    },
    Effect.scoped,
    turns.withPermit,
    Effect.catch((error) => Effect.succeed(error)),
    Effect.catchCause(() =>
      Effect.succeed<CadPictureResult>({
        _tag: "failed",
        reason: "desktop",
        detail: "The desktop could not draw the picture.",
      }),
    ),
  );
});
