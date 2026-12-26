import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useClosedViewStore } from "./closedViewStore";
import {
  hostRightPanel,
  isPreviewFileSurface,
  migratePersistedRightPanelState,
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  selectThreadPanelOpen,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "./rightPanelStore";

const refA = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-A"));
const refB = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-B"));

beforeEach(() => {
  useClosedViewStore.setState({ entries: [] });
  useRightPanelStore.setState({
    byThreadKey: {},
    threadPanelVisibilityByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
  });
});

async function reloadRightPanelStore() {
  const { storage, name } = useRightPanelStore.persist.getOptions();
  const persisted = await storage!.getItem(name!);
  expect(persisted).not.toBeNull();
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  await storage!.setItem(name!, persisted!);
  await useRightPanelStore.persist.rehydrate();
  expect(useRightPanelStore.persist.hasHydrated()).toBe(true);
}

describe("rightPanelStore", () => {
  // A window of the chat's own leaves out the side chat, so it shows no panel, and the CAD fills it.
  it("does not fill a window with the CAD that showed no panel before, and opens it once", async () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    store.openThread(refA, ThreadId.make("side-chat"));
    store.setMaximized(refA, true);
    store.openCadOnce(refA, { isVisible: false, hasFocus: false });
    expect(state()).toMatchObject({ isOpen: true, activeSurfaceId: "cad", cadSeen: true });
    expect(state().maximized).toBeUndefined();
    expect(state().surfaces.map(({ kind }) => kind)).toEqual(["thread", "cad"]);

    store.closeAllSurfaces(refA);
    await reloadRightPanelStore();
    store.openCadOnce(refA, { isVisible: false, hasFocus: false });
    expect(state()).toMatchObject({ isOpen: false, surfaces: [], cadSeen: true });
  });

  it("opens a hosted side chat's panel actions in its parent's panel until unhosted", () => {
    const store = useRightPanelStore.getState();
    const unhost = hostRightPanel(refB, refA);
    store.openFile(refB, "src/app.ts");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "file:src/app.ts",
    );
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refB).surfaces,
    ).toEqual([]);
    unhost();
    store.openFile(refB, "src/app.ts");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refB)?.id).toBe(
      "file:src/app.ts",
    );
  });

  it("records single and bulk tab closes, newest first", () => {
    const store = useRightPanelStore.getState();
    store.openFile(refA, "src/app.ts");
    store.openFile(refA, "README.md");
    store.openThread(refA, ThreadId.make("side"));
    store.open(refA, "subagents");
    store.closeSurface(refA, "thread:side");
    store.closeSurfacesToRight(refA, "file:README.md");
    store.closeOtherSurfaces(refA, "file:src/app.ts");
    expect(
      useClosedViewStore
        .getState()
        .entries.map((entry) => (entry.kind === "panel-tab" ? entry.surface.id : null)),
    ).toEqual(["file:README.md", "subagents", "thread:side"]);
  });

  it.each([
    { choice: "file", choose: () => useRightPanelStore.getState().openFile(refA, "src/app.ts") },
    { choice: "hide", choose: () => useRightPanelStore.getState().close(refA) },
  ])("keeps a later $choice choice when subagents are offered", ({ choose }) => {
    const store = useRightPanelStore.getState();
    store.open(refA, "files");
    const revision = store.getUserActionRevision(refA);
    choose();
    const shown = () => {
      const { isOpen, activeSurfaceId, surfaces } = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        refA,
      );
      return { isOpen, activeSurfaceId, surfaces };
    };
    const chosen = shown();
    expect(store.openProactive(refA, { kind: "subagents", key: "c1" }, revision)).toBe(false);
    expect(shown()).toEqual(chosen);
  });

  it("does not treat resource reconciliation as a manual choice", () => {
    const store = useRightPanelStore.getState();
    store.openFile(refA, "src/app.ts");
    const revision = store.getUserActionRevision(refA);
    store.reconcileBrowserSurfaces(refA, ["agent-browser"]);
    store.reconcileFileSurfaces(refA, false);

    expect(store.openProactive(refA, { kind: "subagents", key: "c1" }, revision)).toBe(true);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe(
      "subagents",
    );
  });

  it("opens subagents proactively once per key and preserves dismissal across reload", async () => {
    const store = useRightPanelStore.getState();
    const activePanel = () =>
      selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA);
    const rev = () => store.getUserActionRevision(refA);

    expect(store.openProactive(refA, { kind: "subagents", key: "c1" }, rev())).toBe(true);
    expect(activePanel()).toBe("subagents");

    store.closeSurface(refA, "subagents");
    await reloadRightPanelStore();
    expect(store.openProactive(refA, { kind: "subagents", key: "c1" }, rev())).toBe(false);
    expect(activePanel()).toBeNull();
    expect(store.openProactive(refA, { kind: "subagents", key: "c1,c2" }, rev())).toBe(true);
    expect(activePanel()).toBe("subagents");

    store.close(refA);
    expect(store.openProactive(refA, { kind: "subagents", key: "c1,c2" }, rev())).toBe(false);
    expect(store.openProactive(refA, { kind: "subagents", key: "c1,c2,c3" }, rev())).toBe(true);
    expect(activePanel()).toBe("subagents");

    store.closeSurface(refA, "subagents");
    expect(store.openProactive(refA, { kind: "subagents", key: "c1,c2" }, rev())).toBe(false);
    expect(activePanel()).toBeNull();
    // A follow-up joins its child's entry, which was offered under its spawn record id.
    expect(
      store.openProactive(refA, { kind: "subagents", key: "c1|c4|thread:k1,c2,c3" }, rev()),
    ).toBe(false);
    // Its child stays seen once the spawn record drops out of the loaded window.
    expect(store.openProactive(refA, { kind: "subagents", key: "c4|thread:k1" }, rev())).toBe(
      false,
    );
    expect(activePanel()).toBeNull();
  });

  it("closes an open thread details popover when opening a thread tab while the panel is open", () => {
    const store = useRightPanelStore.getState();
    const popoverOpen = () =>
      selectThreadPanelOpen(
        useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
        refA,
        "popover",
      );
    store.open(refA, "subagents");
    store.setThreadPanelOpen(refA, "popover", true);
    expect(popoverOpen()).toBe(true);
    store.openThread(refA, ThreadId.make("child-1"));
    expect(popoverOpen()).toBe(false);
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "thread:child-1",
    );
  });

  it("opens a side chat or subagent once per thread, and never the panel's own thread", () => {
    const store = useRightPanelStore.getState();
    const child = ThreadId.make("child");
    store.openThread(refA, child);
    store.open(refA, "subagents");
    store.openThread(refA, child);
    store.openThread(refA, refA.threadId);
    const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(panel.surfaces.map((surface) => surface.id)).toEqual(["thread:child", "subagents"]);
    expect(panel.activeSurfaceId).toBe("thread:child");
  });

  // regression: #56014 a starting subagent switched an active side chat to the Subagents tab
  it("keeps an active side chat in front when subagents are offered proactively", () => {
    const store = useRightPanelStore.getState();
    store.openThread(refA, ThreadId.make("side"));
    const revisionAtTurnStart = store.getUserActionRevision(refA);
    store.openProactive(refA, { kind: "subagents", key: "c1" }, revisionAtTurnStart);
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "thread:side",
    );
  });

  it("adds the subagents tab behind an active side chat, and in front of one that shows no composer", () => {
    const store = useRightPanelStore.getState();
    store.openThread(refA, ThreadId.make("side"));
    const revision = store.getUserActionRevision(refA);
    expect(store.openProactive(refA, { kind: "subagents", key: "c1" }, revision)).toBe(true);
    const behind = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(behind.surfaces.map((surface) => surface.id)).toEqual(["thread:side", "subagents"]);
    expect(behind.activeSurfaceId).toBe("thread:side");

    store.closeSurface(refA, "subagents");
    store.openProactive(
      refA,
      { kind: "subagents", key: "c1,c2", activeThreadYields: true },
      store.getUserActionRevision(refA),
    );
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "subagents",
    );
  });

  it("drops saved tabs of kinds the panel no longer has", () => {
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "diff",
          surfaces: [
            { id: "diff", kind: "diff" },
            { id: "terminal:term-1", kind: "terminal", terminalIds: ["term-1"] },
            { id: "hologram:1", kind: "hologram" },
            null,
            { id: "files", kind: "files" },
          ],
        },
      },
    });
    expect(selectThreadRightPanelState(migrated.byThreadKey, refA)).toEqual({
      isOpen: true,
      // The saved id no longer names a surface, so the first one left is shown.
      activeSurfaceId: "files",
      surfaces: [{ id: "files", kind: "files" }],
    });
  });

  it("keeps side chat tabs saved before they became thread surfaces", () => {
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "side-chat:side",
          surfaces: [
            { id: "subagents", kind: "subagents" },
            { id: "side-chat:side", kind: "side-chat", threadId: "side" },
            { id: "side-chat:gone", kind: "side-chat" },
            { id: "thread:stale", kind: "thread", threadId: "sub" },
          ],
        },
      },
    });
    expect(selectThreadRightPanelState(migrated.byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "thread:side",
      surfaces: [
        { id: "subagents", kind: "subagents" },
        { id: "thread:side", kind: "thread", threadId: "side" },
        { id: "thread:sub", kind: "thread", threadId: "sub" },
      ],
    });
  });

  it("walks a folder browser up and back down in one tab", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    store.openFile(refA, "README.md");
    store.openFile(refA, "apps/web/src");

    store.navigateFolder(refA, "file:apps/web/src", "apps", "apps/web/src");
    expect(state().activeSurfaceId).toBe("file:apps");
    expect(state().surfaces).toEqual([
      expect.objectContaining({ id: "file:README.md" }),
      expect.objectContaining({
        id: "file:apps",
        relativePath: "apps",
        folderTrail: "apps/web/src",
      }),
    ]);

    store.navigateFolder(refA, "file:apps", "", "apps/web/src");
    expect(state().surfaces.map((surface) => surface.id)).toEqual(["file:README.md", "files"]);
    expect(state().surfaces[1]).toEqual({
      id: "files",
      kind: "files",
      folderTrail: "apps/web/src",
    });

    store.navigateFolder(refA, "files", "apps/web/src", "apps/web/src");
    expect(state().activeSurfaceId).toBe("file:apps/web/src");
    expect(state().surfaces[1]).toEqual({
      id: "file:apps/web/src",
      kind: "file",
      relativePath: "apps/web/src",
      revealLine: null,
      revealRequestId: 1,
    });
  });

  it("replaces the standalone explorer with peer file surfaces", () => {
    useRightPanelStore.getState().open(refA, "files");
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().openFile(refA, "README.md");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "file:README.md",
      surfaces: [
        {
          id: "file:src/index.ts",
          kind: "file",
          relativePath: "src/index.ts",
          revealLine: null,
          revealRequestId: expect.any(Number),
        },
        {
          id: "file:README.md",
          kind: "file",
          relativePath: "README.md",
          revealLine: null,
          revealRequestId: expect.any(Number),
        },
      ],
    });
  });

  it("reuses a file preview while preserving files opened permanently", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    store.open(refA, "files");
    store.openFile(refA, "src/index.ts", undefined, "preview");
    store.openFile(refA, "README.md", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual(["file:README.md"]);

    store.openFile(refA, "README.md");
    store.openFile(refA, "src/app.ts", undefined, "preview");
    store.openFile(refA, "README.md", undefined, "preview");
    store.openFile(refA, "package.json", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      "file:README.md",
      "file:package.json",
    ]);
    expect(state().activeSurfaceId).toBe("file:package.json");
    store.keepFile(refA, "package.json");
    expect(
      state().surfaces.find((surface) => surface.id === "file:package.json"),
    ).not.toHaveProperty("tabMode");
    store.openFile(refA, "src/other.ts", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      "file:README.md",
      "file:package.json",
      "file:src/other.ts",
    ]);
    expect(useClosedViewStore.getState().entries).toEqual([]);
  });

  it("keeps hosted and trailing-slash file previews consistently with openFile", () => {
    const store = useRightPanelStore.getState();
    const unhost = hostRightPanel(refB, refA);
    try {
      store.openFile(refB, "src/hosted.ts/", undefined, "preview");
      const preview = selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        refA,
      );
      expect(preview).toBeDefined();
      expect(isPreviewFileSurface(preview!)).toBe(true);

      store.keepFile(refB, "src/hosted.ts/");
      const kept = selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA);
      expect(kept).toBeDefined();
      expect(kept).not.toHaveProperty("tabMode");
      expect(isPreviewFileSurface(kept!)).toBe(false);
    } finally {
      unhost();
    }
  });

  it("validates persisted file tabMode values and caps preview tabs to one per thread", () => {
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "file:src/second.ts",
          surfaces: [
            {
              id: "attachment:att-1",
              kind: "file",
              relativePath: "README.md",
              revealLine: null,
              revealRequestId: 0,
              tabMode: "preview",
              attachment: {
                type: "file",
                id: "att-1",
                name: "README.md",
                mimeType: "text/markdown",
                sizeBytes: 12,
              },
            },
            {
              id: 123,
              kind: "file",
              relativePath: "src/malformed.ts",
              revealLine: null,
              revealRequestId: 0,
              tabMode: "preview",
            },
            {
              id: "file:src/kept.ts",
              kind: "file",
              relativePath: "src/kept.ts",
              revealLine: null,
              revealRequestId: 1,
              tabMode: "kept",
            },
            {
              id: "file:src/invalid.ts",
              kind: "file",
              relativePath: "src/invalid.ts",
              revealLine: null,
              revealRequestId: 2,
              tabMode: "bogus",
            },
            {
              id: "file:src/first.ts",
              kind: "file",
              relativePath: "src/first.ts",
              revealLine: null,
              revealRequestId: 3,
              tabMode: "preview",
            },
            {
              id: "file:src/second.ts",
              kind: "file",
              relativePath: "src/second.ts",
              revealLine: null,
              revealRequestId: 4,
              tabMode: "preview",
            },
          ],
        },
      },
    });
    const surfaces = migrated.byThreadKey["env-1:thread-A"]?.surfaces ?? [];
    expect(surfaces.filter(isPreviewFileSurface).map((surface) => surface.id)).toEqual([
      "file:src/second.ts",
    ]);
    for (const surface of surfaces) {
      if (surface.id === "file:src/second.ts") {
        expect(surface).toMatchObject({ tabMode: "preview" });
      } else {
        expect(surface).not.toHaveProperty("tabMode");
      }
    }
  });

  it("keeps a workspace file preview when an attachment shares its name", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    store.openAttachment(refA, {
      type: "file",
      id: "att-readme",
      name: "README.md",
      mimeType: "text/markdown",
      sizeBytes: 12,
    });
    store.openFile(refA, "README.md", undefined, "preview");
    store.keepFile(refA, "README.md");
    store.openFile(refA, "src/other.ts", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      "attachment:att-readme",
      "file:README.md",
      "file:src/other.ts",
    ]);
  });

  it("updates line reveal requests when reopening a file surface", () => {
    useRightPanelStore.getState().openFile(refA, "src/index.ts", 42);
    const requestId = () => {
      const surface = selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        refA,
      );
      if (surface?.kind !== "file") return expect.unreachable();
      return surface.revealRequestId;
    };
    const first = requestId();
    useRightPanelStore.getState().openFile(refA, "src/index.ts", 87);
    expect(requestId()).toBeGreaterThan(first);

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "file:src/index.ts",
      surfaces: [
        {
          id: "file:src/index.ts",
          kind: "file",
          relativePath: "src/index.ts",
          revealLine: 87,
          revealRequestId: expect.any(Number),
        },
      ],
    });

    useRightPanelStore.getState().openFile(refA, "src/index.ts");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "file:src/index.ts",
      surfaces: [
        {
          id: "file:src/index.ts",
          kind: "file",
          relativePath: "src/index.ts",
          revealLine: null,
          revealRequestId: expect.any(Number),
        },
      ],
    });
  });

  it("settles a file's line reveal only for the request that made it", () => {
    const fileSurface = () => {
      const surface = selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        refA,
      );
      if (surface?.kind !== "file") return expect.unreachable();
      return surface;
    };
    useRightPanelStore.getState().openFile(refA, "README.md", 12);
    const stale = fileSurface().revealRequestId;
    useRightPanelStore.getState().openFile(refA, "README.md", 30);

    useRightPanelStore.getState().settleFileReveal(refA, "README.md", stale);
    expect(fileSurface().revealLine).toBe(30);

    useRightPanelStore
      .getState()
      .settleFileReveal(refA, "README.md", fileSurface().revealRequestId);
    expect(fileSurface()).toMatchObject({ relativePath: "README.md", revealLine: null });
  });

  it("closing the active surface activates a neighboring surface", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().open(refA, "subagents");
    useRightPanelStore.getState().closeSurface(refA, "subagents");

    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "browser:tab-a",
    );
  });

  it("hides the panel when browser reconciliation removes its last session tab", () => {
    const store = useRightPanelStore.getState();
    store.openBrowser(refA, "tab-a");
    store.reconcileBrowserSurfaces(refA, []);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });

    store.openBrowser(refA, "tab-b");
    store.open(refA, "subagents");
    store.reconcileBrowserSurfaces(refA, []);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA),
    ).toMatchObject({ isOpen: true, activeSurfaceId: "subagents" });
  });

  it("skips the store write when browser reconciliation changes nothing", () => {
    const store = useRightPanelStore.getState();
    store.openBrowser(refA, "tab-a");
    let writes = 0;
    const unsubscribe = useRightPanelStore.subscribe(() => {
      writes += 1;
    });
    store.reconcileBrowserSurfaces(refA, ["tab-a"]);
    store.reconcileBrowserSurfaces(refA, ["tab-a", "tab-hidden"], new Set(["tab-hidden"]));
    store.reconcileBrowserSurfaces(refB, []);
    unsubscribe();
    expect(writes).toBe(0);
  });

  it("skips the store write when file reconciliation changes nothing", () => {
    const store = useRightPanelStore.getState();
    store.open(refA, "subagents");
    store.openFile(refA, "src/app.ts");
    let writes = 0;
    const unsubscribe = useRightPanelStore.subscribe(() => {
      writes += 1;
    });
    store.reconcileFileSurfaces(refA, true);
    store.reconcileFileSurfaces(refA, false);
    store.reconcileFileSurfaces(refA, false);
    store.reconcileFileSurfaces(refB, false);
    unsubscribe();
    expect(writes).toBe(1);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "subagents",
      surfaces: [{ id: "subagents", kind: "subagents" }],
    });
  });

  it("moves a surface to a new index and keeps it there through browser reconciliation", () => {
    const store = useRightPanelStore.getState();
    store.openFile(refA, "a.md");
    store.openBrowser(refA, "tab-a");
    store.open(refA, "subagents");
    const revision = store.getUserActionRevision(refA);
    const surfaceIds = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
        (surface) => surface.id,
      );

    store.moveSurface(refA, "browser:tab-a", 0);
    expect(surfaceIds()).toEqual(["browser:tab-a", "file:a.md", "subagents"]);
    store.moveSurface(refA, "browser:tab-a", 2);
    expect(surfaceIds()).toEqual(["file:a.md", "subagents", "browser:tab-a"]);
    store.moveSurface(refA, "browser:tab-a", 0);

    store.reconcileBrowserSurfaces(refA, ["tab-a", "tab-b"]);
    expect(surfaceIds()).toEqual(["browser:tab-a", "file:a.md", "subagents", "browser:tab-b"]);
    store.moveSurfaces(refA, ["file:a.md", "subagents"], "browser:tab-b");
    expect(surfaceIds()).toEqual(["browser:tab-a", "browser:tab-b", "file:a.md", "subagents"]);
    store.moveSurfaces(refA, ["file:a.md", "subagents"], "browser:tab-a");
    expect(surfaceIds()).toEqual(["file:a.md", "subagents", "browser:tab-a", "browser:tab-b"]);
    expect(store.getUserActionRevision(refA)).toBe(revision);
  });

  it("promotes a moved preview file tab without altering unmoved previews", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    store.open(refA, "subagents");
    store.openFile(refA, "README.md");
    store.openFile(refA, "src/preview.ts", undefined, "preview");

    store.moveSurfaces(refA, ["subagents"], "file:README.md");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      "file:README.md",
      "subagents",
      "file:src/preview.ts",
    ]);
    const stillPreview = state().surfaces.find((surface) => surface.id === "file:src/preview.ts");
    expect(stillPreview).toBeDefined();
    expect(isPreviewFileSurface(stillPreview!)).toBe(true);

    store.moveSurfaces(refA, ["file:src/preview.ts"], "file:src/preview.ts");
    const afterNoop = state().surfaces.find((surface) => surface.id === "file:src/preview.ts");
    expect(afterNoop).toBeDefined();
    expect(isPreviewFileSurface(afterNoop!)).toBe(true);

    store.moveSurfaces(refA, ["file:src/preview.ts"], "file:README.md");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      "file:src/preview.ts",
      "file:README.md",
      "subagents",
    ]);
    const promoted = state().surfaces.find((surface) => surface.id === "file:src/preview.ts");
    expect(promoted).toBeDefined();
    expect(promoted).not.toHaveProperty("tabMode");
    expect(isPreviewFileSurface(promoted!)).toBe(false);

    store.openFile(refA, "src/next.ts", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      "file:src/preview.ts",
      "file:README.md",
      "subagents",
      "file:src/next.ts",
    ]);
  });
});
