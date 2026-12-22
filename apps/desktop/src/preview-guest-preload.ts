// oxlint-disable effecttsgo/global-timers -- A sandboxed preload has no Effect runtime.
import { ipcRenderer } from "electron";

import {
  HUMAN_INPUT_CHANNEL,
  PAGE_UNHANDLED_SHORTCUT_CHANNEL,
  POINTER_DOWN_HOST_CHANNEL,
  PRIMARY_PASTE_DISABLED_ARGUMENT,
  THUMB_PRESS_CHANNEL,
} from "./preview/GuestProtocol.ts";

const reportHumanPointerInput = (event: PointerEvent): void => {
  if (!event.isTrusted) return;
  // The guest does not always take focus on a click, so the host's webview
  // `focus` event can't be relied on to dismiss open menus and popovers.
  ipcRenderer.sendToHost(POINTER_DOWN_HOST_CHANNEL);
  ipcRenderer.send(HUMAN_INPUT_CHANNEL);
};

const reportHumanKeyInput = (event: KeyboardEvent): void => {
  if (event.isTrusted) ipcRenderer.send(HUMAN_INPUT_CHANNEL);
};

window.addEventListener("pointerdown", reportHumanPointerInput, true);
window.addEventListener("keydown", reportHumanKeyInput, true);

// Capture runs before a page can stop the event; the task delay lets every page
// listener call preventDefault before the host is told the key went unhandled.
const reportUnhandledShortcut = (event: KeyboardEvent): void => {
  if (!event.isTrusted || event.repeat || event.isComposing) return;
  if (!event.metaKey && !event.ctrlKey && !event.altKey && !/^F\d{1,2}$/u.test(event.key)) return;
  setTimeout(() => {
    if (event.defaultPrevented) return;
    ipcRenderer.send(PAGE_UNHANDLED_SHORTCUT_CHANNEL, {
      key: event.key,
      code: event.code,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
    });
  }, 0);
};

window.addEventListener("keydown", reportUnhandledShortcut, true);

// Main keeps thumb-button presses from the page, so it reports them here instead.
ipcRenderer.on(THUMB_PRESS_CHANNEL, () => {
  // A press inside a frame is that frame's own input.
  if (document.querySelector("iframe:hover, frame:hover, object:hover, embed:hover")) return;
  ipcRenderer.sendToHost(POINTER_DOWN_HOST_CHANNEL);
  ipcRenderer.send(HUMAN_INPUT_CHANNEL);
});

// Electron hands webPreferences.additionalArguments to sandboxed preloads in process.argv.
if (process.argv.includes(PRIMARY_PASTE_DISABLED_ARGUMENT)) {
  // Same guard as the app preload: Blink pastes PRIMARY on an uncancelled middle mouseup.
  window.addEventListener(
    "mouseup",
    (event) => {
      if (event.button === 1) event.preventDefault();
    },
    true,
  );
}
