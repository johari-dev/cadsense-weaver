import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { endLink, openBeside, stopLink } from "../../cad/chatLinks";
import { composerTargetKey, DraftId, useComposerDraftStore } from "../../composerDraftStore";
import {
  addPreparingComposerImages,
  cancelHeldComposerSend,
  cancelPreparingComposerImages,
  holdComposerSend,
  getPreparingComposerImages,
  joinPreparedImagesToDraft,
  movedPreparingImageThread,
  movePreparingComposerImagesToThread,
  removePreparingComposerImages,
  returnPreparingComposerImagesFromThread,
} from "./preparingComposerImages";

function preparingImage(id: string) {
  return { id, name: `${id}.png`, file: new File(["png"], `${id}.png`), hidden: false };
}

it("holds a message send until its images join the draft, and cancels on edit, cancel, or new paste", async () => {
  const draftTarget = scopeThreadRef(EnvironmentId.make("environment-held"), ThreadId.make("held"));
  const target = composerTargetKey(draftTarget);
  const drafts = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => {
      cancelPreparingComposerImages(target);
      drafts.clearComposerContent(draftTarget);
    },
  };
  drafts.setPrompt(draftTarget, "check");
  expect(holdComposerSend(draftTarget, target)).toBeNull();

  // Two pastes compress separately; the first joining the draft is not an edit.
  addPreparingComposerImages(target, [preparingImage("first")]);
  addPreparingComposerImages(target, [preparingImage("second")]);
  const held = holdComposerSend(draftTarget, target);
  await expect(holdComposerSend(draftTarget, target)).resolves.toEqual({ status: "cancelled" });
  removePreparingComposerImages(target, new Set(["first"]));
  joinPreparedImagesToDraft(() => drafts.setPrompt(draftTarget, "check first"));
  removePreparingComposerImages(target, new Set(["second"]));
  await expect(held).resolves.toEqual({ status: "ready" });

  for (const cancel of [
    () => drafts.setPrompt(draftTarget, "check again"),
    () =>
      drafts.setProviderModelOptions(draftTarget, ProviderDriverKind.make("codex"), [
        { id: "reasoningEffort", value: "high" },
      ]),
    () => cancelHeldComposerSend(target),
    () => addPreparingComposerImages(target, [preparingImage("added-mid-wait")]),
    () => {
      addPreparingComposerImages("question-answer", [preparingImage("set-aside")]);
      movePreparingComposerImagesToThread("question-answer", draftTarget);
    },
    () => removePreparingComposerImages(target, new Set(["later"]), { cancelSubmission: true }),
  ]) {
    addPreparingComposerImages(target, [preparingImage("later")]);
    const cancelled = holdComposerSend(draftTarget, target);
    cancel();
    await expect(cancelled).resolves.toEqual({ status: "cancelled" });
    cancelPreparingComposerImages(target);
  }
});

it("returns images set aside while preparing so they finish in the answer again", () => {
  const thread = scopeThreadRef(EnvironmentId.make("environment-aside"), ThreadId.make("aside"));
  const threadKey = composerTargetKey(thread);
  const answer = "question-answer";
  using _store = {
    [Symbol.dispose]: () => {
      cancelPreparingComposerImages(answer);
      cancelPreparingComposerImages(threadKey);
    },
  };
  const restored = preparingImage("restored");
  addPreparingComposerImages(answer, [restored]);
  movePreparingComposerImagesToThread(answer, thread);
  addPreparingComposerImages(threadKey, [preparingImage("thread-own")]);

  expect(
    returnPreparingComposerImagesFromThread(thread, answer, new Set(["restored", "thread-own"])),
  ).toEqual(["restored"]);
  expect(getPreparingComposerImages(answer)).toEqual([restored]);
  expect(getPreparingComposerImages(threadKey).map(({ id }) => id)).toEqual(["thread-own"]);
  // Unmarked, its compression joins the answer's draft rather than the thread's.
  expect(movedPreparingImageThread(restored)).toBeUndefined();
});

it("holds a message for a CAD that is on its way into its thread, from whichever draft it goes", async () => {
  const environmentId = EnvironmentId.make("environment-cad");
  const threadRef = scopeThreadRef(environmentId, ThreadId.make("with-cad"));
  const threadKey = scopedThreadKey(threadRef);
  const drafts = useComposerDraftStore.getState();
  const [first, edited] = [DraftId.make("first-message"), DraftId.make("queued-edit")];
  const project = (name: string) => scopeProjectRef(environmentId, ProjectId.make(name));
  drafts.setProjectDraftThreadId(project("a"), first, { threadId: threadRef.threadId });
  using _store = {
    [Symbol.dispose]: () => {
      stopLink(threadRef);
      useComposerDraftStore.setState(drafts, true);
    },
  };
  expect(holdComposerSend(first, threadKey)).toBeNull();

  // Neither the next message nor a queued one that is edited has a chat of its own.
  for (const target of [first, edited, threadRef]) {
    drafts.setPrompt(target, "make it longer");
    const link = openBeside(threadRef, "https://cad.onshape.com/documents/1")!;
    const held = holdComposerSend(target, threadKey);
    endLink(threadRef, link, "open");
    await expect(held).resolves.toEqual({ status: "ready" });
  }
  for (const how of ["stopped", "failed"] as const) {
    const link = openBeside(threadRef, "https://cad.onshape.com/documents/1")!;
    const held = holdComposerSend(first, threadKey);
    endLink(threadRef, link, how);
    await expect(held).resolves.toEqual({ status: "cancelled" });
  }

  openBeside(threadRef, "https://cad.onshape.com/documents/1");
  const held = holdComposerSend(first, threadKey);
  drafts.setProjectDraftThreadId(project("b"), first, { threadId: threadRef.threadId });
  await expect(held).resolves.toEqual({ status: "cancelled" });
  expect(drafts.getComposerDraft(first)?.prompt).toBe("make it longer");
});
