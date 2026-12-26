import type { CadContextRecord, ScopedThreadRef } from "@t3tools/contracts";
import { useContext } from "react";
import { useGT } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import type { ChatComposerHandle } from "~/components/chat/ChatComposer";
import { useComposerHandleContext } from "~/composerHandleContext";
import { CadCoversChat } from "~/hooks/usePreviewPanelInlineSize";
import { useRightPanelStore } from "~/rightPanelStore";

/**
 * Lets `write` put something into the chat box, where the user sends it themselves, and says whether it could.
 * Null where there is no chat box.
 */
export function useWriteInChat(threadRef: ScopedThreadRef) {
  const composerRef = useComposerHandleContext();
  /** In a narrow window the panel lies over the chat. */
  const coversChat = useContext(CadCoversChat);
  const gt = useGT();
  if (composerRef === null) return null;
  return (write: (composer: ChatComposerHandle) => boolean) => {
    const composer = composerRef.current;
    if (composer === null || !write(composer)) {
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

/** Puts a chip there for what the user points at. */
export function useAskInChat(threadRef: ScopedThreadRef) {
  const write = useWriteInChat(threadRef);
  if (write === null) return null;
  return (record: CadContextRecord, request = "") =>
    write((composer) => composer.addContextAtEnd(record, request));
}
