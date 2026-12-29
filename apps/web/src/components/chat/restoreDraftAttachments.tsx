import {
  collectInlineContextIds,
  formatInlineContextReference,
  removeInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { isSameAttachmentFile } from "@t3tools/client-runtime/state/attachments";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";
import {
  replaceComposerContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { msg, type Msg, useMessages } from "gt-react";
import {
  composerFileDedupKey,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { fileContextReference, imageContextReference } from "../../lib/composerContextRecords";
import { composerImageDedupKey } from "./composerAttachmentFiles";
import { toastManager } from "../ui/toast";

// Restores can run outside React. Resolve each message when the toast renders.
function ToastMessage({ message }: { message: string | Msg }) {
  const m = useMessages();
  return m(message);
}

/** Restore into the current draft, removing chips only for attachments that no longer fit. */
export function restoreDraftAttachments(
  target: ComposerThreadTarget,
  images: ComposerImageAttachment[],
  files: ComposerFileAttachment[],
): void {
  if (images.length === 0 && files.length === 0) return;
  const store = useComposerDraftStore.getState();
  const names: string[] = [];
  const droppedIds = new Set<string>();
  const onCapacityExceeded = (attachment: ComposerImageAttachment | ComposerFileAttachment) => {
    names.push(attachment.name);
    droppedIds.add(toKindScopedComposerContextId(attachment.type, attachment.id));
  };
  store.addImages(target, images, { onCapacityExceeded });
  const draft = store.getComposerDraft(target);
  const chips = new Set(collectInlineContextIds(draft?.prompt ?? ""));
  const replacements = new Map<string, string>();
  for (const image of images) {
    const { contextId } = imageContextReference(image);
    if (
      !chips.has(contextId) ||
      droppedIds.has(contextId) ||
      draft?.images.some(({ id }) => id === image.id)
    ) {
      continue;
    }
    const key = composerImageDedupKey(image);
    const held = draft?.images.find((other) => composerImageDedupKey(other) === key);
    if (held) {
      replacements.set(contextId, formatInlineContextReference(imageContextReference(held)));
    }
  }

  // Keep the normal batch add (including marker replacement), but settle a chip's
  // metadata collision before a later file can take its slot.
  const keys = new Set(draft?.files.map(composerFileDedupKey));
  let start = 0;
  for (const [index, file] of files.entries()) {
    const key = composerFileDedupKey(file);
    if (!keys.has(key)) {
      keys.add(key);
      continue;
    }
    const { contextId } = fileContextReference(file);
    if (!chips.has(contextId)) continue;
    store.addFiles(target, files.slice(start, index + 1), { onCapacityExceeded });
    start = index + 1;
    if (droppedIds.has(contextId)) continue;
    const current = store.getComposerDraft(target);
    if (!current || current.files.some(({ id }) => id === file.id)) continue;
    const held = current.files.find((other) => isSameAttachmentFile(other, file));
    if (held) {
      replacements.set(contextId, formatInlineContextReference(fileContextReference(held)));
    } else {
      store.addFiles(target, [file], { allowDuplicates: true, onCapacityExceeded });
    }
  }

  if (start < files.length) store.addFiles(target, files.slice(start), { onCapacityExceeded });

  if (!replacements.size && !droppedIds.size) return;
  // A reattached file may already have replaced a marker in the prompt.
  const prompt = store.getComposerDraft(target)?.prompt ?? "";
  const rewritten = replacements.size
    ? replaceComposerContextReferences(
        prompt,
        ({ contextId, source }) => replacements.get(contextId) ?? source,
      )
    : prompt;
  const cleaned = droppedIds.size
    ? removeInlineContextReference(rewritten, droppedIds).prompt
    : rewritten;
  if (cleaned !== prompt) store.setPrompt(target, cleaned);
  if (names.length === 0) return;

  // A docked side chat shares its parent's route, so the warning must be visible there too.
  toastManager.add({
    type: "warning",
    title: <ToastMessage message={msg("Some attachments were not restored")} />,
    description: (
      <ToastMessage
        message={msg`${{ names: names.join(", ") }} could not be restored: the composer is at its ${{ limit: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}-attachment limit.`}
      />
    ),
  });
}
