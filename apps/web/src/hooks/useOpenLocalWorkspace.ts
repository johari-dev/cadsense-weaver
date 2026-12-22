import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  findProjectByPath,
  inferProjectTitleFromPath,
} from "@t3tools/client-runtime/state/projects";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import type { AsyncResult } from "effect/reactivity";
import { useMessages, msg } from "gt-react";

import { newProjectId } from "../lib/utils";
import { readProjects, waitForProject } from "../state/entities";
import { usePrimaryEnvironment } from "../state/environments";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentShellHasSnapshot } from "../state/shell";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { reportProjectFailure } from "./useProjectGroupUpdate";
import { useNewThreadHandler } from "./useHandleNewThread";

/**
 * Opens a folder on this computer as a project: an existing project opens (and unarchives), a
 * new one is added. Used by folders dropped on the sidebar. `ready` is false until the projects
 * have loaded, so a known folder is not added twice.
 */
export function useOpenLocalWorkspace() {
  const m = useMessages();
  const environment = usePrimaryEnvironment();
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    label: "project unarchive",
  });
  const openThread = useNewThreadHandler();
  const shellHasSnapshot = useEnvironmentShellHasSnapshot(environment?.environmentId ?? null);
  const ready =
    environment?.connection.phase === "connected" &&
    environment.serverConfig !== null &&
    shellHasSnapshot;

  const addProject = async (environmentId: EnvironmentId, workspaceRoot: string) => {
    const projectId = newProjectId();
    const created = await createProject({
      environmentId,
      input: {
        projectId,
        title: inferProjectTitleFromPath(workspaceRoot),
        workspaceRoot,
        createWorkspaceRootIfMissing: false,
        defaultModelSelection: null,
      },
    });
    return created._tag === "Failure"
      ? created
      : settlePromise(() => waitForProject(scopeProjectRef(environmentId, projectId)));
  };

  const open = async (
    workspaceRoot: string,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> => {
    const failed = (result: AsyncResult.Failure<unknown, unknown>) => ({
      ok: false as const,
      message:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
        m(msg("The project could not be added.")),
    });
    if (environment?.connection.phase !== "connected") {
      return { ok: false, message: m(msg("The app's server is not connected.")) };
    }
    const { environmentId } = environment;
    let project = findProjectByPath(readProjects(), workspaceRoot);
    if (!project) {
      const added = await addProject(environmentId, workspaceRoot);
      if (added._tag === "Failure") return failed(added);
      project = added.value;
    }
    // Opening an archived project's folder again brings the project back.
    if (project.archivedAt != null) {
      void updateProject({
        environmentId,
        input: { projectId: project.id, archived: false },
      }).then((result) => reportProjectFailure(m(msg("Failed to unarchive project")), result, m));
    }
    const projectRef = scopeProjectRef(environmentId, project.id);
    const opened = await settlePromise(() => openThread(projectRef));
    return opened._tag === "Failure" ? failed(opened) : { ok: true };
  };

  return { ready, open };
}
