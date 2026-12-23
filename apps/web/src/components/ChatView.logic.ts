import { toServerClock } from "@t3tools/client-runtime/clock";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import { mSource, getMessages, msg, plural, part } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import {
  deriveLatestThreadRun,
  deriveThreadRuntime,
} from "@t3tools/client-runtime/state/thread-execution";
import { COMPACT_COMMAND_PATTERN } from "@t3tools/client-runtime/state/context-window";
import type { SetStateAction } from "react";
import {
  applyClaudePromptEffortPrefix,
  resolvePromptInjectedEffort,
  trimMessageText,
} from "@t3tools/shared/model";
import { getProviderModelCapabilities } from "../providerModels";
import { sanitizeThreadErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThread, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type AssetCreateUrlInput,
  type AssetCreateUrlResult,
  type ChatFileAttachment,
  type EnvironmentId,
  isProviderDriverKind,
  type MessageId,
  type ModelSelection,
  type OrchestrationMessageContext,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadContextRecord,
  type ResponseContextRecord,
  type ThreadId,
  type RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { videoMimeType } from "@t3tools/shared/video";
import {
  appendCodexArtifactTemplateUsePrompt,
  codexArtifactTemplateUsePrompt,
  type CodexArtifactTemplate,
} from "@t3tools/shared/codexArtifactTemplates";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  type ChatMessage,
  isFileAttachment,
  isImageAttachment,
  isVideoAttachment,
  type SessionPhase,
  type Thread,
} from "../types";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type DraftId,
  type DraftThreadState,
} from "../composerDraftStore";
import { threadHasStarted } from "../lib/chatThreadActions";
import {
  removeInlineContextReference,
  stripInlineContextReferences,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import { type ComposerSubmissionIntent } from "../composer-logic";
import { derivePhase, type TimelineEntry } from "../session-logic";
import type { PreviewMiniPlayerSource } from "../previewMiniPlayerStore";
import type { DesktopPreviewOverlay } from "../previewStateStore";
import type { RightPanelSurface } from "../rightPanelStore";
import {
  NO_PROVIDER_MODEL_SELECTION,
  resolveSelectableProviderInstanceEntry,
  type ProviderInstanceEntry,
} from "../providerInstances";

type ThreadProjection = EnvironmentThread["projection"];
type ThreadStructureRow = ThreadStructure["visibleTurnItems"][number];

export const ENVIRONMENT_RECONNECT_WARNING_GRACE_MS = 2_000;

export function agentControlledBrowserCloseConfirmation(
  surfaces: readonly RightPanelSurface[],
  desktopByTabId: Readonly<Record<string, Pick<DesktopPreviewOverlay, "controller"> | undefined>>,
  resolve: MessageResolver = mSource,
): string | null {
  const activeBrowserCount = surfaces.filter(
    (surface) =>
      surface.kind === "preview" &&
      surface.resourceId !== null &&
      desktopByTabId[surface.resourceId]?.controller === "agent",
  ).length;
  if (activeBrowserCount === 0) return null;
  if (activeBrowserCount === 1) {
    return [
      resolve(msg("Close browser while the agent is using it?")),
      resolve(
        msg(
          "The agent is actively controlling this browser. Closing it may interrupt the current browser action.",
        ),
      ),
    ].join("\n");
  }
  return [
    resolve(
      msg`${plural(
        { count: activeBrowserCount },
        {
          one: part`Close ${{ count: activeBrowserCount }} browsers while the agent is using them?`,
          other: part`Close ${{ count: activeBrowserCount }} browsers while the agent is using them?`,
        },
      )}`,
    ),
    resolve(
      msg(
        "The agent is actively controlling these browsers. Closing them may interrupt the current browser actions.",
      ),
    ),
  ].join("\n");
}

export function shouldRenderPreviewMiniPlayer(
  source: PreviewMiniPlayerSource | null,
  renderedRightPanelSurface: RightPanelSurface | null,
): boolean {
  if (source === null) return false;
  return !(
    renderedRightPanelSurface?.kind === "preview" &&
    renderedRightPanelSurface.resourceId === source.tabId
  );
}

export function shouldOpenProactiveSubagents(
  previousSubagentsKey: string | null | undefined,
  subagentsKey: string | null,
): boolean {
  return subagentsKey !== null && subagentsKey !== previousSubagentsKey;
}

export function resolveProactiveSubagentsOfferRevision(input: {
  readonly previousSubagentsKey: string | null | undefined;
  readonly nextSubagentsKey: string;
  readonly activeSubagentsKey: string | null;
  readonly panelIsOpen: boolean;
  readonly observedUserActionRevision: number;
  readonly currentUserActionRevision: number;
}): number {
  if (
    input.previousSubagentsKey == null ||
    input.panelIsOpen ||
    input.activeSubagentsKey === null ||
    input.nextSubagentsKey === input.previousSubagentsKey
  ) {
    return input.observedUserActionRevision;
  }
  const previousIds = new Set(input.previousSubagentsKey.split(",").filter((id) => id.length > 0));
  const activeIds = new Set(input.activeSubagentsKey.split(",").filter((id) => id.length > 0));
  const hasNewActiveId = input.nextSubagentsKey
    .split(",")
    .some((id) => id.length > 0 && !previousIds.has(id) && activeIds.has(id));
  return hasNewActiveId ? input.currentUserActionRevision : input.observedUserActionRevision;
}

interface ProactivePanelObservation {
  threadKey: string;
  runningTurnId: RunId | null | undefined;
  subagentsKey: string | null | undefined;
  userActionTurnId: RunId | null;
  userActionRevision: number;
}

export function observeProactivePanelUserChoice(
  previous: ProactivePanelObservation | null,
  input: { threadKey: string; runningTurnId: RunId | null; userActionRevision: number },
): ProactivePanelObservation {
  const sameThread = previous?.threadKey === input.threadKey;
  const newTurn =
    sameThread && input.runningTurnId !== null && input.runningTurnId !== previous.userActionTurnId;
  return {
    threadKey: input.threadKey,
    runningTurnId: sameThread ? previous.runningTurnId : undefined,
    subagentsKey: sameThread ? previous.subagentsKey : undefined,
    userActionTurnId: input.runningTurnId ?? (sameThread ? previous.userActionTurnId : null),
    userActionRevision:
      !sameThread || newTurn ? input.userActionRevision : previous.userActionRevision,
  };
}

export function codexArtifactTemplatePromptToAppend(
  currentDraft: string,
  template: CodexArtifactTemplate,
): string | null {
  return appendCodexArtifactTemplateUsePrompt(currentDraft, template) === currentDraft
    ? null
    : codexArtifactTemplateUsePrompt(template);
}

export function shouldDockDraftHeroForSubmission(input: {
  isDraftHeroState: boolean;
  activeThreadKey: string | null;
  submissionIntent: ComposerSubmissionIntent;
}): boolean {
  return (
    input.submissionIntent === "foreground" &&
    input.isDraftHeroState &&
    input.activeThreadKey !== null
  );
}

export function shouldReleaseTimelineAnchorForToolActivity(input: {
  anchorMessageId: MessageId | null;
  liveFollowEnabled: boolean;
  runningTurnId: RunId | null;
  timelineEntries: ReadonlyArray<TimelineEntry>;
}): boolean {
  if (input.anchorMessageId === null || !input.liveFollowEnabled || input.runningTurnId === null) {
    return false;
  }

  return input.timelineEntries.some((timelineEntry) => {
    if (timelineEntry.kind !== "work" || timelineEntry.entry.runId !== input.runningTurnId) {
      return false;
    }

    const entry = timelineEntry.entry;
    return (
      entry.tone === "tool" ||
      entry.itemType !== undefined ||
      entry.requestKind !== undefined ||
      (entry.command?.trim().length ?? 0) > 0
    );
  });
}

export function resolveDraftHeroState(input: {
  isLocalDraftThread: boolean;
  hasTimelineEntries: boolean;
  isWorking: boolean;
  draftHeroDockRequested: boolean;
  backgroundSubmissionPending: boolean;
}): boolean {
  if (input.backgroundSubmissionPending) {
    return true;
  }
  return (
    input.isLocalDraftThread &&
    !input.hasTimelineEntries &&
    !input.isWorking &&
    !input.draftHeroDockRequested
  );
}

/** Remounting or initially emptying LegendList flashes the chat pane, even for cached threads. */
export type HeldThreadTimeline<T extends readonly unknown[]> = {
  threadKey: string | null;
  entries: T;
};

const MAX_REMEMBERED_THREAD_TIMELINES = 16;

let rememberedThreadTimelines = new Map<string, HeldThreadTimeline<readonly unknown[]>>();
let rememberedThreadTimelineOrder: string[] = [];

function rememberThreadTimelineEntries(held: HeldThreadTimeline<readonly unknown[]>): void {
  if (held.threadKey === null) {
    return;
  }
  rememberedThreadTimelines.set(held.threadKey, held);
  rememberedThreadTimelineOrder = [
    ...rememberedThreadTimelineOrder.filter((key) => key !== held.threadKey),
    held.threadKey,
  ];
  while (rememberedThreadTimelineOrder.length > MAX_REMEMBERED_THREAD_TIMELINES) {
    const evicted = rememberedThreadTimelineOrder.shift();
    if (evicted !== undefined) {
      rememberedThreadTimelines.delete(evicted);
    }
  }
}

export function rememberReadyThreadTimeline<T extends readonly unknown[]>(
  held: HeldThreadTimeline<T>,
): void {
  if (held.threadKey === null || held.entries.length === 0) {
    return;
  }
  rememberThreadTimelineEntries(held);
}

export function peekRememberedThreadTimeline<T extends readonly unknown[]>(
  threadKey: string | null,
): T | null {
  if (threadKey === null) {
    return null;
  }
  return (rememberedThreadTimelines.get(threadKey)?.entries as T | undefined) ?? null;
}

export function resetHeldThreadTimeline(): void {
  rememberedThreadTimelines = new Map();
  rememberedThreadTimelineOrder = [];
}

export function resolveThreadSwitchTimeline<T extends readonly unknown[]>(input: {
  loading: boolean;
  activeThreadKey: string | null;
  nextEntries: T;
  rememberedForActive?: T | null;
}): T {
  if (input.nextEntries.length > 0) {
    return input.nextEntries;
  }

  const rememberedForActive =
    input.rememberedForActive ?? peekRememberedThreadTimeline<T>(input.activeThreadKey);
  if (input.loading && rememberedForActive !== null && rememberedForActive.length > 0) {
    return rememberedForActive;
  }

  return input.nextEntries;
}

export function startNewThreadForProject(
  projectRef: ScopedProjectRef | null,
  handleNewThread: (projectRef: ScopedProjectRef) => Promise<unknown>,
): boolean {
  if (projectRef === null) return false;
  void handleNewThread(projectRef);

  return true;
}

export function resolveThreadMetadataUpdateForNextTurn(input: {
  currentModelSelection: ModelSelection;
  nextModelSelection?: ModelSelection;
}): { modelSelection: ModelSelection } | null {
  const nextModelSelection = input.nextModelSelection;
  const modelSelectionChanged =
    nextModelSelection !== undefined &&
    (nextModelSelection.model !== input.currentModelSelection.model ||
      nextModelSelection.instanceId !== input.currentModelSelection.instanceId ||
      JSON.stringify(nextModelSelection.options ?? null) !==
        JSON.stringify(input.currentModelSelection.options ?? null));
  return modelSelectionChanged ? { modelSelection: nextModelSelection } : null;
}

export function buildLocalDraftThread(
  threadId: ThreadId,
  draftThread: DraftThreadState,
  fallbackModelSelection: ModelSelection,
  resolve: MessageResolver = mSource,
): Thread {
  const timestamp = DateTime.makeUnsafe(draftThread.createdAt);
  return presentThreadShell(draftThread.environmentId, {
    id: threadId,
    projectId: draftThread.projectId,
    title: resolve(msg("New thread")),
    providerInstanceId: fallbackModelSelection.instanceId,
    modelSelection: fallbackModelSelection,
    runtimeMode: draftThread.runtimeMode,
    interactionMode: draftThread.interactionMode,
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  });
}

export function resolveComposerProviderSelection(input: {
  entries: ReadonlyArray<ProviderInstanceEntry>;
  candidateInstanceIds: ReadonlyArray<ProviderInstanceId | null | undefined>;
  lockedProvider: ProviderDriverKind | null;
  lockedInstanceId: ProviderInstanceId | null | undefined;
}) {
  const requestedInstanceId = input.candidateInstanceIds.find(
    (candidate) => candidate != null && candidate !== NO_PROVIDER_MODEL_SELECTION.instanceId,
  );
  const requestedDriverKind =
    input.lockedProvider ??
    input.entries.find((entry) => entry.instanceId === requestedInstanceId)?.driverKind ??
    input.entries[0]?.driverKind ??
    ProviderDriverKind.make("unconfigured");
  const lockedContinuationGroupKey = input.lockedProvider
    ? (input.entries.find((entry) => entry.instanceId === input.lockedInstanceId)
        ?.continuationGroupKey ?? null)
    : null;
  // Missing metadata must not move Antigravity history into another Google profile.
  const requiresExactInstance =
    input.lockedProvider === "antigravity" &&
    input.lockedInstanceId != null &&
    lockedContinuationGroupKey === null;
  const compatibleEntries = input.entries.filter(
    (entry) =>
      (!input.lockedProvider || entry.driverKind === input.lockedProvider) &&
      (!lockedContinuationGroupKey || entry.continuationGroupKey === lockedContinuationGroupKey) &&
      (!requiresExactInstance || entry.instanceId === input.lockedInstanceId),
  );
  const selectedProviderEntry =
    input.candidateInstanceIds
      .map((candidate) =>
        compatibleEntries.find(
          (entry) => entry.instanceId === candidate && entry.enabled && entry.isAvailable,
        ),
      )
      .find((entry) => entry !== undefined) ??
    resolveSelectableProviderInstanceEntry(
      compatibleEntries.filter((entry) => entry.driverKind === requestedDriverKind),
      undefined,
    ) ??
    resolveSelectableProviderInstanceEntry(compatibleEntries, undefined);
  const unavailableProviderInstanceId = selectedProviderEntry
    ? undefined
    : input.lockedProvider
      ? (input.lockedInstanceId ?? requestedInstanceId)
      : requestedInstanceId;
  return {
    selectedProviderEntry,
    requestedInstanceId,
    requestedDriverKind,
    lockedContinuationGroupKey,
    unavailableProviderInstanceId,
  };
}

export function getAntigravitySendBlockReason(
  provider:
    | Pick<ServerProvider, "driver" | "installed" | "auth" | "models" | "status">
    | null
    | undefined,
  model: string,
  resolve: MessageResolver = mSource,
): string | null {
  if (provider?.driver !== "antigravity") return null;
  if (!provider.installed) {
    return resolve(msg("Install Antigravity in provider settings before sending."));
  }
  if (provider.auth.status === "unauthenticated") {
    return resolve(msg("Sign in to Antigravity in provider settings before sending."));
  }
  const slug = model.trim();
  if (slug.length === 0) return resolve(msg("Choose an Antigravity model before sending."));
  if (provider.auth.status === "unknown") return null;
  if (provider.models.length === 0) {
    return resolve(msg("Refresh Antigravity models in provider settings before sending."));
  }
  if (
    provider.status === "ready" &&
    slug !== ANTIGRAVITY_DEFAULT_MODEL &&
    !provider.models.some((entry) => entry.slug === slug || entry.aliases?.includes(slug))
  ) {
    return resolve(msg("That Antigravity model is no longer available. Choose another model."));
  }
  return null;
}

export async function resolveFileAttachmentUrl(input: {
  attachment: ChatFileAttachment;
  environmentId: EnvironmentId;
  httpBaseUrl: string;
  createAssetUrl: (input: {
    environmentId: EnvironmentId;
    input: AssetCreateUrlInput;
  }) => Promise<AtomCommandResult<AssetCreateUrlResult, unknown>>;
}): Promise<string> {
  const { attachment } = input;
  const result = await input.createAssetUrl({
    environmentId: input.environmentId,
    input: {
      resource: {
        _tag: "attachment",
        attachmentId: attachment.id,
        fileName: attachment.name,
        mimeType: videoMimeType(attachment) ?? attachment.mimeType,
      },
    },
  });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  const url = resolveAssetUrl(input.httpBaseUrl, result.value.relativeUrl);
  if (url === null)
    throw new Error(
      (await getMessages())(msg("The environment returned an invalid attachment URL.")),
    );
  return url;
}

export function timelineHasEphemeralPreviewUrls(
  entries: ReadonlyArray<Pick<TimelineEntry, "kind"> & { message?: ChatMessage }>,
): boolean {
  return entries.some(
    (entry) =>
      entry.kind === "message" &&
      entry.message !== undefined &&
      collectUserMessageBlobPreviewUrls(entry.message).length > 0,
  );
}

export function collectUserMessageBlobPreviewUrls(message: ChatMessage): string[] {
  if (message.role !== "user" || !message.attachments) {
    return [];
  }
  const previewUrls: string[] = [];
  for (const attachment of message.attachments) {
    if (
      !isImageAttachment(attachment) &&
      !(isFileAttachment(attachment) && isVideoAttachment(attachment))
    ) {
      continue;
    }
    if (!attachment.previewUrl || !attachment.previewUrl.startsWith("blob:")) continue;
    previewUrls.push(attachment.previewUrl);
  }
  return previewUrls;
}

export { readFileAsDataUrl } from "../lib/imageCompression";

export function cloneComposerImageForRetry(
  image: ComposerImageAttachment,
): ComposerImageAttachment {
  if (typeof URL === "undefined" || !image.previewUrl.startsWith("blob:")) {
    return image;
  }
  try {
    return {
      ...image,
      previewUrl: URL.createObjectURL(image.file),
    };
  } catch {
    return image;
  }
}

export function deriveComposerSendState(options: {
  prompt: string;
  imageCount: number;
  existingAttachmentCount?: number;
  threadContextCount?: number;
}): {
  trimmedPrompt: string;
  hasSendableContent: boolean;
} {
  const trimmedPrompt = stripInlineContextReferences(options.prompt).trim();
  return {
    trimmedPrompt,
    hasSendableContent:
      trimmedPrompt.length > 0 ||
      options.imageCount > 0 ||
      (options.existingAttachmentCount ?? 0) > 0 ||
      (options.threadContextCount ?? 0) > 0,
  };
}

// Imported history lacks a session until its first prompt; resolve its instance before locking the driver.
export function deriveLockedProvider(input: {
  thread: Thread | null | undefined;
  selectedProvider: string | null;
  threadProvider: string | null;
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>;
}): ProviderDriverKind | null {
  if (!threadHasStarted(input.thread)) {
    return null;
  }
  const sessionProvider = input.thread?.runtime?.providerName ?? null;
  if (sessionProvider && isProviderDriverKind(sessionProvider)) {
    return sessionProvider;
  }
  // Missing catalog entries must not switch a started thread's driver.
  const threadProvider =
    input.providers.find((provider) => provider.instanceId === input.threadProvider)?.driver ??
    input.threadProvider;
  const selectedProvider =
    input.providers.find((provider) => provider.instanceId === input.selectedProvider)?.driver ??
    input.selectedProvider;
  const narrowedThreadProvider =
    threadProvider && isProviderDriverKind(threadProvider) ? threadProvider : null;
  const narrowedSelectedProvider =
    selectedProvider && isProviderDriverKind(selectedProvider) ? selectedProvider : null;
  return narrowedThreadProvider ?? narrowedSelectedProvider ?? null;
}

export function getStartedThreadModelChangeBlockReason(
  input: {
    hasStartedSession: boolean;
    supportsProviderSwitchingViaHandoff?: boolean;
    currentModelSelection: ModelSelection;
    currentProviderInstanceId?: ModelSelection["instanceId"] | null | undefined;
    nextModelSelection: ModelSelection;
  },
  resolve: MessageResolver = mSource,
): { title: string; description: string } | null {
  if (!input.hasStartedSession) {
    return null;
  }
  const currentModelSelection = {
    ...input.currentModelSelection,
    instanceId: input.currentProviderInstanceId ?? input.currentModelSelection.instanceId,
  };
  if (
    currentModelSelection.instanceId === input.nextModelSelection.instanceId ||
    input.supportsProviderSwitchingViaHandoff === true
  ) {
    return null;
  }
  return {
    title: resolve(msg("Start a new chat to switch providers")),
    description: resolve(
      msg("This thread does not support switching providers after it has started."),
    ),
  };
}

export interface LocalDispatchSnapshot {
  startedAt: string;
  submissionIntent: ComposerSubmissionIntent;
  /** The send's provider; the thread still names the previous one until the server switches. */
  providerInstanceId: ProviderInstanceId | null;
  latestUserMessageId: ChatMessage["id"] | null;
  latestRunId: RunId | null;
  latestRunRequestedAt: string | null;
  latestRunStartedAt: string | null;
  latestRunCompletedAt: string | null;
  runtimeStatus: NonNullable<Thread["runtime"]>["status"] | null;
  runtimeUpdatedAt: string | null;
}

export function createLocalDispatchSnapshot(
  activeThread: Thread | undefined,
  options?: {
    environmentId?: EnvironmentId;
    latestUserMessageId?: ChatMessage["id"] | null;
    submissionIntent?: ComposerSubmissionIntent;
    providerInstanceId?: ProviderInstanceId;
  },
): LocalDispatchSnapshot {
  const environmentId = options?.environmentId ?? activeThread?.environmentId;
  const latestRun = activeThread?.latestRun ?? null;
  const runtime = activeThread?.runtime ?? null;
  return {
    startedAt: new Date(
      environmentId === undefined ? Date.now() : toServerClock(environmentId, Date.now()),
    ).toISOString(),
    submissionIntent: options?.submissionIntent ?? "foreground",
    providerInstanceId: options?.providerInstanceId ?? null,
    latestUserMessageId: options?.latestUserMessageId ?? null,
    latestRunId: latestRun?.runId ?? null,
    latestRunRequestedAt: latestRun?.requestedAt ?? null,
    latestRunStartedAt: latestRun?.startedAt ?? null,
    latestRunCompletedAt: latestRun?.completedAt ?? null,
    runtimeStatus: runtime?.status ?? null,
    runtimeUpdatedAt: runtime?.updatedAt ?? null,
  };
}

/** Projection messages can precede visible turn items by one event; evict optimistic rows only when
 * visible. */
export function deriveCommittedServerUserMessageIds(
  visibleTurnItems: ReadonlyArray<ThreadStructureRow>,
): ReadonlySet<ChatMessage["id"]> {
  return new Set(
    visibleTurnItems.flatMap((row) =>
      row.item.type === "user_message" ? [row.item.messageId] : [],
    ),
  );
}

/**
 * The server checks the full history, but the first page of an
 * agent-started thread or a long turn can hold no user message.
 */
export function hasCompactableConversation(input: {
  readonly visibleTurnItems: ReadonlyArray<ThreadStructureRow>;
  readonly hasMoreHistory: boolean;
  readonly latestUserMessageAt: string | null;
}): boolean {
  return (
    input.visibleTurnItems.some(
      ({ item }) =>
        item.type === "user_message" &&
        (item.text.trim().toLowerCase() !== "/compact" || item.attachments.length > 0),
    ) ||
    (input.hasMoreHistory && input.latestUserMessageAt !== null)
  );
}

export function hasServerAcknowledgedLocalDispatch(input: {
  localDispatch: LocalDispatchSnapshot | null;
  phase: SessionPhase;
  latestRun: Thread["latestRun"] | null;
  latestUserMessageId?: ChatMessage["id"] | null;
  runtime: Thread["runtime"] | null;
  hasPendingApproval: boolean;
  hasPendingUserInput: boolean;
  threadError: string | null | undefined;
}): boolean {
  if (!input.localDispatch) {
    return false;
  }
  if (input.hasPendingApproval || input.hasPendingUserInput || Boolean(input.threadError)) {
    return true;
  }
  const latestUserMessageChanged =
    input.localDispatch.latestUserMessageId !== (input.latestUserMessageId ?? null);
  if (input.phase === "connecting" || derivePhase(input.runtime ?? null) === "connecting") {
    // A message queued behind other work, such as an idle compaction the shell hides, has landed.
    return input.runtime?.status === "queued" && latestUserMessageChanged;
  }

  const latestRun = input.latestRun ?? null;
  const runtime = input.runtime ?? null;
  const latestRunChanged =
    input.localDispatch.latestRunId !== (latestRun?.runId ?? null) ||
    input.localDispatch.latestRunRequestedAt !== (latestRun?.requestedAt ?? null) ||
    input.localDispatch.latestRunStartedAt !== (latestRun?.startedAt ?? null) ||
    input.localDispatch.latestRunCompletedAt !== (latestRun?.completedAt ?? null);

  if (input.phase === "running") {
    if (latestUserMessageChanged) {
      return true;
    }
    if (!latestRunChanged) {
      return false;
    }
    if (latestRun?.startedAt === null || latestRun === null) {
      return false;
    }
    if (
      runtime?.activeRunId !== null &&
      runtime?.activeRunId !== undefined &&
      latestRun?.runId !== runtime.activeRunId
    ) {
      return false;
    }
    return true;
  }

  return (
    latestRunChanged ||
    input.localDispatch.runtimeStatus !== (runtime?.status ?? null) ||
    input.localDispatch.runtimeUpdatedAt !== (runtime?.updatedAt ?? null)
  );
}

// Window return puts the caret in the composer unless focus or a selection is deliberate: another
// text field, an open dialog, menu, or popup, a region, timeline, or sidebar row reached
// from the keyboard, a region with its own keys (aria-keyshortcuts), or selected text the composer
// would clear. A plain focused button or a clicked row yields to the composer.
export function shouldRefocusComposerOnWindowFocus(
  activeElement:
    | (Pick<Element, "tagName" | "closest" | "getAttribute"> & { isContentEditable?: boolean })
    | null,
  selection: Pick<Selection, "isCollapsed"> | null,
): boolean {
  if (selection !== null && !selection.isCollapsed) return false;
  if (activeElement === null || activeElement.tagName === "BODY") return true;
  if (
    activeElement.tagName === "INPUT" ||
    activeElement.tagName === "TEXTAREA" ||
    activeElement.tagName === "SELECT" ||
    activeElement.tagName === "IFRAME" ||
    activeElement.tagName === "WEBVIEW" ||
    activeElement.isContentEditable === true ||
    activeElement.getAttribute("role") === "textbox"
  ) {
    return false;
  }
  return (
    activeElement.closest(
      '[data-workspace-keyboard-focus], [data-sidebar-row]:focus-visible, [role="dialog"], [role="alertdialog"], [role="application"], [role="menu"], [role="listbox"], [data-slot$="-popup"], [aria-keyshortcuts]',
    ) === null
  );
}

export { isThreadWokeUnseen } from "@t3tools/client-runtime/state/thread-settled";

export function formatOutgoingPrompt(params: {
  provider: ProviderDriverKind;
  model: string | null;
  models: ReadonlyArray<ServerProvider["models"][number]>;
  effort: string | null;
  text: string;
}): string {
  const caps = getProviderModelCapabilities(params.models, params.model, params.provider);
  const promptEffort = resolvePromptInjectedEffort(caps, params.effort);
  return applyClaudePromptEffortPrefix(params.text, promptEffort);
}

export function isCompactCommandMessage(message: ChatMessage): boolean {
  const text = message.text.trim().toLowerCase();
  return message.role === "user" && text === "/compact" && !message.attachments?.length;
}

// Errors surface through two maps (draft-keyed and thread-keyed) whose entries
// can race around promotion, so each write carries its time to let the latest
// one win when they collide.
export type LocalThreadErrorEntry = {
  readonly message: string | null;
  readonly at: number;
};

/** A local copy of the runtime's error shares the runtime's key, so one dismissal covers both. */
function threadErrorIsServerRuntime(input: {
  readonly isServerThread: boolean;
  readonly localServerError: string | null;
  readonly runtimeError: string | null;
}): boolean {
  return (
    input.isServerThread &&
    (input.localServerError === null || input.localServerError === input.runtimeError)
  );
}

// Only server runtime errors get a session dismissal: they persist in projections across
// remounts. Local and draft errors are cleared on dismiss, so a repeat shows again.
export function resolveThreadErrorBanner(input: {
  readonly isServerThread: boolean;
  readonly localServerError: string | null;
  readonly localDraftError: string | null;
  readonly runtimeError: string | null;
  readonly runtimeErrorSource: string | null;
}): {
  readonly threadError: string | null;
  readonly sessionDismissal: {
    readonly error: string;
    readonly source: string | null;
  } | null;
} {
  const threadError = input.isServerThread
    ? (input.localServerError ?? input.runtimeError ?? null)
    : input.localDraftError;
  if (
    threadError === null ||
    !threadErrorIsServerRuntime({
      isServerThread: input.isServerThread,
      localServerError: input.localServerError,
      runtimeError: input.runtimeError,
    })
  ) {
    return { threadError, sessionDismissal: null };
  }
  return {
    threadError,
    sessionDismissal: {
      error: threadError,
      source: input.runtimeErrorSource,
    },
  };
}

export function releaseChatTimelineAnchor<T extends { readonly messageId: MessageId | null }>(
  current: T,
): T {
  return current.messageId === null ? current : { ...current, messageId: null };
}

// The factories below build functions ChatView calls during render, or hands
// to ChatComposer, which can call them after an await. They live outside the
// component so each closure keeps only its inputs, not a whole render scope
// (see useStableCallback), while still acting on the render that made them.

/** Records a thread error in local state, keyed by the route the making render saw. */
export function makeThreadErrorSetter(input: {
  readonly routeThreadRef: ScopedThreadRef;
  readonly routeThreadKey: string;
  readonly draftId: DraftId | null;
  readonly serverThreadRef: ScopedThreadRef | null;
  readonly setLocalServerErrorsByThreadKey: (
    update: SetStateAction<Record<string, LocalThreadErrorEntry>>,
  ) => void;
  readonly setLocalDraftErrorsByDraftId: (
    update: SetStateAction<Record<string, LocalThreadErrorEntry>>,
  ) => void;
}) {
  return (targetThreadId: ThreadId | null, error: string | null) => {
    if (!targetThreadId) return;
    const nextError = sanitizeThreadErrorMessage(error);
    const nextEntry: LocalThreadErrorEntry = { message: nextError, at: Date.now() };
    const { routeThreadRef, serverThreadRef } = input;
    if (
      serverThreadRef &&
      targetThreadId === routeThreadRef.threadId &&
      serverThreadRef.environmentId === routeThreadRef.environmentId &&
      serverThreadRef.threadId === targetThreadId
    ) {
      input.setLocalServerErrorsByThreadKey((existing) => {
        if ((existing[input.routeThreadKey]?.message ?? null) === nextError) {
          return existing;
        }
        return { ...existing, [input.routeThreadKey]: nextEntry };
      });
      return;
    }
    const localDraftErrorKey = input.draftId ?? targetThreadId;
    input.setLocalDraftErrorsByDraftId((existing) => {
      if ((existing[localDraftErrorKey]?.message ?? null) === nextError) {
        return existing;
      }
      return { ...existing, [localDraftErrorKey]: nextEntry };
    });
  };
}

/** Why the model picker should disable a model, or null when it can be chosen. */
export function makeModelDisabledReason(
  context: Omit<
    Parameters<typeof getStartedThreadModelChangeBlockReason>[0],
    "nextModelSelection"
  > | null,
  resolve: MessageResolver = mSource,
) {
  return (instanceId: ProviderInstanceId, model: string): string | null => {
    if (!context) return null;
    const reason = getStartedThreadModelChangeBlockReason(
      { ...context, nextModelSelection: { instanceId, model } },
      resolve,
    );
    return reason
      ? resolve(msg`${{ reason: reason.description }} Start a new thread to use this model.`)
      : null;
  };
}

/** What the composer held when the user pressed send. */
export interface ComposerSendContents {
  readonly prompt: string;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
  /** The response the message replies to. `prompt` already leads with its reference. */
  readonly replyTo: ResponseContextRecord | null;
}

/**
 * Copies the composer contents a send dispatches, so a failed send can put the
 * same draft back.
 */
export function snapshotComposerSend(contents: ComposerSendContents) {
  const images = [...contents.images];
  const files = [...contents.files];
  const messageText = trimMessageText(contents.prompt);
  return {
    images,
    files,
    attachments: [...images, ...files],
    threadContexts: [...contents.threadContexts],
    replyTo: contents.replyTo,
    messageText,
    /** What a failed send puts back in the composer: the reply returns above it, not in the text. */
    draftText: contents.replyTo
      ? removeInlineContextReference(messageText, contents.replyTo.contextId).prompt.trimStart()
      : messageText,
  };
}

export type ComposerSendSnapshot = ReturnType<typeof snapshotComposerSend>;

/** Derived from the persisted run phase, so a starting run still reads as work after a reload. */
export function deriveTimelineWorking(input: {
  readonly phase: SessionPhase;
  readonly isSendBusy: boolean;
  readonly isCompacting: boolean;
  readonly runlessWorkStartedAt: string | null;
}): boolean {
  return (
    input.phase === "connecting" ||
    input.phase === "running" ||
    input.isSendBusy ||
    input.isCompacting ||
    input.runlessWorkStartedAt !== null
  );
}

/** How a composer send dispatches: where it runs and whether it waits behind other work. */
export function planComposerTurn(input: {
  readonly messageText: string;
  readonly resumeCompactionTokens: number | null;
  readonly keepFullHistory: boolean;
  readonly phase: SessionPhase;
  readonly dispatchMode: ComposerDispatchMode;
  /** The turn starts a new provider session, so it neither compacts first nor steers. */
  readonly freshContext: boolean;
}) {
  // A stale Claude session compacts before this message so the turn does not re-read the
  // old history. The message queues behind the /compact run, since steering into it is
  // rejected.
  const compactBeforeSend =
    !input.freshContext &&
    input.resumeCompactionTokens !== null &&
    !input.keepFullHistory &&
    !COMPACT_COMMAND_PATTERN.test(input.messageText);
  const dispatchMode =
    input.freshContext && (input.dispatchMode === "steer" || input.dispatchMode === "restart")
      ? "queue"
      : input.dispatchMode;
  return {
    compactBeforeSend,
    turnDispatchMode: compactBeforeSend ? ("queue" as const) : dispatchMode,
    shouldQueueBehindActiveRun:
      compactBeforeSend ||
      ((input.phase === "running" || input.phase === "connecting") && dispatchMode === "queue"),
  };
}

/**
 * The attachment ids a message's context records bind to: the upload id the
 * server returned, or the local id on the data-URL path.
 */
export function boundAttachmentIds(
  turnAttachments: ReadonlyArray<{ readonly id?: string | undefined }>,
  attachments: ReadonlyArray<{ readonly id: string }>,
): string[] {
  return turnAttachments.map((attachment, index) =>
    "id" in attachment && attachment.id !== undefined ? attachment.id : attachments[index]!.id,
  );
}

export function withMessageContext(input: {
  readonly text: string;
  readonly context: OrchestrationMessageContext | undefined;
}): { readonly text: string; readonly context?: OrchestrationMessageContext } {
  const { text, context } = input;
  if (context === undefined) return { text };
  return { text, context };
}

/** The attachments the optimistic user row shows before the server echoes the message. */
export function optimisticMessageAttachments(
  attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>,
) {
  return attachments.map((attachment) =>
    attachment.type === "image"
      ? {
          type: "image" as const,
          id: attachment.id,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          previewUrl: attachment.previewUrl,
        }
      : {
          type: "file" as const,
          id: attachment.id,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          downloadable: false,
          // The send path tracks and revokes this blob with the image previews.
          ...(attachment.file && isVideoAttachment(attachment) && typeof URL !== "undefined"
            ? { previewUrl: URL.createObjectURL(attachment.file) }
            : {}),
        },
  );
}

export function deriveComposerSendTitle(
  snapshot: ComposerSendSnapshot,
  resolve: MessageResolver = mSource,
) {
  return deriveThreadTitleSeed(
    { text: snapshot.messageText, attachments: snapshot.attachments },
    resolve,
  );
}

/**
 * A thread shell built from its loaded detail, for direct links that hydrate the detail first.
 * `updatedAt` and `lastVisitedAt` are passed live: the thread structure leaves them out.
 */
export function presentThreadShellFromProjection(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  projection: ThreadStructure,
  live: {
    readonly updatedAt: ThreadProjection["updatedAt"];
    readonly lastVisitedAt: ThreadProjection["thread"]["lastVisitedAt"];
  },
) {
  const { updatedAt, lastVisitedAt } = live;
  const latestRun = deriveLatestThreadRun(projection);
  const runtime = deriveThreadRuntime({ ...projection, updatedAt });
  const pendingRuntimeRequest =
    projection.runtimeRequests.findLast((request) => request.status === "pending") ?? null;
  // Direct links can hydrate detail before the thread enters the shell index.
  return {
    ...presentThreadShell(environmentId, {
      ...projection.thread,
      lastVisitedAt,
      latestRunId: latestRun?.runId ?? null,
      activeRunId: runtime?.activeRunId ?? null,
      status: runtime?.status ?? "idle",
      pendingRuntimeRequest,
      latestVisibleMessage: null,
      latestUserMessageAt:
        projection.messages.findLast((message) => message.role === "user")?.updatedAt ?? null,
      hasActionableProposedPlan: projection.plans.some(
        (plan) => plan.kind === "proposed_plan" && plan.status === "active",
      ),
      providerInstanceHistory: [
        ...new Set(
          projection.providerThreads
            .filter((thread) => thread.appThreadId === threadId && thread.ownerNodeId === null)
            .map((thread) => thread.providerInstanceId),
        ),
      ],
      goal:
        projection.providerThreads.find(
          (thread) => thread.id === projection.thread.activeProviderThreadId,
        )?.goal ?? null,
      itemCount: projection.turnItems.length,
      visibleItemCount: projection.visibleTurnItems.length,
      updatedAt,
    }),
    latestRun,
    runtime,
  };
}
