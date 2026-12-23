import { it as effectIt } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { DesktopPreviewFindResultEvent } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import * as Cause from "effect/Cause";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as BrowserSession from "./BrowserSession.ts";
import * as DesktopBrowserHost from "./DesktopBrowserHost.ts";
import * as PreviewManager from "./Manager.ts";

describe("previewWindowOpenAction", () => {
  const details = (overrides: {
    readonly url?: string;
    readonly disposition?: Electron.HandlerDetails["disposition"];
  }) => ({
    url: "https://accounts.google.com/o/oauth2/auth",
    disposition: "new-window" as Electron.HandlerDetails["disposition"],
    ...overrides,
  });

  it("opens a real window for scripted popups so the opener survives", () => {
    expect(PreviewManager.previewWindowOpenAction(details({}))).toBe("popup");
    expect(
      PreviewManager.previewWindowOpenAction(details({ url: "http://localhost:5173/auth" })),
    ).toBe("popup");
  });

  it("does not hand a window to schemes that cannot be hardened", () => {
    for (const url of [
      "vscode://vscode-remote/ssh-remote+box/tmp",
      "blob:https://example.com/0b6c6a5e-55d4-4b4c-9d47-8f1b0c1d2e3f",
    ]) {
      expect(PreviewManager.previewWindowOpenAction(details({ url }))).toBe("navigate");
    }
  });

  it("denies local and inline schemes that no page could open in place itself", () => {
    for (const url of [
      "data:text/html,<h1>hi</h1>",
      "DaTa:text/html,<h1>hi</h1>",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "view-source:https://example.com",
      "chrome://gpu",
      "about:srcdoc",
      "devtools://devtools/bundled/inspector.html",
      "filesystem:https://example.com/temporary/page.html",
      "not a url",
    ]) {
      for (const disposition of ["new-window", "foreground-tab", "background-tab"] as const) {
        expect(PreviewManager.previewWindowOpenAction(details({ url, disposition }))).toBe("deny");
      }
    }
  });
});

const {
  browserWindowConstructor,
  clipboardItemConstructor,
  createFromPath,
  fromId,
  getFocusedWebContents,
  mkdir,
  previewSession,
  showItemInFolder,
  showMessageBoxSync,
  webviewSend,
  writeFile,
  writeClipboard,
} = vi.hoisted(() => ({
  /** The Leave/Stay box; 0 is Leave. */
  showMessageBoxSync: vi.fn((_options: Electron.MessageBoxSyncOptions) => 0),
  browserWindowConstructor: vi.fn(),
  clipboardItemConstructor: vi.fn(),
  createFromPath: vi.fn((): { readonly isEmpty: () => boolean; readonly toPNG: () => Buffer } => ({
    isEmpty: () => false,
    toPNG: () => Buffer.from("png"),
  })),
  fromId: vi.fn<(_id?: number) => Electron.WebContents | null>((_id?: number) => null),
  getFocusedWebContents: vi.fn(() => null),
  mkdir: vi.fn((_path: string) => undefined),
  previewSession: { on: vi.fn() },
  showItemInFolder: vi.fn(),
  webviewSend: vi.fn(),
  writeFile: vi.fn((_path: string, _data: Uint8Array) => undefined),
  writeClipboard: vi.fn(async () => undefined),
}));

vi.mock("electron", () => ({
  app: { getPath: vi.fn() },
  BrowserWindow: browserWindowConstructor,
  // oxlint-disable-next-line typescript/no-extraneous-class -- This constructor-only mock implements the browser ClipboardItem API.
  ClipboardItem: class {
    constructor(data: Record<string, unknown>) {
      clipboardItemConstructor(data);
    }
  },
  clipboard: {
    write: writeClipboard,
  },
  nativeImage: {
    createFromPath,
  },
  shell: {
    showItemInFolder,
  },
  session: {
    fromPartition: vi.fn(),
  },
  webContents: {
    fromId,
    getFocusedWebContents,
  },
}));

const layerBrowserSession = Layer.succeed(
  BrowserSession.BrowserSession,
  BrowserSession.BrowserSession.of({
    getPartition: () => Effect.succeed("persist:cadsense-weaver-preview-test"),
    isPartition: (partition) => partition.startsWith("persist:cadsense-weaver-preview-"),
    getSession: () => Effect.succeed(previewSession as unknown as Electron.Session),
    clearCookies: () => Effect.void,
    cookiesCleared: () => Effect.void,
    clearCache: () => Effect.void,
  }),
);

const environmentLayer = (browserArtifactsDir = "/tmp/t3/dev/browser-artifacts") =>
  Layer.succeed(
    DesktopEnvironment.DesktopEnvironment,
    DesktopEnvironment.DesktopEnvironment.of({
      browserArtifactsDir,
      dirname: "/tmp/t3/desktop",
      path: {
        join: (...parts: ReadonlyArray<string>) => parts.join("/"),
      },
    } as DesktopEnvironment.DesktopEnvironment["Service"]),
  );
const layerEnvironment = environmentLayer();

const layerFileSystem = FileSystem.layerNoop({
  makeDirectory: (path) =>
    Effect.sync(() => {
      mkdir(path);
    }),
  writeFile: (path, data) =>
    Effect.sync(() => {
      writeFile(path, data);
    }),
  open: (path) =>
    Effect.succeed({
      writeAll: (data: Uint8Array) =>
        Effect.sync(() => {
          writeFile(path, data);
        }),
      stat: Effect.succeed({ type: "File", dev: 1n, ino: Option.some(1n) }),
    } as unknown as FileSystem.File),
});

// A real artifact directory, when given, swaps the stubbed file system for a real one.
const managerLayer = (
  platform: NodeJS.Platform = "darwin",
  artifacts?: { readonly directory: string; readonly fileSystem: FileSystem.FileSystem },
) =>
  PreviewManager.layer.pipe(
    Layer.provideMerge(
      Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
        register: () => Effect.void,
        recordMetrics: () => Effect.void,
        shutdown: Effect.void,
      }),
    ),
    Layer.provideMerge(DesktopBrowserHost.layer),
    Layer.provideMerge(layerBrowserSession),
    Layer.provideMerge(
      Layer.mock(ElectronDialog.ElectronDialog)({
        showMessageBoxSync: (options) => Effect.sync(() => showMessageBoxSync(options)),
      }),
    ),
    Layer.provideMerge(
      artifacts === undefined ? layerEnvironment : environmentLayer(artifacts.directory),
    ),
    Layer.provideMerge(
      artifacts === undefined
        ? layerFileSystem
        : Layer.succeed(FileSystem.FileSystem, artifacts.fileSystem),
    ),
    Layer.provideMerge(Path.layer),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(Layer.succeed(HostProcess.Platform, platform)),
  );

const withManager = <A>(
  use: (
    manager: PreviewManager.PreviewManager["Service"],
  ) => Effect.Effect<A, PreviewManager.PreviewManagerError, Scope.Scope>,
  platform: NodeJS.Platform = "darwin",
) =>
  Effect.gen(function* () {
    const manager = yield* PreviewManager.PreviewManager;
    return yield* use(manager);
  }).pipe(Effect.provide(managerLayer(platform)), Effect.scoped);

interface TestCapturedPreviewImage {
  readonly toJPEG: () => Buffer;
  readonly toBitmap?: () => Buffer;
  readonly getSize: () => { readonly width: number; readonly height: number };
}

type TestDisplayMediaHandler = (
  request: { readonly frame: { readonly frameTreeNodeId: number } | null },
  callback: (streams: { video?: unknown }) => void,
) => void;

interface TestHostWebContents {
  readonly id: number;
  readonly mainFrame: { readonly frameTreeNodeId: number };
  readonly executeJavaScript: ReturnType<typeof vi.fn>;
  readonly isDestroyed: () => boolean;
  readonly session: {
    readonly setDisplayMediaRequestHandler: ReturnType<typeof vi.fn>;
  };
  readonly displayMediaHandler: () => TestDisplayMediaHandler | undefined;
}

type TestPreviewWebContents = Electron.WebContents & {
  readonly setBackgroundThrottling: ReturnType<typeof vi.fn<(enabled: boolean) => void>>;
};

const makeTestHostWebContents = (): TestHostWebContents => {
  let handler: TestDisplayMediaHandler | undefined;
  return {
    id: 7,
    mainFrame: { frameTreeNodeId: 7 },
    executeJavaScript: vi.fn(async () => true),
    isDestroyed: () => false,
    session: {
      setDisplayMediaRequestHandler: vi.fn((next: TestDisplayMediaHandler) => {
        handler = next;
      }),
    },
    displayMediaHandler: () => handler,
  };
};

const makeTestPreviewWebContents = (
  capturePage: () => Promise<TestCapturedPreviewImage>,
  id = 42,
  hostWebContents: TestHostWebContents = makeTestHostWebContents(),
) => {
  const setBackgroundThrottling = vi.fn<(enabled: boolean) => void>();
  return {
    id,
    mainFrame: { routingId: id },
    hostWebContents,
    executeJavaScript: vi.fn(async () => ({ width: 1280, height: 720 })),
    isDestroyed: () => false,
    getType: () => "webview",
    getURL: () => "https://example.com",
    getTitle: () => "Example",
    isLoadingMainFrame: () => false,
    getZoomFactor: () => 1,
    setZoomFactor: vi.fn(),
    setAudioMuted: vi.fn(),
    setBackgroundThrottling,
    isCurrentlyAudible: () => false,
    on: vi.fn(),
    off: vi.fn(),
    ipc: { on: vi.fn(), off: vi.fn() },
    send: webviewSend,
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    setIgnoreMenuShortcuts: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    debugger: {
      isAttached: () => false,
      attach: vi.fn(),
      sendCommand: vi.fn(async () => undefined),
      on: vi.fn(),
      off: vi.fn(),
    },
    capturePage,
  } as unknown as TestPreviewWebContents;
};

const makeStillImage = (pixels = "fresh-png") => ({
  toPNG: () => Buffer.from(pixels),
  toBitmap: () => Buffer.alloc(0),
  toJPEG: () => Buffer.from(pixels),
  getSize: () => ({ width: 100, height: 80 }),
});

const makeTestStillImageWebContents = (...args: Parameters<typeof makeTestPreviewWebContents>) => {
  const wc = makeTestPreviewWebContents(...args);
  Object.assign(wc, { isDevToolsOpened: () => false });
  holdStillImagePaint(wc, Promise.resolve());
  return wc;
};

const holdStillImagePaint = (
  wc: TestPreviewWebContents,
  paint: Promise<void> | Array<Promise<void>>,
) => {
  vi.mocked(wc.debugger.sendCommand).mockImplementation(async (method) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
    if (method === "Runtime.evaluate") {
      await (Array.isArray(paint) ? paint.shift() : paint);
      return { result: { value: true } };
    }
    return undefined;
  });
};

const setupStill = (manager: PreviewManager.PreviewManager["Service"], paint = Promise.resolve()) =>
  Effect.gen(function* () {
    const image = makeStillImage();
    const capturePage = vi.fn<() => Promise<typeof image>>().mockResolvedValue(image);
    const wc = makeTestStillImageWebContents(capturePage);
    holdStillImagePaint(wc, paint);
    fromId.mockReturnValue(wc);
    yield* manager.createTab("tab_still");
    yield* manager.registerWebview("tab_still", wc.id);
    yield* manager.setColorScheme("tab_still", "system");
    return { image, capturePage, wc, capture: manager.captureScreenshot("tab_still") };
  });

const TEST_FAVICON = "data:image/png;base64,cG5n";

const makeSourcePng = (width = 1, height = 1): Buffer => {
  const buffer = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buffer);
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
};

const makeFaviconWebContents = (options?: {
  readonly changes?: ChangeSignal;
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly id?: number;
  readonly rasterize?: (code: string) => Promise<unknown>;
  readonly url?: string;
}) => {
  const sourcePng = makeSourcePng();
  const listeners = new Map<string, (...args: never[]) => void>();
  let currentUrl = options?.url ?? "http://localhost:3200/";
  let destroyed = false;
  let loading = false;
  const fetchImpl =
    options?.fetch ??
    (async () =>
      new Response(new Uint8Array(sourcePng), {
        headers: { "content-type": "image/png" },
      }));
  const fetch = vi.fn((url: string, init?: RequestInit) => {
    const response = fetchImpl(url, init);
    options?.changes?.notify();
    return response;
  });
  const executeJavaScriptInIsolatedWorld = vi.fn(
    (_worldId: number, scripts: ReadonlyArray<{ readonly code: string }>) => {
      const result = options?.rasterize
        ? options.rasterize(scripts[0]?.code ?? "")
        : Promise.resolve(TEST_FAVICON);
      options?.changes?.notify();
      return result;
    },
  );
  const reload = vi.fn();
  const loadURL = vi.fn(async (url: string) => {
    currentUrl = url;
  });
  const off = vi.fn();
  const debuggerOff = vi.fn();
  const webContents = {
    id: options?.id ?? 42,
    isDestroyed: () => destroyed,
    getType: () => "webview",
    getURL: () => currentUrl,
    getTitle: () => "Preview",
    isLoadingMainFrame: () => loading,
    isDevToolsOpened: () => false,
    getZoomFactor: () => 1,
    setZoomFactor: vi.fn(),
    setAudioMuted: vi.fn(),
    isCurrentlyAudible: () => false,
    reload,
    reloadIgnoringCache: vi.fn(),
    loadURL,
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      listeners.set(event, listener);
    }),
    off,
    ipc: { on: vi.fn(), off: vi.fn() },
    send: webviewSend,
    session: { fetch },
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    isFocused: vi.fn(() => true),
    focusedFrame: {} as object | null,
    setIgnoreMenuShortcuts: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    executeJavaScriptInIsolatedWorld,
    debugger: {
      isAttached: () => false,
      attach: vi.fn(),
      sendCommand: vi.fn(async () => undefined),
      on: vi.fn(),
      off: debuggerOff,
    },
  };
  return {
    executeJavaScriptInIsolatedWorld,
    fetch,
    debuggerOff,
    listeners,
    loadURL,
    off,
    reload,
    setDestroyed: (value: boolean) => {
      destroyed = value;
    },
    setLoading: (value: boolean) => {
      loading = value;
    },
    setUrl: (url: string) => {
      currentUrl = url;
    },
    webContents: webContents as never,
  };
};

// Electron mocks and state subscribers call `notify`, so a wait re-checks its
// predicate exactly when the state it reads changes.
const makeChangeSignal = () => {
  const waiters = new Set<() => void>();
  return {
    notify: () => {
      for (const wake of waiters) wake();
    },
    until: (predicate: () => boolean) =>
      Effect.callback<void>((resume) => {
        if (predicate()) return resume(Effect.void);
        const wake = () => {
          if (!predicate()) return;
          waiters.delete(wake);
          resume(Effect.void);
        };
        waiters.add(wake);
        return Effect.sync(() => void waiters.delete(wake));
      }),
  };
};
type ChangeSignal = ReturnType<typeof makeChangeSignal>;

const makeTestPictureInPictureWindow = (loadURL: () => Promise<void> = async () => undefined) => {
  const listeners = new Map<string, () => void>();
  const webContentsListeners = new Map<string, () => void>();
  const send = vi.fn();
  let destroyed = false;
  const webContents = {
    on: vi.fn((event: string, listener: () => void) => {
      webContentsListeners.set(event, listener);
    }),
    off: vi.fn((event: string) => {
      webContentsListeners.delete(event);
    }),
    send,
  };
  const pictureInPictureWindow = {
    isDestroyed: vi.fn(() => destroyed),
    once: vi.fn((event: string, listener: () => void) => {
      listeners.set(event, listener);
    }),
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    setAspectRatio: vi.fn(),
    getContentSize: vi.fn(() => [480, 320]),
    setContentSize: vi.fn(),
    loadURL: vi.fn(loadURL),
    showInactive: vi.fn(() => {
      if (destroyed) throw new Error("Picture-in-picture window is closed.");
    }),
    close: vi.fn(() => {
      if (destroyed) return;
      destroyed = true;
      listeners.get("closed")?.();
    }),
    get webContents() {
      if (destroyed) throw new Error("Picture-in-picture window is closed.");
      return webContents;
    },
  };
  return { pictureInPictureWindow, send, webContentsListeners };
};

describe("PreviewManager", () => {
  beforeEach(() => {
    browserWindowConstructor.mockReset();
    fromId.mockClear();
    getFocusedWebContents.mockReset();
    getFocusedWebContents.mockReturnValue(null);
    mkdir.mockClear();
    previewSession.on.mockClear();
    writeFile.mockClear();
    showItemInFolder.mockClear();
    showMessageBoxSync.mockClear();
    clipboardItemConstructor.mockClear();
    writeClipboard.mockClear();
    createFromPath.mockClear();
    webviewSend.mockClear();
  });

  effectIt.effect.each([
    ["linux", "ctrl+alt+[", "[", "BracketLeft", false],
    ["darwin", "ctrl+alt+[", "[", "BracketLeft", true],
  ] as const)(
    "handles ambiguous preview chords on %s: %s",
    ([platform, chord, key, code, expected]) =>
      withManager(
        (manager) =>
          Effect.gen(function* () {
            const preview = makeFaviconWebContents();
            const send = vi.fn();
            Object.assign(preview.webContents, {
              hostWebContents: { isDestroyed: () => false, send },
            });
            fromId.mockReturnValue(preview.webContents);
            yield* manager.createTab("tab_alt_graph");
            yield* manager.registerWebview("tab_alt_graph", 42);
            yield* manager.setForwardedShortcuts([
              { command: "view.reopenClosed", shortcut: parseKeybindingShortcut(chord)! },
            ]);
            const preventDefault = vi.fn();
            preview.listeners.get("before-input-event")!(
              { preventDefault } as never,
              {
                type: "keyDown",
                key,
                code,
                meta: false,
                control: true,
                shift: false,
                alt: true,
              } as never,
            );
            expect(preventDefault).toHaveBeenCalledTimes(expected ? 1 : 0);
            expect(send).toHaveBeenCalledTimes(expected ? 1 : 0);
          }),
        platform,
      ),
  );

  effectIt.effect.each([
    ["darwin", true, false, "r", "KeyR", true],
    ["linux", false, true, "r", "KeyR", true],
    ["linux", false, true, "к", "KeyR", true],
    ["linux", false, true, "p", "KeyR", false],
    ["linux", false, true, "'", "KeyR", false],
  ] as const)(
    "reloads the preview only on the platform refresh chord: %s meta=%s ctrl=%s key=%s code=%s",
    ([platform, meta, control, key, code, expected]) =>
      withManager(
        (manager) =>
          Effect.gen(function* () {
            const preview = makeFaviconWebContents();
            fromId.mockReturnValue(preview.webContents);
            yield* manager.createTab("tab_refresh");
            yield* manager.registerWebview("tab_refresh", 42);
            const preventDefault = vi.fn();
            preview.listeners.get("before-input-event")!(
              { preventDefault } as never,
              { type: "keyDown", key, code, meta, control, shift: false, alt: false } as never,
            );
            expect(preventDefault).toHaveBeenCalledTimes(expected ? 1 : 0);
            expect(preview.reload).toHaveBeenCalledTimes(expected ? 1 : 0);
          }),
        platform,
      ),
  );

  effectIt.effect.each([
    "navigate",
    "reload",
    "goBack",
    "goForward",
    "refresh",
    "hardReload",
    "keyboard refresh",
  ] as const)("%s stops a page script that never yields before it navigates", (operation) =>
    withManager((manager) =>
      Effect.gen(function* () {
        const preview = makeFaviconWebContents();
        // As in Chromium: the hung renderer answers nothing, and a terminate reaches it only
        // while no navigation is pending.
        let stopped = false;
        const probed = yield* Deferred.make<void>();
        const navigationFinished = yield* Deferred.make<void>();
        const navigatedAfterStop: Array<boolean> = [];
        const navigated = () => {
          navigatedAfterStop.push(stopped);
          Deferred.doneUnsafe(navigationFinished, Effect.void);
        };
        const sendCommand = async (method: string) => {
          if (method === "Runtime.evaluate") {
            Deferred.doneUnsafe(probed, Effect.void);
            await new Promise(() => {});
          }
          if (method === "Runtime.terminateExecution") stopped = true;
        };
        Object.assign(preview.webContents, {
          getURL: () => "http://localhost:5173/busy",
          reload: navigated,
          reloadIgnoringCache: navigated,
          loadURL: async () => navigated(),
          navigationHistory: {
            canGoBack: () => true,
            canGoForward: () => true,
            getActiveIndex: () => 1,
            getEntryAtIndex: () => ({ url: "http://localhost:5173/" }),
            goBack: navigated,
            goForward: navigated,
          },
          debugger: {
            isAttached: () => false,
            attach: vi.fn(),
            sendCommand,
            on: vi.fn(),
            off: vi.fn(),
          },
        });
        fromId.mockReturnValue(preview.webContents);
        yield* manager.createTab("tab_busy");
        yield* manager.registerWebview("tab_busy", 42);

        const leaving = yield* (
          operation === "navigate"
            ? manager.navigate("tab_busy", "http://localhost:5173/next")
            : operation === "reload"
              ? manager.navigate("tab_busy", "http://localhost:5173/busy")
              : operation === "keyboard refresh"
                ? Effect.gen(function* () {
                    preview.listeners.get("before-input-event")!(
                      { preventDefault() {} } as never,
                      {
                        type: "keyDown",
                        key: "r",
                        meta: true,
                        control: false,
                        shift: false,
                        alt: false,
                      } as never,
                    );
                    yield* Deferred.await(navigationFinished);
                  })
                : manager[operation]("tab_busy")
        ).pipe(Effect.forkChild);
        const probing = yield* Effect.raceFirst(
          Deferred.await(probed).pipe(Effect.as(true)),
          Fiber.await(leaving).pipe(Effect.as(false)),
        );
        if (probing) yield* TestClock.adjust(1_000);
        yield* Fiber.join(leaving);

        expect(navigatedAfterStop).toEqual([true]);
      }),
    ),
  );

  effectIt.effect("keeps mouse back and forward buttons inside the preview tab", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const preview = makeFaviconWebContents();
        const goBack = vi.fn();
        const goForward = vi.fn();
        const send = vi.fn();
        // Electron counts the webview's initial about:blank as a back entry.
        let firstEntryUrl = "about:blank";
        Object.assign(preview.webContents, {
          navigationHistory: {
            canGoBack: () => true,
            canGoForward: () => true,
            getActiveIndex: () => 1,
            getEntryAtIndex: (index: number) => (index === 0 ? { url: firstEntryUrl } : undefined),
            goBack,
            goForward,
          },
          getZoomFactor: () => 2,
          send,
        });
        fromId.mockReturnValue(preview.webContents);
        yield* manager.createTab("tab_mouse_navigation");
        yield* manager.registerWebview("tab_mouse_navigation", 42);

        // Electron reports thumb buttons as "back"/"forward" for every frame of the guest, iframes included.
        const beforeMouse = preview.listeners.get("before-mouse-event");
        expect(beforeMouse, "guest has no before-mouse-event listener").toBeDefined();
        const press = (type: "mouseDown" | "mouseUp", button: string) => {
          const preventDefault = vi.fn();
          beforeMouse!({ preventDefault } as never, { type, button, x: 10, y: 10 } as never);
          return preventDefault;
        };

        // At the start of tab history the press is still swallowed, or the host app goes back instead.
        expect(press("mouseDown", "back")).toHaveBeenCalledOnce();
        expect(press("mouseUp", "back")).toHaveBeenCalledOnce();
        expect(goBack).not.toHaveBeenCalled();

        firstEntryUrl = "http://localhost:5173/";
        expect(press("mouseDown", "back")).toHaveBeenCalledOnce();
        expect(goBack).not.toHaveBeenCalled();
        expect(press("mouseUp", "back")).toHaveBeenCalledOnce();
        expect(goBack).toHaveBeenCalledOnce();
        expect(press("mouseDown", "forward")).toHaveBeenCalledOnce();
        expect(press("mouseUp", "forward")).toHaveBeenCalledOnce();
        expect(goForward).toHaveBeenCalledOnce();
        for (const button of ["left", "right"]) {
          expect(press("mouseDown", button)).not.toHaveBeenCalled();
          expect(press("mouseUp", button)).not.toHaveBeenCalled();
        }
        expect(goBack).toHaveBeenCalledOnce();
        expect(goForward).toHaveBeenCalledOnce();
        // The page never sees these presses, so the guest is told about each one as human input.
        expect(send.mock.calls.filter(([channel]) => channel === "preview:thumb-press")).toEqual([
          ["preview:thumb-press"],
          ["preview:thumb-press"],
          ["preview:thumb-press"],
        ]);
      }),
    ),
  );

  effectIt.effect("keeps editing and forwarded shortcuts in whichever tab holds focus", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const send = vi.fn();
        const focus = vi.fn();
        const host = { isDestroyed: () => false, send, focus };
        const older = makeFaviconWebContents({ id: 42 });
        const newer = makeFaviconWebContents({ id: 43 });
        for (const tab of [older, newer]) Object.assign(tab.webContents, { hostWebContents: host });
        getFocusedWebContents.mockReturnValue(newer.webContents as never);
        fromId.mockReturnValue(older.webContents);
        yield* manager.createTab("tab_older");
        yield* manager.registerWebview("tab_older", 42);
        fromId.mockReturnValue(newer.webContents);
        yield* manager.createTab("tab_newer");
        yield* manager.registerWebview("tab_newer", 43);
        const shortcut = parseKeybindingShortcut("mod+shift+t")!;
        yield* manager.setForwardedShortcuts([{ command: "view.reopenClosed", shortcut }]);

        const beforeInput = older.listeners.get("before-input-event")!;
        const key = { type: "keyDown", meta: true, control: false, alt: false };
        beforeInput(
          { preventDefault: vi.fn() } as never,
          { ...key, key: "v", shift: false } as never,
        );
        expect(
          (older.webContents as Electron.WebContents).setIgnoreMenuShortcuts,
        ).toHaveBeenLastCalledWith(false);

        const preventDefault = vi.fn();
        beforeInput({ preventDefault } as never, { ...key, key: "T", shift: true } as never);
        expect(preventDefault).toHaveBeenCalledOnce();
        expect(send).toHaveBeenCalledExactlyOnceWith("desktop:menu-action", "view.reopenClosed");

        yield* manager.setForwardedShortcuts([
          { command: "preview.focusUrl", shortcut: parseKeybindingShortcut("mod+l")! },
        ]);
        beforeInput({ preventDefault } as never, { ...key, key: "l", shift: false } as never);
        expect(focus).toHaveBeenCalledOnce();
        expect(send).toHaveBeenLastCalledWith("desktop:menu-action", "preview.focusUrl");
        expect(focus.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[1]!);
        beforeInput(
          { preventDefault } as never,
          { ...key, key: "l", shift: false, isAutoRepeat: true } as never,
        );
        expect(focus).toHaveBeenCalledOnce();
        expect(send).toHaveBeenCalledTimes(2);
        send.mockClear();
        focus.mockClear();
        yield* manager.setForwardedShortcuts([
          { command: "thread.copyReference", shortcut: parseKeybindingShortcut("mod+shift+c")! },
        ]);
        beforeInput({ preventDefault } as never, { ...key, key: "C", shift: true } as never);
        expect(focus).toHaveBeenCalledOnce();
        expect(send).toHaveBeenLastCalledWith("desktop:menu-action", "thread.copyReference");
        expect(focus.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]!);
        send.mockClear();
        yield* manager.setForwardedShortcuts([{ command: "view.reopenClosed", shortcut }]);

        Object.assign(newer.webContents, { focusedFrame: null });
        const agentInput = newer.listeners.get("before-input-event")!;
        const agentPreventDefault = vi.fn();
        agentInput(
          { preventDefault: agentPreventDefault } as never,
          { ...key, key: "v", shift: false } as never,
        );
        expect(
          (newer.webContents as Electron.WebContents).setIgnoreMenuShortcuts,
        ).toHaveBeenLastCalledWith(true);
        agentInput(
          { preventDefault: agentPreventDefault } as never,
          { ...key, key: "T", shift: true } as never,
        );
        expect(agentPreventDefault).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      }),
    ),
  );

  effectIt.effect.each([["darwin", true]] as const)(
    "lets the page and its iframes claim the find and zoom shortcuts before the host acts on %s",
    ([platform, usesMeta]) =>
      withManager(
        (manager) =>
          Effect.gen(function* () {
            const preview = makeFaviconWebContents();
            const send = vi.fn();
            const mainFrame = { processId: 1, routingId: 1 };
            Object.assign(preview.webContents, {
              hostWebContents: { isDestroyed: () => false, send },
              mainFrame,
              focusedFrame: mainFrame,
            });
            fromId.mockReturnValue(preview.webContents);
            yield* manager.createTab("tab_page_find");
            yield* manager.registerWebview("tab_page_find", 42);
            yield* manager.setForwardedShortcuts([
              { command: "preview.find", shortcut: parseKeybindingShortcut("mod+f")! },
              { command: "preview.zoomIn", shortcut: parseKeybindingShortcut("mod+=")! },
            ]);
            const beforeInput = preview.listeners.get("before-input-event")!;
            const keepsZoom = vi.fn();
            beforeInput(
              { preventDefault: keepsZoom } as never,
              {
                type: "keyDown",
                key: "=",
                code: "Equal",
                meta: usesMeta,
                control: !usesMeta,
                shift: false,
                alt: false,
              } as never,
            );
            expect(keepsZoom).not.toHaveBeenCalled();
            const findKey = {
              type: "keyDown",
              key: "f",
              code: "KeyF",
              meta: usesMeta,
              control: !usesMeta,
            };
            const preventDefault = vi.fn();

            beforeInput(
              { preventDefault } as never,
              { ...findKey, shift: false, alt: false } as never,
            );
            expect(preventDefault).not.toHaveBeenCalled();
            expect(send).not.toHaveBeenCalled();

            const ipcOn = (preview.webContents as Electron.WebContents).ipc.on as ReturnType<
              typeof vi.fn
            >;
            const pageUnhandledShortcut = ipcOn.mock.calls.find(
              ([channel]) => channel === "preview:page-unhandled-shortcut",
            )![1];
            pageUnhandledShortcut(
              {},
              {
                key: "f",
                code: "KeyF",
                metaKey: usesMeta,
                ctrlKey: !usesMeta,
                shiftKey: false,
                altKey: false,
              },
            );
            expect(send).toHaveBeenCalledExactlyOnceWith("desktop:menu-action", "preview.find");

            Object.assign(preview.webContents, { focusedFrame: { processId: 1, routingId: 2 } });
            beforeInput(
              { preventDefault } as never,
              { ...findKey, shift: false, alt: false } as never,
            );
            expect(preventDefault).not.toHaveBeenCalled();
            expect(send).toHaveBeenCalledOnce();

            Object.assign(preview.webContents, { focusedFrame: mainFrame });
            yield* manager.setForwardedShortcuts([
              { command: "preview.find", shortcut: parseKeybindingShortcut("ctrl+alt+8")! },
            ]);
            pageUnhandledShortcut(
              {},
              {
                key: "[",
                code: "Digit8",
                metaKey: false,
                ctrlKey: true,
                shiftKey: false,
                altKey: true,
              },
            );
            expect(send).toHaveBeenCalledTimes(usesMeta ? 2 : 1);
          }),
        platform,
      ),
  );

  effectIt.effect("searches the guest page and reports its match counts", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const preview = makeFaviconWebContents();
        const findInPage = vi.fn();
        const stopFindInPage = vi.fn();
        Object.assign(preview.webContents, { findInPage, stopFindInPage });
        fromId.mockReturnValue(preview.webContents);
        yield* manager.createTab("tab_find");
        yield* manager.registerWebview("tab_find", 42);
        const reported = yield* Deferred.make<DesktopPreviewFindResultEvent>();
        yield* manager.subscribeFindResults((event) => Deferred.succeed(reported, event));

        yield* manager.findInPage("tab_find", "needle", { forward: true, newSession: true });
        expect(findInPage).toHaveBeenCalledExactlyOnceWith("needle", {
          forward: true,
          findNext: true,
        });

        preview.listeners.get("found-in-page")!(
          {} as never,
          {
            requestId: 1,
            activeMatchOrdinal: 2,
            matches: 5,
            finalUpdate: true,
          } as never,
        );
        expect(yield* Deferred.await(reported)).toEqual({
          tabId: "tab_find",
          activeMatchOrdinal: 2,
          matches: 5,
        });

        yield* manager.stopFindInPage("tab_find");
        expect(stopFindInPage).toHaveBeenCalledExactlyOnceWith("clearSelection");
      }),
    ),
  );

  effectIt.effect("queues navigation until the webview registers", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const loadURL = vi.fn(async () => undefined);
        const listeners = new Map<string, (...args: never[]) => void>();
        fromId.mockReturnValue({
          id: 42,
          isDestroyed: () => false,
          getType: () => "webview",
          getURL: () => "about:blank",
          getTitle: () => "",
          isLoadingMainFrame: () => false,
          getZoomFactor: () => 1,
          setZoomFactor: vi.fn(),
          setAudioMuted: vi.fn(),
          isCurrentlyAudible: () => false,
          loadURL,
          on: vi.fn((event: string, listener: (...args: never[]) => void) => {
            listeners.set(event, listener);
          }),
          off: vi.fn(),
          ipc: { on: vi.fn(), off: vi.fn() },
          send: webviewSend,
          navigationHistory: { canGoBack: () => false, canGoForward: () => false },
          setIgnoreMenuShortcuts: vi.fn(),
          setWindowOpenHandler: vi.fn(),
          debugger: {
            isAttached: () => false,
            attach: vi.fn(),
            sendCommand: vi.fn(async () => undefined),
            on: vi.fn(),
            off: vi.fn(),
          },
        } as never);

        yield* manager.navigate("tab_pending", "localhost:3200");

        yield* manager.registerWebview("tab_pending", 42);
        yield* Effect.yieldNow;

        expect(loadURL).toHaveBeenCalledOnce();
        expect(loadURL).toHaveBeenCalledWith("http://localhost:3200/");
      }),
    ),
  );

  effectIt.effect("preserves postBody on in-place window-open navigations", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const preview = makeFaviconWebContents();
        const setWindowOpenHandler = vi.fn<Electron.WebContents["setWindowOpenHandler"]>();
        Object.assign(preview.webContents, { setWindowOpenHandler });
        fromId.mockReturnValue(preview.webContents);

        yield* manager.createTab("tab_window_open_post");
        yield* manager.registerWebview("tab_window_open_post", 42);

        const openWindow = setWindowOpenHandler.mock.calls[0]![0];
        const detailsBase = {
          frameName: "",
          features: "",
          referrer: { url: "", policy: "default" as const },
        };
        const multipartData: Electron.PostBody["data"] = [
          { type: "rawData", bytes: Buffer.from("a=1") },
        ];

        expect(
          openWindow({
            ...detailsBase,
            url: "http://localhost:5173/submit",
            disposition: "foreground-tab",
            postBody: {
              contentType: "multipart/form-data",
              boundary: "----x",
              data: multipartData,
            },
          }),
        ).toEqual({ action: "deny" });
        expect(
          openWindow({
            ...detailsBase,
            url: "https://example.com/submit",
            disposition: "background-tab",
            postBody: {
              contentType: "application/x-www-form-urlencoded",
              data: [],
            },
          }),
        ).toEqual({ action: "deny" });
        yield* Effect.yieldNow;

        expect(preview.loadURL.mock.calls).toEqual([
          [
            "http://localhost:5173/submit",
            {
              postData: multipartData,
              extraHeaders: "content-type: multipart/form-data; boundary=----x",
            },
          ],
          [
            "https://example.com/submit",
            {
              postData: [],
              extraHeaders: "content-type: application/x-www-form-urlencoded",
            },
          ],
        ]);
      }),
    ),
  );

  effectIt.effect("treats a load superseded by a page redirect as a successful navigation", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        // Same shape Electron's loadURL rejects with in lib/browser/api/web-contents.ts.
        const loadError = (errno: number, code: string, url: string) =>
          Object.assign(new Error(`${code} (${errno}) loading '${url}'`), { errno, code, url });
        const preview = makeFaviconWebContents();
        fromId.mockReturnValue(preview.webContents);
        yield* manager.createTab("tab_redirect");
        yield* manager.registerWebview("tab_redirect", 42);

        preview.loadURL.mockRejectedValueOnce(
          loadError(-3, "ERR_ABORTED", "https://example.com/target"),
        );
        yield* manager.navigate("tab_redirect", "https://example.com/");

        preview.loadURL.mockRejectedValueOnce(
          loadError(-3, "ERR_ABORTED", "https://example.com/reload"),
        );
        yield* manager.navigate("tab_redirect", "https://example.com/reload");

        // The page blocks the unload and the person chooses Stay: no navigation and no error.
        const stayEvent = { preventDefault: vi.fn() };
        showMessageBoxSync.mockReturnValueOnce(1);
        preview.loadURL.mockImplementationOnce(async () => {
          (preview.listeners.get("will-prevent-unload") as (event: typeof stayEvent) => void)(
            stayEvent,
          );
          throw loadError(-3, "ERR_ABORTED", "https://example.com/blocked");
        });
        yield* manager.navigate("tab_redirect", "https://example.com/blocked");
        expect(showMessageBoxSync).toHaveBeenCalledTimes(1);
        expect(stayEvent.preventDefault).not.toHaveBeenCalled();

        preview.loadURL.mockRejectedValueOnce(
          loadError(-105, "ERR_NAME_NOT_RESOLVED", "https://missing.invalid/"),
        );
        const failed = yield* Effect.exit(
          manager.navigate("tab_redirect", "https://missing.invalid/"),
        );
        expect(Exit.isFailure(failed)).toBe(true);
        if (Exit.isSuccess(failed)) return;
        expect(Option.getOrThrow(Cause.findErrorOption(failed.cause))).toMatchObject({
          _tag: "PreviewOperationError",
          operation: "navigate.loadURL",
          cause: { errno: -105 },
        });
      }),
    ),
  );

  effectIt.effect("does not silently drop a Refresh that the page's beforeunload blocks", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const preview = makeFaviconWebContents();
        fromId.mockReturnValue(preview.webContents);
        yield* manager.createTab("tab_unload");
        yield* manager.registerWebview("tab_unload", 42);

        // Electron cancels the unload unless a `will-prevent-unload` handler calls preventDefault.
        const unloadEvent = { preventDefault: vi.fn() };
        preview.reload.mockImplementationOnce(() => {
          const listener = preview.listeners.get("will-prevent-unload") as
            | ((event: typeof unloadEvent) => void)
            | undefined;
          listener?.(unloadEvent);
        });
        const refreshed = yield* Effect.exit(manager.refresh("tab_unload"));

        expect(preview.reload).toHaveBeenCalledTimes(1);
        // Either the user is offered a way past the guard, or the blocked Refresh is reported.
        expect(unloadEvent.preventDefault.mock.calls.length > 0 || Exit.isFailure(refreshed)).toBe(
          true,
        );
        expect(showMessageBoxSync.mock.calls[0]?.[0]).toMatchObject({
          message: "Leave this page?",
          buttons: ["Leave", "Stay"],
        });

        // An unload the toolbar did not ask for, such as a viewer's or an agent's, shows no box here.
        showMessageBoxSync.mockClear();
        (preview.listeners.get("will-prevent-unload") as (event: typeof unloadEvent) => void)(
          unloadEvent,
        );
        expect(showMessageBoxSync).not.toHaveBeenCalled();

        // The refresh shortcut typed into the page reloads on its own path and asks too.
        const reloaded = Promise.withResolvers<void>();
        preview.reload.mockImplementationOnce(() => reloaded.resolve());
        (preview.listeners.get("before-input-event") as (event: never, input: never) => void)(
          { preventDefault: vi.fn() } as never,
          { type: "keyDown", key: "r", code: "KeyR", meta: true, control: false } as never,
        );
        yield* Effect.promise(() => reloaded.promise);
        (preview.listeners.get("will-prevent-unload") as (event: typeof unloadEvent) => void)(
          unloadEvent,
        );
        expect(showMessageBoxSync).toHaveBeenCalledTimes(1);
      }),
    ),
  );

  const makeAttachingGuest = (id: number) => {
    const listeners = new Map<string, () => void>();
    const attach = vi.fn();
    const detach = vi.fn();
    const sendCommand = vi.fn<(method: string, params?: unknown) => Promise<unknown>>(
      async () => undefined,
    );
    const detachListeners = new Set<(event: unknown, reason?: string) => void>();
    let chromiumDetaches = 0;
    let destroyed = false;
    const wc = {
      id,
      isDestroyed: () => destroyed,
      isDevToolsOpened: () => {
        if (destroyed) throw new TypeError("Object has been destroyed");
        return false;
      },
      getType: () => "webview",
      getURL: () => "http://localhost:5173/README.md",
      getTitle: () => "README.md",
      isLoadingMainFrame: () => true,
      getZoomFactor: () => 1,
      setZoomFactor: vi.fn(),
      setAudioMuted: vi.fn(),
      isCurrentlyAudible: () => false,
      on: vi.fn(),
      off: vi.fn(),
      once: (event: string, listener: () => void) => {
        listeners.set(event, listener);
      },
      ipc: { on: vi.fn(), off: vi.fn() },
      send: webviewSend,
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
      setIgnoreMenuShortcuts: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      debugger: {
        isAttached: () => attach.mock.calls.length > detach.mock.calls.length + chromiumDetaches,
        attach,
        detach,
        sendCommand,
        on: (event: string, listener: (event: unknown, reason?: string) => void) => {
          if (event === "detach") detachListeners.add(listener);
        },
        off: (event: string, listener: (event: unknown, reason?: string) => void) => {
          if (event === "detach") detachListeners.delete(listener);
        },
      },
    };
    /** Chromium dropping the debugger without a detach() call (Electron emits "target closed"). */
    const chromiumDetach = (reason = "target closed") => {
      chromiumDetaches += 1;
      // Snapshot like an EventEmitter, so a listener added during emit waits for the next one.
      for (const listener of Array.from(detachListeners)) listener({}, reason);
    };
    return {
      wc: wc as unknown as Electron.WebContents,
      attach,
      detach,
      sendCommand,
      chromiumDetach,
      detachListenerCount: () => detachListeners.size,
      destroy: () => {
        destroyed = true;
        listeners.get("destroyed")?.();
      },
    };
  };

  effectIt.effect(
    "releases a Chromium-detached debugger session without reattaching before destroy",
    () =>
      withManager((manager) =>
        Effect.gen(function* () {
          const guest = makeAttachingGuest(48);
          fromId.mockReturnValue(guest.wc);
          yield* manager.createTab("tab_detached");
          yield* manager.registerWebview("tab_detached", 48);
          yield* Effect.yieldNow;
          expect(guest.attach).toHaveBeenCalledTimes(1);
          expect(guest.detachListenerCount()).toBe(1);

          guest.chromiumDetach("target closed");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(guest.attach).toHaveBeenCalledTimes(1);
          expect(guest.detach).not.toHaveBeenCalled();
          expect(guest.detachListenerCount()).toBe(0);

          guest.destroy();
          yield* Effect.yieldNow;
          expect(guest.attach).toHaveBeenCalledTimes(1);
        }),
      ),
  );

  effectIt.effect("captures final pixels after warmup fails and paint readiness settles", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const paint = Promise.withResolvers<void>();
        const { capturePage, wc, capture } = yield* setupStill(manager, paint.promise);
        capturePage
          .mockRejectedValueOnce(new Error("UnknownVizError"))
          .mockRejectedValueOnce(new Error("UnknownVizError"))
          .mockRejectedValueOnce(new Error("UnknownVizError"))
          .mockResolvedValue(makeStillImage("final-png"));
        const fiber = yield* capture.pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust(300);
        expect(capturePage).toHaveBeenCalledTimes(3);
        expect(writeFile).not.toHaveBeenCalled();
        expect(wc.setBackgroundThrottling.mock.calls).toEqual([[false]]);
        paint.resolve();
        const artifact = yield* Fiber.join(fiber);
        expect(capturePage).toHaveBeenCalledTimes(4);
        expect(writeFile.mock.calls).toEqual([[artifact.path, Buffer.from("final-png")]]);
        expect(wc.setBackgroundThrottling.mock.calls).toEqual([[false], [true]]);
      }),
    ),
  );

  effectIt.effect("preserves both screenshots of the same site in the same millisecond", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const firstPng = Buffer.from("first-preview-png");
        const secondPng = Buffer.from("second-preview-png");
        const pngImage = (png: Buffer) => ({
          toPNG: () => png,
          toBitmap: () => Buffer.alloc(0),
          toJPEG: () => png,
          getSize: () => ({ width: 1280, height: 720 }),
        });
        const capturePage = vi
          .fn<() => Promise<ReturnType<typeof pngImage>>>()
          .mockResolvedValueOnce(pngImage(firstPng))
          .mockResolvedValueOnce(pngImage(firstPng))
          .mockResolvedValueOnce(pngImage(secondPng))
          .mockResolvedValueOnce(pngImage(secondPng));
        fromId.mockReturnValue(makeTestPreviewWebContents(capturePage));
        yield* manager.createTab("tab_1");
        yield* manager.registerWebview("tab_1", 42);
        const first = yield* manager.captureScreenshot("tab_1");
        const second = yield* manager.captureScreenshot("tab_1");

        expect(first.createdAt).toBe(second.createdAt);
        expect(first.id).not.toBe(second.id);
        expect(first.path).not.toBe(second.path);
        expect(first.id).toMatch(/^browser-screenshot-example-com-[a-z0-9]+-[0-9a-f]{8}$/);
        expect(second.id).toMatch(/^browser-screenshot-example-com-[a-z0-9]+-[0-9a-f]{8}$/);
        expect(writeFile.mock.calls).toEqual([
          [first.path, firstPng],
          [second.path, secondPng],
        ]);
      }),
    ),
  );

  effectIt.effect(
    "waits for paint before capturing and restores rendering after overlapping requests",
    () =>
      withManager((manager) =>
        Effect.gen(function* () {
          const paints = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
          const pendingPaints = paints.map((paint) => paint.promise);
          const { image, capturePage, wc, capture } = yield* setupStill(manager);
          holdStillImagePaint(wc, pendingPaints);
          const first = Promise.withResolvers<typeof image>();
          const second = Promise.withResolvers<typeof image>();
          capturePage
            .mockResolvedValueOnce(makeStillImage("discarded-warmup"))
            .mockResolvedValueOnce(makeStillImage("discarded-warmup"))
            .mockReturnValueOnce(first.promise)
            .mockReturnValueOnce(second.promise);
          const hostThrottling = vi.fn();
          yield* manager.setMainWindow({
            isDestroyed: () => false,
            once: vi.fn(),
            webContents: { setBackgroundThrottling: hostThrottling },
          } as never);
          const one = yield* capture.pipe(Effect.forkChild({ startImmediately: true }));
          const two = yield* capture.pipe(Effect.forkChild({ startImmediately: true }));
          yield* TestClock.adjust(0);
          expect(capturePage).toHaveBeenCalledTimes(2);
          expect(pendingPaints).toHaveLength(0);
          expect(writeFile).not.toHaveBeenCalled();
          expect(hostThrottling.mock.calls).toEqual([[false]]);
          expect(wc.setBackgroundThrottling.mock.calls).toEqual([[false]]);
          paints.forEach((paint) => paint.resolve());
          yield* TestClock.adjust(0);
          expect(capturePage).toHaveBeenCalledTimes(4);
          first.resolve(image);
          yield* Fiber.join(one);
          expect(wc.setBackgroundThrottling.mock.calls).toEqual([[false]]);
          second.resolve(image);
          yield* Fiber.join(two);
          const saved = writeFile.mock.calls.map(([, bytes]) => bytes);
          expect(saved).toEqual([image.toPNG(), image.toPNG()]);
          expect(hostThrottling.mock.calls).toEqual([[false], [true]]);
          expect(wc.setBackgroundThrottling.mock.calls).toEqual([[false], [true]]);
        }),
      ),
  );

  effectIt.effect("saves available pixels when paint readiness never settles", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const paint = Promise.withResolvers<void>();
        const { capturePage, wc, capture } = yield* setupStill(manager, paint.promise);
        const first = yield* Effect.exit(capture).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust(1_001);
        expect(Exit.isSuccess(yield* Fiber.join(first))).toBe(true);
        expect(capturePage).toHaveBeenCalledTimes(2);
        expect(writeFile.mock.calls.map((call) => call[1])).toEqual([Buffer.from("fresh-png")]);
        expect(wc.setBackgroundThrottling.mock.calls).toEqual([[false], [true]]);
      }),
    ),
  );

  effectIt.effect("tells the server when a tab it renders natively closes", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.DesktopBrowserHost;
      const serverTab = { threadId: "thread-1", tabId: "server-tab-1" };
      const lines = yield* Queue.unbounded<string>();
      yield* host.events.pipe(
        Stream.runForEach((line) => Queue.offer(lines, new TextDecoder().decode(line))),
        Effect.forkScoped,
      );
      const nextType = Queue.take(lines).pipe(
        Effect.map((line) => /"type":"(\w+)"/.exec(line)?.[1]),
      );
      const capturePage = vi.fn(async () => ({
        toPNG: () => Buffer.from("png"),
        toBitmap: () => Buffer.alloc(0),
        toJPEG: () => Buffer.from("jpeg"),
        getSize: () => ({ width: 100, height: 80 }),
      }));
      fromId.mockReturnValue(
        Object.assign(makeTestPreviewWebContents(capturePage, 42), {
          isDevToolsOpened: () => false,
          getUserAgent: () => "Electron",
        }),
      );
      const manager = yield* PreviewManager.PreviewManager;
      yield* manager.createTab("tab_1", { serverTab });
      yield* manager.registerWebview("tab_1", 42);
      expect(yield* nextType).toBe("attached");
      yield* manager.closeTab("tab_1");
      expect(yield* nextType).toBe("detached");
    }).pipe(Effect.provide(managerLayer())),
  );

  effectIt.effect(
    "asks the client to paint a navigated server tab while the agent captures it, and to size it for a viewer",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.DesktopBrowserHost;
        const serverTab = { threadId: "thread-1", tabId: "server-tab-1" };
        const windowThrottling = vi.fn<(enabled: boolean) => void>();
        const mainWebContents = Object.assign(makeTestHostWebContents(), {
          setBackgroundThrottling: windowThrottling,
        });
        const contents = Object.assign(
          makeTestPreviewWebContents(
            async () => {
              throw new Error("unused");
            },
            42,
            mainWebContents,
          ),
          {
            isDevToolsOpened: () => false,
            getUserAgent: () => "Electron",
            loadURL: vi.fn(async () => undefined),
          },
        );
        const screenshot = Promise.withResolvers<unknown>();
        contents.debugger.sendCommand = vi.fn((method: string) =>
          method === "Page.captureScreenshot" ? screenshot.promise : Promise.resolve(undefined),
        ) as unknown as typeof contents.debugger.sendCommand;
        fromId.mockReturnValue(contents);
        const manager = yield* PreviewManager.PreviewManager;
        yield* manager.setMainWindow({
          isDestroyed: () => false,
          once: vi.fn(),
          webContents: mainWebContents,
        } as never);
        const capturing = yield* Queue.unbounded<boolean>();
        const sizes = yield* Queue.unbounded<PreviewManager.PreviewTabState["viewerSize"]>();
        let size: PreviewManager.PreviewTabState["viewerSize"] = null;
        yield* manager.subscribeStateChanges((_tabId, state) =>
          Effect.gen(function* () {
            yield* Queue.offer(capturing, state.capturing);
            if (state.viewerSize !== size) yield* Queue.offer(sizes, (size = state.viewerSize));
          }),
        );
        const viewerSize = (next: PreviewManager.PreviewTabState["viewerSize"]) =>
          host.handleCommandLine(JSON.stringify({ type: "viewerSize", ...serverTab, size: next }));
        const attached = yield* Deferred.make<void>();
        yield* host.events.pipe(
          Stream.runForEach((line) =>
            new TextDecoder().decode(line).includes('"type":"attached"')
              ? Deferred.succeed(attached, undefined)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* manager.createTab("tab_1", { serverTab });
        yield* manager.registerWebview("tab_1", 42);
        yield* Deferred.await(attached);
        yield* viewerSize({ width: 1200, height: 900 });
        expect(yield* Queue.take(sizes)).toEqual({ width: 1200, height: 900 });
        // Navigating rebuilds the tab's state, which must keep the server tab it answers for.
        yield* manager.navigate("tab_1", "https://example.com/next");
        yield* Queue.clear(capturing);

        yield* host.handleCommandLine(
          JSON.stringify({
            type: "cdp",
            ...serverTab,
            message: JSON.stringify({
              id: 1,
              method: "Page.captureScreenshot",
              sessionId: "t3-preview-page",
            }),
          }),
        );
        expect(yield* Queue.take(capturing)).toBe(true);
        // A locked or covered window paints a guest it had hidden only while unthrottled.
        expect(windowThrottling.mock.calls).toEqual([[false]]);
        expect(contents.setBackgroundThrottling.mock.calls).toEqual([[false]]);
        yield* manager.setCaptureDrawn("tab_1", true);
        screenshot.resolve({ data: "" });
        expect(yield* Queue.take(capturing)).toBe(false);
        expect(windowThrottling.mock.calls).toEqual([[false], [true]]);
        expect(contents.setBackgroundThrottling.mock.calls).toEqual([[false], [true]]);
        // Navigating kept the size, so the next change is the next size.
        yield* viewerSize({ width: 1000, height: 700 });
        expect(yield* Queue.take(sizes)).toEqual({ width: 1000, height: 700 });
        yield* host.handleCommandLine(JSON.stringify({ type: "release", ...serverTab }));
        expect(yield* Queue.take(sizes)).toBeNull();
      }).pipe(Effect.provide(managerLayer())),
  );

  effectIt.effect(
    "opens a new-tab link in the background only when the agent's input led to it",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.DesktopBrowserHost;
        const serverTab = { threadId: "thread-1", tabId: "server-tab-1" };
        const contents = Object.assign(
          makeTestPreviewWebContents(async () => {
            throw new Error("unused");
          }, 42),
          {
            isDevToolsOpened: () => false,
            getUserAgent: () => "Electron",
            focusedFrame: null,
          },
        );
        fromId.mockReturnValue(contents);
        const manager = yield* PreviewManager.PreviewManager;
        const openLinks = yield* Queue.unbounded<boolean>();
        yield* manager.subscribeOpenLinks(({ background }) =>
          Queue.offer(openLinks, background).pipe(Effect.asVoid),
        );
        const attached = yield* Deferred.make<void>();
        yield* host.events.pipe(
          Stream.runForEach((line) =>
            new TextDecoder().decode(line).includes('"type":"attached"')
              ? Deferred.succeed(attached, undefined)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* manager.createTab("tab_1", { serverTab });
        yield* manager.registerWebview("tab_1", 42);
        yield* Deferred.await(attached);
        const openWindow = vi.mocked(contents.setWindowOpenHandler).mock.calls[0]![0];
        const openBlankLink = Effect.suspend(() => {
          openWindow({
            url: "https://example.com/next",
            disposition: "foreground-tab",
          } as Electron.HandlerDetails);
          return Queue.take(openLinks);
        });

        expect(yield* openBlankLink).toBe(false);

        yield* host.handleCommandLine(
          JSON.stringify({
            type: "cdp",
            ...serverTab,
            message: JSON.stringify({
              id: 1,
              method: "Runtime.evaluate",
              params: { expression: "document.querySelector('a').click()" },
              sessionId: "t3-preview-page",
            }),
          }),
        );
        expect(yield* openBlankLink).toBe(true);

        // A person clicking in the guest itself gives it a focused frame.
        Object.assign(contents, { focusedFrame: {} });
        expect(yield* openBlankLink).toBe(false);
      }).pipe(Effect.provide(managerLayer()), Effect.scoped),
  );

  effectIt.effect("reports early and subsequent load failures for the current guest", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.DesktopBrowserHost;
      const serverTab = { threadId: "thread-1", tabId: "server-tab-1" };
      const lines = yield* Queue.unbounded<string>();
      yield* host.events.pipe(
        Stream.runForEach((line) => Queue.offer(lines, new TextDecoder().decode(line))),
        Effect.forkScoped({ startImmediately: true }),
      );
      const makeGuest = (id: number) => {
        const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
        const wc = Object.assign(
          makeTestPreviewWebContents(
            async () => ({
              toJPEG: () => Buffer.from("jpeg"),
              getSize: () => ({ width: 100, height: 80 }),
            }),
            id,
          ),
          {
            isDevToolsOpened: () => false,
            getUserAgent: () => "Electron",
            once: vi.fn(),
            on: (event: string, listener: (...args: unknown[]) => void) => {
              listeners.set(event, [...(listeners.get(event) ?? []), listener]);
            },
          },
        );
        const emit = (event: string, ...args: unknown[]) => {
          for (const listener of listeners.get(event) ?? []) listener(...args);
        };
        return {
          wc,
          emit,
          fail: (url: string) =>
            emit("did-fail-load", {}, -202, "ERR_CERT_AUTHORITY_INVALID", url, true),
        };
      };
      const initial = makeGuest(42);
      const replacement = makeGuest(43);
      const manager = yield* PreviewManager.PreviewManager;
      const statuses: PreviewManager.PreviewNavStatus[] = [];
      yield* manager.subscribeStateChanges((_tabId, state) =>
        Effect.sync(() => {
          statuses.push(state.navStatus);
        }),
      );
      yield* manager.createTab("tab_1", { serverTab });
      yield* manager.prepareWebview(initial.wc);
      yield* manager.prepareWebview(replacement.wc);
      initial.fail("https://first.local/");
      initial.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
      initial.emit("did-start-loading");
      replacement.fail("https://second.local/");
      const failure = (url: string) => ({
        type: "loadFailed",
        ...serverTab,
        url,
        code: -202,
        description: "ERR_CERT_AUTHORITY_INVALID",
      });

      fromId.mockReturnValue(initial.wc);
      yield* manager.registerWebview("tab_1", 42);
      expect(JSON.parse(yield* Queue.take(lines))).toEqual({ type: "attached", ...serverTab });
      expect(JSON.parse(yield* Queue.take(lines))).toEqual(failure("https://first.local/"));

      fromId.mockReturnValue(replacement.wc);
      yield* manager.registerWebview("tab_1", 43);
      expect(JSON.parse(yield* Queue.take(lines))).toEqual({ type: "detached", ...serverTab });
      expect(JSON.parse(yield* Queue.take(lines))).toEqual({ type: "attached", ...serverTab });
      expect(JSON.parse(yield* Queue.take(lines))).toEqual(failure("https://second.local/"));

      // A callback queued by the old guest must not report a failure for its replacement.
      initial.fail("https://stale.local/");
      replacement.fail("https://current.local/");
      expect(JSON.parse(yield* Queue.take(lines))).toEqual(failure("https://current.local/"));
      expect(statuses).not.toContainEqual(expect.objectContaining({ url: "https://stale.local/" }));

      const retried = makeGuest(44);
      yield* manager.prepareWebview(retried.wc);
      retried.fail("https://retry.local/");
      retried.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      fromId.mockReturnValue(retried.wc);
      yield* manager.registerWebview("tab_1", 44);
      expect(JSON.parse(yield* Queue.take(lines))).toEqual({ type: "detached", ...serverTab });
      expect(JSON.parse(yield* Queue.take(lines))).toEqual({ type: "attached", ...serverTab });
      expect(statuses.at(-1)?.kind).toBe("Success");
    }).pipe(Effect.provide(managerLayer())),
  );

  effectIt.effect("keeps human ownership until the last input's idle deadline", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        let humanInput: ((input: unknown) => void) | undefined;
        const contents = makeTestPreviewWebContents(async () => ({
          toJPEG: () => Buffer.from("frame"),
          getSize: () => ({ width: 800, height: 600 }),
        }));
        contents.ipc.on = (channel, callback) => {
          if (channel === "preview:human-input")
            humanInput = (input) => callback({} as Electron.IpcMainEvent, input);
          return contents.ipc;
        };
        fromId.mockReturnValue(contents);
        yield* manager.createTab("tab_idle");
        yield* manager.registerWebview("tab_idle", 42);
        const controllers: string[] = [];
        yield* manager.subscribeStateChanges((_tabId, state) =>
          Effect.sync(() => {
            controllers.push(state.controller);
          }),
        );
        const press = () => humanInput?.({ kind: "key", key: "a", code: "KeyA" });
        press();
        yield* TestClock.adjust(500);
        press();
        yield* TestClock.adjust(749);
        expect(controllers).toEqual(["human"]);
        yield* TestClock.adjust(1);
        expect(controllers).toEqual(["human", "none"]);

        press();
        yield* TestClock.adjust(500);
        const staleInput = humanInput;
        const replacement = makeTestPreviewWebContents(
          async () => ({
            toJPEG: () => Buffer.from("frame"),
            getSize: () => ({ width: 800, height: 600 }),
          }),
          43,
        );
        replacement.ipc.on = contents.ipc.on;
        contents.isDestroyed = () => true;
        fromId.mockImplementation((id) => (id === 43 ? replacement : null));
        yield* manager.registerWebview("tab_idle", 43);
        expect(controllers.at(-1)).toBe("none");
        const count = controllers.length;
        staleInput?.({ kind: "key", key: "b", code: "KeyB" });
        yield* TestClock.adjust(750);
        expect(controllers).toHaveLength(count);
      }),
    ),
  );

  effectIt.effect("closes an initializing picture-in-picture without blocking later opens", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const capturePage = vi.fn(async () => ({
          toJPEG: () => Buffer.from("serialized-preview-frame"),
          getSize: () => ({ width: 1280, height: 720 }),
        }));
        fromId.mockReturnValue(makeTestPreviewWebContents(capturePage));
        const { pictureInPictureWindow: initializingWindow } = makeTestPictureInPictureWindow(
          () => new Promise<void>(() => {}),
        );
        const { pictureInPictureWindow: reopenedWindow } = makeTestPictureInPictureWindow();
        browserWindowConstructor
          .mockImplementationOnce(function () {
            return initializingWindow;
          })
          .mockImplementationOnce(function () {
            return reopenedWindow;
          });
        const states: PreviewManager.PreviewTabState[] = [];
        yield* manager.subscribeStateChanges((_tabId, state) =>
          Effect.sync(() => {
            states.push(state);
          }),
        );
        yield* manager.createTab("tab_concurrent_pip");
        yield* manager.registerWebview("tab_concurrent_pip", 42);

        const firstOpen = yield* manager
          .openPictureInPicture("tab_concurrent_pip")
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        const secondOpen = yield* manager
          .openPictureInPicture("tab_concurrent_pip")
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        const close = yield* manager
          .closePictureInPicture("tab_concurrent_pip")
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;

        expect(browserWindowConstructor).toHaveBeenCalledOnce();
        expect(initializingWindow.loadURL).toHaveBeenCalledOnce();
        expect(initializingWindow.close).toHaveBeenCalledOnce();
        const [firstOpenExit, secondOpenExit] = yield* Effect.all([
          Fiber.await(firstOpen),
          Fiber.await(secondOpen),
        ]);
        yield* Fiber.join(close);

        expect(Exit.hasInterrupts(firstOpenExit)).toBe(true);
        expect(Exit.hasInterrupts(secondOpenExit)).toBe(true);
        expect(initializingWindow.showInactive).not.toHaveBeenCalled();
        expect(capturePage).not.toHaveBeenCalled();
        expect(states.at(-1)?.pictureInPicture).toBe(false);

        yield* manager.openPictureInPicture("tab_concurrent_pip");

        expect(browserWindowConstructor).toHaveBeenCalledTimes(2);
        expect(reopenedWindow.showInactive).toHaveBeenCalledOnce();
        expect(capturePage).toHaveBeenCalledOnce();
        expect(states.at(-1)?.pictureInPicture).toBe(true);

        yield* manager.closePictureInPicture("tab_concurrent_pip");

        expect(browserWindowConstructor).toHaveBeenCalledTimes(2);
        expect(reopenedWindow.close).toHaveBeenCalledOnce();
        expect(states.at(-1)?.pictureInPicture).toBe(false);
        const capturesAfterClose = capturePage.mock.calls.length;
        yield* TestClock.adjust(200);
        expect(capturePage).toHaveBeenCalledTimes(capturesAfterClose);
      }),
    ),
  );

  describe("readArtifact", () => {
    const withArtifactManager = <A, E>(
      use: (
        manager: PreviewManager.PreviewManager["Service"],
        dir: string,
        fs: FileSystem.FileSystem,
      ) => Effect.Effect<A, E, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner>,
      wrapFileSystem: (fs: FileSystem.FileSystem) => FileSystem.FileSystem = (fs) => fs,
    ) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-preview-artifacts-test-" });
        return yield* Effect.gen(function* () {
          const manager = yield* PreviewManager.PreviewManager;
          return yield* use(manager, dir, fs);
        }).pipe(
          Effect.provide(
            managerLayer("darwin", {
              directory: `${dir}/artifacts`,
              fileSystem: wrapFileSystem(fs),
            }),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

    const failureOf = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.exit(effect).pipe(
        Effect.map((exit) => {
          expect(Exit.isFailure(exit)).toBe(true);
          return Exit.isFailure(exit)
            ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
            : undefined;
        }),
      );

    effectIt.effect("reads saved screenshots back by id, repeatedly", () =>
      withArtifactManager((manager) =>
        Effect.gen(function* () {
          const screenshot = yield* (yield* setupStill(manager)).capture;

          for (let read = 0; read < 2; read++) {
            expect(Buffer.from(yield* manager.readArtifact(screenshot.id, 1024)).toString()).toBe(
              "fresh-png",
            );
          }
          expect(yield* failureOf(manager.readArtifact(screenshot.path, 1024))).toMatchObject({
            _tag: "PreviewArtifactUnavailableError",
          });
        }),
      ),
    );

    effectIt.effect("refuses a saved capture replaced by a symlink or another file", () =>
      withArtifactManager((manager, dir, fs) =>
        Effect.gen(function* () {
          const { capture } = yield* setupStill(manager);
          const outside = `${dir}/outside`;
          yield* fs.makeDirectory(outside);
          // The link points at the saved file itself, so only refusing the link can reject it.
          const linked = yield* capture;
          yield* fs.rename(linked.path, `${dir}/saved-capture`);
          yield* fs.symlink(`${dir}/saved-capture`, linked.path);
          expect(yield* failureOf(manager.readArtifact(linked.id, 1024))).toMatchObject({
            _tag: "PreviewArtifactUnavailableError",
          });

          const moved = yield* capture;
          const name = moved.path.slice(moved.path.lastIndexOf("/") + 1);
          yield* fs.writeFileString(`${outside}/${name}`, "secret");
          yield* fs.rename(`${dir}/artifacts`, `${dir}/artifacts-old`);
          yield* fs.symlink(outside, `${dir}/artifacts`);
          expect(yield* failureOf(manager.readArtifact(moved.id, 1024))).toMatchObject({
            _tag: "PreviewArtifactUnavailableError",
          });
        }),
      ),
    );

    effectIt.effect(
      "rejects captures over the requested limit or the app ceiling before reading",
      () =>
        withArtifactManager((manager, _dir, fs) =>
          Effect.gen(function* () {
            const screenshot = yield* (yield* setupStill(manager)).capture;
            expect(yield* failureOf(manager.readArtifact(screenshot.id, 5))).toMatchObject({
              _tag: "PreviewArtifactTooLargeError",
              sizeBytes: 9,
              maxBytes: 5,
            });
            expect(yield* manager.readArtifact(screenshot.id, 9)).toHaveLength(9);

            yield* fs.truncate(screenshot.path, 50 * 1024 * 1024 + 1);
            expect(
              yield* failureOf(manager.readArtifact(screenshot.id, Number.MAX_SAFE_INTEGER)),
            ).toMatchObject({
              _tag: "PreviewArtifactTooLargeError",
              maxBytes: 50 * 1024 * 1024,
            });
          }),
        ),
    );
  });

  effectIt.effect("reveals only files inside the configured browser artifact directory", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        yield* manager.revealArtifact("/tmp/t3/dev/browser-artifacts/browser-screenshot-test.png");

        expect(showItemInFolder).toHaveBeenCalledWith(
          "/tmp/t3/dev/browser-artifacts/browser-screenshot-test.png",
        );
        const exit = yield* Effect.exit(manager.revealArtifact("/tmp/t3/dev/settings.json"));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isSuccess(exit)) return;
        const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
        expect(error).toMatchObject({
          _tag: "PreviewArtifactPathOutsideDirectoryError",
          artifactPath: "/tmp/t3/dev/settings.json",
          artifactDirectory: "/tmp/t3/dev/browser-artifacts",
        });
        expect("cause" in error).toBe(false);
      }),
    ),
  );
});
