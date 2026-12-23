import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { useRightPanelStore } from "../rightPanelStore";
const state = vi.hoisted(() => ({
  familyLookupFails: false,
  scopes: new Map<string, Set<string>>(),
  threads: [] as {
    environmentId: EnvironmentId;
    id: ThreadId;
    projectId: ProjectId;
    title: string;
    worktreePath: string | null;
    lineage: {
      parentThreadId: ThreadId | null;
      relationshipToParent: "fork" | "subagent" | null;
      rootThreadId: ThreadId;
      sideChat?: boolean;
    };
    session: { status: "ready" | "stopped" } | null;
    runtime?: null;
    latestTurn: null;
  }[],
  familyThreads: [] as {
    id: ThreadId;
    lineage: {
      parentThreadId: ThreadId | null;
      relationshipToParent?: "fork" | "subagent" | null;
      sideChat?: boolean;
    };
  }[],
  requests: [] as { action: string; environmentId: string; input: { threadId?: string } }[],
  localEffects: [] as string[],
  confirm: vi.fn<(message: string) => Promise<boolean>>(),
  toasts: [] as string[],
  afterRequest: undefined as ((action: string) => void) | undefined,
}));

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({
    state: { location: { href: "/" }, matches: [] },
    history: { subscribe: () => () => {} },
    navigate: async () => {},
  }),
}));
vi.mock("../state/session", () => ({
  environmentSession: { sessionStateAtom: "session" },
  readEnvironmentScope: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) === true,
  readEnvironmentScopeDenied: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) !== true,
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand:
    (action: string) =>
    async (request: { environmentId: string; input: { threadId?: string } }) => {
      state.requests.push({ action, ...request });
      if (!state.scopes.get(request.environmentId)?.has(AuthOrchestrationOperateScope)) {
        return AsyncResult.failure(Cause.fail(new Error("Server denied the request")));
      }
      state.afterRequest?.(action);
      return AsyncResult.success(undefined);
    },
}));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: () => async () =>
    state.familyLookupFails
      ? AsyncResult.failure(Cause.fail(new Error("Family lookup failed")))
      : AsyncResult.success({ threads: state.familyThreads }),
}));
vi.mock("../state/orchestration", () => ({
  orchestrationEnvironment: { threadFamily: "threadFamily" },
}));
vi.mock("../state/threads", () => ({
  threadEnvironment: Object.fromEntries(
    [
      "archive",
      "unarchive",
      "delete",
      "settle",
      "unsettle",
      "pin",
      "unpin",
      "snooze",
      "unsnooze",
      "stopSession",
    ].map((action) => [action, action]),
  ),
}));
vi.mock("../state/server", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await importOriginal<typeof import("../state/server")>()),
    environmentServerConfigsAtom: Atom.make(new Map()),
  };
});
vi.mock("../state/entities", () => ({
  readEnvironmentServerConfigLoaded: () => true,
  readThreadShell: (ref: ScopedThreadRef) =>
    state.threads.find(
      (thread) => thread.environmentId === ref.environmentId && thread.id === ref.threadId,
    ) ?? null,
  readThreadShells: () => state.threads,
  readEnvironmentThreadRefs: (environmentId: EnvironmentId) =>
    state.threads
      .filter((thread) => thread.environmentId === environmentId)
      .map((thread) => ({ environmentId, threadId: thread.id })),
  readProject: () => ({ workspaceRoot: "/project" }),
}));
vi.mock("../components/Sidebar.logic", () => ({
  getFallbackThreadIdAfterDelete: () => null,
  pinOrderKeyBetween: () => "a",
}));
vi.mock("../composerDraftStore", () => ({
  useComposerDraftStore: (select: (store: unknown) => unknown) =>
    select({
      clearDraftThread: (ref: ScopedThreadRef) =>
        state.localEffects.push(`clear-draft:${ref.threadId}`),
      clearProjectDraftThreadById: () => state.localEffects.push("clear-project-draft"),
    }),
}));
vi.mock("../uiStateStore", () => ({
  useUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      markThreadVisited: () => state.localEffects.push("mark-visited"),
    }),
}));
vi.mock("../lib/archivedThreadsState", () => ({
  refreshArchivedThreadsForEnvironment: () => state.localEffects.push("refresh-archive"),
  readArchivedThreadShell: () => null,
}));
vi.mock("../lib/composerDraftUploads", () => ({
  releaseComposerDraftUploads: (ref: ScopedThreadRef) =>
    state.localEffects.push(`release-uploads:${ref.threadId}`),
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({ dialogs: { confirm: state.confirm } }),
}));
vi.mock("../threadRoutes", () => ({
  resolveThreadRouteRef: () => null,
  buildThreadRouteParams: (ref: ScopedThreadRef) => ref,
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: {
    add: (toast: { title?: string }) => {
      if (toast.title) state.toasts.push(toast.title);
    },
  },
}));
vi.mock("./useHandleNewThread", () => ({ useNewThreadHandler: () => async () => {} }));
vi.mock("./useSettings", () => ({
  useClientSettings: (select: (settings: unknown) => unknown) =>
    select({
      sidebarThreadSortOrder: "createdAt",
      confirmThreadDelete: true,
      confirmThreadUnpin: true,
    }),
}));

import { useThreadActions } from "./useThreadActions";

function seedThreadPanelState(ref: ScopedThreadRef) {
  useRightPanelStore.getState().show(ref);
  usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab"));
}

function threadPanelStatePresence(ref: ScopedThreadRef) {
  const key = scopedThreadKey(ref);
  return {
    rightPanel: key in useRightPanelStore.getState().byThreadKey,
    miniPlayer: key in usePreviewMiniPlayerStore.getState().byThreadKey,
  };
}
const panelStateKept = {
  rightPanel: true,
  miniPlayer: true,
};
const panelStateCleared = {
  rightPanel: false,
  miniPlayer: false,
};

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");
const target = { environmentId: secondary, threadId: ThreadId.make("thread") };
type ThreadActions = ReturnType<typeof useThreadActions>;
const operations = [
  {
    name: "archive",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.archiveThread(ref),
  },
  {
    name: "unarchive",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unarchiveThread(ref),
  },
  {
    name: "settle",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.settleThread(ref),
  },
  {
    name: "unsettle",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unsettleThread(ref),
  },
  {
    name: "snooze",
    run: (actions: ThreadActions, ref: ScopedThreadRef) =>
      actions.snoozeThread(ref, "2099-01-01T00:00:00Z"),
  },
  {
    name: "unsnooze",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unsnoozeThread(ref),
  },
  { name: "pin", run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.pinThread(ref) },
  {
    name: "unpin",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unpinThread(ref),
  },
] as const;

beforeEach(() => {
  state.familyLookupFails = false;
  state.familyThreads = [];
  state.scopes = new Map([
    [primary, new Set([AuthOrchestrationOperateScope])],
    [secondary, new Set<string>()],
  ]);
  state.threads = [
    {
      environmentId: secondary,
      id: target.threadId,
      projectId: ProjectId.make("project"),
      title: "Thread",
      worktreePath: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: target.threadId },
      session: null,
      latestTurn: null,
    },
  ];
  state.requests = [];
  state.localEffects = [];
  state.confirm.mockReset().mockResolvedValue(true);
  state.toasts = [];
  state.afterRequest = undefined;
  useRightPanelStore.setState(useRightPanelStore.getInitialState(), true);
  usePreviewMiniPlayerStore.setState(usePreviewMiniPlayerStore.getInitialState(), true);
});

describe("thread action permissions", () => {
  it.each(operations)("$name requires the target environment's grant", async ({ run }) => {
    const result = await run(useThreadActions(), target);
    expect(result._tag).toBe("Failure");
    expect(state.requests).toEqual([]);
    expect(state.localEffects).toEqual([]);
  });

  it.each(operations)(
    "$name works after the target gains only task permission",
    async ({ name, run }) => {
      const actions = useThreadActions();
      state.scopes.get(primary)!.clear();
      state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
      expect((await run(actions, target))._tag).toBe("Success");
      expect(state.requests).toEqual([
        expect.objectContaining({ action: name, environmentId: secondary }),
      ]);
    },
  );

  it("names an archived thread in its delete confirmation and preserves it on cancel", async () => {
    state.threads = [];
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.confirm.mockResolvedValue(false);
    await useThreadActions().confirmAndDeleteThread(target, "Archived release notes");
    expect(state.confirm).toHaveBeenCalledWith(
      expect.stringContaining('Delete thread "Archived release notes"?'),
      { variant: "destructive" },
    );
    expect(state.requests).toEqual([]);
  });

  it("deletes an archived thread only with its own environment's grant", async () => {
    state.familyThreads = [
      {
        id: ThreadId.make("side-chat"),
        lineage: { parentThreadId: target.threadId, sideChat: true },
      },
      { id: ThreadId.make("fork"), lineage: { parentThreadId: target.threadId } },
      {
        id: ThreadId.make("other-side-chat"),
        lineage: { parentThreadId: ThreadId.make("other-parent"), sideChat: true },
      },
    ];
    state.threads = [];
    seedThreadPanelState(target);
    const actions = useThreadActions();
    await actions.deleteThread(target);
    expect(state.requests).toEqual([]);
    expect(threadPanelStatePresence(target)).toEqual(panelStateKept);
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    expect((await actions.deleteThread(target))._tag).toBe("Success");
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "delete", environmentId: secondary }),
    ]);
    expect(threadPanelStatePresence(target)).toEqual(panelStateCleared);
    expect(state.localEffects).toEqual([
      "release-uploads:thread",
      "clear-draft:thread",
      "release-uploads:side-chat",
      "clear-draft:side-chat",
      "refresh-archive",
    ]);
    expect(state.localEffects).not.toContain("clear-draft:fork");
    expect(state.localEffects).not.toContain("clear-draft:other-side-chat");

    // The family read only finds drafts to clear; it never blocks the delete.
    state.familyLookupFails = true;
    state.requests = [];
    state.localEffects = [];
    expect((await actions.deleteThread(target))._tag).toBe("Success");
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "delete", environmentId: secondary }),
    ]);
    expect(state.localEffects).toContain("clear-draft:thread");
  });

  it("stops and deletes a live thread without asking", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    seedThreadPanelState(target);
    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.requests.map((request) => request.action)).toEqual(["stopSession", "delete"]);
    expect(threadPanelStatePresence(target)).toEqual(panelStateCleared);
  });
});
