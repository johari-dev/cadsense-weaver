import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const testState = vi.hoisted(() => ({
  setPrompt: vi.fn(),
  router: {
    state: { location: { href: "/draft/draft-open" }, matches: [{ params: {} }] },
    navigate: vi.fn(),
  },
}));

vi.mock("@tanstack/react-router", () => ({
  useParams: () => null,
  useRouter: () => testState.router,
}));
vi.mock("../components/Sidebar.logic", () => ({
  orderItemsByPreferredIds: ({ items }: { items: unknown[] }) => items,
}));
vi.mock("../composerDraftStore", () => {
  const openDraft = {
    logicalProjectKey: "local:/project",
    promotedTo: null,
    threadId: "thread-open",
    createdAt: "2026-01-01T00:00:00.000Z",
    runtimeMode: "full-access",
    interactionMode: "default",
  };
  return {
    composerDraftHasUserContent: () => false,
    markPromotedDraftThreadByRef: vi.fn(),
    useComposerDraftStore: Object.assign(() => null, {
      getState: () => ({
        getComposerDraft: () => null,
        getDraftSessionByLogicalProjectKey: () => null,
        getDraftSession: () => openDraft,
        getDraftThread: () => null,
        applyStickyState: vi.fn(),
        setLogicalProjectDraftThreadId: vi.fn(),
        setModelSelection: vi.fn(),
        setPrompt: testState.setPrompt,
      }),
    }),
  };
});
vi.mock("../state/entities", () => ({
  readProjects: () => [
    {
      id: "project",
      environmentId: "local",
      workspaceRoot: "/project",
      defaultModelSelection: null,
    },
  ],
  readThreadShell: () => null,
}));
vi.mock("../state/projects", () => ({ defaultProjectFallbackReadyAtom: () => true }));
vi.mock("../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentServerConfigsAtom: Atom.make(new Map()) };
});
vi.mock("../threadRoutes", () => ({
  resolveThreadRouteTarget: () => ({ kind: "draft", draftId: "draft-open" }),
}));
vi.mock("../uiStateStore", () => ({
  legacyProjectCwdPreferenceKey: (cwd: string) => cwd,
  useUiStateStore: () => [],
}));

import { resolveDefaultProjectRef, useNewThreadHandler } from "./useHandleNewThread";

describe("useNewThreadHandler", () => {
  it("seeds the prompt into the empty draft that is already open", async () => {
    const opened = await useNewThreadHandler()(
      { environmentId: "local", projectId: "project" } as never,
      { prompt: "Read the playbook. " },
    );

    expect(opened?.draftId).toBe("draft-open");
    expect(testState.setPrompt).toHaveBeenCalledWith("draft-open", "Read the playbook. ");
    expect(testState.router.navigate).not.toHaveBeenCalled();
  });
});

describe("default project selection", () => {
  it("prefers the last used project in its environment and falls back when unavailable", () => {
    const projects = [
      { id: "project", environmentId: "first", workspaceRoot: "/first" },
      { id: "project", environmentId: "last-used", workspaceRoot: "/last-used" },
    ].map((project) => ({
      ...project,
      id: project.id as ProjectId,
      environmentId: project.environmentId as EnvironmentId,
      title: project.environmentId,
      defaultModelSelection: null,
      createdAt: "2026-11-09T00:00:00.000Z",
      updatedAt: "2026-11-09T00:00:00.000Z",
    }));
    expect(resolveDefaultProjectRef(projects, [], "last-used:project")).toEqual({
      environmentId: "last-used",
      projectId: "project",
    });
    expect(
      resolveDefaultProjectRef(projects.slice(0, 1), [], "last-used:project", false),
    ).toBeNull();
    expect(resolveDefaultProjectRef(projects.slice(0, 1), [], "last-used:project")).toEqual({
      environmentId: "first",
      projectId: "project",
    });
    expect(
      resolveDefaultProjectRef(
        [projects[0]!, { ...projects[1]!, archivedAt: "2026-11-09T00:00:00.000Z" }],
        [],
        "last-used:project",
      ),
    ).toEqual({ environmentId: "first", projectId: "project" });
  });
});
