import * as NodePathLayer from "@effect/platform-node/NodePath";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import { vi } from "vite-plus/test";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopLaunch from "./DesktopLaunch.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopPreReadyFileSystem from "./DesktopPreReadyFileSystem.ts";
import * as DesktopState from "./DesktopState.ts";

type Listeners = Map<string, (...args: unknown[]) => void>;

const layerLaunch = (input: {
  readonly isDevelopment?: boolean;
  readonly events?: string[];
  readonly listeners?: Listeners;
  readonly relaunches?: unknown[];
  readonly holdsLock?: boolean;
  readonly fileSystem?: Layer.Layer<FileSystem.FileSystem>;
}) => {
  const events = input.events ?? [];
  const electronApp = {
    setPath: (name: string, value: string) =>
      Effect.sync(() => {
        events.push(`setPath:${name}:${value}`);
      }),
    requestSingleInstanceLock: () =>
      Effect.sync(() => {
        events.push("requestSingleInstanceLock");
        return input.holdsLock ?? true;
      }),
    quit: Effect.sync(() => {
      events.push("quit");
    }),
    setAsDefaultProtocolClient: (scheme: string) =>
      Effect.sync(() => {
        events.push(`protocol:${scheme}`);
        return true;
      }),
    relaunch: (options: unknown) => Effect.sync(() => input.relaunches?.push(options)),
    on: (name: string, listener: (...args: unknown[]) => void) =>
      Effect.sync(() => {
        events.push(`on:${name}`);
        input.listeners?.set(name, listener);
      }),
  } as unknown as ElectronApp.ElectronApp["Service"];
  const layerEnvironment = Layer.effect(
    DesktopEnvironment.DesktopEnvironment,
    Path.Path.pipe(
      Effect.map(
        (path) =>
          ({
            path,
            isDevelopment: input.isDevelopment ?? true,
            appDataDirectory: "/tmp/app-data",
            platform: "linux",
          }) as unknown as DesktopEnvironment.DesktopEnvironment["Service"],
      ),
    ),
  ).pipe(Layer.provide(NodePathLayer.layerPosix));
  return DesktopLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodePathLayer.layerPosix,
        layerEnvironment,
        Layer.succeed(ElectronApp.ElectronApp, electronApp),
        Layer.succeed(HostProcess.Environment, {}),
        input.fileSystem ??
          FileSystem.layerNoop({
            readFileString: () => Effect.succeed(process.versions.electron ?? ""),
            remove: () => Effect.void,
            makeDirectory: () => Effect.void,
            writeFileString: () => Effect.void,
          }),
      ),
    ),
  );
};

const windowService = (window: unknown, reveal: (window: unknown) => void) =>
  ({
    currentMainOrFirst: Effect.succeedSome(window),
    reveal: (value: unknown) => Effect.sync(() => reveal(value)),
  }) as unknown as ElectronWindow.ElectronWindow["Service"];

describe("DesktopLaunch", () => {
  it.each([
    { isDevelopment: false, name: "cadsense-weaver" },
    { isDevelopment: true, name: "cadsense-weaver-dev" },
  ])(
    "claims its own $name profile before startup can yield to the event loop",
    ({ isDevelopment, name }) => {
      const events: string[] = [];
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The assertion IS that the layer builds synchronously; it.effect would mask a regression to async.
      Effect.runSync(
        Effect.scoped(
          Layer.build(
            layerLaunch({ isDevelopment, events, fileSystem: DesktopPreReadyFileSystem.layer }),
          ),
        ),
      );

      assert.deepEqual(events, [
        `setPath:userData:/tmp/app-data/${name}`,
        "requestSingleInstanceLock",
        "on:second-instance",
        "on:open-url",
        `protocol:${name}`,
      ]);
    },
  );

  it.effect("quits a second launch before initializing the application runtime", () =>
    Effect.gen(function* () {
      const events: string[] = [];
      const runtime = layerLaunch({ isDevelopment: false, events, holdsLock: false }).pipe(
        Layer.flatMap(() =>
          Layer.effectDiscard(
            Effect.sync(() => {
              events.push("initializeApplicationRuntime");
            }),
          ),
        ),
      );
      const exit = yield* Effect.exit(Effect.scoped(Layer.build(runtime)));

      assert.isTrue(Exit.hasInterrupts(exit));
      assert.deepEqual(events, [
        "setPath:userData:/tmp/app-data/cadsense-weaver",
        "requestSingleInstanceLock",
        "quit",
      ]);
    }),
  );

  it.effect.each(["before configure", "after configure"] as const)(
    "reveals the running window when a second instance launches %s",
    (entry) => {
      const listeners: Listeners = new Map();
      const revealed = Promise.withResolvers<unknown>();
      const window = { id: 1 };

      return Effect.gen(function* () {
        const launch = yield* DesktopLaunch.DesktopLaunch;
        if (entry === "before configure") listeners.get("second-instance")!({}, ["weaver"]);
        yield* launch.configure;
        if (entry === "after configure") listeners.get("second-instance")!({}, ["weaver"]);
        assert.strictEqual(yield* Effect.promise(() => revealed.promise), window);
      }).pipe(
        Effect.scoped,
        Effect.provide(layerLaunch({ listeners })),
        Effect.provideService(
          ElectronWindow.ElectronWindow,
          windowService(window, revealed.resolve),
        ),
        Effect.provide(DesktopState.layer),
      );
    },
  );

  it.effect("reopens a launch that arrives while shutdown has closed every window", () => {
    const listeners: Listeners = new Map();
    const relaunches: unknown[] = [];
    const reveal = vi.fn();
    const revealed = Promise.withResolvers<void>();
    const launcher = { execPath: "/opt/Cadsense Weaver/cadsense-weaver" };

    return Effect.gen(function* () {
      const launch = yield* DesktopLaunch.DesktopLaunch;
      const state = yield* DesktopState.DesktopState;
      yield* launch.configure;
      yield* Ref.set(state.quitting, true);
      listeners.get("second-instance")!({}, ["cadsense-weaver"], "/tmp", launcher);
      yield* Effect.promise(() => revealed.promise);
      assert.deepEqual(relaunches, []);
      assert.equal(reveal.mock.calls.length, 1);

      yield* Ref.set(state.quitClosedWindows, true);
      listeners.get("second-instance")!({}, ["cadsense-weaver", "--flag"], "/tmp", launcher);
      listeners.get("second-instance")!({}, ["cadsense-weaver", "--again"], "/tmp", launcher);

      assert.deepEqual(relaunches, [{ execPath: launcher.execPath, args: ["--flag"] }]);
      assert.equal(reveal.mock.calls.length, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerLaunch({ listeners, relaunches })),
      Effect.provideService(
        ElectronWindow.ElectronWindow,
        windowService({ id: 1 }, () => {
          reveal();
          revealed.resolve();
        }),
      ),
      Effect.provide(DesktopState.layer),
    );
  });

  it.effect("returns provider sign-in links to the running window and ignores other links", () => {
    const listeners: Listeners = new Map();
    const revealed = Promise.withResolvers<void>();
    const loadURL = vi.fn(async (_url: string) => undefined);

    return Effect.gen(function* () {
      const launch = yield* DesktopLaunch.DesktopLaunch;
      yield* launch.configure;
      const event = { preventDefault: vi.fn() };
      listeners.get("open-url")!(event, "cadsense-weaver-dev://app/auth/callback?code=other");
      listeners.get("open-url")!(event, "cadsense-weaver://app/welcome");
      listeners.get("open-url")!(event, "https://example.com/page");
      assert.equal(loadURL.mock.calls.length, 0);
      assert.equal(event.preventDefault.mock.calls.length, 0);
      listeners.get("second-instance")!({}, [
        "weaver",
        "cadsense-weaver-dev://app/settings/providers?instanceId=work&code=never-forward",
      ]);
      yield* Effect.promise(() => revealed.promise);
      assert.deepEqual(loadURL.mock.calls, [
        ["cadsense-weaver-dev://app/settings/providers?instanceId=work"],
      ]);
      listeners.get("open-url")!(event, "cadsense-weaver-dev://app/welcome#agents:machine-id");
      assert.equal(event.preventDefault.mock.calls.length, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerLaunch({ listeners })),
      Effect.provideService(
        ElectronWindow.ElectronWindow,
        windowService({ loadURL }, () => revealed.resolve()),
      ),
      Effect.provide(DesktopState.layer),
    );
  });
});
