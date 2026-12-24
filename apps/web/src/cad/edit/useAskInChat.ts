import type { CadContextRecord, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { useComposerHandleContext } from "~/composerHandleContext";
import { useRightPanelSheetLayout } from "~/hooks/useRightPanelSheetLayout";
import { useRightPanelStore } from "~/rightPanelStore";

/**
 * Puts a chip for what the user points at in the chat box, where they send it themselves, and says
 * whether it could. Null where there is no chat box.
 */
export function useAskInChat(threadRef: ScopedThreadRef) {
  const composerRef = useComposerHandleContext();
  /** In a narrow window the panel lies over the chat. */
  const coversChat = useRightPanelSheetLayout();
  const gt = useGT();
  if (composerRef === null) return null;
  return (record: CadContextRecord, request = "") => {
    const isAdded = composerRef.current?.addContextAtEnd(record, request) ?? false;
    if (!isAdded) {
      toastManager.add({
        type: "error",
        title: gt`Unable to add to chat`,
        description: gt`If the chat box asks you a question, answer that first. Otherwise try again.`,
      });
      return false;
    }
    // Otherwise the panel hides the chat box, and the request would seem to be sent.
    const { close, setMaximized } = useRightPanelStore.getState();
    setMaximized(threadRef, false);
    if (coversChat) close(threadRef);
    return true;
  };
}
