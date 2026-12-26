import { removeInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import { msg, type Msg, useMessages } from "gt-react";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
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
  const store = useComposerDraftStore.getState();
  const names: string[] = [];
  const ids = new Set<string>();
  const onCapacityExceeded = (attachment: ComposerImageAttachment | ComposerFileAttachment) => {
    names.push(attachment.name);
    ids.add(toKindScopedComposerContextId(attachment.type, attachment.id));
  };
  store.addImages(target, images, { onCapacityExceeded });
  store.addFiles(target, files, { onCapacityExceeded });
  if (names.length === 0) return;

  // A reattached file may already have replaced a marker in the prompt.
  const prompt = store.getComposerDraft(target)?.prompt ?? "";
  const cleaned = removeInlineContextReference(prompt, ids).prompt;
  if (cleaned !== prompt) store.setPrompt(target, cleaned);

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
