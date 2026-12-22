import { scopedProjectKey, scopeProjectRef } from "../environment/scoped.ts";
import type { ScopedProjectRef } from "@t3tools/contracts";

import type { EnvironmentProject } from "./models.ts";
import { normalizeProjectPathForComparison } from "./projects.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** The English title the server gives a new scratch project; shown translated. */
export const SCRATCH_PROJECT_TITLE = "No project";

const SCRATCH_PROJECT_SCOPE_KEY = "\0no-project";

export function derivePhysicalProjectKeyFromPath(environmentId: string, cwd: string): string {
  return `${environmentId}:${normalizeProjectPathForComparison(cwd)}`;
}

export function derivePhysicalProjectKey(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot">,
): string {
  return derivePhysicalProjectKeyFromPath(project.environmentId, project.workspaceRoot);
}

/** One key per folder; "No project" folders can share one. */
export function deriveLogicalProjectKey(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot" | "isScratch">,
  options?: { readonly groupScratchProjects?: boolean },
): string {
  return options?.groupScratchProjects && project.isScratch
    ? SCRATCH_PROJECT_SCOPE_KEY
    : derivePhysicalProjectKey(project);
}

/** Maps a saved key of one "No project" folder to the key they all share. */
export function resolveScratchProjectScopeKey(
  key: string | null,
  projects: ReadonlyArray<
    Pick<EnvironmentProject, "environmentId" | "workspaceRoot" | "isScratch">
  >,
): string | null {
  return projects.some((project) => project.isScratch && derivePhysicalProjectKey(project) === key)
    ? SCRATCH_PROJECT_SCOPE_KEY
    : key;
}

export interface ProjectGroupMember<TProject extends EnvironmentProject = EnvironmentProject> {
  readonly physicalProjectKey: string;
  readonly project: TProject;
}

/** A project as lists show it: every record of one folder, or all "No project" folders. */
export interface ProjectGroup<TProject extends EnvironmentProject = EnvironmentProject> {
  readonly key: string;
  readonly label: string;
  readonly representative: TProject;
  readonly members: ReadonlyArray<ProjectGroupMember<TProject>>;
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
  /** Clients write every member together. When members still disagree, the project stays visible. */
  readonly pinned: boolean;
  readonly archived: boolean;
}

/** The groups a project picker offers: archived groups left out, pinned ones first. */
export function pickableProjectGroups<
  TGroup extends { readonly pinned: boolean; readonly archived: boolean },
>(groups: ReadonlyArray<TGroup>): TGroup[] {
  const open = groups.filter((group) => !group.archived);
  return [...open.filter((group) => group.pinned), ...open.filter((group) => !group.pinned)];
}

export function isPickableProjectMember(member: Pick<EnvironmentProject, "archivedAt">): boolean {
  return member.archivedAt == null;
}

function projectFreshnessTime(project: EnvironmentProject): number {
  const updatedAtTime = Date.parse(project.updatedAt);
  if (Number.isFinite(updatedAtTime)) {
    return updatedAtTime;
  }
  const createdAtTime = Date.parse(project.createdAt);
  return Number.isFinite(createdAtTime) ? createdAtTime : 0;
}

function shouldReplacePhysicalProjectWinner<TProject extends EnvironmentProject>(
  existing: TProject,
  candidate: TProject,
): boolean {
  const freshnessDelta = projectFreshnessTime(candidate) - projectFreshnessTime(existing);
  return freshnessDelta > 0 || (freshnessDelta === 0 && candidate.id > existing.id);
}

export function buildProjectGroups<TProject extends EnvironmentProject>(
  input: {
    readonly projects: ReadonlyArray<TProject>;
    readonly groupScratchProjects?: boolean;
  },
  resolve: M = mSource,
): ReadonlyArray<ProjectGroup<TProject>> {
  const groups = new Map<
    string,
    { readonly winners: Map<string, TProject>; readonly refs: Map<string, ScopedProjectRef> }
  >();
  for (const project of input.projects) {
    const key = deriveLogicalProjectKey(project, {
      groupScratchProjects: input.groupScratchProjects ?? false,
    });
    let group = groups.get(key);
    if (group === undefined) {
      group = { winners: new Map(), refs: new Map() };
      groups.set(key, group);
    }
    const physicalProjectKey = derivePhysicalProjectKey(project);
    const winner = group.winners.get(physicalProjectKey);
    if (winner === undefined || shouldReplacePhysicalProjectWinner(winner, project)) {
      group.winners.set(physicalProjectKey, project);
    }
    const ref = scopeProjectRef(project.environmentId, project.id);
    group.refs.set(scopedProjectKey(ref), ref);
  }

  return Array.from(groups, ([key, { winners, refs }]) => {
    const members = Array.from(winners, ([physicalProjectKey, project]) => ({
      physicalProjectKey,
      project,
    }));
    const pickable = members.find((member) => isPickableProjectMember(member.project));
    const representative = (pickable ?? members[0]!).project;
    return {
      key,
      label:
        representative.isScratch &&
        (input.groupScratchProjects ||
          representative.hasCustomTitle !== true ||
          representative.title === SCRATCH_PROJECT_TITLE)
          ? resolve(msg("No project"))
          : representative.title,
      representative,
      members,
      memberProjectRefs: [...refs.values()],
      pinned: members.some((member) => member.project.pinnedAt != null),
      archived: pickable === undefined,
    };
  });
}
