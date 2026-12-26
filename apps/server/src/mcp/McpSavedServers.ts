import {
  type McpGatewayRemoveServerInput,
  McpServerName,
  ProjectId,
  ProviderMcpSignInError,
  type ServerSettingsError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as ServerSettings from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";

/** Removes MCP servers saved while Cadsense Weaver had a page for them. */
export class McpSavedServers extends Context.Service<
  McpSavedServers,
  {
    /**
     * Removes one with its secrets, or a project's switch for one. The last server of a name takes
     * the sign-ins held under that name along. They go first: whatever fails after that, the server
     * is still listed and can be removed again, so no sign-in is ever left without a server.
     */
    readonly remove: (
      input: McpGatewayRemoveServerInput,
    ) => Effect.Effect<void, ProviderMcpSignInError>;
    /** Removes a deleted project's own servers, before the rest of its settings go. */
    readonly removeProject: (
      projectId: ProjectId,
    ) => Effect.Effect<void, ProviderMcpSignInError | ServerSettingsError>;
  }
>()("t3/mcp/McpSavedServers") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const gateway = yield* McpGateway.McpGateway;

  const removeNow = Effect.fn("McpSavedServers.remove")(function* ({
    server: name,
    projectId,
  }: McpGatewayRemoveServerInput) {
    const fail = (detail: string) => new ProviderMcpSignInError({ server: name, detail });
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(() => fail("Couldn't read this environment's settings.")),
    );
    const saved = [
      { projectId: null, entry: current.mcpServers[name] },
      ...Object.entries(current.projectSettingsOverrides).map(([id, overrides]) => ({
        projectId: ProjectId.make(id),
        entry: overrides.mcpServers?.[name],
      })),
    ].filter(({ entry }) => entry?.transport !== undefined);
    if (!saved.some((server) => server.projectId !== projectId)) {
      yield* oauth.signOutOf(name).pipe(Effect.mapError((error) => fail(error.detail)));
    }
    yield* settings
      .removeMcpServer(projectId, name)
      .pipe(Effect.mapError(() => fail(`Couldn't save the settings. Remove ${name} again.`)));
    // Open relays end, so no agent goes on using it.
    yield* gateway.serverChanged(name);
  });

  // One at a time: of two servers with one name, the second must see the first one gone.
  const lock = yield* Semaphore.make(1);
  const remove = (input: McpGatewayRemoveServerInput) =>
    lock.withPermits(1)(removeNow(input).pipe(Effect.uninterruptible));

  const removeProject = Effect.fn("McpSavedServers.removeProject")(function* (
    projectId: ProjectId,
  ) {
    const { projectSettingsOverrides } = yield* settings.getSettings;
    const own = projectSettingsOverrides[projectId]?.mcpServers ?? {};
    for (const [server, entry] of Object.entries(own)) {
      if (entry.transport === undefined) continue;
      yield* remove({ server: McpServerName.make(server), projectId });
    }
  });

  return McpSavedServers.of({ remove, removeProject });
});

export const layer = Layer.effect(McpSavedServers, make);
