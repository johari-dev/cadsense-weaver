import * as Schema from "effect/Schema";
import { useEffect } from "react";

import { getLocalStorageItem, useLocalStorage } from "../hooks/useLocalStorage";
import type { CadViewer } from "./viewer/cadViewerTypes";

/** Remembered on this device, for every thread. */
const CLAY_KEY = "t3code:cad-clay-view";

/** For a new viewer, so that its first picture already looks as the user left it. */
export function wantsClay() {
  try {
    return getLocalStorageItem(CLAY_KEY, Schema.Boolean) ?? false;
  } catch {
    return false;
  }
}

/** Whether models are drawn in one light material, and the way to change that. */
export function useClayView(viewer: CadViewer | null) {
  const setting = useLocalStorage(CLAY_KEY, false, Schema.Boolean, { keepRejected: true });
  const [isOn] = setting;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer draws outside React, and another window can change the setting too
  useEffect(() => viewer?.setClay(isOn), [viewer, isOn]);
  return setting;
}
