import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import { useRightPanelStore } from "../rightPanelStore";

/** An Onshape link from the message box, from the user's wish to open it beside the chat until that is over. */
export interface OpeningLink {
  readonly url: string;
  /** Null until the chat's CAD panel has begun with it, which waits for a sign-in. */
  readonly stop: (() => void) | null;
  /** Whether the CAD is there in the end. */
  readonly opened: Promise<boolean>;
  readonly end: (isOpen: boolean) => void;
}

/** By thread, for as long as the app runs. The link itself stays in the message, so a restart loses nothing. */
const useChatLinks = create<{
  readonly opening: Readonly<Record<string, OpeningLink>>;
  /** Links about which the user has decided, so that the chat says nothing of them any more. */
  readonly decided: Readonly<Record<string, ReadonlyArray<string>>>;
}>(() => ({ opening: {}, decided: {} }));

const NONE: ReadonlyArray<string> = [];

export const useOpeningLink = (threadRef: ScopedThreadRef): OpeningLink | null =>
  useChatLinks(({ opening }) => opening[scopedThreadKey(threadRef)] ?? null);
export const useDecidedLinks = (threadRef: ScopedThreadRef) =>
  useChatLinks(({ decided }) => decided[scopedThreadKey(threadRef)] ?? NONE);

export const decideOn = (threadRef: ScopedThreadRef, url: string) =>
  useChatLinks.setState(({ decided }) => {
    const key = scopedThreadKey(threadRef);
    return { decided: { ...decided, [key]: [...(decided[key] ?? NONE), url] } };
  });
/** Whoever pastes a link again wants something of it after all. */
export const reconsider = (threadRef: ScopedThreadRef, url: string) =>
  useChatLinks.setState(({ decided }) => {
    const key = scopedThreadKey(threadRef);
    return { decided: { ...decided, [key]: (decided[key] ?? NONE).filter((one) => one !== url) } };
  });

/**
 * Only for a chat without a CAD, which the server makes sure of. One that is on its way already stays, and so
 * does this link as text.
 */
export const openBeside = (threadRef: ScopedThreadRef, url: string) => {
  const key = scopedThreadKey(threadRef);
  if (useChatLinks.getState().opening[key]) return null;
  // Not as if the user had gone there: they write on, and a space would press a button of the panel.
  useRightPanelStore.getState().openInBackground(threadRef, "cad");
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const link: OpeningLink = { url, stop: null, opened: promise, end: resolve };
  useChatLinks.setState(({ opening }) => ({ opening: { ...opening, [key]: link } }));
  return link;
};

/** For the panel, which then opens it. False when somebody else has, or nobody wants it any more. */
export const takeLink = (threadRef: ScopedThreadRef, link: OpeningLink, stop: () => void) => {
  const key = scopedThreadKey(threadRef);
  if (useChatLinks.getState().opening[key] !== link) return false;
  useChatLinks.setState(({ opening }) => ({ opening: { ...opening, [key]: { ...link, stop } } }));
  return true;
};

/** After a failure the panel says why, and the chat offers both ways again. */
export const endLink = (
  threadRef: ScopedThreadRef,
  { opened }: OpeningLink,
  how: "open" | "stopped" | "failed",
) => {
  const key = scopedThreadKey(threadRef);
  const { [key]: link, ...opening } = useChatLinks.getState().opening;
  if (link?.opened !== opened) return;
  link.end(how === "open");
  useChatLinks.setState({ opening });
  if (how !== "failed") decideOn(threadRef, link.url);
  if (how === "stopped") link.stop?.();
};

/** For whoever gives up what is on its way in this chat, wherever they do that. */
export const stopLink = (threadRef: ScopedThreadRef) => {
  const link = useChatLinks.getState().opening[scopedThreadKey(threadRef)];
  if (link !== undefined) endLink(threadRef, link, "stopped");
};
/** Nobody has signed in for it. */
export const endWaitingLink = (threadRef: ScopedThreadRef, link: OpeningLink) => {
  if (useChatLinks.getState().opening[scopedThreadKey(threadRef)] === link)
    endLink(threadRef, link, "failed");
};

/**
 * For a message that would go before the CAD is there. Null when none is on its way. By the key of the thread,
 * because one thread has several drafts: the first message, the next one, and each queued one that is edited.
 */
export const cadOnItsWay = (threadKey: string) =>
  useChatLinks.getState().opening[threadKey]?.opened ?? null;
export const useIsCadOnItsWay = (threadKey: string) =>
  useChatLinks(({ opening }) => opening[threadKey] !== undefined);
export const watchChatLinks = (onChange: () => void) => useChatLinks.subscribe(onChange);
