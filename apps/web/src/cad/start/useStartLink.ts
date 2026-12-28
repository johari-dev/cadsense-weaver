import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type CadLink,
  type EnvironmentId,
  OnshapeSignedOutError,
  type ScopedProjectRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { newThreadId } from "../../lib/utils";
import { completeOnboarding } from "../../onboarding/firstRun";
import { useRightPanelStore } from "../../rightPanelStore";
import { waitForProject } from "../../state/entities";
import { useOnshapeStatus } from "../../state/onshape";
import { useAtomCommand } from "../../state/use-atom-command";
import { cadEnvironment } from "../panel/cadEnvironment";
import { startSlots } from "./startSlots";

type LinkTo<Tag extends CadLink["_tag"]> = Extract<CadLink, { readonly _tag: Tag }>;
type Tab = Omit<LinkTo<"tab">, "_tag">;
export type StartStep =
  | { readonly _tag: "idle" }
  | { readonly _tag: "reading" }
  /** Goes on by itself once somebody has signed in. */
  | { readonly _tag: "sign-in"; readonly closedEarly: boolean }
  /** It opens, and not quite as the user may think. */
  | { readonly _tag: "ask"; readonly tab: Tab }
  | { readonly _tag: "choose"; readonly link: LinkTo<"document"> }
  | { readonly _tag: "saved"; readonly link: LinkTo<"version"> }
  /** With `isOpen`, only the chat for it is still to come. */
  | { readonly _tag: "opening"; readonly name: string | null; readonly isOpen?: boolean }
  /** On the way to the chat. It is over in a moment, and nothing can come in between. */
  | { readonly _tag: "entering"; readonly name: string | null }
  | { readonly _tag: "failed"; readonly error: unknown; readonly landing?: Landing };
const IDLE: StartStep = { _tag: "idle" };
/** A CAD that is open on the server, and whose chat is not open yet. */
interface Landing {
  /** The one in the field that led to it. */
  readonly link: string;
  readonly projectRef: ScopedProjectRef;
  readonly threadId: ThreadId;
  readonly name: string | null;
}

const isSignedOut = Schema.is(OnshapeSignedOutError);

/** From a pasted link to a project with that CAD open, and a chat beside it. */
export function useStartLink(environmentId: EnvironmentId) {
  // Kept until it is open, also when the app is closed in between.
  const [text, saveText] = useLocalStorage("weaver:start-link:v1", "", Schema.String);
  /** The same at once, for what goes on in the render of the paste. */
  const link = useRef(text);
  const setText = (next: string) => {
    link.current = next.trim();
    saveText(next);
  };
  const [step, setStep] = useState<StartStep>(IDLE);
  const quiet = { reportFailure: false };
  const preload = useAtomCommand(cadEnvironment.preloadAssembly, quiet);
  const readLink = useAtomCommand(cadEnvironment.readLink, quiet);
  const openLink = useAtomCommand(cadEnvironment.openLink, quiet);
  const openNewThread = useNewThreadHandler();
  const status = useOnshapeStatus();
  /** What the user wants now. Whatever they wanted before ends, on the server too. */
  const wish = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a link must not open a chat once the user has left the screen
  useEffect(() => () => wish.current?.abort(), []);
  const begin = (next: StartStep) => {
    wish.current?.abort();
    const { signal } = (wish.current = new AbortController());
    setStep(next);
    return signal;
  };

  const failed = (result: AtomCommandResult<unknown, unknown> & { readonly _tag: "Failure" }) => {
    const error = squashAtomCommandFailure(result);
    setStep(
      isSignedOut(error)
        ? { _tag: "sign-in", closedEarly: false }
        : isAtomCommandInterrupted(result)
          ? IDLE
          : { _tag: "failed", error },
    );
  };

  const open = async ({ url, name }: { readonly url: string; readonly name: string | null }) => {
    const signal = begin({ _tag: "opening", name });
    const threadId = newThreadId();
    const opened = await openLink({ environmentId, input: { threadId, url, name } }, { signal });
    if (signal.aborted) return;
    if (opened._tag === "Failure") return failed(opened);
    const projectRef = scopeProjectRef(environmentId, opened.value.projectId);
    return land({ link: link.current, projectRef, threadId, name }, signal);
  };
  /** Into the chat with the CAD. */
  const land = async (landing: Landing, signal: AbortSignal) => {
    const { projectRef, threadId, name } = landing;
    try {
      await waitForProject(projectRef);
      if (signal.aborted) return;
      // Without it, the app only starts on this screen again.
      await completeOnboarding().catch(() => undefined);
      if (signal.aborted) return;
      useRightPanelStore.getState().open(scopeThreadRef(environmentId, threadId), "cad");
      setStep({ _tag: "entering", name });
      // Not afterwards, because this screen is gone by then.
      setText("");
      await openNewThread(projectRef, { replace: true, cad: { threadId, name } });
    } catch (error) {
      if (signal.aborted) return;
      setText(landing.link);
      setStep({ _tag: "failed", error, landing });
    }
  };

  const read = async (url: string) => {
    const signal = begin({ _tag: "reading" });
    void preload({ environmentId, input: { url } });
    const answer = await readLink({ environmentId, input: { url } }, { signal });
    if (signal.aborted) return;
    if (answer._tag === "Failure") return failed(answer);
    const found = answer.value;
    switch (found._tag) {
      case "document":
        return setStep({ _tag: "choose", link: found });
      case "version":
        return setStep({ _tag: "saved", link: found });
      case "tab":
        return choose(found);
    }
  };
  /** Opens it, or says first what would be different from what the user may expect. */
  const choose = (tab: Tab) =>
    tab.isViewOnly || tab.hasConfiguration ? void begin({ _tag: "ask", tab }) : open(tab);

  const signIn = async (url: string, before?: () => Promise<unknown>) => {
    const signal = begin({ _tag: "sign-in", closedEarly: false });
    await before?.();
    if (signal.aborted) return;
    // Brings the window to the front if it is open, and then waits for it too.
    const result = await startSlots.signIn();
    if (signal.aborted) return;
    if (result === "signed-in") return read(url);
    setStep({ _tag: "sign-in", closedEarly: result === "closed" });
  };

  /** Goes on until the CAD is open, or until it needs the user. */
  const start = async (typed: string) => {
    setText(typed);
    const url = typed.trim();
    if (url === "") return void begin(IDLE);
    if (status._tag === "signed-out") return void begin({ _tag: "sign-in", closedEarly: false });
    return status._tag === "signing-in" ? signIn(url) : read(url);
  };

  return {
    text,
    step,
    status,
    /** Only what is in the field. */
    edit: (next: string) => {
      begin(IDLE);
      setText(next);
    },
    start,
    choose,
    open,
    /** The same link again. If its CAD is open already, only the way into the chat. */
    again: async () => {
      if (step._tag !== "failed" || step.landing === undefined) return start(text);
      const { landing } = step;
      return land(landing, begin({ _tag: "opening", name: landing.name, isOpen: true }));
    },
    signIn: () => signIn(link.current),
    // After a failure the app is signed out too, and only could not delete what it saved.
    switchAccount: () => signIn(link.current, () => startSlots.signOut().catch(() => undefined)),
    /** The link stays in the field. */
    cancel: () => void begin(IDLE),
  };
}
export type StartLink = ReturnType<typeof useStartLink>;
