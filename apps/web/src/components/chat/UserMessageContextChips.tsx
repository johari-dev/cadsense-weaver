import { msg, useGT, useMessages } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { useNativeFileDrag } from "../../useNativeFileDrag";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { documentChipKindForFileName } from "~/pierre-icons";
import { useRightPanelStore } from "~/rightPanelStore";
import { COMPOSER_CONTEXT_KINDS } from "@t3tools/contracts";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { use, type ReactNode } from "react";
import {
  type ChatFileAttachment,
  type ChatImageAttachment,
  isImageAttachment,
  isVideoAttachment,
} from "../../types";
import { ThreadContextChip } from "../ThreadContextChip";
import { ResponseReplyCard } from "./AssistantCitationChip";
import type { ComposerContextId, KnownComposerContextRecord } from "@t3tools/contracts";
import { WorkspaceEntryIcon, WorkspaceEntryTooltip } from "./WorkspaceEntryIcon";
import { FileChip, ImageChipButton, UnresolvedChip } from "../contextChipParts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { ContextChip, ContextChipLabel } from "../ContextChip";
import { createContextPresentationRegistry } from "../contextPresentationRegistry";
import type { ChatMarkdownContextReference } from "../ChatMarkdown";
import {
  SkillChipPopover,
  skillInstructionsOpener,
  skillPopoverDescription,
} from "./SkillInlineText";
import { TimelineRowCtx } from "./timelineRowContext";
import { userMessageFileLabel } from "./TimelineUserMessageRow.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function UserMessageMentionChip(props: {
  record: Extract<KnownComposerContextRecord, { kind: "mention" }>;
  copyMarkdown: string;
}) {
  const gt = useGT();
  const ctx = use(TimelineRowCtx);
  const nativeDrag = useNativeFileDrag(ctx.activeThreadEnvironmentId, () =>
    resolvePathLinkTarget(props.record.path, ctx.workspaceRoot ?? ""),
  );
  return (
    <SharedTooltipTrigger
      render={
        <ContextChip
          {...nativeDrag}
          kind={documentChipKindForFileName(props.record.path) ?? "mention"}
          render={<button type="button" />}
          aria-label={gt`Preview ${{ name: props.record.path }}`}
          data-markdown-copy={props.copyMarkdown}
          onClick={() => {
            if (ctx.threadRef)
              useRightPanelStore.getState().openFile(ctx.threadRef, props.record.path);
          }}
        >
          <WorkspaceEntryIcon
            path={props.record.path}
            environmentId={ctx.activeThreadEnvironmentId}
            cwd={ctx.workspaceRoot}
            theme={ctx.resolvedTheme}
          />
          <ContextChipLabel>{props.record.label}</ContextChipLabel>
        </ContextChip>
      }
      label={
        <>
          <WorkspaceEntryTooltip
            path={props.record.path}
            environmentId={ctx.activeThreadEnvironmentId}
            cwd={ctx.workspaceRoot}
          />
        </>
      }
      className="pointer-events-auto"
    />
  );
}

function UserMessageSkillChip(props: {
  record: Extract<KnownComposerContextRecord, { kind: "skill" }>;
  copyMarkdown: string;
}) {
  const { skills, threadRef } = use(TimelineRowCtx);
  const skill = skills.find((candidate) => candidate.name === props.record.name);
  return (
    <SkillChipPopover
      label={props.record.label || props.record.name}
      description={skill ? skillPopoverDescription(skill) : null}
      copyMarkdown={props.copyMarkdown}
      onViewInstructions={skillInstructionsOpener(threadRef, skill)}
    />
  );
}

interface UserMessageContextRenderContext {
  reference: ChatMarkdownContextReference;
  attachment: ChatImageAttachment | ChatFileAttachment | null;
  copyMarkdown: string;
  onExpandImage: (image: ChatImageAttachment) => void;
  onExpandVideo: (file: ChatFileAttachment) => void;
  onOpenFile: (file: ChatFileAttachment) => void;
  m: MessageResolver;
  locale: string | undefined;
}

function UnavailableUserMessageContextChip(props: UserMessageContextRenderContext) {
  return (
    <UnresolvedChip
      label={props.reference.label}
      copyMarkdown={props.copyMarkdown}
      tooltip={props.m(msg("This context is no longer available."))}
    />
  );
}

const userMessageContextPresentationRegistry = createContextPresentationRegistry<
  KnownComposerContextRecord,
  UserMessageContextRenderContext,
  ReactNode
>({
  requiredKinds: COMPOSER_CONTEXT_KINDS,
  handlers: [
    {
      kind: "mention",
      canRender: (record) => record.kind === "mention",
      render: (record, context) =>
        record.kind === "mention" ? (
          <UserMessageMentionChip record={record} copyMarkdown={context.copyMarkdown} />
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "skill",
      canRender: (record) => record.kind === "skill",
      render: (record, context) =>
        record.kind === "skill" ? (
          <UserMessageSkillChip record={record} copyMarkdown={context.copyMarkdown} />
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "thread",
      canRender: (record) => record.kind === "thread",
      render: (record, context) =>
        record.kind === "thread" ? (
          <ThreadContextChip record={record} copyMarkdown={context.copyMarkdown} />
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "response",
      canRender: (record) => record.kind === "response",
      render: (record, context) =>
        record.kind === "response" ? (
          <ResponseReplyCard
            record={record}
            copyMarkdown={context.copyMarkdown}
            leading={context.reference.leading ?? false}
            trailing={context.reference.trailing ?? false}
          />
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "environment",
      canRender: (record) => record.kind === "environment",
      render: (record, context) =>
        record.kind === "environment" ? (
          <ContextChip kind="environment" data-markdown-copy={context.copyMarkdown}>
            <ContextChipLabel>{record.label}</ContextChipLabel>
          </ContextChip>
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "image",
      canRender: (record, context) =>
        record.kind === "image" &&
        context.attachment !== null &&
        isImageAttachment(context.attachment),
      render: (record, context) => {
        if (
          record.kind !== "image" ||
          context.attachment === null ||
          !isImageAttachment(context.attachment)
        ) {
          return <UnavailableUserMessageContextChip {...context} />;
        }
        const attachment = context.attachment;
        return (
          <ImageChipButton
            name={record.name}
            size={formatAttachmentSize(record.sizeBytes, context.m, context.locale)}
            data-markdown-copy={context.copyMarkdown}
            onClick={() => context.onExpandImage(attachment)}
          />
        );
      },
    },
    {
      kind: "file",
      canRender: (record, context) =>
        record.kind === "file" && context.attachment !== null && context.attachment.type === "file",
      render: (record, context) => {
        if (
          record.kind !== "file" ||
          context.attachment === null ||
          context.attachment.type !== "file"
        ) {
          return <UnavailableUserMessageContextChip {...context} />;
        }
        const attachment = context.attachment;
        const isVideo = isVideoAttachment(attachment);
        const label = userMessageFileLabel(attachment, context.m);
        const disabled =
          attachment.downloadable === false && (!isVideo || attachment.previewUrl === undefined);
        const size =
          attachment.downloadable === false
            ? context.m(msg("Sending…"))
            : formatAttachmentSize(record.sizeBytes, context.m, context.locale);
        return (
          <FileChip
            name={label}
            isVideo={isVideo}
            disabled={disabled}
            accessibleLabel={
              isVideo
                ? context.m(msg`Video attachment, ${{ label }}, ${{ size }}`)
                : context.m(msg`File attachment, ${{ label }}, ${{ size }}`)
            }
            copyMarkdown={context.copyMarkdown}
            onOpen={() =>
              isVideo ? context.onExpandVideo(attachment) : context.onOpenFile(attachment)
            }
            tooltip={`${label}\n${size}`}
          />
        );
      },
    },
  ],
  fallback: (_kind, _record, context) => <UnavailableUserMessageContextChip {...context} />,
});

export function UserMessageContextReferenceChip(props: {
  reference: ChatMarkdownContextReference;
  record: KnownComposerContextRecord | undefined;
  attachment: ChatImageAttachment | ChatFileAttachment | null;
  onExpandImage: (image: ChatImageAttachment) => void;
  onExpandVideo: (file: ChatFileAttachment) => void;
  onOpenFile: (file: ChatFileAttachment) => void;
}) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const copyMarkdown = formatComposerContextReference({
    kind: props.reference.kind,
    contextId: props.reference.contextId as ComposerContextId,
    label: props.reference.label,
  });
  return userMessageContextPresentationRegistry.render(props.reference.kind, props.record, {
    reference: props.reference,
    attachment: props.attachment,
    copyMarkdown,
    onExpandImage: props.onExpandImage,
    onExpandVideo: props.onExpandVideo,
    onOpenFile: props.onOpenFile,
    m,
    locale,
  });
}
