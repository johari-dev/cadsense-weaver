import { useMessages } from "gt-react";

import type { ClientSettings } from "@t3tools/contracts";
import { useClientSettings } from "../hooks/useSettings";
import { useProjects } from "../state/entities";
import { sortLogicalProjectsByRanks, useProjectSortRanks } from "../hooks/useSidebarProjectGroups";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { derivePhysicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import { orderItemsByPreferredIds } from "./Sidebar.logic";

export function useProjectLookups() {
  const projects = useProjects();
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  return { projectByKey };
}

export const selectCommandPaletteClientSettings = (settings: ClientSettings) => ({
  sidebarProjectSortOrder: settings.sidebarProjectSortOrder,
  sidebarThreadSortOrder: settings.sidebarThreadSortOrder,
});

export function useSortedProjectGroups() {
  const resolve = useMessages();
  const projects = useProjects();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const { sidebarProjectSortOrder } = useClientSettings(selectCommandPaletteClientSettings);
  const ranks = useProjectSortRanks(sidebarProjectSortOrder, "all");
  const orderedProjects = orderItemsByPreferredIds({
    items: projects,
    preferredIds: projectOrder,
    getId: derivePhysicalProjectKey,
    getPreferenceIds: (project) => [
      derivePhysicalProjectKey(project),
      legacyProjectCwdPreferenceKey(project.workspaceRoot),
    ],
  });
  const unsortedProjectGroups = buildSidebarProjectSnapshots(
    { projects: sidebarProjectSortOrder === "manual" ? orderedProjects : projects },
    resolve,
  );
  return sortLogicalProjectsByRanks(unsortedProjectGroups, ranks);
}
