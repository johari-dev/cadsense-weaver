import { projectSearchPathTerm } from "@t3tools/shared/paletteSearch";
import { T } from "gt-react";

import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import {
  buildProjectActionItems,
  type CommandPaletteItemPin,
  type CommandPaletteProject,
  ITEM_ICON_CLASS,
} from "./CommandPalette.logic";
import { ProjectFavicon } from "./ProjectFavicon";
import { CommandPaletteMetaDot } from "./ThreadCommandSubtitle";

interface ProjectItemsInput {
  readonly projects: ReadonlyArray<CommandPaletteProject>;
  readonly projectGroupByTargetKey: ReadonlyMap<string, SidebarProjectSnapshot>;
  readonly runProject: (project: CommandPaletteProject) => Promise<void>;
  readonly pin?: (project: CommandPaletteProject) => CommandPaletteItemPin | null;
}

function projectFaviconIcon(project: CommandPaletteProject) {
  return <ProjectFavicon project={project} className={ITEM_ICON_CLASS} />;
}

/** Projects as root search results. */
export function buildProjectSearchItems(input: ProjectItemsInput) {
  return buildProjectActionItems({
    projects: input.projects,
    valuePrefix: "project",
    searchTerms: projectSearchTerms(input),
    renderDescription: (project) => <span className="truncate">{project.workspaceRoot}</span>,
    icon: projectFaviconIcon,
    runProject: input.runProject,
    ...(input.pin ? { pin: input.pin } : {}),
  });
}

/** Projects as targets of the "New thread in..." submenu. */
export function buildNewThreadInProjectItems(
  input: ProjectItemsInput & { readonly currentProjectKey: string | null },
) {
  return buildProjectActionItems({
    projects: input.projects,
    valuePrefix: "new-thread-in",
    searchTerms: projectSearchTerms(input),
    renderDescription: (project) => (
      <span className="flex min-w-0 items-center gap-1">
        {input.currentProjectKey === `${project.environmentId}:${project.id}` ? (
          <>
            <span className="shrink-0">
              <T context="this project is the current one">Current</T>
            </span>
            <CommandPaletteMetaDot />
          </>
        ) : null}
        <span className="min-w-0 flex-1 truncate">{project.workspaceRoot}</span>
      </span>
    ),
    icon: projectFaviconIcon,
    runProject: input.runProject,
    ...(input.pin ? { pin: input.pin } : {}),
  });
}

function projectSearchTerms(input: ProjectItemsInput) {
  return (project: CommandPaletteProject) =>
    (
      input.projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`)
        ?.memberProjects ?? [project]
    ).flatMap((member) => {
      const pathTerm = projectSearchPathTerm(member.workspaceRoot);
      return pathTerm ? [member.title, pathTerm] : [member.title];
    });
}
