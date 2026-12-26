import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

const testState = vi.hoisted(() => ({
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

import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
} from "../components/chat/preparingComposerImages";
import { composerTargetKey, DraftId, useComposerDraftStore } from "../composerDraftStore";
import { resolveDefaultProjectRef, useNewThreadHandler } from "./useHandleNewThread";

describe("useNewThreadHandler", () => {
  const project = scopeProjectRef(EnvironmentId.make("local"), ProjectId.make("project"));
  const draftId = DraftId.make("draft-open");

  beforeEach(() => {
    testState.router.navigate.mockClear();
    useComposerDraftStore.setState(useComposerDraftStore.getInitialState());
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId("local:/project", project, draftId);
  });

  it("seeds the prompt into the empty draft that is already open", async () => {
    useComposerDraftStore.setState({ logicalProjectDraftThreadKeyByLogicalProjectKey: {} });
    const opened = await useNewThreadHandler()(project, { prompt: "Read the playbook. " });

    expect(opened?.draftId).toBe(draftId);
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
      "Read the playbook. ",
    );
    expect(testState.router.navigate).not.toHaveBeenCalled();
  });

  it("seeds a new draft when the open draft holds only a preparing screenshot", async () => {
    const key = composerTargetKey(draftId);
    const file = new File(["image"], "screenshot.png", { type: "image/png" });
    addPreparingComposerImages(key, [{ id: "image", name: file.name, file, hidden: false }]);
    onTestFinished(() => cancelPreparingComposerImages(key));

    const opened = await useNewThreadHandler()(project, { prompt: "Review this issue" });

    const store = useComposerDraftStore.getState();
    expect(opened?.draftId).not.toBe(draftId);
    expect(store.getDraftSession(draftId)).not.toBeNull();
    expect(store.getComposerDraft(draftId)?.prompt ?? "").toBe("");
    expect(opened && store.getComposerDraft(opened.draftId)?.prompt).toBe("Review this issue");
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
