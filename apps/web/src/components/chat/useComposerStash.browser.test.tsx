import { EnvironmentId, PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import {
  DraftId,
  hydrateImagesFromPersisted,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { isMacPlatform } from "../../lib/utils";
import {
  PROMPT_STASH_STORAGE_KEY,
  usePromptStashStore,
  writePromptStashStorageForTest,
} from "../../promptStashStore";
import { ToastProvider } from "../ui/toast";
import { type QueuedMessageStashMove, useComposerStash } from "./useComposerStash";

const releaseUpload = vi.hoisted(() => vi.fn());
vi.mock(import("../../lib/attachmentUploadQueue"), async (importOriginal) => ({
  ...(await importOriginal()),
  releasePersistedAttachmentUpload: releaseUpload,
  verifyStashedAttachmentUpload: async ({ attachmentId }: { attachmentId: string }) =>
    attachmentId.startsWith("expired-")
      ? { status: "missing" as const }
      : { status: "verified" as const },
}));

type StashInput = Parameters<typeof useComposerStash>[0];

function Harness({ input }: { input: StashInput }) {
  useComposerStash(input);
  return null;
}

function queuedEditInput(
  target: ReturnType<typeof DraftId.make>,
  promptRef: { current: string },
  editingQueuedMessage?: StashInput["editingQueuedMessage"],
): StashInput {
  const environmentId = EnvironmentId.make("stash-env");
  return {
    environmentId,
    composerDraftTarget: target,
    promptRef,
    readAttachmentDraft: () => ({ images: [], files: [] }),
    projectSelectionRequired: false,
    pendingUserInputs: [],
    activePendingProgress: null,
    prompt: promptRef.current,
    composerMenuOpen: false,
    isComposerCollapsedMobile: false,
    composerThreadContexts: [],
    attachmentTargetKey: target,
    isComposerDraftTargetOpen: () => true,
    composerEditorRef: { current: null },
    setComposerCursor: vi.fn(),
    setComposerTrigger: vi.fn(),
    importContextRecords: () => new Map(),
    expandMobileComposer: vi.fn(),
    ...(editingQueuedMessage ? { editingQueuedMessage } : {}),
  };
}

function pressStashShortcut() {
  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "s", ...mod, bubbles: true, cancelable: true }),
  );
}

it("moves an edited queued message to the stash and ends the edit", async () => {
  const target = DraftId.make("stash-queued-edit");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Queued follow-up, edited" };
  const onMovedToStash = vi.fn(async (move: QueuedMessageStashMove) => {
    move.clearComposer();
    return true;
  });
  await using _screen = await render(
    <Harness
      input={queuedEditInput(target, promptRef, { canMoveToStash: true, onMovedToStash })}
    />,
  );

  await act(pressStashShortcut);

  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Queued follow-up, edited",
    ]);
  });
  await vi.waitFor(() => expect(promptRef.current).toBe(""));
  expect(onMovedToStash).toHaveBeenCalledTimes(1);
});

it("restores a stashed code fragment with its first-line indentation", async () => {
  const target = DraftId.make("stash-leading-indent");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const original = '    if ready:\n        print("go")';
  const promptRef = { current: original };
  await using _screen = await render(<Harness input={queuedEditInput(target, promptRef)} />);

  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([original]);
  });
  expect(promptRef.current).toBe("");

  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  expect(promptRef.current).toBe(original);
});

function RestoreHarness({ input }: { input: StashInput }) {
  const { restoreStashEntryStable, stashQueue } = useComposerStash(input);
  return (
    <button type="button" onClick={() => void restoreStashEntryStable(stashQueue[0]!)}>
      Restore
    </button>
  );
}

it("keeps a stashed prompt in the stash until its images finish saving", async () => {
  const target = DraftId.make("stash-restore-while-saving");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const [screenshot] = hydrateImagesFromPersisted([
    {
      id: "stashed-screenshot",
      name: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: 68,
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    },
  ]);
  const read = FileReader.prototype.readAsDataURL;
  const held = Promise.withResolvers<() => void>();
  FileReader.prototype.readAsDataURL = function (blob) {
    FileReader.prototype.readAsDataURL = read;
    held.resolve(() => read.call(this, blob));
  };
  using _reader = {
    [Symbol.dispose]: () => {
      FileReader.prototype.readAsDataURL = read;
    },
  };
  const promptRef = { current: "Look at this screenshot" };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness
        input={{
          ...queuedEditInput(target, promptRef),
          readAttachmentDraft: () => ({ images: [screenshot!], files: [] }),
        }}
      />
    </ToastProvider>,
  );

  await act(pressStashShortcut);
  const finishReading = await held.promise;
  expect(promptRef.current).toBe("");

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  expect(usePromptStashStore.getState().entries.map((stashed) => stashed.prompt)).toEqual([
    "Look at this screenshot",
  ]);
  expect(promptRef.current).toBe("");
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Restore this prompt once its images are saved.");
  });

  finishReading();
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries[0]?.attachments.map((image) => image.id)).toEqual(
      ["stashed-screenshot"],
    );
  });
  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  expect(promptRef.current).toBe("Look at this screenshot");
  expect(
    useComposerDraftStore
      .getState()
      .getComposerDraft(target)
      ?.images.map((image) => image.id),
  ).toEqual(["stashed-screenshot"]);
});

const logMetadata = { name: "same.log", mimeType: "text/plain", sizeBytes: 4 };
const stashEnvironment = EnvironmentId.make("stash-env");

function uploadedLog(id: string) {
  return {
    ...logMetadata,
    type: "file" as const,
    id,
    file: null,
    uploadedAttachmentId: `${id}-upload`,
    uploadEnvironmentId: stashEnvironment,
  };
}

function stashLogs(id: string, files: { id: string; attachmentId: string }[]) {
  usePromptStashStore.getState().stashEntry({
    id,
    createdAt: "2026-12-19T00:00:00.000Z",
    prompt: files
      .map((file) =>
        formatComposerContextReference({
          kind: "file",
          contextId: toKindScopedComposerContextId("file", file.id),
          label: logMetadata.name,
        }),
      )
      .join(" "),
    attachments: [],
    droppedImageNames: [],
    files: files.map((file) => ({ ...logMetadata, ...file, environmentId: stashEnvironment })),
  });
}

it("restores matching file metadata once per upload and keeps only the attached chips", async () => {
  releaseUpload.mockClear();
  const target = DraftId.make("stash-matching-logs");
  const drafts = useComposerDraftStore.getState();
  using _cleanup = {
    [Symbol.dispose]: () => {
      drafts.clearComposerContent(target);
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  drafts.addFiles(target, [uploadedLog("draft")], { appendReference: true });
  const promptRef = { current: drafts.getComposerDraft(target)!.prompt };
  stashLogs("logs", [
    { id: "duplicate", attachmentId: "draft-upload" },
    { id: "stashed", attachmentId: "stashed-upload" },
    { id: "repeat", attachmentId: "stashed-upload" },
  ]);
  await using screen = await render(<RestoreHarness input={queuedEditInput(target, promptRef)} />);

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toEqual([]));
  const restored = drafts.getComposerDraft(target)!;
  expect(restored.files).toEqual([uploadedLog("draft"), uploadedLog("stashed")]);
  expect(promptRef.current).toBe(restored.prompt);
  expect(collectComposerContextReferences(restored.prompt).map((chip) => chip.contextId)).toEqual([
    toKindScopedComposerContextId("file", "draft"),
    toKindScopedComposerContextId("file", "stashed"),
  ]);
  expect(releaseUpload).not.toHaveBeenCalled();
});

it("fills a reattach marker at capacity and releases only unused overflow uploads", async () => {
  releaseUpload.mockClear();
  const target = DraftId.make("stash-full");
  const other = DraftId.make("stash-other-draft");
  const sending = DraftId.make("stash-sending");
  const sent = Promise.withResolvers<void>();
  const drafts = useComposerDraftStore.getState();
  using _cleanup = {
    [Symbol.dispose]: () => {
      sent.resolve();
      drafts.clearComposerContent(target);
      drafts.clearComposerContent(other);
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  drafts.addFiles(target, [{ ...logMetadata, type: "file", id: "marker", file: null }], {
    appendReference: true,
  });
  drafts.addFiles(
    target,
    Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) =>
      uploadedLog(`draft-${index}`),
    ),
    { allowDuplicates: true },
  );
  drafts.addFiles(other, [uploadedLog("other")]);
  drafts.addFiles(sending, [uploadedLog("sending")]);
  drafts.clearComposerContent(sending, { keepSavedUntil: sent.promise });
  const promptRef = { current: drafts.getComposerDraft(target)!.prompt };
  const shared = { id: "shared", attachmentId: "shared-upload" };
  stashLogs("other-stash", [shared]);
  stashLogs("logs", [
    { id: "duplicate", attachmentId: "draft-0-upload" },
    { id: "replacement", attachmentId: "replacement-upload" },
    shared,
    { id: "other", attachmentId: "other-upload" },
    { id: "sending", attachmentId: "sending-upload" },
    { id: "overflow", attachmentId: "overflow-upload" },
  ]);
  await using screen = await render(<RestoreHarness input={queuedEditInput(target, promptRef)} />);

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toHaveLength(1));
  const restored = drafts.getComposerDraft(target)!;
  expect(restored.files).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
  expect(restored.files[0]).toEqual(uploadedLog("replacement"));
  expect(promptRef.current).toBe(restored.prompt);
  // The original marker's chip and the stashed chip now point to the same file.
  expect(collectComposerContextReferences(restored.prompt).map((chip) => chip.contextId)).toEqual([
    toKindScopedComposerContextId("file", "replacement"),
    toKindScopedComposerContextId("file", "replacement"),
  ]);
  expect(releaseUpload).toHaveBeenCalledExactlyOnceWith({
    id: "overflow",
    attachmentId: "overflow-upload",
    environmentId: stashEnvironment,
  });
});

it("leaves the composer draft alone on Mod+S while a file editor outside the composer has focus", async () => {
  const target = DraftId.make("stash-outside-editor");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Draft in composer" };
  await using screen = await render(<Harness input={queuedEditInput(target, promptRef)} />);
  // The file editor is a contenteditable inside a shadow root, so its key events target the host.
  const host = document.createElement("diffs-container");
  const editor = document.createElement("div");
  editor.contentEditable = "true";
  host.attachShadow({ mode: "open" }).append(editor);
  screen.container.append(host);
  editor.focus();

  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  const event = new KeyboardEvent("keydown", {
    key: "s",
    ...mod,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  await act(() => {
    editor.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);

  promptRef.current = "Draft stashed from the composer";
  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Draft stashed from the composer",
    ]);
  });
});
