import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PackagePlusIcon } from "lucide-react";
import { type RefObject, useEffect } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { useRightPanelStore } from "../../rightPanelStore";
import { readThreadShell } from "../../state/entities";
import { HeaderButton } from "../CadToolRail";

/** The new chats whose field for the link has not been on screen yet. */
const waiting = new Set<string>();

/**
 * The way to another CAD while one is open. A chat has one, so it opens a new chat in the same project,
 * and this one keeps its part and what was changed in it.
 */
export function CadOpenAnother({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const openNewThread = useNewThreadHandler();
  // As for "New thread": a chat in a window of its own cannot open another one there.
  if (useOwnerWindow() !== window) return null;
  const open = async () => {
    const chat =
      readThreadShell(threadRef) ??
      useComposerDraftStore.getState().getDraftSessionByRef(threadRef);
    if (chat === null) return;
    const { environmentId, projectId } = chat;
    const opened = await openNewThread(scopeProjectRef(environmentId, projectId));
    if (opened === null) return;
    const next = scopeThreadRef(environmentId, opened.threadId);
    waiting.add(scopedThreadKey(next));
    useRightPanelStore.getState().open(next, "cad");
  };
  return (
    <HeaderButton
      icon={PackagePlusIcon}
      label={gt`Open another CAD in a new thread`}
      onClick={() => void open()}
    />
  );
}

/** Puts the cursor into the field for the link, once, in a chat that was opened to paste one. */
export function useLinkFocus(
  threadRef: ScopedThreadRef,
  field: RefObject<HTMLInputElement | null>,
) {
  const key = scopedThreadKey(threadRef);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the click was in another chat, and whoever made it pastes next
  useEffect(() => {
    if (waiting.delete(key)) field.current?.focus({ preventScroll: true });
  }, [key, field]);
}
