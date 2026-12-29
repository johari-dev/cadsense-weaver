import { handleStdioError } from "./app/stdioErrors.ts";

for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", handleStdioError);
}

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Version output must flush before Electron exits, without acquiring the runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Electron from "electron";

import * as NetService from "@t3tools/shared/Net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { WindowsPathRegistry, makeWindowsPathReader } from "@t3tools/shared/shell";

import * as DesktopIpc from "./ipc/DesktopIpc.ts";
import * as ElectronApp from "./electron/ElectronApp.ts";
import * as ElectronDialog from "./electron/ElectronDialog.ts";
import * as ElectronMenu from "./electron/ElectronMenu.ts";
import * as ElectronPowerMonitor from "./electron/ElectronPowerMonitor.ts";
import * as ElectronProtocol from "./electron/ElectronProtocol.ts";
import * as ElectronSafeStorage from "./electron/ElectronSafeStorage.ts";
import * as ElectronShell from "./electron/ElectronShell.ts";
import * as ElectronTheme from "./electron/ElectronTheme.ts";
import * as ElectronWindow from "./electron/ElectronWindow.ts";
import * as DesktopApp from "./app/DesktopApp.ts";
import * as DesktopAppIdentity from "./app/DesktopAppIdentity.ts";
import * as DesktopLaunch from "./app/DesktopLaunch.ts";
import * as DesktopApplicationMenu from "./window/DesktopApplicationMenu.ts";
import * as DesktopAssets from "./app/DesktopAssets.ts";
import * as DesktopClockFormat from "./app/DesktopClockFormat.ts";
import * as DesktopPrimaryPaste from "./app/DesktopPrimaryPaste.ts";
import * as DesktopBackendConfiguration from "./backend/DesktopBackendConfiguration.ts";
import * as DesktopBackendPool from "./backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "./backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopEnvironment from "./app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "./app/DesktopLifecycle.ts";
import * as DesktopLinuxUrlHandler from "./app/DesktopLinuxUrlHandler.ts";
import * as DesktopShutdown from "./app/DesktopShutdown.ts";
import * as DesktopObservability from "./app/DesktopObservability.ts";
import * as DesktopClientSettings from "./settings/DesktopClientSettings.ts";
import * as DesktopAppSettings from "./settings/DesktopAppSettings.ts";
import * as DesktopPreReadyFileSystem from "./app/DesktopPreReadyFileSystem.ts";
import * as DesktopPreReadyPlatform from "./app/DesktopPreReadyPlatform.ts";
import * as DesktopShellEnvironment from "./shell/DesktopShellEnvironment.ts";
import * as DesktopState from "./app/DesktopState.ts";
import * as DesktopTelemetryPublisher from "./telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopRendererHistory from "./telemetry/DesktopRendererHistory.ts";
import * as OnshapeHost from "./onshape/OnshapeHost.ts";
import * as OnshapeProfile from "./onshape/OnshapeProfile.ts";
import * as BrowserSession from "./preview/BrowserSession.ts";
import { makePictureRenderer } from "./preview/DesktopPictures.ts";
import * as DesktopBrowserHost from "./preview/DesktopBrowserHost.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as DesktopWindow from "./window/DesktopWindow.ts";

if (process.argv.includes("--version")) {
  try {
    NodeFS.writeSync(process.stdout.fd, `${Electron.app.getVersion()}\n`);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EPIPE") throw error;
  }
  Electron.app.exit(0);
}

const layerDesktopEnvironment = Layer.unwrap(
  Effect.gen(function* () {
    const metadata = yield* Effect.service(ElectronApp.ElectronApp).pipe(
      Effect.flatMap((app) => app.metadata),
    );
    const platform = yield* HostProcess.Platform;
    const processArch = yield* HostProcess.Architecture;
    return DesktopEnvironment.layer({
      dirname: __dirname,
      homeDirectory: NodeOS.homedir(),
      platform,
      processArch,
      ...metadata,
    });
  }),
);

const layerElectron = Layer.mergeAll(
  ElectronApp.layer,
  ElectronDialog.layer,
  ElectronMenu.layer,
  ElectronPowerMonitor.layer,
  ElectronProtocol.layer,
  ElectronSafeStorage.layer,
  ElectronShell.layer,
  ElectronTheme.layer,
  ElectronWindow.layer,
  DesktopIpc.layer(Electron.ipcMain).pipe(Layer.provide(ElectronWindow.layer)),
);

const layerDesktopFoundation = Layer.mergeAll(
  DesktopState.layer,
  DesktopShutdown.layer,
  DesktopAppSettings.layer,
  DesktopClientSettings.layer,
  DesktopAssets.layer,
  DesktopPrimaryPaste.layer,
  DesktopClockFormat.layer,
  DesktopObservability.layer,
  DesktopRendererHistory.layer,
).pipe(Layer.provideMerge(layerDesktopEnvironment));

const layerDesktopPreview = PreviewManager.layer.pipe(
  Layer.provideMerge(
    Layer.effect(
      DesktopBrowserHost.DesktopBrowserHost,
      DesktopEnvironment.DesktopEnvironment.pipe(
        Effect.flatMap(makePictureRenderer),
        Effect.flatMap(DesktopBrowserHost.makeWithPictures),
      ),
    ),
  ),
  Layer.provideMerge(BrowserSession.layer),
  Layer.provideMerge(layerDesktopFoundation),
);

const layerDesktopOnshape = OnshapeHost.layer.pipe(Layer.provideMerge(OnshapeProfile.layer));

const layerDesktopWindow = DesktopWindow.layer.pipe(Layer.provideMerge(layerDesktopPreview));

const layerDesktopShellEnvironment = DesktopShellEnvironment.layer.pipe(
  Layer.provide(
    Layer.succeed(
      WindowsPathRegistry,
      makeWindowsPathReader(() => import("koffi")),
    ),
  ),
);

const layerDesktopBackend = DesktopBackendPool.layer.pipe(
  Layer.provideMerge(DesktopAppIdentity.layer),
  Layer.provideMerge(DesktopBackendConfiguration.layer),
  Layer.provideMerge(DesktopTelemetryPublisher.layer),
  Layer.provideMerge(layerDesktopShellEnvironment),
  Layer.provideMerge(layerDesktopOnshape),
  Layer.provideMerge(layerDesktopWindow),
);

const layerDesktopLocalEnvironmentAuth = DesktopLocalEnvironmentAuth.layer.pipe(
  Layer.provideMerge(layerDesktopBackend),
);

const layerDesktopApplication = Layer.mergeAll(
  DesktopLifecycle.layer,
  DesktopApplicationMenu.layer,
  DesktopLinuxUrlHandler.layer,
).pipe(Layer.provideMerge(layerDesktopLocalEnvironmentAuth));

// userData is resolved before Electron is ready, so this gets the synchronous FileSystem.
const layerDesktopLaunch = DesktopLaunch.layer.pipe(
  Layer.provide(DesktopPreReadyFileSystem.layer),
  Layer.provideMerge(layerDesktopEnvironment),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(ElectronApp.layer),
);

const layerDesktopApplicationRuntime = layerDesktopApplication.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(NodeHttpClient.layerUndici),
  Layer.provideMerge(NetService.layer),
  Layer.provideMerge(layerElectron),
);

// Pre-ready setup and the single-instance check must not yield to Electron's ready event.
const layerDesktopRuntime = layerDesktopLaunch.pipe(
  Layer.flatMap((launchContext) =>
    layerDesktopApplicationRuntime.pipe(Layer.provideMerge(Layer.succeedContext(launchContext))),
  ),
  Layer.provideMerge(DesktopPreReadyPlatform.layer),
);

DesktopApp.program.pipe(Effect.provide(layerDesktopRuntime), NodeRuntime.runMain);
