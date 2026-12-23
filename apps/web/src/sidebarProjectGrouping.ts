import type { ScopedProjectRef } from "@t3tools/contracts";
import {
  buildProjectGroups,
  derivePhysicalProjectKey,
  isPickableProjectMember,
  pickableProjectGroups,
  resolveScratchProjectScopeKey,
} from "@t3tools/client-runtime/state/project-grouping";
import { mSource } from "gt-react";

import type { MessageResolver } from "./i18n/messages";
import type { Project } from "./types";

export interface SidebarProjectGroupMember extends Project {
  physicalProjectKey: string;
}

export interface SidebarProjectSnapshot extends Project {
  projectKey: string;
  displayName: string;
  memberProjects: readonly SidebarProjectGroupMember[];
  memberProjectRefs: readonly ScopedProjectRef[];
  pinned: boolean;
  archived: boolean;
}

export interface SidebarProjectPickerEntry {
  group: SidebarProjectSnapshot;
  targetProject: SidebarProjectGroupMember;
  isPreferred: boolean;
}

/** The settings page key: the group's own, or one "No project" folder's, as those share a group. */
export function getSidebarProjectSettingsKey(
  group: SidebarProjectSnapshot,
  projectRef?: ScopedProjectRef,
): string {
  if (!group.isScratch) return group.projectKey;
  return derivePhysicalProjectKey(
    group.memberProjects.find(
      (member) =>
        member.environmentId === projectRef?.environmentId && member.id === projectRef.projectId,
    ) ?? group,
  );
}

export function resolveSidebarProjectScopeKey(input: {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly key: string | null;
  readonly canClearMissingScope?: boolean;
}): string | null {
  if (input.key === null) return null;
  const group =
    input.groups.find((candidate) => candidate.projectKey === input.key) ??
    input.groups.find(
      (candidate) =>
        candidate.isScratch &&
        resolveScratchProjectScopeKey(input.key, candidate.memberProjects) === candidate.projectKey,
    );
  return group?.projectKey ?? (input.canClearMissingScope ? null : input.key);
}

export function resolveSidebarProjectScopeKeys(input: {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly keys: ReadonlyArray<string>;
  readonly canClearMissingScope?: boolean;
}): string[] {
  return [
    ...new Set(input.keys.flatMap((key) => resolveSidebarProjectScopeKey({ ...input, key }) ?? [])),
  ];
}

export function resolveSidebarProjectScope(
  input: Parameters<typeof resolveSidebarProjectScopeKeys>[0],
) {
  const projectScopeKeys = resolveSidebarProjectScopeKeys(input).filter(
    (key) => !input.groups.some((group) => group.projectKey === key && group.archived),
  );
  const projectGroups =
    projectScopeKeys.length === 0
      ? []
      : pickableProjectGroups(input.groups).filter((group) =>
          projectScopeKeys.includes(group.projectKey),
        );
  const scopedProjectKeys =
    projectGroups.length === 0
      ? null
      : new Set(
          projectGroups.flatMap((group) =>
            group.memberProjectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`),
          ),
        );
  return { projectScopeKeys, projectGroups, scopedProjectKeys };
}

export function buildSidebarProjectSnapshots(
  input: Parameters<typeof buildProjectGroups<Project>>[0],
  resolve: MessageResolver = mSource,
): SidebarProjectSnapshot[] {
  return buildProjectGroups(input, resolve).map((group) => {
    const members = group.members.map(({ physicalProjectKey, project }) => ({
      ...project,
      physicalProjectKey,
    }));
    return {
      ...group.representative,
      projectKey: group.key,
      displayName: group.label,
      memberProjects: members,
      memberProjectRefs: group.memberProjectRefs,
      pinned: group.pinned,
      archived: group.archived,
    };
  });
}

export function buildSidebarProjectPickerEntries(input: {
  groups: ReadonlyArray<SidebarProjectSnapshot>;
  preferredProjectRef: ScopedProjectRef | null;
}) {
  const preferredProjectRef = input.preferredProjectRef;
  const entries = input.groups.flatMap((group): SidebarProjectPickerEntry[] => {
    const members = group.memberProjects.filter(isPickableProjectMember);
    const isPreferred = preferredProjectRef
      ? group.memberProjectRefs.some(
          (projectRef) =>
            projectRef.environmentId === preferredProjectRef.environmentId &&
            projectRef.projectId === preferredProjectRef.projectId,
        )
      : false;
    const preferredProject = preferredProjectRef
      ? members.find(
          (project) =>
            project.environmentId === preferredProjectRef.environmentId &&
            project.id === preferredProjectRef.projectId,
        )
      : null;
    const targetProject =
      preferredProject ??
      members.find(
        (project) => project.environmentId === group.environmentId && project.id === group.id,
      ) ??
      members[0];
    if (!targetProject) return [];

    return [{ group, targetProject, isPreferred }];
  });
  // The current project leads, even ahead of pinned projects.
  const preferred = entries.find((entry) => entry.isPreferred);
  if (!preferred) return entries;
  return [preferred, ...entries.filter((entry) => entry !== preferred)];
}
