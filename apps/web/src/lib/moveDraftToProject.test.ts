import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { deriveLogicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
} from "../components/chat/preparingComposerImages";
import { composerTargetKey, DraftId, useComposerDraftStore } from "../composerDraftStore";
import { moveDraftToProject } from "./moveDraftToProject";

const pendingKeys = vi.hoisted(() => ({ ownerKey: null as string | null }));
vi.mock("../components/chat/pendingKeys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../components/chat/pendingKeys")>()),
  hasPendingKeys: (ownerKey: string) => pendingKeys.ownerKey === ownerKey,
}));
const environmentId = EnvironmentId.make("environment-local");
const draftId = DraftId.make("draft-1");

function makeProject(name: string): EnvironmentProject {
  return {
    id: ProjectId.make(name),
    environmentId,
    title: name,
    workspaceRoot: `/work/${name}`,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
  };
}

const current = makeProject("current");
const added = makeProject("added");
const currentRef = scopeProjectRef(environmentId, current.id);
const addedRef = scopeProjectRef(environmentId, added.id);
const addedDraftId = DraftId.make("draft-2");

function prepareScreenshot(id: DraftId) {
  const key = composerTargetKey(id);
  const file = new File(["image"], "screenshot.png", { type: "image/png" });
  addPreparingComposerImages(key, [{ id: "image", name: file.name, file, hidden: false }]);
  onTestFinished(() => cancelPreparingComposerImages(key));
}

beforeEach(() => {
  pendingKeys.ownerKey = null;
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  useComposerDraftStore.getState().setProjectDraftThreadId(currentRef, draftId);
});

describe("moveDraftToProject", () => {
  it("moves a draft the user wrote in, leaving no draft behind in its old project", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Plan the next project");

    expect(moveDraftToProject(draftId, added)).toBe(true);

    expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(draftId);
    expect(store.getDraftSessionByProjectRef(currentRef)).toBeNull();
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Plan the next project");
  });

  it("moves a draft with a CAD part, but not to a server that does not have the part", () => {
    const store = useComposerDraftStore.getState();
    const { threadId } = store.getDraftSession(draftId)!;
    store.setDraftCad({ environmentId, threadId }, { isThere: true, name: "Bracket" });

    const elsewhere = { ...added, environmentId: EnvironmentId.make("environment-elsewhere") };
    expect(moveDraftToProject(draftId, elsewhere)).toBe(false);
    expect(store.getDraftSessionByProjectRef(currentRef)?.draftId).toBe(draftId);
    prepareScreenshot(draftId);
    expect(moveDraftToProject(draftId, elsewhere)).toBe(false);

    expect(moveDraftToProject(draftId, added)).toBe(true);
    expect(store.getDraftSessionByProjectRef(addedRef)).toMatchObject({
      draftId,
      threadId,
      cad: { isThere: true, name: "Bracket" },
    });
  });

  it("moves a message to another server after its CAD tab was opened for nothing", () => {
    const store = useComposerDraftStore.getState();
    const { threadId } = store.getDraftSession(draftId)!;
    store.setDraftCad({ environmentId, threadId }, { isThere: false, name: null });
    const elsewhere = { ...added, environmentId: EnvironmentId.make("environment-elsewhere") };

    // Without a message there is nothing to take along, and the project there can have a draft of its own.
    expect(moveDraftToProject(draftId, elsewhere)).toBe(false);

    store.setPrompt(draftId, "Plan the next project");
    expect(moveDraftToProject(draftId, elsewhere)).toBe(true);
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Plan the next project");
    const moved = store.getDraftSession(draftId);
    expect(moved?.environmentId).toBe(elsewhere.environmentId);
    expect(moved?.cad).toBeUndefined();
  });

  it("moves a draft holding only pasted keys that are not saved yet", () => {
    const store = useComposerDraftStore.getState();
    pendingKeys.ownerKey = composerTargetKey(draftId);

    expect(moveDraftToProject(draftId, added)).toBe(true);
    expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(draftId);
  });

  it("moves a preparing screenshot and releases the empty destination draft", () => {
    const store = useComposerDraftStore.getState();
    store.setLogicalProjectDraftThreadId(deriveLogicalProjectKey(added), addedRef, addedDraftId);
    prepareScreenshot(draftId);

    expect(moveDraftToProject(draftId, added)).toBe(true);
    expect(store.getDraftSessionByProjectRef(currentRef)).toBeNull();
    expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(draftId);
    expect(store.getDraftSession(addedDraftId)).toBeNull();
  });

  it("leaves an empty source in place and keeps a displaced screenshot draft alive", () => {
    const store = useComposerDraftStore.getState();
    store.setLogicalProjectDraftThreadId(deriveLogicalProjectKey(added), addedRef, addedDraftId);
    prepareScreenshot(addedDraftId);

    expect(moveDraftToProject(draftId, added)).toBe(false);
    expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(addedDraftId);

    store.setPrompt(draftId, "Plan the next project");
    expect(moveDraftToProject(draftId, added)).toBe(true);
    expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(draftId);
    expect(store.getDraftSession(addedDraftId)?.projectId).toBe(added.id);
  });
});
