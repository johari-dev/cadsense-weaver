import type {
  ChatFileAttachment,
  ChatImageAttachment,
  ComposerContextId,
  ComposerContextRecord,
  EnvironmentId,
  FileContextRecord,
  ImageContextRecord,
  KnownComposerContextRecord,
  MessageId,
  OrchestrationMessageContext,
  ResponseContextRecord,
  DraftContextRecord,
  ThreadId,
} from "@t3tools/contracts";
import { encodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import {
  collectComposerContextReferences,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import {
  type ComposerContextReference,
  producerIdFromComposerContextId,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import type { ComposerFileAttachment, ComposerImageAttachment } from "~/composerDraftStore";
import type { AttachmentUploadState } from "./attachmentUploadState";

const RESPONSE_LABEL_MAX_CHARS = 64;

export function threadContextReference(record: DraftContextRecord): ComposerContextReference {
  return { kind: record.kind, contextId: record.contextId, label: record.label };
}

export function isResponseContextRecord(
  record: ComposerContextRecord,
): record is ResponseContextRecord {
  return record.kind === "response" && "citation" in record;
}

export function responseContextReference(record: ResponseContextRecord): ComposerContextReference {
  return { kind: "response", contextId: record.contextId, label: record.label };
}

function responseContextLabel(text: string): string {
  const last = text.charCodeAt(RESPONSE_LABEL_MAX_CHARS - 1);
  const end =
    last >= 0xd800 && last <= 0xdbff ? RESPONSE_LABEL_MAX_CHARS - 1 : RESPONSE_LABEL_MAX_CHARS;
  return sanitizeComposerContextLabel(text.slice(0, end), "response");
}

/** One record per response, so replying to it again reuses the same reference. */
export function responseContextRecord(
  input: Pick<ResponseContextRecord, "citation" | "itemId"> & {
    readonly subagents: ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly title: string;
      readonly environmentId?: EnvironmentId;
    }>;
  },
): ResponseContextRecord {
  return {
    version: 1,
    kind: "response",
    contextId: toKindScopedComposerContextId("response", input.citation.messageId),
    label: responseContextLabel(input.citation.text),
    citation: input.citation,
    itemId: input.itemId,
    ...(input.subagents.length > 0
      ? {
          subagents: input.subagents.slice(0, 20).map(({ title, ...subagent }) => ({
            ...subagent,
            title: sanitizeComposerContextLabel(title, "response"),
          })),
        }
      : {}),
  };
}

export function imageContextReference(image: ComposerImageAttachment): ComposerContextReference {
  return {
    kind: "image",
    contextId: toKindScopedComposerContextId("image", image.id),
    label: image.name,
  };
}

export function fileContextReference(file: ComposerFileAttachment): ComposerContextReference {
  return {
    kind: "file",
    contextId: toKindScopedComposerContextId("file", file.id),
    label: file.name,
  };
}

export type ComposerContextAttachment =
  | ComposerImageAttachment
  | ComposerFileAttachment
  | (Omit<ComposerImageAttachment, "file"> & {
      readonly file: File | null;
      readonly uploadedAttachmentId?: string | undefined;
    })
  | ChatImageAttachment
  | ChatFileAttachment;

export interface BoundComposerAttachment {
  attachment: ComposerContextAttachment;
  attachmentId: string;
  contextId?: ComposerContextId | undefined;
}

/** Returns null until the attachment has a server id. */
export function uploadedAttachmentContextRecord(
  attachment: ComposerContextAttachment,
  upload: AttachmentUploadState | undefined,
  contextId?: ComposerContextId,
): ImageContextRecord | FileContextRecord | null {
  const attachmentId =
    "uploadedAttachmentId" in attachment && attachment.uploadedAttachmentId !== undefined
      ? attachment.uploadedAttachmentId
      : upload?.status === "ready"
        ? upload.attachmentId
        : undefined;
  return attachmentId === undefined
    ? null
    : attachmentContextRecord({ attachment, attachmentId, contextId });
}

/** A clipboard record pastes from the server id, or from local bytes until it has one. */
export function copyableAttachmentContextRecord(
  attachment: Extract<ComposerContextAttachment, { file: unknown }>,
  upload: AttachmentUploadState | undefined,
): ImageContextRecord | FileContextRecord | null {
  return (
    uploadedAttachmentContextRecord(attachment, upload) ??
    (attachment.file ? attachmentContextRecord({ attachment, attachmentId: attachment.id }) : null)
  );
}

export function attachmentContextRecord(
  bound: BoundComposerAttachment,
): ImageContextRecord | FileContextRecord {
  const { attachment, attachmentId, contextId } = bound;
  const base = {
    version: 1 as const,
    contextId: contextId ?? toKindScopedComposerContextId(attachment.type, attachment.id),
    label: sanitizeComposerContextLabel(attachment.name, attachment.type),
    attachmentId,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
  };
  return attachment.type === "image" ? { ...base, kind: "image" } : { ...base, kind: "file" };
}

export function buildMessageContext(input: {
  cadView?: OrchestrationMessageContext["cadView"];
  threadContexts?: ReadonlyArray<DraftContextRecord>;
  replyTo?: ResponseContextRecord | null;
  attachments?: ReadonlyArray<BoundComposerAttachment>;
}): OrchestrationMessageContext | undefined {
  const records: ComposerContextRecord[] = [
    ...(input.threadContexts ?? []),
    ...(input.replyTo ? [input.replyTo] : []),
    ...(input.attachments ?? []).map(attachmentContextRecord),
  ];
  if (input.cadView) return { version: 1, records, cadView: input.cadView };
  return records.length === 0 ? undefined : { version: 1, records };
}

export function asKnownContextRecord(
  record: ComposerContextRecord | undefined,
): KnownComposerContextRecord | undefined {
  if (!record || "payload" in record) return undefined;
  return record;
}

export function composerContextImportLookupIds(
  record: KnownComposerContextRecord,
): ReadonlyArray<ComposerContextId> {
  const destinationId = toKindScopedComposerContextId(
    record.kind,
    producerIdFromComposerContextId(record.kind, record.contextId),
  );
  return destinationId === record.contextId
    ? [record.contextId]
    : [destinationId, record.contextId];
}

export interface ResolvedUserMessageContext {
  text: string;
  records: ReadonlyArray<ComposerContextRecord>;
  recordsById: ReadonlyMap<string, ComposerContextRecord>;
}

export function selectedMessageContextFragment(input: {
  readonly markdown: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId;
  readonly messageId: MessageId;
}): string | null {
  const selectedIds = new Set(
    collectComposerContextReferences(input.markdown).map((occurrence) => occurrence.contextId),
  );
  const records = input.records.filter((record) => selectedIds.has(record.contextId));
  if (records.length === 0) return null;
  return encodeComposerContextFragment({
    version: 1,
    source: {
      environmentId: input.environmentId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      messageId: input.messageId,
    },
    records,
  });
}

export function resolveUserMessageContext(message: {
  text: string;
  context?: OrchestrationMessageContext | undefined;
}): ResolvedUserMessageContext {
  const records = message.context?.records ?? [];
  return {
    text: message.text,
    records,
    recordsById: new Map(records.map((record) => [record.contextId, record])),
  };
}

/** Labels are display-only; folded ids can collide, so paste deduplication compares payloads. */
export function isSameComposerContextPayload(
  left: ComposerContextRecord,
  right: ComposerContextRecord,
): boolean {
  if (left.kind !== right.kind) return false;
  const stableKey = (record: ComposerContextRecord) => {
    const { label: _label, contextId: _contextId, ...rest } = record;
    const sortDeep = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(sortDeep);
      if (value === null || typeof value !== "object") return value;
      return Object.fromEntries(
        Object.entries(value)
          .toSorted(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
          .map(([key, nested]) => [key, sortDeep(nested)]),
      );
    };
    return JSON.stringify(sortDeep(rest));
  };
  return stableKey(left) === stableKey(right);
}
