export const HUMAN_INPUT_CHANNEL = "preview:human-input";
// Sent to the hosting <webview> element (ipc-message). The web app mirrors this
// literal in HostedBrowserWebview because it cannot import from the desktop app.
export const POINTER_DOWN_HOST_CHANNEL = "preview:pointer-down";
export const PAGE_UNHANDLED_SHORTCUT_CHANNEL = "preview:page-unhandled-shortcut";
export const THUMB_PRESS_CHANNEL = "preview:thumb-press";
export const PRIMARY_PASTE_DISABLED_ARGUMENT = "--cadsense-weaver-preview-primary-paste-disabled";

/** One still of a browser tab, drawn by its picture-in-picture window. */
export interface PictureInPictureFrame {
  readonly data: string;
  readonly width: number;
  readonly height: number;
}
