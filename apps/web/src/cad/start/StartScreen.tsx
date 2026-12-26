import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveProviderInstanceDisplayName as agentName } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  BotIcon,
  BoxIcon,
  CheckIcon,
  FolderIcon,
  LinkIcon,
  MessageSquareDashedIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useId, useRef } from "react";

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
import { newThreadId } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { completeOnboarding } from "../../onboarding/firstRun";
import { useRightPanelStore } from "../../rightPanelStore";
import { useAtomCommand } from "../../state/use-atom-command";
import { CAD_ENABLED } from "../enabled";
import { cadEnvironment } from "../panel/cadEnvironment";
import { StartLinkCard } from "./StartLinkCard";
import { useStartLink } from "./useStartLink";

/** Only the desktop app can sign in to Onshape. */
export const CAN_START_FROM_LINK = CAD_ENABLED && isElectron;

/** Other text on the clipboard is not for this screen. */
const isForUs = (text: string) => /onshape\.com/i.test(text);

/** The first screen without a project, and what "New project" opens: paste a link, or start another way. */
export function StartScreen({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const link = useStartLink(environmentId);
  const field = useRef<HTMLInputElement>(null);
  const cardId = useId();
  const { step, text } = link;
  const isBusy = step._tag === "reading" || step._tag === "opening";

  const onPasteAnywhere = useEffectEvent((event: ClipboardEvent) => {
    const { target } = event;
    // Whatever has the text cursor gets it, such as the field itself or a dialog over this screen.
    if (target instanceof HTMLElement && target.closest("input, textarea, [contenteditable]")) return;
    const pasted = event.clipboardData?.getData("text/plain") ?? "";
    if (isForUs(pasted)) void link.start(pasted);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a paste with nothing focused goes to the document, outside this tree
  useEffect(() => {
    const { ownerDocument } = field.current!;
    ownerDocument.addEventListener("paste", onPasteAnywhere);
    return () => ownerDocument.removeEventListener("paste", onPasteAnywhere);
  }, []);

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`Home`)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("text/uri-list")) event.preventDefault();
      }}
      onDrop={(event) => {
        const dropped = event.dataTransfer.getData("text/uri-list");
        if (!isForUs(dropped)) return;
        event.preventDefault();
        void link.start(dropped);
      }}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {/* The desktop window only moves where CSS opts in, so keep a titlebar strip. */}
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto scrollbar-gutter-both">
          <div className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-3 px-6 pt-[26vh] pb-8">
            <h1 className="mb-3 text-center text-3xl font-semibold tracking-tight text-balance">
              <T>What should we work on?</T>
            </h1>
            <form
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                if (!isBusy) void link.start(text);
              }}
            >
              <InputGroup className="h-13 rounded-xl">
                <InputGroupAddon className="ps-4">
                  <LinkIcon aria-hidden />
                </InputGroupAddon>
                <InputGroupInput
                  ref={field}
                  type="url"
                  className="text-base"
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
                    if (isBusy || !isForUs(pasted)) return;
                    event.preventDefault();
                    void link.start(pasted);
                  }}
                />
                <InputGroupAddon align="inline-end" className="pe-3">
                  {text === "" ? (
                    <Kbd>{gt`Ctrl V`}</Kbd>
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
            <div id={cardId} aria-live="polite">
              <StartLinkCard link={link} />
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
  const { scratchEnvironmentId, openScratchProject, startScratchThread } = useScratchProject();
  const startPart = useAtomCommand(cadEnvironment.startPart, { reportFailure: false });
  const openNewThread = useNewThreadHandler();
  // Where a chat without a project goes, and so a part without one too.
  const canStartWithout = scratchEnvironmentId(environmentId) === environmentId;
  const startNewPart = async () => {
    const project = await openScratchProject(environmentId);
    if (project === null) return;
    const threadId = newThreadId();
    const started = await startPart({ environmentId, input: { threadId } });
    if (started._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not start a new part.` });
      return;
    }
    useRightPanelStore.getState().open(scopeThreadRef(environmentId, threadId), "cad");
    await completeOnboarding().catch(() => undefined);
    await openNewThread(scopeProjectRef(environmentId, project.id), {
      cad: { threadId, name: null },
    });
  };
  return (
    <div className="flex flex-wrap justify-center gap-1">
      {canStartWithout ? (
        <Button variant="ghost" onClick={() => void startNewPart()}>
          <BoxIcon />
          <T>New part</T>
        </Button>
      ) : null}
      <Button variant="ghost" onClick={() => openCommandPalette({ open: "add-project" })}>
        <FolderIcon />
        <T>Open a folder</T>
      </Button>
      {canStartWithout ? (
        <Button
          variant="ghost"
          onClick={() =>
            void completeOnboarding()
              .catch(() => undefined)
              .then(() => startScratchThread(environmentId))
          }
        >
          <MessageSquareDashedIcon />
          <T>Just chat</T>
        </Button>
      ) : null}
    </div>
  );
}

/** Which agents can be talked to. None is needed to open a CAD. */
function Agents({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const { checking, readyCount, firstClass, found } = useWelcomeAgents(environmentId);
  const messages = useMessages();
  void messages;
  if (checking && readyCount === 0) return <div className="h-14 shrink-0" />;
  const agents = [
    ...firstClass.map(({ provider, isReady }) => ({ provider, isReady })),
    ...found.map(({ provider, state }) => ({ provider, isReady: state === "ready" })),
  ];
  return (
    <div className="flex min-h-14 shrink-0 flex-wrap items-center justify-center gap-x-1 px-6 pb-3 text-sm text-muted-foreground">
      {readyCount === 0 ? (
        <>
          <BotIcon aria-hidden className="me-1 size-4" />
          <T>No agent yet. A CAD opens without one.</T>
          <Button
            size="xs"
            variant="outline"
            className="ms-3"
            render={<Link to="/welcome" search={{ agents: true }} />}
          >
            <T>Set up</T>
          </Button>
        </>
      ) : (
        agents.map(({ provider, isReady }) =>
          isReady ? (
            <span key={provider.instanceId} className="flex items-center gap-1.5 px-2">
              <CheckIcon aria-hidden className="size-4 text-success-foreground" />
              {agentName(provider)}
            </span>
          ) : (
            <Button
              key={provider.instanceId}
              size="sm"
              variant="ghost"
              className="text-muted-foreground"
              render={<Link to="/welcome" search={{ setup: provider.instanceId }} />}
            >
              <PlusIcon />
              {agentName(provider)}
            </Button>
          ),
        )
      )}
    </div>
  );
}
