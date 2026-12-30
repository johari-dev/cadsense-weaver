import type { ScopedThreadRef } from "@t3tools/contracts";

import { selectActiveRightPanel, useRightPanelStore } from "../../rightPanelStore";

type CadPanel = typeof import("../panel/CadPanel").default;

let loaded: CadPanel | null = null;
let models: typeof import("./CadModelView") | undefined;

// A panel sliding closed keeps its canvas mounted until the transition finishes.
export function cadViewAtSend(thread: ScopedThreadRef) {
  if (selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, thread) !== "cad") return;
  return models?.viewAtSend(thread);
}

/** Also reads the newest stills into memory. */
export async function loadCadPanel() {
  const [module, store] = await Promise.all([
    import("../panel/CadPanel"),
    import("./CadModelView"),
  ]);
  models = store;
  loaded = module.default;
  return module;
}

/**
 * The panel, once its code is here. `React.lazy` would show its fallback even then, and React keeps a
 * fallback for 300 ms, in which the thread would have its text and no model.
 */
export const loadedCadPanel = () => loaded;

/** Readies a thread's CAD panel if that is what the thread opens on, until the returned release. */
export function prefetchOpenCadPanel(threadRef: ScopedThreadRef): () => void {
  if (selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, threadRef) !== "cad") {
    return () => {};
  }
  let released = false;
  let release = () => {};
  Promise.all([import("./prefetchCadPanel"), loadCadPanel()]).then(
    ([{ prefetchCadPanel }]) => {
      if (!released) release = prefetchCadPanel(threadRef);
    },
    // Opening the panel loads it again and reports why.
    () => {},
  );
  return () => {
    released = true;
    release();
  };
}

async function preload() {
  await loadCadPanel();
  await models?.warmUpCadViewer();
}

/** Readies the panel after startup for people who use it, so its first opening is instant too. */
export function startCadPanelPreload(): void {
  const threads = Object.values(useRightPanelStore.getState().byThreadKey);
  if (!threads.some(({ surfaces }) => surfaces.some(({ kind }) => kind === "cad"))) return;
  const whenIdle = window.requestIdleCallback ?? window.setTimeout;
  // If this fails, opening the panel tries again and reports why.
  whenIdle(() => void preload().catch(() => {}));
}
