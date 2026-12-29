// Real Electron process driven over stdin by CadPictures.test.ts.
import * as NodeStream from "@effect/platform-node/NodeStream";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as DesktopBrowserHost from "../DesktopBrowserHost.ts";
import { makePictureRenderer } from "../DesktopPictures.ts";

const run = Effect.gen(function* () {
  const render = yield* makePictureRenderer({
    clientAssetsDir: Electron.app.commandLine.getSwitchValue("assets"),
    stateDir: Electron.app.commandLine.getSwitchValue("state"),
    devServerUrl: Option.none(),
  });
  const host = yield* DesktopBrowserHost.makeWithPictures(render);
  yield* host.events.pipe(
    Stream.runForEach((bytes) => Effect.sync(() => process.stdout.write(bytes))),
    Effect.forkScoped,
  );
  yield* NodeStream.fromReadable({
    evaluate: () => process.stdin,
    onError: (cause) => String(cause),
  }).pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(host.handleCommandLine));
});
void Electron.app
  .whenReady()
  .then(() => Effect.runPromise(run.pipe(Effect.scoped, Effect.provide(NodeServices.layer))))
  .then(
    () => Electron.app.exit(0),
    (error: unknown) => {
      process.stderr.write(String(error));
      Electron.app.exit(1);
    },
  );
