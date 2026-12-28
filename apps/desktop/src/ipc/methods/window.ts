import {
  CadFrameTiming,
  ContextMenuItemSchema,
  ContextMenuSource,
  DesktopAppBrandingSchema,
  DatabaseMigrationProgress,
  DesktopEnvironmentBootstrapSchema,
  DesktopMediaReadSchema,
  DesktopThemeSchema,
  PickFolderOptionsSchema,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type DesktopEnvironmentBootstrap,
} from "@t3tools/contracts";
import { PROJECT_FAVICON_EXTENSIONS } from "@t3tools/shared/projectFavicon";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Ref from "effect/Ref";
import * as DesktopState from "../../app/DesktopState.ts";

import * as DesktopBackendConfiguration from "../../backend/DesktopBackendConfiguration.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopClockFormat from "../../app/DesktopClockFormat.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopPrimaryPaste from "../../app/DesktopPrimaryPaste.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as ElectronMenu from "../../electron/ElectronMenu.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as ElectronTheme from "../../electron/ElectronTheme.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as Electron from "electron";
import { msg } from "gt-i18n";
import { m } from "../../i18n/messages.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
const ContextMenuPosition = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
});

const ContextMenuInput = Schema.Struct({
  items: Schema.Array(ContextMenuItemSchema),
  position: Schema.optionalKey(ContextMenuPosition),
  source: Schema.optionalKey(ContextMenuSource),
});

function toWebSocketBaseUrl(httpBaseUrl: URL): string {
  const url = new URL(httpBaseUrl.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

export const reportCadFrame = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REPORT_CAD_FRAME_CHANNEL,
  payload: CadFrameTiming,
  result: Schema.Void,
  handler: Effect.fn("desktop.cad.frame")(function* ({ fenceMs, frameEstimateMs }) {
    yield* Effect.annotateCurrentSpan({ fenceMs, frameEstimateMs });
  }),
});

export const getDatabaseMigrationProgress = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_DATABASE_MIGRATION_PROGRESS_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(DatabaseMigrationProgress),
  handler: Effect.fn("desktop.ipc.window.getDatabaseMigrationProgress")(function* () {
    const state = yield* DesktopState.DesktopState;
    return yield* Ref.get(state.databaseMigrationProgress);
  }),
});

export const getAppBranding = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_APP_BRANDING_CHANNEL,
  result: Schema.NullOr(DesktopAppBrandingSchema),
  handler: Effect.fn("desktop.ipc.window.getAppBranding")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    return environment.branding;
  }),
});

export const getSystemLocale = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_SYSTEM_LOCALE_CHANNEL,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.window.getSystemLocale")(function* () {
    const electronApp = yield* ElectronApp.ElectronApp;
    const clockFormat = yield* DesktopClockFormat.DesktopClockFormat;
    const locale = yield* electronApp.systemLocale;
    return clockFormat.hourCycle
      ? ElectronApp.toSystemLocaleTag(locale, clockFormat.hourCycle)
      : locale;
  }),
});

export const getPrimaryPasteEnabled = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_PRIMARY_PASTE_ENABLED_CHANNEL,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.getPrimaryPasteEnabled")(function* () {
    const primaryPaste = yield* DesktopPrimaryPaste.DesktopPrimaryPaste;
    return primaryPaste.enabled;
  }),
});

export const getPreferredSystemLanguages = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_PREFERRED_SYSTEM_LANGUAGES_CHANNEL,
  result: Schema.Array(Schema.String),
  handler: Effect.fn("desktop.ipc.window.getPreferredSystemLanguages")(function* () {
    const electronApp = yield* ElectronApp.ElectronApp;
    return yield* electronApp.preferredSystemLanguages;
  }),
});

export const getWindowFullscreenState = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_WINDOW_FULLSCREEN_STATE_CHANNEL,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.getWindowFullscreenState")(function* () {
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const window = yield* electronWindow.currentMainOrFirst;
    return Option.isSome(window) && window.value.isFullScreen();
  }),
});

export const flushLocalStorage = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.FLUSH_LOCAL_STORAGE_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.flushLocalStorage")(function* () {
    const window = yield* (yield* ElectronWindow.ElectronWindow).main;
    if (Option.isSome(window)) window.value.webContents.session.flushStorageData();
  }),
});

export const getLocalEnvironmentBootstraps = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL,
  result: Schema.Array(DesktopEnvironmentBootstrapSchema),
  // The renderer polls this even while idle. Skip tracing the call and its backend reads.
  trace: false,
  handler: Effect.fnUntraced(function* () {
    const pool = yield* DesktopBackendPool.DesktopBackendPool;
    const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
    const backend = yield* pool.primary;
    const config = yield* backend.currentConfig;
    if (Option.isNone(config)) return [];
    const { bootstrap, httpBaseUrl } = config.value;
    const { ready } = yield* backend.snapshot;
    return [
      {
        id: PRIMARY_LOCAL_ENVIRONMENT_ID,
        label: "Local environment",
        httpBaseUrl: httpBaseUrl.href,
        wsBaseUrl: toWebSocketBaseUrl(httpBaseUrl),
        // The renderer uses this token with httpBaseUrl once the backend has reported ready.
        // Use the current window's derived token; the launch config's token may be stale.
        ...(!ready
          ? {}
          : {
              bootstrapToken: bootstrap.desktopBootstrapSecret
                ? yield* configuration.currentBootstrapToken
                : bootstrap.desktopBootstrapToken,
            }),
      } satisfies DesktopEnvironmentBootstrap,
    ];
  }),
});

export const getLocalEnvironmentBearerToken = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_LOCAL_ENVIRONMENT_BEARER_TOKEN_CHANNEL,
  payload: Schema.Void,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.window.getLocalEnvironmentBearerToken")(function* () {
    const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
    return yield* localAuth.getBearerToken;
  }),
});

export const pickFolder = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PICK_FOLDER_CHANNEL,
  payload: Schema.UndefinedOr(PickFolderOptionsSchema),
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.window.pickFolder")(function* (options) {
    const dialog = yield* ElectronDialog.ElectronDialog;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const selectedPath = yield* dialog.pickFolder({
      owner: yield* electronWindow.focusedMainOrFirst,
      defaultPath: environment.resolvePickFolderDefaultPath(options),
    });
    return Option.getOrNull(selectedPath);
  }),
});

export const pickProjectFavicon = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PICK_PROJECT_FAVICON_CHANNEL,
  payload: Schema.UndefinedOr(Schema.String),
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.window.pickProjectFavicon")(function* (initialPath) {
    const dialog = yield* ElectronDialog.ElectronDialog;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const paths = yield* dialog.pickFiles({
      owner: yield* electronWindow.focusedMainOrFirst,
      defaultPath: Option.fromNullishOr(initialPath),
      multiple: false,
      filters: [
        {
          name: m(msg("Images")),
          extensions: PROJECT_FAVICON_EXTENSIONS.map((extension) => extension.slice(1)),
        },
      ],
    });
    return paths[0] ?? null;
  }),
});

export const setTheme = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_THEME_CHANNEL,
  payload: DesktopThemeSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.setTheme")(function* (theme) {
    const electronTheme = yield* ElectronTheme.ElectronTheme;
    yield* electronTheme.setSource(theme);
  }),
});

export const showContextMenu = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CONTEXT_MENU_CHANNEL,
  payload: ContextMenuInput,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.window.showContextMenu")(function* (input) {
    const electronMenu = yield* ElectronMenu.ElectronMenu;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const window = yield* electronWindow.focusedMainOrFirst;
    if (Option.isNone(window)) {
      return null;
    }

    const selectedItemId = yield* electronMenu.showContextMenu({
      window: window.value,
      items: input.items,
      position: Option.fromNullishOr(input.position),
      source: Option.fromNullishOr(input.source),
    });
    return Option.getOrNull(selectedItemId);
  }),
});

export const openExternal = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_EXTERNAL_CHANNEL,
  payload: Schema.String,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.openExternal")(function* (url) {
    const shell = yield* ElectronShell.ElectronShell;
    return yield* shell.openExternal(url);
  }),
});

const READ_MEDIA_MAX_BYTES = 256 * 1024 * 1024;

// No URL field: media URLs can carry signed query tokens.
class MediaReadError extends Schema.TaggedError<MediaReadError>()("MediaReadError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

// The renderer can display media it cannot fetch(); reading here keeps Save and Copy working for it.
export const readMedia = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.READ_MEDIA_CHANNEL,
  payload: Schema.String,
  result: Schema.NullOr(DesktopMediaReadSchema),
  handler: Effect.fn("desktop.ipc.window.readMedia")(function* (url, event) {
    const window = yield* (yield* ElectronWindow.ElectronWindow).main;
    if (
      event === undefined ||
      Option.isNone(window) ||
      window.value.webContents.id !== event.sender.id ||
      !/^https?:$/.test(URL.parse(url)?.protocol ?? "")
    ) {
      return null;
    }
    const session = window.value.webContents.session;
    return yield* Effect.tryPromise({
      try: async () => {
        // Like an <img>, send the session's cookies.
        const abort = new AbortController();
        const response = await session.fetch(url, {
          credentials: "include",
          signal: abort.signal,
        });
        const mimeType = response.headers.get("content-type") ?? "";
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          return { status: response.status, mimeType, data: new Uint8Array() };
        }
        // The whole body crosses IPC, so stop before a huge file can exhaust main-process memory.
        // Aborting closes the connection; cancelling the body alone leaves it open in session.fetch.
        const tooLarge = async () => {
          abort.abort();
          await response.body?.cancel().catch(() => undefined);
          return { status: 413, mimeType, data: new Uint8Array() };
        };
        const declared = Number(response.headers.get("content-length") ?? "");
        if (declared > READ_MEDIA_MAX_BYTES) return await tooLarge();
        // Fill one buffer of the declared size so the file is held once, not as chunks plus a copy.
        let buffer = Number.isSafeInteger(declared) && declared > 0 ? Buffer.alloc(declared) : null;
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of response.body) {
          if (size + chunk.byteLength > READ_MEDIA_MAX_BYTES) return await tooLarge();
          if (buffer && size + chunk.byteLength <= buffer.byteLength) {
            buffer.set(chunk, size);
          } else {
            // A decoded body can outgrow its Content-Length (gzip); collect the rest as chunks.
            if (buffer) chunks.push(buffer.subarray(0, size));
            buffer = null;
            chunks.push(chunk);
          }
          size += chunk.byteLength;
        }
        const data = buffer
          ? size === buffer.byteLength
            ? buffer
            : Buffer.from(buffer.subarray(0, size))
          : Buffer.concat(chunks, size);
        return { status: response.status, mimeType, data };
      },
      catch: (cause) => new MediaReadError({ message: "Could not read media.", cause }),
    }).pipe(Effect.orElseSucceed(() => null));
  }),
});

export const writeClipboardPng = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.WRITE_CLIPBOARD_PNG_CHANNEL,
  payload: Schema.Uint8Array,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.writeClipboardPng")(function* (png) {
    yield* Effect.promise(() =>
      Electron.clipboard.write([
        new Electron.ClipboardItem({
          "image/png": new Blob([Uint8Array.from(png)], { type: "image/png" }),
        }),
      ]),
    );
  }),
});

export const pasteAsText = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PASTE_AS_TEXT_CHANNEL,
  payload: Schema.UndefinedOr(Schema.String),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.pasteAsText")(function* (threadPopoutName, event) {
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const window = yield* electronWindow.main;
    if (
      event === undefined ||
      Option.isNone(window) ||
      window.value.isDestroyed() ||
      window.value.webContents.id !== event.sender.id
    ) {
      return;
    }
    // The app prepared one window for this paste: the main window, or the pop-out it names. The
    // keyboard can move while the request is on its way, and another window is not prepared.
    const target =
      threadPopoutName === undefined
        ? window
        : yield* (yield* DesktopWindow.DesktopWindow).threadPopout(threadPopoutName);
    const focused = Electron.webContents.getFocusedWebContents();
    if (
      focused &&
      !focused.isDestroyed() &&
      Option.isSome(target) &&
      Electron.BrowserWindow.fromWebContents(focused) === target.value
    ) {
      focused.paste();
    }
  }),
});

export const revealWindow = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REVEAL_WINDOW_CHANNEL,
  payload: Schema.Undefined,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.revealWindow")(function* (_input, event) {
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const window = yield* electronWindow.main;
    if (
      event === undefined ||
      Option.isNone(window) ||
      window.value.webContents.id !== event.sender.id
    ) {
      return;
    }
    yield* electronWindow.reveal(window.value);
  }),
});

export const allowThreadPopout = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.ALLOW_THREAD_POPOUT_CHANNEL,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.allowThreadPopout")(function* (name) {
    yield* (yield* DesktopWindow.DesktopWindow).allowThreadPopout(name);
  }),
});

export const revealThreadPopout = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REVEAL_THREAD_POPOUT_CHANNEL,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.revealThreadPopout")(function* (name) {
    yield* (yield* DesktopWindow.DesktopWindow).revealThreadPopout(name);
  }),
});

const htmlFullscreenStates = new WeakMap<
  Electron.BrowserWindow,
  { owned: boolean; leaving: boolean }
>();

const htmlFullscreenState = (window: Electron.BrowserWindow) => {
  const existing = htmlFullscreenStates.get(window);
  if (existing !== undefined) return existing;
  const state = { owned: false, leaving: false };
  window.on("leave-full-screen", () => {
    // Leaving OS fullscreen any other way, such as F11, hands the window back to the user.
    if (!state.leaving) state.owned = false;
    state.leaving = false;
  });
  htmlFullscreenStates.set(window, state);
  return state;
};

// The main window keeps HTML fullscreen inside itself so preview guests stay in their webview,
// so the app's own fullscreen elements, such as chat videos, take the screen here.
export const syncHtmlFullscreen = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SYNC_HTML_FULLSCREEN_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.syncHtmlFullscreen")(function* (fullscreen, event) {
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const main = yield* electronWindow.main;
    if (
      event === undefined ||
      Option.isNone(main) ||
      main.value.isDestroyed() ||
      main.value.webContents.id !== event.sender.id
    ) {
      return;
    }
    const window = main.value;
    const state = htmlFullscreenState(window);
    if (fullscreen) {
      // macOS reports fullscreen until its exit animation ends, and Electron queues the re-entry.
      if (state.owned || (window.isFullScreen() && !state.leaving)) return;
      state.owned = true;
      window.setFullScreen(true);
    } else if (state.owned) {
      state.owned = false;
      state.leaving = window.isFullScreen();
      window.setFullScreen(false);
    }
  }),
});
