import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  codexMcpToolApprovalKey,
  McpServerName,
  mcpServerTransportSummary,
  type EnvironmentId,
  type McpServerTransport,
  ProjectId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T3_TOOLS_TITLE, alwaysAllowedCount } from "@t3tools/client-runtime/state/shared-settings";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { countProjectDisplayNames } from "./settingsScope";
import { useSettingsScope } from "./SettingsScopeContext";

/** What to call each project of an environment, with its folder where the name isn't enough. */
function useProjectLabels(environmentId: EnvironmentId) {
  const { groups } = useSettingsScope();
  const sameName = countProjectDisplayNames(groups);
  const labels = new Map<ProjectId, string>();
  for (const group of groups) {
    const local = group.memberProjects.filter((member) => member.environmentId === environmentId);
    const ambiguous = local.length > 1 || (sameName.get(group.displayName) ?? 0) > 1;
    for (const { id, workspaceRoot } of local) {
      labels.set(id, ambiguous ? `${group.displayName} · ${workspaceRoot}` : group.displayName);
    }
  }
  return (projectId: ProjectId) => labels.get(projectId) ?? projectId;
}

/** The names of the values Cadsense Weaver keeps in its secret store for a server. */
function storedSecrets(transport: McpServerTransport): ReadonlyArray<string> {
  const variables = transport.type === "stdio" ? transport.env : transport.headers;
  return [
    ...variables.flatMap(({ name, valueRedacted }) => (valueRedacted ? [name] : [])),
    ...(transport.type === "http" && transport.oauth?.clientSecret?.valueRedacted
      ? ["clientSecret"]
      : []),
  ];
}

interface SavedMcpServer {
  readonly name: string;
  /** Null for a server every project gets. */
  readonly projectId: ProjectId | null;
  readonly enabled: boolean;
  /** Absent for a project's switch on a server every project gets. */
  readonly transport: McpServerTransport | undefined;
}

function savedMcpServers(settings: ServerSettings): ReadonlyArray<SavedMcpServer> {
  return [
    ...Object.entries(settings.mcpServers).map(([name, { enabled, transport }]) => ({
      name,
      projectId: null,
      enabled,
      transport,
    })),
    ...Object.entries(settings.projectSettingsOverrides).flatMap(([projectId, overrides]) =>
      Object.entries(overrides.mcpServers ?? {}).map(([name, { enabled, transport }]) => ({
        name,
        projectId: ProjectId.make(projectId),
        enabled,
        transport,
      })),
    ),
  ];
}

/**
 * MCP servers and switches saved while Cadsense Weaver had a page for them. Agents still get
 * them, so each stays visible until it is removed. Nothing can be added: new servers belong in the
 * agent's own settings. With a project selected, only what belongs to it can be changed here.
 */
export function SavedMcpServersSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const projectLabel = useProjectLabels(environmentId);
  const { scope } = useSettingsScope();
  if (settings === null) return null;
  const servers = savedMcpServers(settings).filter(
    ({ projectId }) =>
      scope.kind !== "project" ||
      scope.members.some(
        (member) => member.environmentId === environmentId && member.id === projectId,
      ),
  );
  const turnedOff =
    scope.kind === "project"
      ? []
      : settings.disabledAgentMcpServers.filter((name) => isAgentMcpServerOff(settings, name));
  if (servers.length === 0 && turnedOff.length === 0) return null;

  const problems = ({ name, projectId }: SavedMcpServer) =>
    providers.flatMap((provider) =>
      (provider.mcpStartupFailures ?? [])
        .filter(
          (failure) =>
            failure.name === name &&
            failure.definedBy === (projectId === null ? "settings" : "project") &&
            failure.projectId === projectId,
        )
        .map((failure) => {
          const agent = provider.displayName ?? provider.driver;
          return failure.signIn
            ? gt`${{ agent }} needs a sign-in. Remove it here and add it in ${{ agent }}'s own settings.`
            : gt`Did not start in ${{ agent }}.`;
        }),
    );

  return (
    <SettingsSection
      id="saved-mcp-servers"
      title={gt`Saved MCP servers`}
      description={
        <T>
          Added in an earlier version. Agents use them until you remove them. Add new ones in the
          agent's own settings.
        </T>
      }
    >
      {servers.map((server) => {
        const { name, projectId, enabled, transport } = server;
        const secrets = transport === undefined ? [] : storedSecrets(transport);
        const project = projectId === null ? null : projectLabel(projectId);
        const everywhere = Object.hasOwn(settings.mcpServers, name)
          ? settings.mcpServers[McpServerName.make(name)]
          : undefined;
        const lines = [
          transport === undefined ? null : (
            <span className="break-all font-mono">{mcpServerTransportSummary(transport)}</span>
          ),
          enabled ? null : gt`Turned off`,
          enabled && transport === undefined ? gt`Turned on` : null,
          secrets.length > 0 ? gt`Keeps a secret: ${{ names: secrets.join(", ") }}` : null,
          ...problems(server),
        ].filter((line) => line !== null);
        return (
          <SettingsRow
            key={JSON.stringify([projectId, name])}
            title={<ServerName name={name} project={project} />}
            description={
              <>
                {lines.map((line, index) => (
                  // oxlint-disable-next-line react/no-array-index-key -- fixed lines of one row
                  <span key={index} className="block">
                    {line}
                  </span>
                ))}
              </>
            }
            control={
              <RemoveSavedMcpServer
                environmentId={environmentId}
                server={server}
                project={project}
                fallback={
                  projectId !== null && everywhere?.enabled
                    ? mcpServerTransportSummary(everywhere.transport)
                    : null
                }
                disabled={!canManage}
              />
            }
          />
        );
      })}
      {turnedOff.map((name) => (
        <SettingsRow
          key={`off:${name}`}
          title={<ServerName name={name} project={null} />}
          description={gt`From an agent's own settings, turned off in Cadsense Weaver`}
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={!canWrite}
              aria-label={gt`Turn ${{ server: name }} back on for agents in Cadsense Weaver`}
              onClick={() =>
                void updateSettings({
                  environmentId,
                  input: { patch: { setAgentMcpServerOff: { name, off: false } } },
                })
              }
            >
              <T context="lets agents load an MCP server again">Turn on</T>
            </Button>
          }
        />
      ))}
    </SettingsSection>
  );
}

function ServerName({
  name,
  project,
}: {
  readonly name: string;
  readonly project: string | null;
}): ReactNode {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2">
      <span className="min-w-0 break-all">{name}</span>
      {project === null ? null : (
        <span className="min-w-0 break-all text-xs text-muted-foreground">{project}</span>
      )}
    </span>
  );
}

/** Removes a saved server with its secrets and the sign-in held for it, or a project's switch. */
function RemoveSavedMcpServer({
  environmentId,
  server: { name, projectId, transport },
  project,
  fallback,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly server: SavedMcpServer;
  readonly project: string | null;
  /** The server for all projects that this project gets once its own entry is gone. */
  readonly fallback: string | null;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const removeServer = useAtomCommand(serverEnvironment.removeSavedMcpServer, {
    reportFailure: false,
  });
  const [state, setState] = useState<"closed" | "confirm" | "busy">("closed");
  const remove = async () => {
    setState("busy");
    const result = await removeServer({
      environmentId,
      input: { server: McpServerName.make(name), projectId },
    });
    setState("closed");
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't remove ${{ server: name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
  };
  const busy = state === "busy";

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={disabled}
        aria-label={gt`Remove ${{ server: name }} from Cadsense Weaver`}
        onClick={() => setState("confirm")}
      >
        <T>Remove</T>
      </Button>
      <AlertDialog
        open={state !== "closed"}
        onOpenChange={(open) => {
          if (!open && !busy) setState("closed");
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Remove ${{ server: name }}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {project === null ? null : <span className="block break-all">{project}</span>}
              {transport === undefined ? null : transport.type === "http" ? (
                <T>
                  Its saved secrets are deleted. Its sign-in is deleted too, unless another saved
                  server has the same name.
                </T>
              ) : (
                <T>Its saved secrets are deleted.</T>
              )}{" "}
              {fallback !== null
                ? gt`Agents in this project then get the server for all projects: ${{ address: fallback }}`
                : gt`Agents no longer get it from Cadsense Weaver.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose disabled={busy} render={<Button variant="outline" disabled={busy} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
              {busy && <Spinner size="sm" />}
              <T>Remove</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

/** Cadsense Weaver's own tools that Codex may run in a project without asking. */
export function RememberedToolApprovalsSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const m = useMessages();
  const { scope } = useSettingsScope();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const projectLabel = useProjectLabels(environmentId);
  const approvals =
    settings?.codexMcpToolApprovals.filter(
      ({ projectId }) =>
        scope.kind !== "project" ||
        scope.members.some(
          (member) => member.environmentId === environmentId && member.id === projectId,
        ),
    ) ?? [];
  if (approvals.length === 0) return null;
  const revoke = (revokeCodexMcpToolApprovals: typeof approvals) =>
    void updateSettings({ environmentId, input: { patch: { revokeCodexMcpToolApprovals } } });

  return (
    <FoldedSettingsSection
      id="remembered-tool-approvals"
      title={m(T3_TOOLS_TITLE)}
      summary={m(alwaysAllowedCount(approvals.length))}
    >
      {approvals.map((approval) => {
        const provider =
          settings?.providerInstances[approval.instanceId]?.displayName ??
          (approval.instanceId === "codex" ? "Codex" : approval.instanceId);
        const detail = [projectLabel(approval.projectId), provider].join(" · ");
        return (
          <SettingsRow
            key={codexMcpToolApprovalKey(approval)}
            title={approval.tool}
            description={detail}
            control={
              <Button
                size="sm"
                variant="outline"
                disabled={!canWrite}
                aria-label={`${gt`Revoke approval for ${{ tool: approval.tool }}`} · ${detail}`}
                onClick={() => revoke([approval])}
              >
                <T>Revoke</T>
              </Button>
            }
          />
        );
      })}
      <div className="flex justify-end px-3 py-2 sm:px-4">
        <Button variant="ghost" size="sm" disabled={!canWrite} onClick={() => revoke(approvals)}>
          <T>Reset all</T>
        </Button>
      </div>
    </FoldedSettingsSection>
  );
}

/**
 * The agent's own MCP servers that its last session couldn't use, on the agent's page only. Claude
 * tells its model about them, Codex doesn't, so without this a missing server has no trace.
 */
export function AgentMcpProblemsRow({
  provider,
  agent,
}: {
  readonly provider: ServerProvider | undefined;
  readonly agent: string;
}) {
  const gt = useGT();
  const own = (provider?.mcpStartupFailures ?? []).filter(({ definedBy }) => definedBy === "agent");
  if (own.length === 0) return null;
  // One name can fail in several projects.
  const names = (needsSignIn: boolean) =>
    [
      ...new Set(
        own.filter(({ signIn }) => (signIn !== undefined) === needsSignIn).map(({ name }) => name),
      ),
    ].join(", ");
  const failed = names(false);
  const signedOut = names(true);
  return (
    <SettingsRow
      title={gt`MCP servers`}
      description={
        <>
          {failed ? (
            <span className="block break-words">{gt`Did not start last time: ${{ names: failed }}`}</span>
          ) : null}
          {signedOut ? (
            <span className="block break-words">
              {gt`Needed a sign-in last time: ${{ names: signedOut }}`}
            </span>
          ) : null}
          <span className="block">
            {gt`They come from ${{ agent }}'s own settings, so fix or remove them there. Cadsense Weaver's tools work without them.`}
          </span>
        </>
      }
    />
  );
}
