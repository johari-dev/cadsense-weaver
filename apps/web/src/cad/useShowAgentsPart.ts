import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { resolveAppMcpToolId } from "@t3tools/shared/appMcpToolPresentation";
import { useEffect } from "react";

import { useComposerDraftStore } from "../composerDraftStore";
import { useOwnerWindow } from "../lib/ownerWindow";
import { isPreviewFocused } from "../lib/previewFocus";
import { useRightPanelStore } from "../rightPanelStore";

/** The tools with which an agent begins or changes a part. */
const CHANGES_PART: ReadonlySet<string | null> = new Set(["cad_start", "cad_edit"]);

/** Whether the agent has begun or changed a part since the user's last message. */
const hasChangedPart = ({ runs, visibleTurnItems }: ThreadStructure) => {
  const latest = runs.at(-1)?.id;
  // From the end, because a long chat has thousands of them.
  for (let at = visibleTurnItems.length - 1; at >= 0; at -= 1) {
    const { item } = visibleTurnItems[at]!;
    if (item.runId !== null && item.runId !== latest) return false;
    if (
      item.type === "dynamic_tool" &&
      item.status === "completed" &&
      CHANGES_PART.has(resolveAppMcpToolId(item.toolName))
    )
      return true;
  }
  return false;
};

/**
 * Opens the CAD tab when an agent makes a part in the chat on screen, once for each chat. The chat gets
 * narrower with it, so it waits while the user has text in the message box and the keyboard on it.
 */
export function useShowAgentsPart(options: {
  /** Null for a chat that has no panel beside it. */
  readonly threadRef: ScopedThreadRef | null;
  readonly projection: ThreadStructure | null;
}) {
  const { threadRef, projection } = options;
  const view = useOwnerWindow();
  const isDue = threadRef !== null && projection !== null && hasChangedPart(projection);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the agent works on the server, and where the user is only the page knows
  useEffect(() => {
    if (!isDue || threadRef === null) return;
    const page = view.document;
    const drafts = useComposerDraftStore;
    const open = () => {
      const isTyping =
        page.activeElement?.getAttribute("data-testid") === "composer-editor" &&
        Boolean(drafts.getState().getComposerDraft(threadRef)?.prompt);
      if (isTyping) return;
      stop();
      const isUserInPanel = isPreviewFocused(page);
      useRightPanelStore.getState().openCadOnce(threadRef, { isUserInPanel });
    };
    // While the focus moves, nothing has it.
    const left = () => void setTimeout(open);
    const unsubscribe = drafts.subscribe(open);
    page.addEventListener("focusout", left);
    const stop = () => {
      unsubscribe();
      page.removeEventListener("focusout", left);
    };
    open();
    return stop;
  }, [isDue, threadRef, view]);
}
