import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { planProjectRemoval } from "@t3tools/client-runtime/state/projects";

describe("project removal confirmation", () => {
  const project = {
    id: ProjectId.make("project"),
    environmentId: EnvironmentId.make("local"),
    title: "Repo",
    workspaceRoot: "/work/repo",
  };
  const parentId = ThreadId.make("parent");
  const listed = { rootThreadId: parentId, parentThreadId: null, relationshipToParent: null };
  const child = { rootThreadId: parentId, parentThreadId: parentId };

  it("counts only the project's listed threads", () => {
    const own = { environmentId: project.environmentId, projectId: project.id };
    const plan = planProjectRemoval({
      members: [project],
      groupMemberCount: 1,
      hasOtherMembers: false,
      displayName: "Repo",
      threads: [
        { ...own, id: parentId, lineage: listed },
        {
          ...own,
          id: ThreadId.make("subagent"),
          lineage: { ...child, relationshipToParent: "subagent" },
        },
        {
          ...own,
          id: ThreadId.make("side-chat"),
          lineage: { ...child, relationshipToParent: "fork", sideChat: true },
        },
        {
          ...own,
          id: ThreadId.make("other"),
          projectId: ProjectId.make("other-project"),
          lineage: listed,
        },
      ],
      snapshotSequence: () => 7,
    });
    expect(plan.projectThreads).toHaveLength(3);
    expect(plan.confirmedThreads(project)).toEqual({
      expectedThreadIds: [parentId, ThreadId.make("subagent"), ThreadId.make("side-chat")],
      snapshotSequence: 7,
    });
    expect(plan.confirmationMessage).toContain('Remove project "Repo" and delete its 1 thread?');
    expect(plan.confirmationMessage).toContain("Path: /work/repo");
    expect(plan.confirmationMessage).toContain("This action cannot be undone.");
  });
});
