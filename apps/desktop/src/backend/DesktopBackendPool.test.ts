import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as OnshapeHost from "../onshape/OnshapeHost.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopBackendManager from "./DesktopBackendManager.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";

// These backends use synthetic PIDs; never spawn the native recovery worker against them.
vi.mock("./DesktopBackendRecoveryProcess.ts", () => ({
  make: () => ({ track: async () => undefined }),
}));

describe("DesktopBackendPool", () => {
  it.effect("names the data folder and quits when another process owns it", () =>
    Effect.gen(function* () {
      const errorBox = yield* Deferred.make<string>();
      const quit = yield* Deferred.make<void>();
      const exitCode = ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_STATE_DIR_OWNED);
      const services = Layer.mergeAll(
        DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory: "/test-home",
          platform: "linux",
          processArch: "x64",
          appVersion: "1.2.3",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(Path.layer, DesktopConfig.layerTest({ T3CODE_HOME: "/test-home" })),
          ),
          Layer.orDie,
        ),
        FileSystem.layerNoop({
          exists: () => Effect.succeed(true),
          readFileString: () => Effect.succeed(""),
        }),
        Path.layer,
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(123),
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                exitCode: Effect.succeed(exitCode),
                exitStatus: Effect.succeed({ _tag: "Exited", code: exitCode }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                stdin: Sink.drain,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              }),
            ),
          ),
        ),
        Layer.succeed(DesktopObservability.DesktopBackendOutputLogFactory, {
          forInstance: () =>
            Effect.succeed({
              beginSession: () => Effect.void,
              writeOutputChunk: () => Effect.void,
              persistFailureSnapshot: () => Effect.void,
              persistFailure: () => Effect.void,
              discardSession: Effect.void,
            } satisfies DesktopObservability.DesktopBackendOutputLogShape),
        } satisfies DesktopObservability.DesktopBackendOutputLogFactory["Service"]),
        Layer.succeed(DesktopTelemetryPublisher.DesktopTelemetryPublisher, {
          latest: Effect.succeedNone,
          changes: Stream.empty,
          encoded: Stream.empty,
          handleControlForSource: () => Effect.void,
          removeControlSource: () => Effect.void,
        }),
        DesktopBrowserHost.layer,
        Layer.mock(OnshapeHost.OnshapeHost)({}),
        Layer.mock(DesktopBackendConfiguration.DesktopBackendConfiguration, {
          resolvePrimary: Effect.succeed({
            executablePath: "/electron",
            args: [],
            entryPath: "/server/bin.mjs",
            cwd: "/server",
            env: {},
            bootstrap: {
              mode: "desktop",
              noBrowser: true,
              port: 3873,
              t3Home: "/test-home",
              desktopBootstrapToken: "token",
            },
            httpBaseUrl: new URL("http://127.0.0.1:3873"),
            captureOutput: false,
          } satisfies DesktopBackendManager.DesktopBackendStartConfig),
        }),
        DesktopState.layer,
        Layer.mock(ElectronDialog.ElectronDialog, {
          showErrorBox: (_title, content) =>
            Deferred.succeed(errorBox, content).pipe(Effect.asVoid),
        }),
        Layer.mock(ElectronApp.ElectronApp, {
          quit: Deferred.succeed(quit, undefined).pipe(Effect.asVoid),
        }),
        Layer.mock(DesktopWindow.DesktopWindow, { handleBackendNotReady: Effect.void }),
      );
      yield* Effect.gen(function* () {
        const backend = yield* (yield* DesktopBackendPool.DesktopBackendPool).primary;
        yield* backend.start;
        assert.include(yield* Deferred.await(errorBox), "/test-home");
        yield* Deferred.await(quit);
        assert.isFalse((yield* backend.snapshot).desiredRunning);
      }).pipe(Effect.provide(DesktopBackendPool.layer.pipe(Layer.provideMerge(services))));
    }),
  );
});
