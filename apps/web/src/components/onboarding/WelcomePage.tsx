import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ScopedProjectRef,
  ServerConfig,
  ServerProvider,
} from "@t3tools/contracts";
import { AuthProvidersManageScope } from "@t3tools/contracts";
import { vendorCliInstallCommand } from "@t3tools/shared/vendorCliInstall";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  findProjectByPath,
  inferProjectTitleFromPath,
} from "@t3tools/client-runtime/state/projects";
import { resolveProviderInstanceDisplayName as agentName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { Link, useBlocker } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { ChevronDownIcon, FolderIcon, PlusIcon } from "lucide-react";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { CAD_ENABLED } from "../../cad/enabled";
import { isElectron } from "../../env";
import { usePersistEnvironmentProviderInstanceMutation } from "../../hooks/useSettings";
import { ensureLocalApi } from "../../localApi";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { completeOnboarding } from "../../onboarding/firstRun";
import { resolveOnboardingProviderLoginCommand } from "../../onboarding/providerReadiness.logic";
import {
  groupWelcomeAgents,
  isBrokenVersion,
  isFirstClassAgentDriver,
  turnedOnInstance,
  welcomeAgentState,
} from "../../onboarding/welcomePage.logic";
import {
  openSetupAgent,
  setUpInstance,
  welcomeSetupStep,
} from "../../onboarding/welcomeSetup.logic";
import { cn, newProjectId } from "../../lib/utils";
import { readProjects, waitForProject } from "../../state/entities";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { projectEnvironment } from "../../state/projects";
import { environmentProvidersIgnoringCheckedAtAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { getProviderSummary } from "../settings/providerStatus";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  AgentRowLayout,
  ReadyMark,
  RowIcon,
  SetupAgentRow,
  useWelcomeSetup,
} from "./WelcomeAgentSetup";
import { OnshapeLaterNote, OnshapeWelcomeRow } from "./OnshapeSignIn";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

/** First-run page: get one agent installed and signed in, then pick a project folder. */
export function WelcomePage({
  environmentId,
  onDone,
  setupInstanceId,
}: {
  readonly environmentId: EnvironmentId;
  readonly onDone: (projectRef?: ScopedProjectRef) => void | Promise<void>;
  // An agent to start setting up on arrival, such as from a chat banner's Set up button.
  readonly setupInstanceId?: ProviderInstanceId | undefined;
}) {
  const gt = useGT();
  const { readyCount } = useWelcomeAgents(environmentId);
  const agentReady = readyCount > 0;
  const [folder, setFolder] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const addProjectFolder = useAddProjectFolder(environmentId);
  // True from Start until the landing; leaving earlier would drop the project or the landing.
  const holdPageRef = useRef(false);
  useBlocker({
    shouldBlockFn: () => {
      if (!holdPageRef.current) return false;
      toastManager.add({
        id: "welcome-finishing",
        type: "info",
        title: gt`Finishing setup`,
        description: gt`One moment.`,
      });
      return true;
    },
    // Electron cancels a quit silently when unload is blocked.
    enableBeforeUnload: false,
  });
  const start = async () => {
    if (starting) return;
    setStarting(true);
    holdPageRef.current = true;
    const finish = async () => {
      const projectRef = folder === null ? undefined : await addProjectFolder(folder);
      if (projectRef === null) return;
      await completeOnboarding();
      // Release before onDone so its own navigation is not blocked.
      holdPageRef.current = false;
      await onDone(projectRef);
    };
    await finish()
      .catch(() => {
        toastManager.add({
          type: "error",
          title: gt`Could not finish setup`,
          description: gt`Your settings could not be saved. Try again.`,
        });
      })
      .finally(() => {
        holdPageRef.current = false;
        setStarting(false);
      });
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`Welcome`)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {/* The desktop window only moves where CSS opts in, so keep a titlebar strip. */}
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
          <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-6 pt-12 pb-8 sm:pt-20">
            <AgentsSection environmentId={environmentId} setupInstanceId={setupInstanceId} />
            {/* Only the desktop app can open the system's folder picker. */}
            {agentReady && isElectron ? (
              <ProjectSection folder={folder} disabled={starting} onFolderChange={setFolder} />
            ) : null}
            {agentReady && CAD_ENABLED ? (
              <WelcomeSection title="CAD">
                <OnshapeWelcomeRow />
              </WelcomeSection>
            ) : null}
            <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
              {agentReady ? (
                <span />
              ) : (
                <span className="text-sm text-muted-foreground/60">
                  {gt`Project folder · after your first agent is ready`}
                </span>
              )}
              <div className="flex flex-wrap items-center justify-end gap-3">
                {agentReady && CAD_ENABLED ? <OnshapeLaterNote /> : null}
                {agentReady ? null : (
                  <InlineButton tone="muted" disabled={starting} onClick={() => void start()}>
                    <T>Start without an agent</T>
                  </InlineButton>
                )}
                <Button disabled={!agentReady || starting} onClick={() => void start()}>
                  {starting
                    ? gt`Starting…`
                    : folder === null
                      ? gt({ context: "verb, finishes setup" })`Start`
                      : gt`Add project and start`}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}

/** Adds a folder as a project, or finds the one that already uses it. Resolves null after a failure. */
function useAddProjectFolder(environmentId: EnvironmentId) {
  const gt = useGT();
  const m = useMessages();
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  return async (workspaceRoot: string): Promise<ScopedProjectRef | null> => {
    const known = findProjectByPath(
      readProjects().filter((project) => project.environmentId === environmentId),
      workspaceRoot,
    );
    if (known !== undefined) return scopeProjectRef(environmentId, known.id);
    const projectRef = scopeProjectRef(environmentId, newProjectId());
    const result = await createProject({
      environmentId,
      input: {
        projectId: projectRef.projectId,
        title: inferProjectTitleFromPath(workspaceRoot),
        workspaceRoot,
        createWorkspaceRootIfMissing: false,
        defaultModelSelection: null,
      },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title: gt`Could not add the project`,
          description: atomCommandFailureMessage(result, m),
        });
      }
      return null;
    }
    // Gives up after its timeout; setup then still finishes, and the project shows once it loads.
    await waitForProject(projectRef).catch(() => undefined);
    return projectRef;
  };
}

function ProjectSection({
  folder,
  disabled,
  onFolderChange,
}: {
  readonly folder: string | null;
  readonly disabled: boolean;
  readonly onFolderChange: (folder: string) => void;
}) {
  const gt = useGT();
  const pick = async () => {
    const picked = await ensureLocalApi()
      .dialogs.pickFolder(folder === null ? undefined : { initialPath: folder })
      .catch(() => {
        toastManager.add({ type: "error", title: gt`Could not open the folder picker` });
        return null;
      });
    if (picked !== null) onFolderChange(picked);
  };
  return (
    <WelcomeSection title={gt`Project`}>
      <div className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-2 py-1">
        <RowIcon>
          <FolderIcon className="size-4" />
        </RowIcon>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-foreground">
            {folder === null ? gt`Add a project folder` : inferProjectTitleFromPath(folder)}
          </span>
          <span className="block truncate text-xs text-muted-foreground">
            {folder ?? gt`Agents work inside the folder you choose. You can add more later.`}
          </span>
        </span>
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => void pick()}>
          {folder === null ? gt`Choose folder` : gt`Change`}
        </Button>
      </div>
    </WelcomeSection>
  );
}

/** A bright first sentence and a muted second one. */
function WelcomeHeadline({
  readyCount,
  action,
}: {
  readonly readyCount: number;
  // Sits at the end of the headline, such as Set up all.
  readonly action: ReactNode;
}) {
  const gt = useGT();
  const [bright, muted] =
    readyCount > 0
      ? [
          gt`You're set.`,
          gt`${plural(
            { count: readyCount },
            {
              one: part`${{ count: readyCount }} agent ready.`,
              other: part`${{ count: readyCount }} agents ready.`,
            },
          )}`,
        ]
      : [gt`Set up your agents.`, gt`Install, sign in, paste a code.`];
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-semibold tracking-tight text-foreground">
        {bright} <span className="text-muted-foreground">{muted}</span>
      </h1>
      {action}
    </div>
  );
}

// Each part of the page is one band: its label on the left, its rows on the right.
function WelcomeSection({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="grid gap-x-10 border-b border-border/60 py-4 sm:grid-cols-[6rem_minmax(0,1fr)]">
      <div className="flex items-center justify-between gap-2 sm:flex-col sm:items-start sm:justify-start">
        <h2 className="text-sm leading-10 text-muted-foreground">{title}</h2>
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

type WelcomeServerConfig = Pick<ServerConfig, "environment" | "settings">;

const welcomeServerConfigAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): WelcomeServerConfig | null => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) return null;
    const previous = Option.getOrNull(get.self<WelcomeServerConfig | null>());
    if (
      previous !== null &&
      previous.environment === config.environment &&
      previous.settings === config.settings
    ) {
      return previous;
    }
    return { environment: config.environment, settings: config.settings };
  }).pipe(Atom.withLabel(`web-welcome-server-config:${environmentId}`)),
);

/**
 * The command a person can run in their own terminal for an agent: the vendor's install script, or
 * the CLI's sign-in once installed. Null when the agent has no such command.
 */
function manualCommandFor(provider: ServerProvider, serverConfig: WelcomeServerConfig | null) {
  if (serverConfig === null) return null;
  const os = serverConfig.environment.platform.os;
  if (provider.installed) {
    return resolveOnboardingProviderLoginCommand(provider, serverConfig.settings, os);
  }
  return isFirstClassAgentDriver(provider.driver)
    ? vendorCliInstallCommand(provider.driver, os)
    : null;
}

// Shared by the page (to enable Start) and the agents section, so both agree on what is ready.
export function useWelcomeAgents(environmentId: EnvironmentId) {
  const providers = useAtomValue(environmentProvidersIgnoringCheckedAtAtom(environmentId));
  const serverConfig = useAtomValue(welcomeServerConfigAtom(environmentId));
  return {
    serverConfig,
    ...groupWelcomeAgents(providers, serverConfig?.settings, agentName),
  };
}

/** The headline, with Set up all, and the agents: one first-class agent open at a time. */
function AgentsSection({
  environmentId,
  setupInstanceId,
}: {
  readonly environmentId: EnvironmentId;
  readonly setupInstanceId: ProviderInstanceId | undefined;
}) {
  const { serverConfig, checking, readyCount, firstClass, found, available } =
    useWelcomeAgents(environmentId);
  const gt = useGT();
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const [moreOpen, setMoreOpen] = useState<boolean | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server to refresh its provider list when the page opens
  useEffect(() => {
    void refreshProviders({ environmentId, input: {} });
  }, [environmentId, refreshProviders]);

  // Opened once the finished checks find nothing, since adding an agent is then the task. A first
  // status can be wrong, so this waits for the checks, and a later check never closes it.
  if (moreOpen === null && !checking && found.length === 0 && firstClass.length === 0) {
    setMoreOpen(true);
  }
  const showMore = moreOpen ?? false;
  const settings = serverConfig?.settings;
  const stateOf = (provider: ServerProvider) => welcomeAgentState(provider, settings);
  const stepOf = (provider: ServerProvider) => {
    const step = welcomeSetupStep(provider, settings, false);
    // With no sign-in command to show, Settings signs in.
    return step === "terminalSignIn" &&
      serverConfig !== null &&
      manualCommandFor(provider, serverConfig) === null
      ? "done"
      : step;
  };

  // Turn on only enables the agent; Set up also moves a ChatGPT account instance to the CLI.
  const turnOn = async (provider: ServerProvider, setUp: boolean) => {
    // Set up can run long after a render, so read the latest config.
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) return false;
    const instance = config.settings.providerInstances[provider.instanceId] ?? {
      driver: provider.driver,
    };
    const result = await persistProviderInstance({
      operation: "upsert",
      instanceId: provider.instanceId,
      instance: setUp ? setUpInstance(instance, false) : turnedOnInstance(instance),
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const cause = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not turn on ${{ agent: agentName(provider) }}`,
          ...(cause instanceof Error ? { description: cause.message } : {}),
        });
      }
      return false;
    }
    void refreshProviders({ environmentId, input: { instanceId: provider.instanceId } });
    return true;
  };

  const setup = useWelcomeSetup({
    environmentId,
    turnOn: (provider) => turnOn(provider, true),
    finished: (instanceId) =>
      firstClass.some(
        (provider) => provider.instanceId === instanceId && stepOf(provider) === "done",
      ),
  });
  const canSetUp = canManageProviders && serverConfig !== null;
  const toSetUp = firstClass.filter((provider) => stepOf(provider) !== "done");
  const needsWork = (instanceId: ProviderInstanceId) =>
    toSetUp.some((provider) => provider.instanceId === instanceId);
  const openId = openSetupAgent(setup.queue, needsWork);

  // A chat banner's Set up opens this page to set up its agent; that waits for the agent's status.
  const bannerSetupStartedRef = useRef(false);
  const bannerAgentListed = firstClass.some((provider) => provider.instanceId === setupInstanceId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the Set up a chat banner asked for once the agent's status has loaded
  useEffect(() => {
    if (bannerSetupStartedRef.current || setupInstanceId === undefined) return;
    if (!canSetUp || !bannerAgentListed) return;
    bannerSetupStartedRef.current = true;
    setup.start([setupInstanceId]);
  }, [bannerAgentListed, canSetUp, setup, setupInstanceId]);

  const settingsAction = (provider: ServerProvider, actionLabel: string) => (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt`${{ action: actionLabel }}: ${{ agent: agentName(provider) }}`}
      render={<Link to="/settings/providers" search={{ instanceId: provider.instanceId }} />}
    >
      {actionLabel}
    </Button>
  );

  // One action per agent, the same in the list and in the grid.
  const actionFor = (provider: ServerProvider) => {
    const state = stateOf(provider);
    if (state === "disabled") {
      return (
        <Button
          size="xs"
          variant="outline"
          aria-label={gt`Turn on: ${{ agent: agentName(provider) }}`}
          disabled={!canSetUp}
          onClick={() => void turnOn(provider, false)}
        >
          <T>Turn on</T>
        </Button>
      );
    }
    // Settings updates a broken CLI the way it was installed, including a custom binary path.
    if (isBrokenVersion(provider))
      return settingsAction(provider, gt({ context: "verb, updates an agent CLI" })`Update`);
    return settingsAction(
      provider,
      state === "signIn" ? gt`Sign in` : state === "attention" ? gt`Details` : gt`Set up`,
    );
  };

  // With rows above it, the fold only adds agents; alone, it is where setup starts.
  const listsAgents = firstClass.length > 0 || found.length > 0;

  return (
    <>
      <WelcomeHeadline
        readyCount={readyCount}
        action={
          toSetUp.length > 1 ? (
            <Button
              size="sm"
              variant="outline"
              disabled={
                !canSetUp || toSetUp.every((provider) => setup.queue.includes(provider.instanceId))
              }
              onClick={() => setup.start(toSetUp.map((provider) => provider.instanceId))}
            >
              <T>Set up all</T>
            </Button>
          ) : null
        }
      />
      <div className="mt-10 border-t border-border/60">
        <WelcomeSection title={gt`Agents`}>
          {firstClass.map((provider) => (
            <SetupAgentRow
              key={provider.instanceId}
              environmentId={environmentId}
              provider={provider}
              settings={settings}
              phase={stepOf(provider)}
              open={openId === provider.instanceId}
              waiting={
                openId !== provider.instanceId &&
                setup.queue.includes(provider.instanceId) &&
                needsWork(provider.instanceId)
              }
              primary={toSetUp[0] === provider && openId === null}
              canSetUp={canSetUp}
              manualCommand={manualCommandFor(provider, serverConfig)}
              setup={setup}
              settingsLink={(actionLabel) => settingsAction(provider, actionLabel)}
            />
          ))}
          {found.map((provider) => (
            <AgentRow
              key={provider.instanceId}
              provider={provider}
              state={stateOf(provider)}
              action={actionFor(provider)}
            />
          ))}
          {checking && firstClass.length === 0 && found.length === 0 ? (
            <p className="text-sm leading-10 text-muted-foreground">
              <T>Checking for agents…</T>
            </p>
          ) : null}
          {available.length > 0 ? (
            <Collapsible open={showMore} onOpenChange={setMoreOpen}>
              <CollapsibleTrigger className="group flex min-h-10 w-full items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
                <RowIcon>
                  <PlusIcon className="size-4" />
                </RowIcon>
                <span
                  className={cn(
                    "text-sm group-hover:text-foreground",
                    listsAgents ? "text-muted-foreground" : "text-foreground",
                  )}
                >
                  {listsAgents ? gt`Add more agents` : gt`Set up an agent`}
                </span>
                {showMore ? null : <AgentLogoStack providers={available} />}
                <ChevronDownIcon className="ml-auto size-4 text-muted-foreground group-data-panel-open:rotate-180" />
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="grid grid-cols-1 gap-x-8 sm:grid-cols-2">
                  {available.map((provider) => (
                    <AgentRow
                      key={provider.instanceId}
                      provider={provider}
                      state={stateOf(provider)}
                      compact
                      action={actionFor(provider)}
                    />
                  ))}
                </div>
              </CollapsiblePanel>
            </Collapsible>
          ) : null}
        </WelcomeSection>
      </div>
    </>
  );
}

// A quiet preview of what the fold holds; the names are inside it.
function AgentLogoStack({ providers }: { readonly providers: ReadonlyArray<ServerProvider> }) {
  return (
    <span className="flex items-center gap-2 opacity-60 grayscale" aria-hidden>
      {providers.slice(0, 6).map((provider) => (
        <ProviderInstanceIcon
          key={provider.instanceId}
          driverKind={provider.driver}
          displayName={agentName(provider)}
          iconClassName="size-3.5"
        />
      ))}
    </span>
  );
}

function AgentRow({
  provider,
  state,
  action,
  compact = false,
}: {
  readonly provider: ServerProvider;
  readonly state: ReturnType<typeof welcomeAgentState>;
  readonly action?: ReactNode;
  // A row in the "Add more agents" grid: the button carries the state, so no detail line.
  readonly compact?: boolean;
}) {
  const messages = useMessages();
  const brokenMessage = isBrokenVersion(provider)
    ? (provider.compatibilityAdvisory?.message ?? null)
    : null;
  const detail =
    compact || state === "ready" || state === "checking"
      ? null
      : state === "attention"
        ? (provider.unavailableReason ??
          brokenMessage ??
          provider.message ??
          getProviderSummary(provider, messages).headline)
        : (brokenMessage ?? getProviderSummary(provider, messages).headline);
  return (
    <AgentRowLayout
      provider={provider}
      compact={compact}
      detail={detail}
      trailing={
        state === "ready" ? (
          <ReadyMark />
        ) : state === "checking" ? (
          <span className="text-xs text-muted-foreground">
            <T>Checking…</T>
          </span>
        ) : (
          action
        )
      }
    />
  );
}
