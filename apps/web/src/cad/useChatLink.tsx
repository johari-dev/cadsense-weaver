import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { BoxIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef } from "react";

import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import { Button } from "../components/ui/button";
import { useComposerDraftStore } from "../composerDraftStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { onshapeStatusAtom } from "../state/onshape";
import { useAtomCommand } from "../state/use-atom-command";
import { useEnvironmentQuery } from "../state/query";
import {
  decideOn,
  endLink,
  endWaitingLink,
  openBeside,
  reconsider,
  useDecidedLinks,
  useOpeningLink,
} from "./chatLinks";
import { cadEnvironment } from "./panel/cadEnvironment";
import { asOnshapeLink, onshapeLinksIn, useOpenStartLink } from "./start/startLink";

/** Opens it, unless Onshape's sign-in window closes and nobody is signed in: it must not go on after a later one. */
const openLink = (threadRef: ScopedThreadRef, url: string) => {
  const link = openBeside(threadRef, url);
  if (link === null) return;
  let isSigningIn = false;
  const stopWatching = appAtomRegistry.subscribe(
    onshapeStatusAtom,
    ({ _tag }) => {
      if (isSigningIn && _tag === "signed-out") endWaitingLink(threadRef, link);
      isSigningIn = _tag === "signing-in";
    },
    { immediate: true },
  );
  void link.opened.then(stopWatching);
};

/**
 * What a chat does with an Onshape link in its message: pasted into an empty chat, it opens beside it, and
 * otherwise a line above the message box offers to open it. The message is never changed, and neither is a
 * CAD that the chat has.
 */
export function useChatLink({
  chat,
  canAutoOpenCad,
  threadRef,
  prompt,
}: {
  /** Whether it has messages. Null where no link can be opened. */
  readonly chat: "empty" | "started" | null;
  readonly canAutoOpenCad: () => boolean;
  readonly threadRef: ScopedThreadRef;
  readonly prompt: string;
}): {
  readonly banner: ComposerBannerStackItem | null;
  /** To be called with everything that is about to be pasted as it is. */
  readonly onPaste: (text: string) => void;
} {
  const gt = useGT();
  const openStartLink = useOpenStartLink();
  const preload = useAtomCommand(cadEnvironment.preloadAssembly, { reportFailure: false });
  const opening = useOpeningLink(threadRef);
  const decided = useDecidedLinks(threadRef);
  const links = chat === null ? [] : onshapeLinksIn(prompt);
  const link = links.find((one) => !decided.includes(one));
  const hasCad = useHasCad(chat, threadRef, link !== undefined || opening !== null);
  const hasTab = useRightPanelStore(({ byThreadKey }) =>
    selectThreadRightPanelState(byThreadKey, threadRef).surfaces.some(({ kind }) => kind === "cad"),
  );
  const isInVain = opening !== null && (!hasTab || (opening.stop === null && hasCad === true));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the panel is outside this tree: its tab was closed, or it has another CAD by now, which the link must not replace after a sign-in
  useEffect(() => {
    if (isInVain) endLink(threadRef, opening, "stopped");
  }, [isInVain, opening, threadRef]);

  /** Nothing opens before the editor has it, because a new layout in between can lose what is being pasted. */
  const pasted = useRef<string | null>(null);
  const onPaste = (text: string) => {
    pasted.current = chat === null ? null : asOnshapeLink(text);
  };
  const onPasted = useEffectEvent(() => {
    const { current } = pasted;
    pasted.current = null;
    if (current === null || !links.includes(current)) return;
    if (appAtomRegistry.get(onshapeStatusAtom)._tag === "signed-in")
      void preload({ environmentId: threadRef.environmentId, input: { url: current } });
    reconsider(threadRef, current);
    if (chat === "empty" && hasCad === false && canAutoOpenCad()) openLink(threadRef, current);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the editor puts a paste into the message by itself, after everybody has heard of it
  useEffect(onPasted, [prompt]);
  const lineOf = (line: Pick<ComposerBannerStackItem, "title" | "actions">) => ({
    id: "onshape-link",
    variant: "default" as const,
    icon: <BoxIcon />,
    ...line,
  });

  if (chat !== null && opening !== null) {
    return {
      onPaste,
      banner: lineOf({
        title: gt`The link opens beside this chat`,
        actions: (
          <Button size="xs" variant="ghost" onClick={() => endLink(threadRef, opening, "stopped")}>
            {/* Whoever has deleted it wants a message without it, and the CAD all the same. */}
            {links.includes(opening.url) ? <T>Keep it as text</T> : <T>Cancel</T>}
          </Button>
        ),
      }),
    };
  }
  if (link === undefined || hasCad === null) return { onPaste, banner: null };
  return {
    onPaste,
    banner: {
      ...lineOf({
        title: gt`An Onshape link`,
        actions: (
          <>
            {hasCad ? null : (
              <Button size="xs" variant="outline" onClick={() => openLink(threadRef, link)}>
                <T>Open beside this chat</T>
              </Button>
            )}
            <Button
              size="xs"
              variant={hasCad ? "outline" : "ghost"}
              onClick={() => {
                decideOn(threadRef, link);
                void openStartLink(link);
              }}
            >
              <T>Open in a new project</T>
            </Button>
          </>
        ),
      }),
      dismissLabel: gt`Hide this. The link stays.`,
      onDismiss: () => decideOn(threadRef, link),
    },
  };
}

/** Whether the chat has a part or an assembly, or one is loading. Null while nobody has said. */
function useHasCad(chat: "empty" | "started" | null, threadRef: ScopedThreadRef, isAsked: boolean) {
  const { environmentId, threadId } = threadRef;
  const target = { environmentId, input: { threadId } };
  const asks = chat === "started" && isAsked;
  const part = useEnvironmentQuery(asks ? cadEnvironment.localCopy(target) : null).data;
  const assembly = useEnvironmentQuery(asks ? cadEnvironment.assembly(target) : null);
  // The app notes it on each chat without a message, so there it is known at once.
  const isInDraft = useComposerDraftStore(
    (store) => store.getDraftSessionByRef(threadRef)?.cad?.isThere === true,
  );
  if (chat !== "started") return isInDraft;
  if (part === null || !assembly.isSuccess) return null;
  return part.copy !== null || part.syncing || assembly.data !== null;
}
