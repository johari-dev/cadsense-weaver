import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as McpSavedServers from "../mcp/McpSavedServers.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Settings from "../serverSettings.ts";

export const sweep = Effect.gen(function* () {
  const serverSettings = yield* Settings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;

  const settings = yield* serverSettings.getSettings;
  const projects = yield* projectStore.list({ includeDeleted: true });
  const projectsById = new Map<string, ProjectStore.ProjectRow>(
    projects.map((project) => [project.projectId, project]),
  );

  const orphans = Object.keys(settings.projectSettingsOverrides).filter(
    (projectId) => projectsById.get(projectId)?.deletedAt !== null,
  );
  if (orphans.length === 0) return;
  const savedMcpServers = yield* McpSavedServers.McpSavedServers;
  // One whose MCP servers can't go stays for the next start, and holds no other project back.
  const overrides = yield* Effect.filterMapEffect(orphans, (projectId) =>
    savedMcpServers.removeProject(ProjectId.make(projectId)).pipe(
      Effect.as(Result.succeed([projectId, null] as const)),
      Effect.catch((cause) =>
        Effect.logWarning(`Failed to remove the MCP servers of project ${projectId}.`, cause).pipe(
          Effect.as(Result.failVoid),
        ),
      ),
    ),
  );
  if (overrides.length === 0) return;

  yield* serverSettings.updateSettings({
    projectSettingsOverrides: Object.fromEntries(overrides),
  });
}).pipe(
  Effect.asVoid,
  Effect.catchCause((cause) =>
    Effect.logWarning("Failed to sweep orphaned project settings overrides.", cause),
  ),
);
