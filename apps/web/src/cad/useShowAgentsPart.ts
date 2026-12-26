import type { CadRequestState, ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useEffect } from "react";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { useOwnerWindow } from "../lib/ownerWindow";
import { isPreviewFocused } from "../lib/previewFocus";
import { isInSideChatPane } from "../lib/sideChatPane";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { useEnvironmentQuerySelector } from "../state/query";
import { cadEnvironment } from "./panel/cadEnvironment";

/** Whether something is in the part because of a message, which only an agent does. */
const hasAgentsWork = (
  requests: AsyncResult.AsyncResult<ReadonlyArray<CadRequestState>, unknown>,
) => AsyncResult.getOrElse(requests, () => []).some(({ isInDraft }) => isInDraft);

/**
 * Opens the CAD tab when an agent has made or changed a part in the chat on screen, once for each chat. The
 * chat gets narrower with it, so it waits while the user has text in the message box and the keyboard on it.
 */
export function useShowAgentsPart(options: {
  /** Null while there is no panel beside this chat, or somebody else is in front of it. */
  readonly threadRef: ScopedThreadRef | null;
  /** Whether this window shows the panel, with whatever tab. */
  readonly isPanelVisible: boolean;
  /** What the message box writes to. */
  readonly draftTarget: ScopedThreadRef | DraftId;
}) {
  const { threadRef, isPanelVisible, draftTarget } = options;
  const view = useOwnerWindow();
  const hasSeen = useRightPanelStore(
    ({ byThreadKey }) => selectThreadRightPanelState(byThreadKey, threadRef).cadSeen === true,
  );
  const isDue = useEnvironmentQuerySelector(
    threadRef === null || hasSeen
      ? null
      : cadEnvironment.requests({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        }),
    hasAgentsWork,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the agent works on the server, and where the user is only the page knows
  useEffect(() => {
    if (!isDue || threadRef === null) return;
    const page = view.document;
    const drafts = useComposerDraftStore;
    const open = () => {
      const { activeElement } = page;
      const isTyping =
        activeElement?.getAttribute("data-testid") === "composer-editor" &&
        !isInSideChatPane(activeElement) &&
        Boolean(drafts.getState().getComposerDraft(draftTarget)?.prompt);
      if (isTyping) return;
      stop();
      useRightPanelStore
        .getState()
        .openCadOnce(threadRef, { isVisible: isPanelVisible, hasFocus: isPreviewFocused(page) });
    };
    // While the focus moves, nothing has it.
    let moving: ReturnType<typeof setTimeout> | undefined;
    const left = () => {
      clearTimeout(moving);
      moving = setTimeout(open);
    };
    const unsubscribe = drafts.subscribe(open);
    page.addEventListener("focusout", left);
    const stop = () => {
      clearTimeout(moving);
      unsubscribe();
      page.removeEventListener("focusout", left);
    };
    open();
    return stop;
  }, [isDue, threadRef, isPanelVisible, draftTarget, view]);
}
