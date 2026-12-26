import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PackagePlusIcon } from "lucide-react";
import { type RefObject, useEffect, useEffectEvent } from "react";

import { composerDraftHasNonPromptContent, useComposerDraftStore } from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { useRightPanelStore } from "../../rightPanelStore";
import { readThreadProjection, readThreadShell } from "../../state/entities";
import { HeaderButton } from "../CadToolRail";

/** As browsers copy an address, some of them without how it begins. */
const ONSHAPE_LINK = /^(https?:\/\/)?([\w-]+\.)*onshape\.com\/\S*$/i;

/** The chat that was opened last to paste a link, until its field is on screen. */
let waiting: string | null = null;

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
      useComposerDraftStore.getState().getDraftSessionByRef(threadRef) ??
      // One that was opened by its address can be on screen before the list has it.
      readThreadProjection(threadRef)?.thread;
    if (!chat) return;
    const { environmentId } = threadRef;
    const opened = await openNewThread(scopeProjectRef(environmentId, chat.projectId));
    if (opened === null) return;
    const next = scopeThreadRef(environmentId, opened.threadId);
    waiting = scopedThreadKey(next);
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

/**
 * Puts the cursor into the field for the link, once, in a chat that was opened to paste one. A link that
 * was pasted before the field was there went into the message, and comes along.
 */
export function useLinkFocus(
  threadRef: ScopedThreadRef,
  field: RefObject<HTMLInputElement | null>,
  onLink: (url: string) => void,
) {
  const takeOver = useEffectEvent(() => {
    if (waiting !== scopedThreadKey(threadRef)) return;
    waiting = null;
    const { getComposerDraft, setPrompt } = useComposerDraftStore.getState();
    const draft = getComposerDraft(threadRef);
    const message = draft?.prompt.trim() ?? "";
    const isLink = ONSHAPE_LINK.test(message);
    // Whoever writes a message by now goes on with it.
    if ((message !== "" && !isLink) || (draft && composerDraftHasNonPromptContent(draft))) return;
    field.current?.focus({ preventScroll: true });
    if (!isLink) return;
    setPrompt(threadRef, "");
    onLink(message);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the click was in another chat, and whoever made it pastes next
  useEffect(takeOver, []);
}
