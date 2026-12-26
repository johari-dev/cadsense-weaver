import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { CadMilestoneId, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import { useRightPanelStore } from "../../rightPanelStore";

/** What the chat of a thread and its CAD panel tell each other. Threads can be open side by side. */
interface LookBack {
  /** What the chat asked for, until the panel has taken it over. */
  readonly asked: { readonly id: symbol; readonly milestoneId: CadMilestoneId } | null;
  /** The last one it asked for. */
  readonly latestId: CadMilestoneId | null;
  /** The one whose shape is on screen now, as the panel says. */
  readonly shownId: CadMilestoneId | null;
}
const NOTHING: LookBack = { asked: null, latestId: null, shownId: null };

const useStore = create<{
  readonly byThread: Readonly<Record<string, LookBack>>;
  /** What the messages say that these are the drafts from before, by their ids. */
  readonly messages: Readonly<Record<string, string>>;
}>(() => ({ byThread: {}, messages: {} }));

export const useLookBack = <A>(threadRef: ScopedThreadRef, select: (now: LookBack) => A) =>
  useStore(({ byThread }) => select(byThread[scopedThreadKey(threadRef)] ?? NOTHING));

/** The message that this is the draft from before, undefined for a milestone. */
export const useMessageAfter = () => {
  const messages = useStore((now) => now.messages);
  return (milestoneId: CadMilestoneId) => messages[milestoneId];
};

const change = (threadRef: ScopedThreadRef, next: Partial<LookBack>) => {
  const key = scopedThreadKey(threadRef);
  useStore.setState(({ byThread }) => ({
    byThread: { ...byThread, [key]: { ...(byThread[key] ?? NOTHING), ...next } },
  }));
};

/** Has the thread's panel open on the part as it was then. */
export function lookBack(
  threadRef: ScopedThreadRef,
  milestoneId: CadMilestoneId,
  /** What the message says, for a draft from before one. Null for a milestone. */
  message: string | null,
) {
  if (message !== null)
    useStore.setState(({ messages }) => ({ messages: { ...messages, [milestoneId]: message } }));
  change(threadRef, { asked: { id: Symbol(), milestoneId }, latestId: milestoneId });
  useRightPanelStore.getState().open(threadRef, "cad");
}

/** The panel has taken this one over, and must not again when it comes back. */
export const tookOver = (threadRef: ScopedThreadRef, id: symbol) => {
  const asked = useStore.getState().byThread[scopedThreadKey(threadRef)]?.asked;
  if (asked?.id === id) change(threadRef, { asked: null });
};

export const tellShown = (threadRef: ScopedThreadRef, shownId: CadMilestoneId | null) =>
  change(threadRef, { shownId });
