import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { composerTargetKey, useComposerDraftStore } from "../../composerDraftStore";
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
  expect(holdComposerSend(draftTarget)).toBeNull();

  // Two pastes compress separately; the first joining the draft is not an edit.
  addPreparingComposerImages(target, [preparingImage("first")]);
  addPreparingComposerImages(target, [preparingImage("second")]);
  const held = holdComposerSend(draftTarget);
  await expect(holdComposerSend(draftTarget)).resolves.toEqual({ status: "cancelled" });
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
    const cancelled = holdComposerSend(draftTarget);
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
