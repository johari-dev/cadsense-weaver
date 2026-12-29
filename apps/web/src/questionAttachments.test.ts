import {
  makeThreadRequestsResolvedAnnouncer,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { scopedThreadKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  ApprovalRequestId,
  EnvironmentId,
  ProjectId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
  countPreparingComposerImages,
} from "./components/chat/preparingComposerImages";
import { snapshotComposerSend } from "./components/ChatView.logic";
import { restoreComposerDraft } from "./components/chat/chatViewSend";
import { toastManager } from "./components/ui/toast";
import { shouldRenderThreadScopedToast } from "./components/ui/toast.logic";
import { DraftId, queuedRunEditDraftId, useComposerDraftStore } from "./composerDraftStore";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  fileContextReference,
  imageContextReference,
  threadContextReference,
} from "./lib/composerContextRecords";
import {
  questionAttachmentDraftId,
  changeQuestionAttachmentPreparation,
  clearQuestionAttachmentDraft,
  holdQuestionAttachmentPreparation,
  moveDraftAttachments,
  setQuestionAttachmentsAside,
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
  useQuestionAttachmentPreparation,
} from "./questionAttachments";

const release = vi.hoisted(() =>
  vi.fn<typeof import("./lib/attachmentUploadQueue").releaseDraftAttachments>(),
);
vi.mock("./lib/attachmentUploadQueue", () => ({ releaseDraftAttachments: release }));
const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const requestId = ApprovalRequestId.make("request-1");

function file(id: string) {
  return {
    type: "file" as const,
    id,
    name: `${id}.txt`,
    mimeType: "text/plain",
    sizeBytes: 1,
    file: new File(["x"], `${id}.txt`, { type: "text/plain" }),
  };
}

function makeImage(id: string) {
  return {
    type: "image" as const,
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: `blob:${id}`,
    file: new File(["x"], `${id}.png`, { type: "image/png" }),
  };
}

function captureToasts() {
  const notify = vi.spyOn(toastManager, "add").mockReturnValue("warning");
  onTestFinished(() => notify.mockRestore());
  return notify;
}

function fillerFiles(count: number) {
  return Array.from({ length: count }, (_, i) => file(`filler-${i}`));
}

beforeEach(() => {
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  useQuestionAttachmentPreparation.setState({ counts: {} });
  usePendingUserInputAnswers.setState({}, true);
  usePendingUserInputQuestionIndex.setState({}, true);
  release.mockClear();
});
it("keeps question files separate from the normal draft and other questions", () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const store = useComposerDraftStore.getState();
  const first = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
  const second = questionAttachmentDraftId(environmentId, threadId, requestId, "second");
  store.setPrompt({ environmentId, threadId }, "Unsent prompt");
  const image = {
    type: "image" as const,
    id: "image-1",
    name: "image.png",
    mimeType: "image/png",
    sizeBytes: 5,
    previewUrl: "blob:question-image",
    file: new File(["image"], "image.png", { type: "image/png" }),
  };
  store.addImages(first, [image]);
  store.addFiles(second, [
    {
      type: "file",
      id: "file-1",
      name: "spec.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      file: new File(["spec"], "spec.txt", { type: "text/plain" }),
    },
  ]);
  changeQuestionAttachmentPreparation(first, 1);
  expect(store.getComposerDraft(first)?.images).toHaveLength(1);
  expect(store.getComposerDraft(second)?.files).toHaveLength(1);
  clearQuestionAttachmentDraft(first);
  expect(store.getComposerDraft(first)).toBeNull();
  expect(store.getComposerDraft(second)?.files).toHaveLength(1);
  expect(store.getComposerDraft({ environmentId, threadId })?.prompt).toBe("Unsent prompt");
  expect(useQuestionAttachmentPreparation.getState().counts[first]).toBeUndefined();
  expect(release).toHaveBeenCalledWith([image]);
  expect(revoke).toHaveBeenCalledWith(image.previewUrl);
  revoke.mockRestore();
});

it("keeps a download held before its attachments were set aside out of the next answer", () => {
  const key = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
  const stale = holdQuestionAttachmentPreparation(key);
  expect(
    setQuestionAttachmentsAside(key, { environmentId, threadId }, { environmentId, threadId }),
  ).toEqual([]);
  const current = holdQuestionAttachmentPreparation(key);

  expect(stale.owns()).toBe(false);
  stale.release();
  expect(useQuestionAttachmentPreparation.getState().counts[key]).toBe(1);
  expect(current.owns()).toBe(true);
  current.release();
  expect(useQuestionAttachmentPreparation.getState().counts[key] ?? 0).toBe(0);
});

// Finished attachments go to the composer's draft and images still preparing to the thread's, so
// each needs room only for its share, unless both are one draft, as on a draft thread's route.
it.each([
  { target: "queued edit", full: "queued edit", ready: 1, preparing: 1, setAside: true },
  { target: "queued edit", full: "thread", ready: 2, preparing: 0, setAside: true },
  { target: "draft thread", full: "draft thread", ready: 1, preparing: 1, setAside: false },
] as const)(
  "answering from a $target while the $full is one short of the limit sets aside: $setAside",
  ({ target, full, ready, preparing, setAside }) => {
    const store = useComposerDraftStore.getState();
    const thread = { environmentId, threadId };
    const key = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
    onTestFinished(() => {
      cancelPreparingComposerImages(key);
      cancelPreparingComposerImages(scopedThreadKey(thread));
    });
    const draftThread = DraftId.make("draft-1");
    if (target === "draft thread") {
      store.setProjectDraftThreadId(
        scopeProjectRef(environmentId, ProjectId.make("project-1")),
        draftThread,
        { threadId },
      );
    }
    const drafts = {
      thread,
      "queued edit": queuedRunEditDraftId(thread, "run-1"),
      "draft thread": draftThread,
    };
    store.addFiles(drafts[full], fillerFiles(PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1));
    const readyIds = Array.from({ length: ready }, (_, i) => `ready-${i}`);
    store.addFiles(key, readyIds.map(file));
    const preparingIds = Array.from({ length: preparing }, (_, i) => `preparing-${i}`);
    addPreparingComposerImages(
      key,
      preparingIds.map((id) => ({
        id,
        name: `${id}.png`,
        file: new File(["p"], id),
        hidden: false,
      })),
    );

    expect(setQuestionAttachmentsAside(key, drafts[target], thread)).toEqual(
      setAside ? [...readyIds, ...preparingIds] : null,
    );
    const landed = store.getComposerDraft(drafts[target])?.files.map(({ id }) => id) ?? [];
    expect(landed.filter((id) => id.startsWith("ready-"))).toEqual(setAside ? readyIds : []);
    expect(countPreparingComposerImages(scopedThreadKey(thread))).toBe(setAside ? preparing : 0);
  },
);

it("clears attachment drafts for requests the thread resolved, wherever they were answered", () => {
  const store = useComposerDraftStore.getState();
  const pending = RuntimeRequestId.make("pending");
  const resolved = RuntimeRequestId.make("resolved");
  const otherThread = ThreadId.make("thread-2");
  const keep = questionAttachmentDraftId(environmentId, threadId, pending, "first");
  const drop = questionAttachmentDraftId(environmentId, threadId, resolved, "first");
  const elsewhere = questionAttachmentDraftId(environmentId, otherThread, resolved, "first");
  for (const key of [keep, drop, elsewhere]) store.setPrompt(key, "Answer context");
  changeQuestionAttachmentPreparation(drop, 1);
  usePendingUserInputAnswers.setState({
    [userInputDraftKey(environmentId, threadId, resolved)]: { first: { customAnswer: "Sent" } },
  });

  // The thread's projection synchronizes with only `pending` left, e.g. after
  // `resolved` was answered on another device while no composer showed it.
  makeThreadRequestsResolvedAnnouncer(
    environmentId,
    threadId,
  )([
    { id: pending, status: "pending" },
    { id: resolved, status: "resolved" },
  ]);

  expect(store.getComposerDraft(keep)?.prompt).toBe("Answer context");
  expect(store.getComposerDraft(drop)).toBeNull();
  expect(store.getComposerDraft(elsewhere)?.prompt).toBe("Answer context");
  expect(useQuestionAttachmentPreparation.getState().counts[drop]).toBeUndefined();
  // An answered question's text was sent, so it does not come back as a draft.
  expect(store.getComposerDraft({ environmentId, threadId })).toBeNull();
  expect(usePendingUserInputAnswers.getState()).toEqual({});
});

// Stop cancels an open question; a provider timeout expires it. Neither sends the answer.
it.each(["cancelled"] as const)(
  "returns typed answers and their thread chips to the thread draft when a question is %s",
  (status) => {
    const store = useComposerDraftStore.getState();
    const request = RuntimeRequestId.make("stopped");
    const reference = threadContextRecord(
      { environmentId, threadId: ThreadId.make("reference-thread") },
      "Reference work",
    );
    const answer = `Purple, like ${formatInlineContextReference(threadContextReference(reference))}`;
    store.setPrompt({ environmentId, threadId }, "Earlier draft");
    const questionDraft = questionAttachmentDraftId(environmentId, threadId, request, "first");
    store.setThreadContexts(questionDraft, [reference]);
    store.addFiles(questionDraft, [
      {
        type: "file",
        id: "notes",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        file: new File(["notes"], "notes.txt", { type: "text/plain" }),
      },
    ]);
    const photo = {
      type: "image" as const,
      id: "photo",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 5,
      previewUrl: "blob:photo",
      file: new File(["photo"], "photo.png", { type: "image/png" }),
    };
    store.addImages(questionDraft, [photo]);
    const savedPhoto = {
      id: "photo",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 5,
      dataUrl: "data:image/png;base64,cGhvdG8=",
    };
    void store.syncPersistedAttachments(questionDraft, [savedPhoto]);
    usePendingUserInputAnswers.setState({
      [userInputDraftKey(environmentId, threadId, request)]: {
        first: { customAnswer: answer },
        second: { customAnswer: "  " },
        third: { customAnswer: "Also this" },
      },
    });

    makeThreadRequestsResolvedAnnouncer(environmentId, threadId)([{ id: request, status }]);

    expect(store.getComposerDraft({ environmentId, threadId })).toMatchObject({
      prompt: `Earlier draft\n\n${answer}\n\nAlso this`,
      threadContexts: [reference],
      files: [expect.objectContaining({ name: "notes.txt" })],
      images: [expect.objectContaining({ id: "photo" })],
      persistedAttachments: [savedPhoto],
    });
    expect(usePendingUserInputAnswers.getState()).toEqual({});
  },
);

it.each(["same File", "same-size edit", "same upload", "different environment"] as const)(
  "stopping a question keeps answer chips on their own files in order (%s)",
  (source) => {
    const request = RuntimeRequestId.make("duplicate");
    const notify = captureToasts();
    const store = useComposerDraftStore.getState();
    const first = questionAttachmentDraftId(environmentId, threadId, request, "first");
    const second = questionAttachmentDraftId(environmentId, threadId, request, "second");
    const persisted = source === "same upload" || source === "different environment";
    const notes = file("notes");
    const original = {
      ...notes,
      file: persisted ? null : notes.file,
      uploadEnvironmentId: environmentId,
      uploadedAttachmentId: "upload-1",
    };
    const other = {
      ...original,
      id: "copy",
      file:
        source === "same-size edit"
          ? new File(["y"], notes.name, { type: notes.mimeType })
          : original.file,
      uploadedAttachmentId: persisted ? "upload-1" : "upload-2",
      uploadEnvironmentId:
        source === "different environment" ? EnvironmentId.make("environment-2") : environmentId,
    };
    const last = file("last");
    store.addFiles(first, [original]);
    store.addFiles(second, [other, last]);
    const chip = formatInlineContextReference(fileContextReference(original));
    const copy = formatInlineContextReference(fileContextReference(other));
    usePendingUserInputAnswers.setState({
      [userInputDraftKey(environmentId, threadId, request)]: {
        first: { customAnswer: `Like ${chip}` },
        second: { customAnswer: `Also ${copy} and ${copy}` },
      },
    });

    makeThreadRequestsResolvedAnnouncer(
      environmentId,
      threadId,
    )([{ id: request, status: "cancelled" }]);

    const draft = store.getComposerDraft({ environmentId, threadId });
    const shared = source === "same File" || source === "same upload";
    const expected = shared ? [original, last] : [original, other, last];
    expect(draft?.files).toEqual(expected);
    expected.forEach((entry, index) => expect(draft?.files[index]?.file).toBe(entry.file));
    const restored = shared ? chip : copy;
    expect.soft(draft?.prompt).toBe(`Like ${chip}\n\nAlso ${restored} and ${restored}`);
    expect(release.mock.calls.flatMap(([items]) => items)).toEqual(
      source === "same File" ? [other] : [],
    );
    expect(store.getComposerDraft(first)).toBeNull();
    expect(store.getComposerDraft(second)).toBeNull();
    expect(usePendingUserInputAnswers.getState()).toEqual({});
    expect(notify).not.toHaveBeenCalled();
  },
);

it("moving an answer skips a shared upload without releasing it or claiming its local id", () => {
  const store = useComposerDraftStore.getState();
  const thread = { environmentId, threadId };
  const key = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
  const held = {
    ...file("notes"),
    file: null,
    uploadEnvironmentId: environmentId,
    uploadedAttachmentId: "shared",
  };
  store.addFiles(thread, [held]);
  store.addFiles(key, [{ ...held, id: "copy" }]);
  expect(moveDraftAttachments(key, thread)).toEqual([]);
  expect(store.getComposerDraft(key)).toBeNull();
  expect(store.getComposerDraft(thread)?.files).toEqual([held]);
  expect(release.mock.calls.flatMap(([items]) => items)).toEqual([]);
});

it("a same-size edit gets the last slot before the next file on a failed send", () => {
  const notify = captureToasts();
  const store = useComposerDraftStore.getState();
  const thread = { environmentId, threadId };
  const original = file("notes");
  const edit = {
    ...original,
    id: "edit",
    file: new File(["y"], original.name, { type: original.mimeType }),
  };
  const extra = file("extra");
  store.addFiles(thread, [original, ...fillerFiles(PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 2)]);
  const editChip = formatInlineContextReference(fileContextReference(edit));
  restoreComposerDraft(
    thread,
    snapshotComposerSend({
      prompt: `Keep ${editChip} ${formatInlineContextReference(fileContextReference(extra))}`,
      images: [],
      files: [edit, extra],
      threadContexts: [],
      replyTo: null,
    }),
  );
  const draft = store.getComposerDraft(thread);
  expect(draft?.files.at(-1)?.file).toBe(edit.file);
  expect(draft?.prompt).toBe(`Keep ${editChip}`);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(renderToStaticMarkup(notify.mock.calls[0]![0].description)).toContain(extra.name);
});

it.each(["failed send", "cancelled", "expired"] as const)(
  "%s: fills the last slot and warns only for attachments over the limit",
  (path) => {
    const notify = captureToasts();
    const store = useComposerDraftStore.getState();
    const thread = { environmentId, threadId };
    const existing = file("existing");
    const existingChip = formatInlineContextReference(fileContextReference(existing));
    store.addFiles(thread, [existing, ...fillerFiles(PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 2)]);
    store.setPrompt(thread, `New draft ${existingChip}`);

    const kept = makeImage("kept");
    const lostImage = makeImage("overflow");
    const lostFile = file("notes");
    const keptChip = formatInlineContextReference(imageContextReference(kept));
    const imageChip = formatInlineContextReference(imageContextReference(lostImage));
    const fileChip = formatInlineContextReference(fileContextReference(lostFile));
    const prompt = `Compare ${imageChip} ${keptChip} with ${fileChip} ${imageChip}`;
    const images = [kept, lostImage];
    const files = [existing, lostFile];
    if (path === "failed send") {
      restoreComposerDraft(
        thread,
        snapshotComposerSend({ prompt, images, files, threadContexts: [], replyTo: null }),
      );
    } else {
      const request = RuntimeRequestId.make("stopped-full");
      const key = questionAttachmentDraftId(environmentId, threadId, request, "first");
      store.addImages(key, images);
      store.addFiles(key, files);
      usePendingUserInputAnswers.setState({
        [userInputDraftKey(environmentId, threadId, request)]: { first: { customAnswer: prompt } },
      });
      makeThreadRequestsResolvedAnnouncer(environmentId, threadId)([{ id: request, status: path }]);
      expect(store.getComposerDraft(key)).toBeNull();
      expect(release).toHaveBeenCalledWith([lostImage, lostFile]);
    }

    const draft = store.getComposerDraft(thread);
    expect(draft?.files).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1);
    expect(draft?.images.map(({ id }) => id)).toEqual([kept.id]);
    expect.soft(draft?.prompt).toBe(`New draft ${existingChip}\n\nCompare ${keptChip} with`);
    expect(notify).toHaveBeenCalledTimes(1);
    const [toast] = notify.mock.calls[0]!;
    expect(toast.type).toBe("warning");
    // A side chat can be docked next to its parent, which owns the route.
    expect(
      shouldRenderThreadScopedToast(toast.data, {
        environmentId,
        threadId: ThreadId.make("parent"),
      }),
    ).toBe(true);
    expect(renderToStaticMarkup(toast.title)).toBe("Some attachments were not restored");
    expect(renderToStaticMarkup(toast.description)).toBe(
      `overflow.png, notes.txt could not be restored: the composer is at its ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS}-attachment limit.`,
    );
  },
);

it("warns for a file moved back to a full question draft", () => {
  const notify = captureToasts();
  const store = useComposerDraftStore.getState();
  const thread = { environmentId, threadId };
  const key = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
  store.addFiles(key, fillerFiles(PROVIDER_SEND_TURN_MAX_ATTACHMENTS));
  const extra = file("extra");
  store.addFiles(thread, [extra]);
  expect(moveDraftAttachments(thread, key)).toEqual([]);
  expect(release).toHaveBeenCalledWith([extra]);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(renderToStaticMarkup(notify.mock.calls[0]![0].description)).toContain(extra.name);
});

it("silently skips duplicates and replaces a reattach marker even at the limit", () => {
  const notify = captureToasts();
  const store = useComposerDraftStore.getState();
  const thread = { environmentId, threadId };
  const existing = makeImage("existing");
  const duplicate = file("duplicate");
  const picked = file("picked");
  const marker = { ...picked, id: "marker", file: null };
  const imageCopy = { ...existing, id: "another-image" };
  const fileCopy = { ...duplicate, id: "another-file" };
  store.addImages(thread, [existing]);
  store.addFiles(thread, [duplicate, marker], { appendReference: true });
  store.addFiles(thread, fillerFiles(PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 3));
  restoreComposerDraft(
    thread,
    snapshotComposerSend({
      prompt: `Retry ${formatInlineContextReference(imageContextReference(imageCopy))} ${formatInlineContextReference(fileContextReference(fileCopy))}`,
      images: [imageCopy],
      files: [fileCopy, picked],
      threadContexts: [],
      replyTo: null,
    }),
  );
  const draft = store.getComposerDraft(thread);
  expect(draft?.images).toEqual([existing]);
  expect(draft?.files).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1);
  expect(draft?.files.slice(0, 2)).toEqual([duplicate, picked]);
  expect(draft?.prompt).toContain(
    `Retry ${formatInlineContextReference(imageContextReference(existing))} ${formatInlineContextReference(fileContextReference(duplicate))}`,
  );
  expect(draft?.prompt).toContain(formatInlineContextReference(fileContextReference(picked)));
  expect(notify).not.toHaveBeenCalled();
});
