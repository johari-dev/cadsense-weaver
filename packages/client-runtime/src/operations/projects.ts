import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { ServerConfig } from "@t3tools/contracts";
import { isAbsolutePath, isExplicitRelativePath, newProjectFolderName } from "@t3tools/shared/path";

import { appendBrowsePathSegment, ensureBrowseDirectoryPath } from "../state/projects.ts";

export function canCreateProjectInEnvironment(
  connectionPhase: EnvironmentConnectionPhase | null | undefined,
): boolean {
  return connectionPhase === "connected";
}

export function availableScratchWorkspaceRoot(
  connectionPhase: EnvironmentConnectionPhase | null | undefined,
  serverConfig: Pick<ServerConfig, "scratchWorkspaceRoot"> | null | undefined,
): string | null {
  return canCreateProjectInEnvironment(connectionPhase)
    ? (serverConfig?.scratchWorkspaceRoot ?? null)
    : null;
}

export function getAddProjectInitialQuery(baseDirectory: string | null | undefined): string {
  const trimmed = baseDirectory?.trim() ?? "";
  if (trimmed.length === 0) return "~/";
  // A bare relative setting such as `Desktop/dev` means a folder under home. The browser
  // navigates `~/` but not `~\` home paths.
  const isAnchored =
    trimmed === "~" ||
    isAbsolutePath(trimmed) ||
    trimmed.startsWith("~/") ||
    isExplicitRelativePath(trimmed);
  return ensureBrowseDirectoryPath(isAnchored ? trimmed : `~/${trimmed}`);
}

export function getNewProjectPathPreview(newProjectsRoot: string, name: string): string {
  return appendBrowsePathSegment(newProjectsRoot, newProjectFolderName(name));
}
