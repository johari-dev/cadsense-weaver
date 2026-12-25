import * as Schema from "effect/Schema";

import {
  getLocalStorageItem,
  subscribeLocalStorageKey,
  useLocalStorage,
} from "../hooks/useLocalStorage";
import type { CadViewer } from "./viewer/cadViewerTypes";

/** Whether models are drawn in one light material. Remembered on this device, for every thread. */
const CLAY_KEY = "t3code:cad-clay-view";

export const useClayView = () =>
  useLocalStorage(CLAY_KEY, false, Schema.Boolean, { keepRejected: true });

/**
 * Keeps a viewer in the look the user chose for as long as it lives, also while no panel shows it and
 * when another window changes it. So a picture never starts out in the other look.
 */
export function followClayView(viewer: CadViewer) {
  const follow = () => {
    let isOn = false;
    try {
      isOn = getLocalStorageItem(CLAY_KEY, Schema.Boolean) ?? false;
    } catch {
      // Not readable, so as if it had never been chosen.
    }
    viewer.setClay(isOn);
  };
  follow();
  viewer.onLost(subscribeLocalStorageKey(CLAY_KEY, follow));
}
