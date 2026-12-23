import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect } from "react";

/** Focuses the composer as soon as it mounts for a thread. */
export function useFocusComposerOnThreadOpen(
  threadRef: ScopedThreadRef | null,
  root: HTMLElement | null,
  enabled: boolean,
  focusComposer: () => void,
) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the composer on thread entry
  useEffect(() => {
    if (!threadRef || !enabled || !root) return;
    // Keep focus on a sidebar rename input or the draft project picker trigger.
    const active = root.ownerDocument.activeElement;
    if (active?.matches("[data-sidebar-row] input, [data-draft-project-trigger]")) return;
    focusComposer();
  }, [threadRef, root, enabled, focusComposer]);
}
