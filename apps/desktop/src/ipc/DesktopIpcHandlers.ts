import { startFileDrag } from "./methods/fileDrag.ts";
import * as Effect from "effect/Effect";

import { receiveProviderAuthCallback, cancelProviderAuthCallback } from "./methods/providerAuth.ts";
import * as DesktopIpc from "./DesktopIpc.ts";
import { installNotificationBadge } from "./methods/notificationBadge.ts";
import { getClientSettings, setClientSettings } from "./methods/clientSettings.ts";
import {
  flushLocalStorage,
  getAppBranding,
  getDatabaseMigrationProgress,
  reportCadFrame,
  getLocalEnvironmentBootstraps,
  getLocalEnvironmentBearerToken,
  getSystemLocale,
  getPreferredSystemLanguages,
  getPrimaryPasteEnabled,
  getWindowFullscreenState,
  openExternal,
  readMedia,
  writeClipboardPng,
  pasteAsText,
  revealWindow,
  allowThreadPopout,
  revealThreadPopout,
  pickFolder,
  pickProjectFavicon,
  setTheme,
  syncHtmlFullscreen,
  showContextMenu,
} from "./methods/window.ts";
import { openOnshapeSignIn, signOutOfOnshape } from "./methods/onshape.ts";
import * as PreviewIpc from "./methods/preview.ts";

export const installDesktopIpcHandlers = Effect.fn("desktop.ipc.installHandlers")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  yield* installNotificationBadge();
  yield* PreviewIpc.installPreviewEventForwarding();

  yield* ipc.handleSync(getAppBranding);
  yield* ipc.handle(getDatabaseMigrationProgress);
  yield* ipc.handle(reportCadFrame);
  yield* ipc.handleSync(getSystemLocale);
  yield* ipc.handleSync(getPreferredSystemLanguages);
  yield* ipc.handleSync(getPrimaryPasteEnabled);
  yield* ipc.handleSync(getWindowFullscreenState);
  yield* ipc.handleSync(getLocalEnvironmentBootstraps);
  yield* ipc.handle(getLocalEnvironmentBearerToken);

  yield* ipc.handle(startFileDrag);
  yield* ipc.handle(flushLocalStorage);
  yield* ipc.handle(getClientSettings);
  yield* ipc.handle(setClientSettings);

  yield* ipc.handle(pickFolder);
  yield* ipc.handle(pickProjectFavicon);
  yield* ipc.handle(setTheme);
  yield* ipc.handle(showContextMenu);
  yield* ipc.handle(openExternal);
  yield* ipc.handle(readMedia);
  yield* ipc.handle(writeClipboardPng);
  yield* ipc.handle(receiveProviderAuthCallback);
  yield* ipc.handle(cancelProviderAuthCallback);
  yield* ipc.handle(pasteAsText);
  yield* ipc.handle(revealWindow);
  yield* ipc.handle(allowThreadPopout);
  yield* ipc.handle(revealThreadPopout);
  yield* ipc.handle(syncHtmlFullscreen);
  yield* ipc.handle(openOnshapeSignIn);
  yield* ipc.handle(signOutOfOnshape);
  for (const previewMethod of PreviewIpc.methods) {
    // Explicit types preserve the error/service union of these heterogeneous preview methods.
    yield* ipc.handle<
      Effect.Error<ReturnType<(typeof PreviewIpc.methods)[number]["handler"]>>,
      Effect.Services<ReturnType<(typeof PreviewIpc.methods)[number]["handler"]>>
    >(previewMethod);
  }
});
