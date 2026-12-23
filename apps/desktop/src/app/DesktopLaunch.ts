import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { providerAuthReturnUrl } from "@t3tools/shared/providerAuthReturnUrl";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopUserData from "./DesktopUserData.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopState from "./DesktopState.ts";

export class DesktopLaunch extends Context.Service<
  DesktopLaunch,
  {
    readonly configure: Effect.Effect<
      void,
      never,
      ElectronWindow.ElectronWindow | DesktopState.DesktopState
    >;
  }
>()("@t3tools/desktop/app/DesktopLaunch") {}

const decodeLaunchInstanceMetadata = Schema.decodeUnknownOption(
  Schema.Struct({ execPath: Schema.String }),
);

// Matches devSupervisedLaunchFlag in apps/desktop/scripts/dev-electron.mjs.
const DEV_SUPERVISED_LAUNCH_FLAG = "--cadsense-weaver-dev-supervised";

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const { path } = environment;

  // The profile lock is keyed on userData, so set it first. Must not yield to Electron's ready event.
  const userDataPath = DesktopUserData.resolveUserDataPath(environment);
  yield* electronApp.setPath("userData", userDataPath);

  const env = yield* HostProcess.Environment;
  const execPath =
    (environment.platform === "linux" ? env.APPIMAGE?.trim() : undefined) ||
    (yield* HostProcess.ExecutablePath);
  // Interrupt before runtime construction because quit is asynchronous.
  if (!(yield* electronApp.requestSingleInstanceLock({ execPath }))) {
    yield* electronApp.quit;
    return yield* Effect.interrupt;
  }
  // Chromium opens these caches at the first event-loop turn, before ready.
  yield* DesktopUserData.clearStaleGpuCaches({
    userDataPath,
    electronVersion: process.versions.electron,
  });

  const pendingSecondInstances: Array<readonly [readonly string[], unknown]> = [];
  let handleSecondInstance = (argv: readonly string[], additionalData?: unknown) => {
    pendingSecondInstances.push([argv, additionalData]);
  };
  yield* electronApp.on(
    "second-instance",
    (_event: unknown, argv: readonly string[], _cwd?: string, additionalData?: unknown) => {
      handleSecondInstance(argv, additionalData);
    },
  );
  // macOS hands a launch link to open-url, which can fire before configure runs.
  const pendingOpenUrls: Array<string> = [];
  let handleOpenUrl = (url: string) => {
    pendingOpenUrls.push(url);
    return true;
  };
  yield* electronApp.on("open-url", (event: { preventDefault: () => void }, url: string) => {
    if (handleOpenUrl(url)) event.preventDefault();
  });

  // Provider sign-in pages return to the app through its scheme.
  const scheme = ElectronProtocol.getDesktopScheme(environment.isDevelopment);
  yield* electronApp.setAsDefaultProtocolClient(scheme);

  return DesktopLaunch.of({
    configure: Effect.gen(function* () {
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      const { quitClosedWindows } = yield* DesktopState.DesktopState;
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

      const resumeProviderAuth = (value: string | undefined) => {
        const destination = providerAuthReturnUrl(value);
        if (!destination?.startsWith(`${scheme}://${ElectronProtocol.DESKTOP_HOST}/`)) return false;
        void runPromise(
          Effect.gen(function* () {
            const mainWindow = yield* electronWindow.currentMainOrFirst;
            if (Option.isNone(mainWindow)) return;
            yield* Effect.promise(() => mainWindow.value.loadURL(destination));
            yield* electronWindow.reveal(mainWindow.value);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not return to provider setup", cause),
            ),
          ),
        );
        return true;
      };
      handleOpenUrl = resumeProviderAuth;
      for (const url of pendingOpenUrls.splice(0)) handleOpenUrl(url);

      let relaunchAfterQuit = false;
      handleSecondInstance = (argv, additionalData) => {
        // dev-electron.mjs tags its launches. One that lost the single-instance lock to a
        // window still running must not pull that window forward.
        if (argv?.includes(DEV_SUPERVISED_LAUNCH_FLAG)) return;
        // Quit has closed every window but still holds the lock, so this launch already quit.
        // Electron starts it again once this process exits.
        if (Ref.getUnsafe(quitClosedWindows)) {
          if (relaunchAfterQuit) return;
          relaunchAfterQuit = true;
          const incoming = decodeLaunchInstanceMetadata(additionalData);
          void runPromise(
            electronApp.relaunch({
              execPath:
                Option.isSome(incoming) && path.isAbsolute(incoming.value.execPath)
                  ? incoming.value.execPath
                  : execPath,
              args: argv?.slice(1) ?? [],
            }),
          );
          return;
        }
        if (argv?.some(resumeProviderAuth)) return;
        void runPromise(
          Effect.gen(function* () {
            const mainWindow = yield* electronWindow.currentMainOrFirst;
            if (Option.isSome(mainWindow)) yield* electronWindow.reveal(mainWindow.value);
          }),
        );
      };
      for (const [argv, additionalData] of pendingSecondInstances.splice(0)) {
        handleSecondInstance(argv, additionalData);
      }
    }).pipe(Effect.withSpan("desktop.launch.configure")),
  });
});

export const layer = Layer.effect(DesktopLaunch, make);
