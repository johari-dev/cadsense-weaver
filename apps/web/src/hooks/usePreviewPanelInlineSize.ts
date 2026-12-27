import { createContext, useState, useSyncExternalStore } from "react";

import { type ResizableWidthHandlers, useResizableWidth } from "./useResizableWidth";
import { observeResize } from "../lib/observeResize";

export interface PreviewPanelInlineSize {
  readonly width: number;
  readonly handlers: ResizableWidthHandlers;
  /** Ref-callback body for the panel host: measures the row the panel shares. */
  readonly observeRow: (host: HTMLElement) => () => void;
}

const PREVIEW_PANEL_WIDTH_STORAGE_KEY = "t3code:preview-panel-width";
const PREVIEW_PANEL_MIN_WIDTH = 360;
const PREVIEW_PANEL_MAX_WIDTH_FRACTION = 0.7;
/** Below this, the sibling chat column's composer overflows. */
const SIBLING_COLUMN_MIN_WIDTH = 360;
const PREVIEW_PANEL_DEFAULT_WIDTH = 540;

// A wide sidebar can leave too little room even above the window's sheet breakpoint.
export const CadCoversChat = createContext(false);

export function hasRoomForSplit(row: HTMLElement | null) {
  return row === null || row.clientWidth >= PREVIEW_PANEL_MIN_WIDTH + SIBLING_COLUMN_MIN_WIDTH;
}

export function useRoomForSplit(row: HTMLElement | null) {
  return useSyncExternalStore(
    (notify) => (row ? observeResize(row, notify) : () => {}),
    () => hasRoomForSplit(row),
    () => true,
  );
}

export function usePreviewPanelInlineSize(
  options: {
    readonly enabled?: boolean | undefined;
    readonly widthStorageKey?: string | undefined;
    readonly defaultWidth?: number | "half" | undefined;
    readonly container?: HTMLElement | null | undefined;
  } = {},
): PreviewPanelInlineSize {
  const enabled = options.enabled ?? true;
  const container = options.container;
  const [maxWidth, setMaxWidth] = useState(() =>
    getPreviewPanelMaxWidth(typeof window === "undefined" ? 1280 : window.innerWidth),
  );
  const { defaultWidth = PREVIEW_PANEL_DEFAULT_WIDTH } = options;
  const [halfWidth, setHalfWidth] = useState(() =>
    defaultWidth === "half" && container ? container.clientWidth / 2 : PREVIEW_PANEL_DEFAULT_WIDTH,
  );
  const { width, handlers, resetWidth } = useResizableWidth({
    storageKey: options.widthStorageKey ?? PREVIEW_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth: defaultWidth === "half" ? halfWidth : defaultWidth,
    legacyDefaultWidth: PREVIEW_PANEL_DEFAULT_WIDTH,
    minWidth: PREVIEW_PANEL_MIN_WIDTH,
    maxWidth,
    edge: "left",
  });
  const observeRow = (host: HTMLElement) => {
    const row = container ?? (enabled ? host.parentElement : null) ?? null;
    // The panel's own window: a thread pop-out has its own width.
    const view = host.ownerDocument.defaultView ?? window;
    // Ref callbacks run before paint, so the width is clamped without an over-wide
    // flash on mount. Measure the row after the sidebar has taken its share.
    const measure = () => {
      const rowWidth = row?.clientWidth;
      setMaxWidth(getPreviewPanelMaxWidth(view.innerWidth, rowWidth));
      if (defaultWidth === "half" && rowWidth) setHalfWidth(rowWidth / 2);
    };
    measure();
    let frame = 0;
    const onResize = () => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    view.addEventListener("resize", onResize);
    const stopObserving = row ? observeResize(row, measure) : undefined;
    return () => {
      view.removeEventListener("resize", onResize);
      if (frame !== 0) window.cancelAnimationFrame(frame);
      stopObserving?.();
    };
  };
  return {
    width,
    handlers: defaultWidth === "half" ? { ...handlers, onDoubleClick: resetWidth } : handlers,
    observeRow,
  };
}

function getPreviewPanelMaxWidth(viewportWidth: number, containerWidth?: number): number {
  const fractionCap = Math.floor(viewportWidth * PREVIEW_PANEL_MAX_WIDTH_FRACTION);
  const containerCap =
    containerWidth === undefined ? Infinity : Math.floor(containerWidth) - SIBLING_COLUMN_MIN_WIDTH;
  // Keep max >= min; an inverted clamp would overwrite the saved width on drag end.
  return Math.max(PREVIEW_PANEL_MIN_WIDTH, Math.min(fractionCap, containerCap));
}
