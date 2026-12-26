import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type CadLink, type EnvironmentId, OnshapeSignedOutError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { newThreadId } from "../../lib/utils";
import { completeOnboarding } from "../../onboarding/firstRun";
import { useRightPanelStore } from "../../rightPanelStore";
import { waitForProject } from "../../state/entities";
import { openOnshapeSignIn, useOnshapeStatus } from "../../state/onshape";
import { useAtomCommand } from "../../state/use-atom-command";
import { cadEnvironment } from "../panel/cadEnvironment";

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
  | { readonly _tag: "opening"; readonly name: string | null }
  | { readonly _tag: "failed"; readonly error: unknown };
const IDLE: StartStep = { _tag: "idle" };

const isSignedOut = Schema.is(OnshapeSignedOutError);

/** From a pasted link to a project with that CAD open, and a chat beside it. */
export function useStartLink(environmentId: EnvironmentId) {
  // Kept until it is open, also when the app is closed in between.
  const [text, setText] = useLocalStorage("weaver:start-link:v1", "", Schema.String);
  const [step, setStep] = useState<StartStep>(IDLE);
  const quiet = { reportFailure: false };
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
    const opened = await openLink(
      { environmentId, input: { threadId, url, name } },
      { signal },
    );
    if (signal.aborted) return;
    if (opened._tag === "Failure") return failed(opened);
    const projectRef = scopeProjectRef(environmentId, opened.value.projectId);
    try {
      await waitForProject(projectRef);
      if (signal.aborted) return;
      setText("");
      useRightPanelStore.getState().open(scopeThreadRef(environmentId, threadId), "cad");
      // Without it, the app only starts on this screen again.
      await completeOnboarding().catch(() => undefined);
      await openNewThread(projectRef, { cad: { threadId, name } });
    } catch (error) {
      if (!signal.aborted) setStep({ _tag: "failed", error });
    }
  };

  const read = async (url: string) => {
    const signal = begin({ _tag: "reading" });
    const answer = await readLink({ environmentId, input: { url } }, { signal });
    if (signal.aborted) return;
    if (answer._tag === "Failure") return failed(answer);
    const link = answer.value;
    switch (link._tag) {
      case "document":
        return setStep({ _tag: "choose", link });
      case "version":
        return setStep({ _tag: "saved", link });
      case "tab":
        return choose(link);
    }
  };
  /** Opens it, or says first what would be different from what the user may expect. */
  const choose = (tab: Tab) =>
    tab.isViewOnly || tab.hasConfiguration ? void begin({ _tag: "ask", tab }) : open(tab);

  const signIn = async () => {
    const signal = begin({ _tag: "sign-in", closedEarly: false });
    const result = await openOnshapeSignIn();
    if (signal.aborted) return;
    if (result === "signed-in") return read(text.trim());
    setStep({ _tag: "sign-in", closedEarly: result === "closed" });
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
    /** Goes on until the CAD is open, or until it needs the user. */
    start: async (url: string) => {
      setText(url);
      if (url.trim() === "") return void begin(IDLE);
      if (status._tag === "signed-out") return void begin({ _tag: "sign-in", closedEarly: false });
      return read(url.trim());
    },
    choose,
    open,
    signIn,
    switchAccount: async () => {
      // The app is signed out by then, and only failed to delete what it saved.
      await window.desktopBridge?.signOutOfOnshape().catch(() => undefined);
      return signIn();
    },
    /** The link stays in the field. */
    cancel: () => void begin(IDLE),
  };
}
export type StartLink = ReturnType<typeof useStartLink>;
