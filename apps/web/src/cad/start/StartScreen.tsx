import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveProviderInstanceDisplayName as agentName } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ArrowRightIcon,
  BotIcon,
  BoxIcon,
  CheckIcon,
  FolderIcon,
  LinkIcon,
  MessageSquareDashedIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useEffectEvent, useId, useRef } from "react";

import { openCommandPalette } from "../../commandPaletteBus";
import { useWelcomeAgents } from "../../components/onboarding/WelcomePage";
import { Button } from "../../components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../../components/ui/input-group";
import { Kbd } from "../../components/ui/kbd";
import { SidebarInset } from "../../components/ui/sidebar";
import { toastManager } from "../../components/ui/toast";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import { isElectron } from "../../env";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useScratchProject } from "../../hooks/useScratchProject";
import { isMacPlatform, newThreadId } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { completeOnboarding } from "../../onboarding/firstRun";
import { welcomeAgentState } from "../../onboarding/welcomePage.logic";
import { useRightPanelStore } from "../../rightPanelStore";
import { useAtomCommand } from "../../state/use-atom-command";
import { cadEnvironment } from "../panel/cadEnvironment";
import { asOnshapeLink } from "./startLink";
import { useStartLink } from "./useStartLink";

/** Has the texts of the CAD panel, and with them all of it. Whoever pastes a link needs that next anyway. */
const StartLinkCard = lazy(() => import("./StartLinkCard"));

/** Other text on the clipboard is not for this screen. */
const isForUs = (text: string) => /onshape\.com/i.test(text);

/** The first screen without a project, and what "New project" opens: paste a link, or start another way. */
export function StartScreen({
  environmentId,
  handedOver,
}: {
  readonly environmentId: EnvironmentId;
  /** Opens at once. */
  readonly handedOver?: string | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const link = useStartLink(environmentId);
  const field = useRef<HTMLInputElement>(null);
  /** Also of a button that is gone, which the browser does not tell. */
  const hadFocus = useRef(false);
  const card = useRef<HTMLDivElement>(null);
  const cardId = useId();
  const { step, text } = link;
  const isEntering = step._tag === "entering";
  const isBusy = isEntering || step._tag === "reading" || step._tag === "opening";

  const onPasteAnywhere = useEffectEvent((event: ClipboardEvent) => {
    const { target } = event;
    // Whatever has the text cursor gets it, such as the field itself or a dialog over this screen.
    if (target instanceof HTMLElement && target.closest("input, textarea, [contenteditable]"))
      return;
    const pasted = event.clipboardData?.getData("text/plain") ?? "";
    if (isForUs(pasted) && !isEntering) void link.start(pasted);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a paste with nothing focused goes to the document, outside this tree
  useEffect(() => {
    const { ownerDocument } = field.current!;
    ownerDocument.addEventListener("paste", onPasteAnywhere);
    return () => ownerDocument.removeEventListener("paste", onPasteAnywhere);
  }, []);

  const onHandedOver = useEffectEvent((startLink: string) => {
    void link.start(startLink);
    // Or it would open again after a reload.
    void navigate({ to: "/new", replace: true, state: {} });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a link from the command palette or a drop comes with the page
  useEffect(() => {
    if (handedOver !== undefined) onHandedOver(handedOver);
  }, [handedOver]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the pressed button is gone with its card, which drops the browser's focus to the page
  useEffect(() => {
    const { activeElement, body } = field.current!.ownerDocument;
    if (!hadFocus.current || activeElement !== body) return;
    (step._tag === "idle" ? field : card).current?.focus({ preventScroll: true });
  }, [step._tag]);

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`Home`)}
      role="main"
      onFocus={() => (hadFocus.current = true)}
      onBlur={() => (hadFocus.current = false)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {/* The desktop window only moves where CSS opts in, so keep a titlebar strip. */}
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto scrollbar-gutter-both">
          <div className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-3 px-6 pt-24 pb-8 sm:pt-56">
            <h1 className="mb-3 text-center text-3xl font-semibold tracking-tight text-balance">
              <T>What should we work on?</T>
            </h1>
            <form
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                if (!isBusy) void link.again();
              }}
            >
              <InputGroup size="hero">
                <InputGroupAddon>
                  <LinkIcon aria-hidden />
                </InputGroupAddon>
                <InputGroupInput
                  ref={field}
                  type="url"
                  value={text}
                  readOnly={isBusy}
                  maxLength={2048}
                  aria-label={gt`Onshape link`}
                  aria-invalid={step._tag === "failed"}
                  aria-describedby={step._tag === "idle" ? undefined : cardId}
                  placeholder={gt`Paste an Onshape link`}
                  onChange={(event) => link.edit(event.target.value)}
                  onPaste={(event) => {
                    const pasted = event.clipboardData.getData("text/plain");
                    if (!isForUs(pasted)) return;
                    event.preventDefault();
                    if (!isEntering) void link.start(pasted);
                  }}
                />
                <InputGroupAddon align="inline-end">
                  {/* A pasted link goes on by itself. One that was typed, or is left from last time, does not. */}
                  {step._tag === "idle" && asOnshapeLink(text) !== null ? (
                    <Button type="submit" size="icon-sm" aria-label={gt`Open the link`}>
                      <ArrowRightIcon />
                    </Button>
                  ) : null}
                  {text === "" ? (
                    <Kbd>{isMacPlatform(navigator.platform) ? "⌘V" : "Ctrl V"}</Kbd>
                  ) : (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={gt`Remove the link`}
                      onClick={() => {
                        link.edit("");
                        field.current?.focus();
                      }}
                    >
                      <XIcon />
                    </Button>
                  )}
                </InputGroupAddon>
              </InputGroup>
            </form>
            <div id={cardId} ref={card} tabIndex={-1} aria-live="polite" className="outline-none">
              {step._tag === "idle" ? null : (
                <Suspense fallback={null}>
                  <StartLinkCard link={link} />
                </Suspense>
              )}
            </div>
            {step._tag === "idle" ? <OtherWays environmentId={environmentId} /> : null}
          </div>
          <Agents environmentId={environmentId} />
        </div>
      </div>
    </SidebarInset>
  );
}

function OtherWays({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const { scratchEnvironmentId, openScratchProject } = useScratchProject();
  const startPart = useAtomCommand(cadEnvironment.startPart, { reportFailure: false });
  const openNewThread = useNewThreadHandler();
  const chatEnvironmentId = scratchEnvironmentId(environmentId);
  /** The user has pasted a link meanwhile, or left the screen. */
  const isOver = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a slow start must not take the user away from what they went on to
  useEffect(() => {
    isOver.current = false;
    return () => void (isOver.current = true);
  }, []);
  const startChat = async (target: EnvironmentId) => {
    // It tells the user itself what went wrong.
    const project = await openScratchProject(target);
    if (project === null || isOver.current) return;
    await completeOnboarding().catch(() => undefined);
    if (isOver.current) return;
    await openNewThread(scopeProjectRef(target, project.id), { replace: true }).catch(
      () => void toastManager.add({ type: "error", title: gt`Could not start without a project` }),
    );
  };
  const startNewPart = async () => {
    const project = await openScratchProject(environmentId);
    if (project === null || isOver.current) return;
    const threadId = newThreadId();
    const started = await startPart({ environmentId, input: { threadId } });
    if (isOver.current) return;
    const tellFailure = () =>
      void toastManager.add({ type: "error", title: gt`Could not start a new part.` });
    if (started._tag === "Failure") return tellFailure();
    await completeOnboarding().catch(() => undefined);
    if (isOver.current) return;
    useRightPanelStore.getState().open(scopeThreadRef(environmentId, threadId), "cad");
    await openNewThread(scopeProjectRef(environmentId, project.id), {
      replace: true,
      cad: { threadId, name: null },
    }).catch(tellFailure);
  };
  return (
    <div className="flex flex-wrap justify-center gap-1">
      {/* Only this computer has the CAD. */}
      {chatEnvironmentId === environmentId ? (
        <Button variant="ghost" onClick={() => void startNewPart()}>
          <BoxIcon />
          <T>New part</T>
        </Button>
      ) : null}
      <Button variant="ghost" onClick={() => openCommandPalette({ open: "add-project" })}>
        <FolderIcon />
        <T>Open a folder</T>
      </Button>
      {chatEnvironmentId !== null ? (
        <Button variant="ghost" onClick={() => void startChat(chatEnvironmentId)}>
          <MessageSquareDashedIcon />
          <T>Just chat</T>
        </Button>
      ) : null}
    </div>
  );
}

/** Which agents can be talked to, and the way to the page that sets them up. None is needed to open a CAD. */
function Agents({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const { checking, readyCount, firstClass, found, serverConfig } = useWelcomeAgents(environmentId);
  const isReady = (provider: ServerProvider) =>
    welcomeAgentState(provider, serverConfig?.settings) === "ready";
  return (
    <div className="flex min-h-14 shrink-0 flex-wrap items-center justify-center gap-x-1 px-6 pb-3 text-sm text-muted-foreground">
      {readyCount > 0 ? (
        [...firstClass, ...found].map((provider) => (
          <Button
            key={provider.instanceId}
            size="sm"
            variant="ghost-muted"
            render={
              <Link
                to="/welcome"
                search={
                  // The page only guides through the setup of these.
                  !isReady(provider) && firstClass.includes(provider)
                    ? { setup: provider.instanceId }
                    : { agents: true }
                }
              />
            }
          >
            {isReady(provider) ? <CheckIcon className="text-success-foreground" /> : <PlusIcon />}
            {agentName(provider)}
          </Button>
        ))
      ) : (
        <>
          <BotIcon aria-hidden className="me-1 size-4" />
          {checking ? <T>Checking for agents…</T> : <T>No agent yet. A CAD opens without one.</T>}
          <Button
            size="xs"
            variant="outline"
            render={<Link to="/welcome" search={{ agents: true }} />}
          >
            <T>Set up</T>
          </Button>
        </>
      )}
    </div>
  );
}
