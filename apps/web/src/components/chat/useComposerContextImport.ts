import { useMessages, msg } from "gt-react";

import {
  ConnectionBlockedError,
  ConnectionTransientError,
} from "@t3tools/client-runtime/connection";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import type { ChatComposerProps } from "./ChatComposer";
import {
  type ChatAttachment,
  type ComposerContextClipboardFragment,
  type ComposerContextRecord,
  type EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@t3tools/contracts";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type DraftId,
  composerFileDedupKey,
  composerFileMatchesReattachMarker,
  composerFileNeedsReattach,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { type PendingUserInput } from "../../session-logic";
import {
  asKnownContextRecord,
  composerContextImportLookupIds,
  isSameComposerContextPayload,
} from "~/lib/composerContextRecords";
import { assetEnvironment } from "~/state/assets";
import { copiedComposerAttachmentFile } from "~/lib/copiedComposerAttachments";
import {
  countQuestionAttachments,
  holdQuestionAttachmentPreparation,
  questionAttachmentDraftId,
} from "../../questionAttachments";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { pendingDraftWork } from "./pendingDraftWork";
import {
  composerFilesHaveSameBytes,
  composerImageDedupKey,
  readComposerImageBytes,
} from "./composerAttachmentFiles";
import { serializeComposerImages } from "./composerImagePersistence";
import { randomUUID } from "~/lib/utils";
import { readPreparedConnection } from "~/state/session";
import { resolveAssetUrl } from "~/assets/assetUrls";
import {
  replaceComposerContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { toastManager } from "../ui/toast";
import {
  type ComposerDraftContextRecords,
  uploadedContextRecordFromDraft,
} from "../composerContextPresentation";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { useStableCallback } from "../../hooks/useStableCallback";
import { countPreparingComposerImages, invalidatePendingSubmit } from "./preparingComposerImages";
import type { QueuedAttachmentContextBinding } from "./composerContextUndo";
import { matchRestorableQueuedAttachment } from "./queuedMessageEdit";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";

const isUnreachable = Schema.is(
  Schema.Union([ConnectionTransientError, ConnectionBlockedError, EnvironmentRpcUnavailableError]),
);

async function downloadAttachmentBlob(url: string): Promise<Blob | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    return response.ok ? await response.blob() : null;
  } catch {
    return null;
  }
}

/**
 * Imports copied composer context (threads, images and files) into the open draft, and counts the attachment slots already spoken for.
 */
export function useComposerContextImport(input: {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ChatComposerProps["activeThreadId"];
  readonly composerDraftTarget: ChatComposerProps["composerDraftTarget"];
  readonly attachmentDraftTarget: ChatComposerProps["composerDraftTarget"];
  readonly attachmentTargetKey: string;
  readonly questionAttachmentTarget: DraftId | null;
  readonly pendingUserInputs: ReadonlyArray<PendingUserInput>;
  readonly composerContextRecords: ComposerDraftContextRecords;
  readonly addComposerFilesToDraft: (
    files: ComposerFileAttachment[],
    options?: { readonly allowDuplicates?: boolean },
  ) => {
    readonly committedIds: ReadonlyArray<string>;
  };
  readonly removedQueuedAttachments?: ReadonlyArray<QueuedAttachmentContextBinding> | undefined;
  readonly onRestoreQueuedAttachment?: ((attachment: ChatAttachment) => void) | undefined;
}) {
  const m = useStableCallback(useMessages());
  const {
    environmentId,
    activeThreadId,
    composerDraftTarget,
    attachmentDraftTarget,
    attachmentTargetKey,
    questionAttachmentTarget,
    pendingUserInputs,
    composerContextRecords,
    addComposerFilesToDraft,
    removedQueuedAttachments,
    onRestoreQueuedAttachment,
  } = input;
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const addComposerDraftImages = useComposerDraftStore((store) => store.addImages);
  const addComposerDraftThreadContexts = useComposerDraftStore((store) => store.addThreadContexts);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, { reportFailure: false });
  const countReservedAttachments = () => {
    const questionRequest = pendingUserInputs[0];
    const otherQuestionKeys =
      questionAttachmentTarget && questionRequest && activeThreadId
        ? questionRequest.questions
            .map((question) =>
              questionAttachmentDraftId(
                environmentId,
                activeThreadId,
                questionRequest.requestId,
                question.id,
              ),
            )
            .filter((key) => key !== questionAttachmentTarget)
        : [];
    const draft = getComposerDraft(attachmentDraftTarget);
    return (
      (draft?.images.length ?? 0) +
      (draft?.files.length ?? 0) +
      countPreparingComposerImages(attachmentTargetKey) +
      countQuestionAttachments(otherQuestionKeys)
    );
  };
  const questionThread =
    questionAttachmentTarget && activeThreadId
      ? scopeThreadRef(environmentId, activeThreadId)
      : null;
  const questionRequests = questionThread
    ? environmentThreadDetails.pendingRequestsAtom(questionThread)
    : null;
  const heldFiles = (attachment: Parameters<typeof composerFileDedupKey>[0]) =>
    getComposerDraft(attachmentDraftTarget)?.files.filter(
      (file) =>
        !composerFileNeedsReattach(file) &&
        composerFileDedupKey(file) === composerFileDedupKey(attachment),
    ) ?? [];
  // Name, type and size can match an edited copy; only these prove it is the pasted file.
  const isSameFile = (
    held: ComposerFileAttachment,
    file: File | undefined,
    attachmentId: string,
    sourceEnvironmentId: EnvironmentId,
  ) =>
    (file !== undefined && held.file === file) ||
    (held.uploadedAttachmentId === attachmentId &&
      held.uploadEnvironmentId === sourceEnvironmentId);
  const runAttachmentImport = async (
    record: Extract<ComposerContextRecord, { kind: "image" | "file" }>,
    localId: string,
    sourceEnvironmentId: EnvironmentId,
    questionPreparation: ReturnType<typeof holdQuestionAttachmentPreparation> | null,
    fail: (reason: string) => void,
  ) => {
    const copiedFile = copiedComposerAttachmentFile(sourceEnvironmentId, record.attachmentId);
    let file = copiedFile;
    if (!file) {
      const sourceConnection = readPreparedConnection(sourceEnvironmentId);
      if (!sourceConnection) {
        fail(m(msg("The original attachment is no longer available.")));
        return;
      }
      const result = await createAssetUrl({
        environmentId: sourceEnvironmentId,
        input: { resource: { _tag: "attachment", attachmentId: record.attachmentId } },
      });
      const url =
        result._tag === "Success"
          ? resolveAssetUrl(sourceConnection.httpBaseUrl, result.value.relativeUrl)
          : null;
      if (!url) {
        const cause = result._tag === "Failure" ? Cause.squash(result.cause) : null;
        fail(
          isUnreachable(cause)
            ? m(msg("The app's server is not reachable right now."))
            : m(msg("The original attachment is no longer available.")),
        );
        return;
      }
      const blob = await downloadAttachmentBlob(url);
      if (!blob) {
        fail(m(msg("Downloading it from the source failed.")));
        return;
      }
      file = new File([blob], record.name, { type: record.mimeType || blob.type });
      if (record.kind === "image") await readComposerImageBytes(file);
    }
    const stagedImage: ComposerImageAttachment | null =
      record.kind === "image"
        ? {
            type: "image",
            id: localId,
            name: record.name,
            mimeType: file.type,
            sizeBytes: file.size,
            previewUrl: "",
            file,
          }
        : null;
    const ownsAttachment = () => {
      // Resolving the question or setting its attachments aside ends the slot this holds.
      if (questionPreparation) return questionPreparation.owns();
      const references = new Set(
        collectInlineContextIds(getComposerDraft(composerDraftTarget)?.prompt ?? ""),
      );
      return references.has(toKindScopedComposerContextId(record.kind, localId));
    };
    // A cached copy resolves before the paste inserts its chip; only a download can outlive it.
    if (!copiedFile && !ownsAttachment()) return;
    // Question cleanup can move an accepted image. Prepare its saved record before publishing it.
    const serialized = stagedImage ? await serializeComposerImages([stagedImage], []) : [];
    if (stagedImage && !ownsAttachment()) return;
    const metadata = { name: record.name, mimeType: file.type, sizeBytes: file.size };
    // The draft would drop a repeat of an attachment it holds; point the chip at that one.
    // A question answer keeps its chips outside the draft prompt, so it keeps the error.
    const candidates = questionPreparation || stagedImage ? [] : heldFiles(metadata);
    let held: ComposerImageAttachment | ComposerFileAttachment | undefined;
    if (stagedImage && !questionPreparation) {
      held = getComposerDraft(attachmentDraftTarget)?.images.find(
        (image) => composerImageDedupKey(image) === composerImageDedupKey(stagedImage),
      );
    }
    let compared = false;
    for (const candidate of candidates) {
      if (isSameFile(candidate, file, record.attachmentId, sourceEnvironmentId)) {
        held = candidate;
        break;
      }
      if (candidate.file === null) continue;
      compared = true;
      if (await composerFilesHaveSameBytes(candidate.file, file)) {
        held = candidate;
        break;
      }
    }
    if (compared) {
      // The paste has inserted its chip by now; the user may have removed it or the held file.
      if (!ownsAttachment()) return;
      if (held && !getComposerDraft(attachmentDraftTarget)?.files.some((f) => f.id === held?.id))
        held = undefined;
    }
    const heldDifferentBytes = candidates.length > 0 && !held;
    if (held) {
      const pasted = toKindScopedComposerContextId(record.kind, localId);
      const contextId = toKindScopedComposerContextId(record.kind, held.id);
      const prompt = getComposerDraft(composerDraftTarget)?.prompt ?? "";
      useComposerDraftStore.getState().setPrompt(
        composerDraftTarget,
        replaceComposerContextReferences(prompt, (occurrence) =>
          occurrence.contextId === pasted
            ? formatInlineContextReference({ ...occurrence, contextId })
            : occurrence.source,
        ),
      );
      return;
    }
    const replacesFileMarker =
      record.kind === "file" &&
      getComposerDraft(attachmentDraftTarget)?.files.some(
        (candidate) =>
          composerFileNeedsReattach(candidate) &&
          composerFileMatchesReattachMarker(candidate, metadata),
      );
    if (!replacesFileMarker && countReservedAttachments() >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      fail(m(msg("The attachment limit has been reached.")));
      return;
    }
    questionPreparation?.release();
    if (stagedImage) {
      const image = { ...stagedImage, previewUrl: URL.createObjectURL(file) };
      const accepted = addComposerDraftImages(attachmentDraftTarget, [image]);
      if (!accepted.includes(localId)) {
        fail(m(msg("The draft rejected this attachment (duplicate or attachment limit reached).")));
        return;
      }
      await useComposerDraftStore
        .getState()
        .appendPersistedAttachments(attachmentDraftTarget, [image], serialized);
    } else {
      const { committedIds } = addComposerFilesToDraft(
        [{ type: "file", id: localId, ...metadata, file }],
        { allowDuplicates: heldDifferentBytes },
      );
      if (!committedIds.includes(localId))
        fail(m(msg("The draft rejected this attachment (duplicate or attachment limit reached).")));
    }
  };
  const importAttachmentRecord = async (
    record: Extract<ComposerContextRecord, { kind: "image" | "file" }>,
    localId: string,
    sourceEnvironmentId: EnvironmentId,
  ) => {
    // The chip lands in the draft immediately while these bytes are still downloading. Count
    // the transfer against its own draft so a send cannot snapshot a message whose chip has no
    // attachment behind it, and so bytes for an abandoned draft never enter the next one.
    const importTargetKey = attachmentTargetKey;
    pendingDraftWork.begin(importTargetKey);
    const releaseRequests = questionRequests ? appAtomRegistry.mount(questionRequests) : undefined;
    const questionPreparation = questionAttachmentTarget
      ? holdQuestionAttachmentPreparation(questionAttachmentTarget)
      : null;
    const fail = (reason: string) => {
      invalidatePendingSubmit(attachmentTargetKey);
      toastManager.add({
        type: "error",
        title: m(msg`Couldn't bring ${{ name: record.name }} into this message`),
        description: m(msg`${{ reason }} Remove the chip or attach the file again.`),
      });
    };
    await runAttachmentImport(record, localId, sourceEnvironmentId, questionPreparation, fail)
      .catch(() => fail(m(msg("Downloading it from the source failed."))))
      .finally(() => {
        questionPreparation?.release();
        releaseRequests?.();
        pendingDraftWork.end(importTargetKey);
      });
  };
  const importContextRecords = (
    records: ReadonlyArray<ComposerContextRecord>,
    sourceEnvironmentId: EnvironmentId | null,
    threadDraftTarget = attachmentDraftTarget,
  ): ReadonlyMap<string, string> => {
    const rewritten = new Map<string, string>();
    for (const candidate of records) {
      // Producer ids fold into context ids, so two different excerpts can collide. Only skip
      // when the draft already holds the same payload; a colliding but different record is
      // re-minted under a fresh id so both survive the paste. Threads resolve below.
      const record = asKnownContextRecord(candidate);
      if (!record) continue;
      const existing = composerContextImportLookupIds(record).flatMap((contextId) => {
        const found = composerContextRecords.get(contextId);
        return found ? [found] : [];
      })[0];
      // Upload completion can change the server id since copy; the local bytes still match.
      if (
        sourceEnvironmentId !== null &&
        (record.kind === "image" || record.kind === "file") &&
        (existing?.kind === "image" || existing?.kind === "file") &&
        existing.record.file !== null &&
        existing.record.file ===
          copiedComposerAttachmentFile(sourceEnvironmentId, record.attachmentId)
      )
        continue;
      const existingRecord =
        existing?.kind === "thread" || existing?.kind === "cad"
          ? existing.record
          : existing
            ? (uploadedContextRecordFromDraft(existing) ?? undefined)
            : undefined;
      if (
        existingRecord &&
        isSameComposerContextPayload(existingRecord, record) &&
        record.kind !== "thread"
      )
        continue;
      const conflicts = existing !== undefined;
      switch (record.kind) {
        case "thread": {
          // The agent reads threads on its own server only.
          if (record.environmentId !== environmentId) break;
          // Threads reuse their destination record by identity, reminting only on an ID collision.
          const threads = getComposerDraft(threadDraftTarget)?.threadContexts ?? [];
          const attached = threads.find(
            (thread) =>
              thread.kind === "thread" &&
              thread.environmentId === record.environmentId &&
              thread.threadId === record.threadId,
          );
          const imported =
            attached ??
            (threads.some((thread) => thread.contextId === record.contextId)
              ? { ...record, contextId: toKindScopedComposerContextId("thread", randomUUID()) }
              : record);
          addComposerDraftThreadContexts(threadDraftTarget, [imported], {
            appendReference: false,
          });
          rewritten.set(record.contextId, imported.contextId);
          break;
        }
        case "cad": {
          const imported = conflicts
            ? { ...record, contextId: toKindScopedComposerContextId("cad", randomUUID()) }
            : record;
          addComposerDraftThreadContexts(threadDraftTarget, [imported], {
            appendReference: false,
          });
          rewritten.set(record.contextId, imported.contextId);
          break;
        }
        case "image":
        case "file": {
          if (questionAttachmentTarget === null && !conflicts) {
            const restored = matchRestorableQueuedAttachment({
              environmentId,
              sourceEnvironmentId,
              record,
              removedQueuedAttachments: removedQueuedAttachments ?? [],
            });
            if (restored) {
              onRestoreQueuedAttachment?.(restored.attachment);
              rewritten.set(record.contextId, restored.contextId);
              break;
            }
          }
          if (sourceEnvironmentId === null && !conflicts) {
            rewritten.set(record.contextId, record.contextId);
            break;
          }
          if (sourceEnvironmentId === null) break;
          // A cached file is added before its chip is inserted, too early to repoint the chip.
          // Only the very same file or upload is known to match here; the import compares bytes.
          const copied = copiedComposerAttachmentFile(sourceEnvironmentId, record.attachmentId);
          const held =
            record.kind === "file"
              ? heldFiles(
                  copied
                    ? { name: record.name, mimeType: copied.type, sizeBytes: copied.size }
                    : record,
                ).find((file) => isSameFile(file, copied, record.attachmentId, sourceEnvironmentId))
              : undefined;
          if (held) {
            rewritten.set(record.contextId, toKindScopedComposerContextId(record.kind, held.id));
            break;
          }
          const localId = randomUUID();
          rewritten.set(record.contextId, toKindScopedComposerContextId(record.kind, localId));
          void importAttachmentRecord(record, localId, sourceEnvironmentId);
          break;
        }
        default:
          break;
      }
    }
    return rewritten;
  };
  const importContextFragment = (
    fragment: ComposerContextClipboardFragment,
  ): ReadonlyMap<string, string> =>
    importContextRecords(fragment.records, fragment.source.environmentId);
  const importContextFragmentStable = useStableCallback(importContextFragment);

  return {
    countReservedAttachments,
    importContextRecords,
    importContextFragment,
    importContextFragmentStable,
  };
}
