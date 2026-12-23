import type {
  ChatAttachment,
  ComposerContextId,
  EnvironmentId,
  CadContextRecord,
  DraftContextRecord,
  ThreadContextRecord,
} from "@t3tools/contracts";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { videoMimeType } from "@t3tools/shared/video";
import { createContext, type ReactElement, use } from "react";
import { useGT, useMessages } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import { ComposerContextActionsContext } from "./composerContextActions";

import type { ComposerFileAttachment, ComposerImageAttachment } from "~/composerDraftStore";
import { composerFileNeedsReattach } from "~/composerDraftStore";
import {
  attachmentUploadFailureText,
  type AttachmentUploadState,
} from "~/lib/attachmentUploadState";
import { useAttachmentUploadProgress } from "~/hooks/useAttachmentUploadProgress";
import {
  fileContextReference,
  imageContextReference,
  uploadedAttachmentContextRecord,
} from "~/lib/composerContextRecords";
import { isQueuedFileAttachment, isQueuedImageAttachment } from "./chat/queuedMessageEdit";
import { CadContextChip } from "./CadContextChip";
import { ThreadContextChip } from "./ThreadContextChip";
import { createContextPresentationRegistry } from "./contextPresentationRegistry";
import { FileChip, ImageChipButton, UnresolvedChip } from "./contextChipParts";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export interface ComposerImageContextAttachment extends Omit<ComposerImageAttachment, "file"> {
  readonly file: File | null;
  readonly uploadedAttachmentId?: string | undefined;
}

export type ComposerDraftContextRecord =
  | {
      kind: "image";
      record: ComposerImageContextAttachment;
      upload?: AttachmentUploadState | undefined;
      contextId?: ComposerContextId | undefined;
    }
  | {
      kind: "file";
      record: ComposerFileAttachment;
      upload?: AttachmentUploadState | undefined;
      contextId?: ComposerContextId | undefined;
    }
  | { kind: "thread"; record: ThreadContextRecord }
  | { kind: "cad"; record: CadContextRecord };

export {
  ComposerContextActionsContext,
  type ComposerContextActions,
} from "./composerContextActions";

export type ComposerDraftContextRecords = ReadonlyMap<string, ComposerDraftContextRecord>;

export const EMPTY_COMPOSER_CONTEXT_RECORDS: ComposerDraftContextRecords = new Map();

export function uploadedContextRecordFromDraft(entry: ComposerDraftContextRecord) {
  if (entry.kind !== "image" && entry.kind !== "file") return null;
  return uploadedAttachmentContextRecord(entry.record, entry.upload, entry.contextId);
}

export const ComposerContextRecordsContext = createContext<ComposerDraftContextRecords>(
  EMPTY_COMPOSER_CONTEXT_RECORDS,
);

export function composerContextRecordsFromDraft(input: {
  threadContexts?: ReadonlyArray<DraftContextRecord>;
  images?: ReadonlyArray<ComposerImageAttachment>;
  files?: ReadonlyArray<ComposerFileAttachment>;
  existingAttachments?:
    | ReadonlyArray<{
        readonly attachment: ChatAttachment;
        readonly url: string | null;
        readonly contextIds?: ReadonlyArray<ComposerContextId> | undefined;
      }>
    | undefined;
  environmentId?: EnvironmentId | undefined;
  uploadsByImageId?: Readonly<Record<string, AttachmentUploadState>>;
}): ComposerDraftContextRecords {
  const records = new Map<string, ComposerDraftContextRecord>();
  for (const entry of input.existingAttachments ?? []) {
    for (const contextId of entry.contextIds ?? []) {
      if (isQueuedImageAttachment(entry.attachment)) {
        records.set(contextId, {
          kind: "image",
          contextId,
          record: {
            ...entry.attachment,
            previewUrl: entry.url ?? "",
            file: null,
            uploadedAttachmentId: entry.attachment.id,
          },
        });
      } else if (isQueuedFileAttachment(entry.attachment)) {
        records.set(contextId, {
          kind: "file",
          contextId,
          record: {
            ...entry.attachment,
            file: null,
            uploadedAttachmentId: entry.attachment.id,
            ...(input.environmentId ? { uploadEnvironmentId: input.environmentId } : {}),
          },
        });
      }
    }
  }
  for (const record of input.images ?? []) {
    records.set(imageContextReference(record).contextId, {
      kind: "image",
      record,
      upload: input.uploadsByImageId?.[record.id],
    });
  }
  for (const record of input.files ?? []) {
    records.set(fileContextReference(record).contextId, {
      kind: "file",
      record,
      upload: input.uploadsByImageId?.[record.id],
    });
  }
  for (const record of input.threadContexts ?? []) {
    records.set(
      record.contextId,
      record.kind === "cad" ? { kind: "cad", record } : { kind: "thread", record },
    );
  }
  return records;
}

function useUploadStatusSuffix(
  key: string,
  upload: AttachmentUploadState | undefined,
): string | null {
  const gt = useGT();
  const progress = useAttachmentUploadProgress(key, upload);
  if (upload?.status === "failed") return gt`upload failed`;
  return progress;
}

function attachmentTooltip(
  attachment: Pick<ComposerImageContextAttachment | ComposerFileAttachment, "name" | "sizeBytes">,
  upload: AttachmentUploadState | undefined,
  resolve: MessageResolver,
  locale: string | undefined,
): string {
  const lines = [attachment.name, formatAttachmentSize(attachment.sizeBytes, resolve, locale)];
  if (upload?.status === "failed") lines.push("", attachmentUploadFailureText(upload, resolve));
  return lines.join("\n");
}

function ImageContextChip(props: {
  record: ComposerImageContextAttachment;
  upload: AttachmentUploadState | undefined;
}) {
  const actions = use(ComposerContextActionsContext);
  const messages = useMessages();
  const locale = useFormattingLocale();
  const suffix = useUploadStatusSuffix(props.record.id, props.upload);
  return (
    <SharedTooltipTrigger
      render={
        <ImageChipButton
          name={props.record.name}
          size={formatAttachmentSize(props.record.sizeBytes, messages, locale)}
          suffix={suffix}
          onClick={() => actions.expandImage(props.record.id)}
        />
      }
      label={attachmentTooltip(props.record, props.upload, messages, locale)}
      className="whitespace-pre-wrap"
    />
  );
}

function FileContextChip(props: {
  record: ComposerFileAttachment;
  upload: AttachmentUploadState | undefined;
  onRemove: (() => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const actions = use(ComposerContextActionsContext);
  const needsReattach = composerFileNeedsReattach(props.record);
  const uploadSuffix = useUploadStatusSuffix(props.record.id, props.upload);
  const suffix = needsReattach ? gt`attach again` : uploadSuffix;
  const size = formatAttachmentSize(props.record.sizeBytes, messages, locale);
  const isVideo = videoMimeType(props.record) !== null;
  // A failed file has no row in the composer, so its name carries the retry.
  const retry =
    !needsReattach && props.upload?.status === "failed" ? actions.retryFileUpload : undefined;
  const record = props.record;
  return (
    <FileChip
      name={record.name}
      isVideo={isVideo}
      error={props.upload?.status === "failed"}
      unresolved={needsReattach}
      suffix={suffix}
      accessibleLabel={
        retry
          ? gt`Retry upload for ${{ name: record.name }}`
          : isVideo && !needsReattach
            ? gt`Preview video attachment, ${{ name: record.name }}, ${{ size }}`
            : gt`File attachment, ${{ name: record.name }}, ${{ size }}`
      }
      onOpen={
        retry
          ? () => retry(props.record.id)
          : !needsReattach
            ? () =>
                isVideo ? actions.expandVideo(props.record.id) : actions.openFile(props.record.id)
            : undefined
      }
      tooltip={
        needsReattach
          ? gt`${{ name: record.name }} was not saved with this draft. Attach it again to send it.`
          : attachmentTooltip(record, props.upload, messages, locale)
      }
    />
  );
}

function UnresolvedContextChip(props: { label: string }) {
  const gt = useGT();
  return (
    <UnresolvedChip
      label={props.label}
      tooltip={gt`This context is no longer available. Remove it or attach it again.`}
    />
  );
}

interface ComposerContextRenderContext {
  label: string;
  onRemove: (() => void) | undefined;
}

const composerContextPresentationRegistry = createContextPresentationRegistry<
  ComposerDraftContextRecord,
  ComposerContextRenderContext,
  ReactElement
>({
  requiredKinds: ["image", "file", "thread", "cad"],
  handlers: [
    {
      kind: "image",
      canRender: (entry) => entry.kind === "image",
      render: (entry, context) =>
        entry.kind === "image" ? (
          <ImageContextChip record={entry.record} upload={entry.upload} />
        ) : (
          <UnresolvedContextChip label={context.label} />
        ),
    },
    {
      kind: "file",
      canRender: (entry) => entry.kind === "file",
      render: (entry, context) =>
        entry.kind === "file" ? (
          <FileContextChip
            record={entry.record}
            upload={entry.upload}
            onRemove={context.onRemove}
          />
        ) : (
          <UnresolvedContextChip label={context.label} />
        ),
    },
    {
      kind: "thread",
      canRender: (entry) => entry.kind === "thread",
      render: (entry, context) =>
        entry.kind === "thread" ? (
          <ThreadContextChip record={entry.record} />
        ) : (
          <UnresolvedContextChip label={context.label} />
        ),
    },
    {
      kind: "cad",
      canRender: (entry) => entry.kind === "cad",
      render: (entry, context) =>
        entry.kind === "cad" ? (
          <CadContextChip record={entry.record} />
        ) : (
          <UnresolvedContextChip label={context.label} />
        ),
    },
  ],
  fallback: (_kind, _entry, context) => <UnresolvedContextChip label={context.label} />,
});

export function ComposerContextReferenceChip(props: {
  onRemove?: () => void;
  kind: string;
  contextId: string;
  label: string;
}): ReactElement {
  const records = use(ComposerContextRecordsContext);
  return composerContextPresentationRegistry.render(props.kind, records.get(props.contextId), {
    label: props.label,
    onRemove: props.onRemove,
  });
}
