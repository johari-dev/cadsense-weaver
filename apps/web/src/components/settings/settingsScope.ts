import type { EnvironmentId } from "@t3tools/contracts";
import { mSource, msg } from "gt-react";

import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import type { MessageResolver } from "../../i18n/messages";
import type { EnvironmentPresentation } from "../../state/environments";

export interface SettingsScopeSearch {
  project?: string | undefined;
}

type ScopeTargets = {
  label: string;
  members: readonly SidebarProjectGroupMember[];
  environmentIds: readonly EnvironmentId[];
};

export type ResolvedSettingsScope = ScopeTargets &
  (
    | { kind: "all" }
    | { kind: "project"; group: SidebarProjectSnapshot }
    | { kind: "unavailable"; message: string }
  );

/** A stale project stays visible to the resolver so it reads as unavailable, not as "all". */
export function validateSettingsScopeSearch(raw: Record<string, unknown>): SettingsScopeSearch {
  const project =
    typeof raw.project === "string" && raw.project.trim().length > 0 ? raw.project : undefined;
  // Keep an invalid present key as explicit undefined so it overrides raw parent search values
  // without forging a key that retainSettingsScope would mistake for an explicit scope reset.
  return project !== undefined || Object.hasOwn(raw, "project") ? { project } : {};
}

/** An unavailable selection never broadens a subsequent write. */
export function resolveSettingsScope(
  search: SettingsScopeSearch,
  groups: readonly SidebarProjectSnapshot[],
  environments: readonly Pick<EnvironmentPresentation, "environmentId">[],
  resolve: MessageResolver = mSource,
): ResolvedSettingsScope {
  if (search.project) {
    const group = groups.find((candidate) => candidate.projectKey === search.project);
    if (!group) {
      return {
        kind: "unavailable",
        label: resolve(msg("Unavailable selection")),
        message: resolve(msg("This project is no longer available.")),
        members: [],
        environmentIds: [],
      };
    }
    return {
      kind: "project",
      group,
      label: group.displayName,
      members: group.memberProjects,
      environmentIds: [...new Set(group.memberProjects.map((member) => member.environmentId))],
    };
  }
  return {
    kind: "all",
    label: resolve(msg("All projects")),
    members: [],
    environmentIds: environments.map((candidate) => candidate.environmentId),
  };
}

/** Two projects can share a name, so pickers show the folder next to a repeated one. */
export function countProjectDisplayNames(
  groups: readonly Pick<SidebarProjectSnapshot, "displayName">[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const group of groups) {
    counts.set(group.displayName, (counts.get(group.displayName) ?? 0) + 1);
  }
  return counts;
}
