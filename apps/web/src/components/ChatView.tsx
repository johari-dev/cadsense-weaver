import { deriveLogicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import {
  composerRequiresModifier,
  composerShortcutEmpty,
} from "@t3tools/client-runtime/composer-shortcut-context";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg, useGT, useMessages, plural, part as gtPart } from "gt-react";
import { ChildThreadApprovals } from "./chat/ChildThreadApprovals";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { queuedRunEditBlockedReason } from "@t3tools/client-runtime/queued-run-edit";
import { ScrollToEndButton, WorkspaceFileDropOverlay } from "./chat/TimelineOverlays";
import { usePasteToFocusComposer } from "./chat/usePasteToFocusComposer";
import { useFocusComposerOnThreadOpen } from "./chat/useFocusComposerOnThreadOpen";
import {
  announcedRun,
  isDetailBehindShell,
} from "@t3tools/client-runtime/state/thread-activity-announcement";
import { presentThreadShellFromProjection } from "./ChatView.logic";
import { environmentFileAttachmentBytes } from "./chat/composerAttachmentFiles";
import { useComposerSelection } from "./chat/useComposerSelection";
import { useComposerFocus } from "./chat/useComposerFocus";
import { useAttachmentPreviewHandoff } from "./chat/useAttachmentPreviewHandoff";
import {
  applyOptimisticUserMessagesAction,
  createOptimisticBlobPreviews,
  emptyOptimisticUserMessages,
  reconcileOptimisticUserMessages,
} from "./chat/optimisticUserMessages";
import { useThreadLifecycle } from "./chat/useThreadLifecycle";
import { useRightPanelActions } from "./chat/useRightPanelActions";
import { useComposerSend } from "./chat/useComposerSend";
import { useComposerResume } from "./chat/useComposerResume";
import { ThreadFind, ThreadFindCanvas } from "./chat/ThreadFindProvider";
import { closeThreadFindIn, openThreadFind, useThreadFindOpen } from "./chat/threadFindStore";
import { THREAD_FIND_BAR_RESERVED_HEIGHT } from "./chat/ThreadFindBar";
import { useUsageLimitRecoveryBannerItem } from "./chat/UsageLimitRecoveryBanner";
import { resolveDraftHeroState, resolveThreadErrorBanner } from "./ChatView.logic";
import { useQueuedRunEdit } from "./chat/useQueuedRunEdit";
import { useStableCallback } from "../hooks/useStableCallback";
import { RightPanelSurfaceContent } from "./chat/RightPanelSurfaceContent";
import {
  filterNonRolledBackSubagentShells,
  hasAnyThreadSubagents,
  partitionProjectionSubagents,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  deriveProactiveSubagentsKey,
  hasActiveFamilySubagents,
} from "./chat/threadSubagentsPanel.logic";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import { usePendingThreadRequests } from "./chat/usePendingThreadRequests";
import { freshSessionBannerItem } from "./chat/ComposerFreshSession";
import { heldComposerSendBannerItem } from "./chat/ComposerHeldSendBanner";
import { armFreshSession, disarmFreshSession, useFreshSessionArmed } from "./chat/freshSessionArms";
import {
  cancelHeldComposerSend,
  countPreparingComposerImages,
  invalidatePendingSubmit,
  useComposerSendHeld,
} from "./chat/preparingComposerImages";
import { useChatShortcuts } from "./chat/useChatShortcuts";
import { canMoveThreadWorkspaceAtom } from "../state/threadWorkspace";
import { MissingWorkspaceWarning } from "./chat/ThreadWorkspaceDialog";
import { ChatBannerLane } from "./chat/ChatBannerLane";
import * as Schema from "effect/Schema";
import {
  AuthOrchestrationOperateScope,
  AuthPreviewOperateScope,
  missingWorkspacePath,
  WORKSPACE_MISSING_ERROR_CODE,
  type AssistantCitation,
  type ResponseContextRecord,
  type ChatFileAttachment,
  type EnvironmentId,
  type MessageId,
  type ModelSelection,
  ProviderInstanceId,
  type ServerProvider,
  type OrchestrationV2ProjectedTurnItem,
  type ScopedThreadRef,
  type ThreadId,
  ProviderInteractionMode,
  resolveIdleCompaction,
  RuntimeMode,
} from "@t3tools/contracts";
import {
  canResumeThread,
  deriveProviderSubagentStatus,
  deriveReportedModelSelection,
  deriveResumableRunId,
  formatModelSelectionEffort,
  deriveRunlessWorkStartedAt,
  deriveThreadActivityRun,
  deriveLatestThreadRun,
  presentProviderStarting,
  pendingProviderStartup,
  deriveThreadPendingBackgroundTasks,
  deriveThreadStructureRuntime,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  resolveWorkflowOpening,
  workflowOpeningParentThreadId,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  getUserQueuedThreadRuns,
  resolveActiveThreadRun,
  threadCanSteer,
  threadSupportsProviderHandoff,
} from "@t3tools/client-runtime/state/thread-workflows";
import { resolvePendingHandoff } from "@t3tools/client-runtime/handoff";
import { HandoffRow } from "./chat/V2LifecycleRow";
import {
  deriveWorkspaceMutationId,
  isCompleteTurnItemRow,
  resolveThreadSyncPhase,
  shouldShowLoadEarlierControl,
  resolveLatestForkTarget,
} from "@t3tools/client-runtime/state/threads";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useAtomValue } from "@effect/atom-react";
import {
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type SetStateAction,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { BackgroundThreadContext } from "./chat/backgroundThread";
import { WorkspaceMutationIdContext } from "./chat/ChatMarkdownMedia";
import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  assistantCitationFromLocation,
  selectAssistantCitationHref,
  selectAssistantCitationKey,
  useSideChatCitationReveal,
} from "../lib/assistantCitationNavigation";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { useStore } from "zustand";
import { shallow } from "zustand/vanilla/shallow";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { CAD_ENABLED } from "../cad/enabled";
import { startSlots } from "../cad/start/startSlots";
import { useShowAgentsPart } from "../cad/useShowAgentsPart";
import { isElectron } from "../env";
import { useActiveThreadRef } from "../hooks/useActiveThreadRef";
import { formatAssistantCitationForComposer } from "../composer-logic";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  derivePhase,
  deriveActiveWorkStartedAt,
  deriveCanInterruptRunningThread,
  findLatestTaskList,
  isLatestRunSettled,
  type TimelineEntry,
} from "../session-logic";
import { type LegendListRef } from "@legendapp/list/react";
import { DEFAULT_INTERACTION_MODE, type ChatMessage } from "../types";
import { buildThreadRouteParams } from "../threadRoutes";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import { useTheme } from "../hooks/useTheme";
import { copyActiveReference } from "../lib/copyThreadReference";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { FileMetadataThreadProvider } from "../hooks/FileMetadataThreadProvider";
import {
  CadCoversChat,
  hasRoomForSplit,
  useRoomForSplit,
} from "../hooks/usePreviewPanelInlineSize";
import { readSheetLayout, useRightPanelSheetLayout } from "../hooks/useRightPanelSheetLayout";
import { PopoverCreateHandle } from "./ui/popover";
import {
  selectThreadPanelOpen,
  selectThreadRightPanelState,
  withoutConversationSurfaces,
  useRightPanelStore,
} from "../rightPanelStore";
import { isPreviewSupportedInRuntime } from "../previewStateStore";
import { ThreadPreviewMiniPlayerHost } from "./preview/ThreadPreviewMiniPlayerHost";
import { useThreadPreviewCanvasSource } from "./preview/threadPreviewMiniPlayerState";
import {
  createChatCanvasStore,
  resolveChatCanvasModel,
  selectCanvasMeasurements,
} from "./chat/canvasStore";
import { usePreviewSession } from "./preview/usePreviewSession";

import {
  previewMiniPlayerSourceKey,
  selectThreadPreviewMiniPlayer,
  usePreviewMiniPlayerStore,
} from "../previewMiniPlayerStore";
import { makeWorkspaceFileDropHandlers } from "./chat/workspaceFileDrop";
import { isEditableFocused } from "../lib/editableFocus";
import { effectiveShortcutsForCommand, shortcutLabelForCommand } from "../keybindings";
import { cn } from "~/lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";
import { toastManager } from "./ui/toast";
import { newMessageId } from "~/lib/utils";
import {
  isInSideChatPane,
  resolveThreadOpenRoute,
  type SideChatParentPanel,
} from "~/lib/sideChatPane";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useThreadPopoutStore } from "~/threadPopoutStore";
import {
  NO_PROVIDER_MODEL_SELECTION,
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
  shouldShowInstanceBadge,
} from "../providerInstances";
import { useClientSettingsHydrated, useEnvironmentSettings } from "../hooks/useSettings";
import { useDeadlinePassed } from "../hooks/useDeadline";
import { usePanelAnimationSettings, usePanelPresence } from "../panelAnimations";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useActiveCopyReferenceReader } from "../hooks/useActiveCopyReferenceTarget";
import { isPreviewFocused } from "../lib/previewFocus";
import { draftModelSelectionApplies, threadHasStarted } from "../lib/chatThreadActions";
import {
  isSameFileDropTarget,
  useSidebarPendingFileDropStore,
} from "../sidebarPendingFileDropStore";
import {
  composerDraftHasNonPromptContent,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  composerTargetKey,
  useComposerDraftStore,
  DraftId,
} from "../composerDraftStore";
import { useEnvironmentQuery } from "../state/query";
import { filesystemEnvironment } from "../state/filesystem";
import { useEnvironmentScope } from "~/state/session";
import {
  primaryServerKeybindingsAtom,
  providersIgnoringCheckedAtAtom,
  serverEnvironment,
} from "../state/server";
import { holdBrowserTraceUploads } from "../state/browserTraceUpload";
import { FORK_UNAVAILABLE } from "@t3tools/client-runtime/state/composer-dispatch";
import { environmentThreadDetails, threadEnvironment } from "../state/threads";
import {
  resolveProviderMentionSkillsForCwd,
  resolveProvidersForCwd,
} from "@t3tools/client-runtime/providerSkills";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
  usePrimaryEnvironment,
  usePrimaryEnvironmentId,
} from "../state/environments";
import {
  readThreadShell,
  resolveThreadDetailRef,
  useEnvironmentSupportsServerBrowser,
  useProject,
  useQuietThreadProjection,
  useThreadUpdatedAt,
  useThreadLastVisitedAt,
  useQuietThreadVisibleTurnItems,
  useThreadError,
  useThreadStatus,
  useThreadHistory,
  useDescendantSubagentShells,
  useQuietThreadShell,
  useQuietThreadShellSelector,
} from "../state/entities";
import { useEnvironmentShellHasSnapshot } from "../state/shell";
import { ChatComposer, type ChatComposerHandle } from "./chat/ChatComposer";
import {
  buildComposerPromptHistoryEntries,
  type ComposerPromptHistory,
} from "./chat/composerPromptHistory";
import { DraftHeroHeadline } from "./chat/DraftHeroHeadline";
import { ExpandedImageDialogHost, openExpandedImagePreview } from "./chat/ExpandedImageDialog";
import { pendingDraftWork } from "./chat/pendingDraftWork";
import type { AssistantCitationRequest } from "./chat/AssistantCitationSource";
import { useCitedHistory } from "./chat/citationProcedure";
import type {
  MessagesTimelineHistoryControls,
  TimelineTurnNavigation,
} from "./chat/MessagesTimeline";
import { ThreadTimeline } from "./chat/ThreadTimeline";
import { NativeChildWorkDialog } from "./chat/NativeChildWorkDialog";
import { ProviderSubagentBar } from "./chat/ProviderSubagentBar";
import { getTriggerDisplayModelName } from "./chat/providerIconUtils";
import { resolveScrollToEndClearance } from "./composerFooterLayout";
import { ChatHeader } from "./chat/ChatHeader";
import { useSideChat } from "./chat/useSideChat";
import { sideThreadComposer, sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import { useOpenSurfaceInMainView } from "../hooks/useOpenSurfaceInMainView";
import {
  PanelLayoutControls,
  type PanelLayoutControlsProps,
  RightPanelMaximizeControl,
  ThreadPanelHeaderControl,
  WorkspaceTitlebarControls,
} from "./chat/PanelLayoutControls";
import type { ExpandedImagePreview } from "./chat/ExpandedImagePreview";
import { ThreadDetailsPanel } from "./chat/ThreadDetailsPanel";
import { NoActiveThreadState } from "./NoActiveThreadState";
import {
  getProviderStatusDismissalKey,
  shouldShowProviderStatusBanner,
  useProviderStatusBannerDismissed,
} from "./chat/ProviderStatusBanner";
import {
  getThreadErrorBannerKey,
  isThreadErrorBannerDismissedForSession,
  shouldShowThreadErrorBanner,
} from "./chat/ThreadErrorBanner";
import { QueuedRunsControl, type QueuedRunsControlHandle } from "./chat/QueuedRunsControl";
import { useProactivePanels } from "../hooks/useProactivePanels";
import { useIncrementalTimelineEntries } from "../hooks/useIncrementalTimelineEntries";
import { useRightPanelSurfaceClose } from "../hooks/useRightPanelSurfaceClose";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./chat/ComposerBannerStack";
import { ComposerSurface } from "./chat/ComposerSurface";
import { hasAvailableCompactionProvider } from "./chat/compaction.logic";
import {
  deriveLatestContextWindowSnapshot,
  hasDismissedResumeCompaction,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
  resumeCompactionAvailableAtMs,
} from "@t3tools/client-runtime/state/context-window";
import {
  MOBILE_COMPOSER_VIEW_TRANSITION_NAME,
  MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME,
} from "./chat/draftHeroTransition";
import {
  buildLocalDraftThread,
  deriveCommittedServerUserMessageIds,
  deriveTimelineWorking,
  shouldRenderPreviewMiniPlayer,
  deriveLockedProvider,
  resolveFileAttachmentUrl,
  resolveComposerProviderSelection,
  resolveThreadMetadataUpdateForNextTurn,
  startNewThreadForProject,
  codexArtifactTemplatePromptToAppend,
  shouldRefocusComposerOnWindowFocus,
  hasCompactableConversation,
} from "./ChatView.logic";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useComposerHandleContext } from "../composerHandleContext";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { assetEnvironment } from "../state/assets";
import { readEnvironmentScope, readPreparedConnection } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { observeResize } from "~/lib/observeResize";
import { ThreadVisitWatermark } from "./chat/ThreadVisitWatermark";
import { ChatRightPanel } from "./chat/ChatRightPanel";
import type { RightPanelTabsHandle } from "./RightPanelTabs";
import { ThreadNow, ThreadSyncStatus } from "./chat/ThreadNow";
import { type ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { resolveUnstartedThreadModelSelection } from "@t3tools/client-runtime/state/unstarted-thread-model";
import { useDelayedStatus } from "../hooks/useDelayedStatus";
import { useTimelineFollow } from "./chat/useTimelineFollow";
import {
  type EnvironmentUnavailableState,
  useSystemComposerBanners,
} from "./chat/useSystemComposerBanners";
import { useDraftHeroLayoutTransition } from "./chat/useDraftHeroLayoutTransition";
import { useForkFromRun } from "./chat/useForkFromRun";
import { useLocalDispatchState } from "./chat/useLocalDispatchState";
import { draftSendState } from "./chat/chatViewSend";
import {
  isCompactCommandMessage,
  type LocalThreadErrorEntry,
  makeThreadErrorSetter,
} from "./ChatView.logic";

const EMPTY_PROVIDERS: ServerProvider[] = [];
const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);
const EMPTY_PROVIDER_MODELS: ServerProvider["models"] = [];
import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";

const EMPTY_PROVIDER_SKILLS: ServerProvider["skills"] = [];
const EMPTY_TURN_ITEMS: ThreadStructure["turnItems"] = [];
const EMPTY_RUNS: ThreadStructure["runs"] = [];
const EMPTY_COMPOSER_BANNER_ITEMS: ReadonlyArray<ComposerBannerStackItem> = [];

type ChatViewProps =
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      reserveTitleBarControlInset?: boolean;
      forceExpandedMobileComposer?: boolean;
      /** A side chat in its parent's right panel; the parent keeps the keyboard and workspace UI. */
      embedded?: SideChatParentPanel;
      routeKind: "server";
      draftId?: never;
    }
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      reserveTitleBarControlInset?: boolean;
      forceExpandedMobileComposer?: boolean;
      embedded?: never;
      routeKind: "draft";
      draftId: DraftId;
    };

const ignoreComposerFocus = () => {};

function createPromptHistoryReader(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly renderedRows: ReturnType<typeof useQuietThreadVisibleTurnItems>;
}) {
  const { threadRef, entries, renderedRows } = input;
  return (): ComposerPromptHistory => {
    const history =
      threadRef && appAtomRegistry.get(environmentThreadDetails.historyAtom(threadRef));
    const rows =
      threadRef &&
      appAtomRegistry.get(environmentThreadDetails.quietVisibleTurnItemsAtom(threadRef));
    // A completed page can reach the store before React commits its timeline entries.
    const currentEntries =
      rows === null || rows === renderedRows
        ? entries
        : deriveTimelineEntriesFromVisibleTurnItems({
            visibleTurnItems: rows.filter(isCompleteTurnItemRow),
            optimisticMessages: [],
            anchoredMessages: entries.flatMap((entry) =>
              entry.kind === "message" && entry.projectedItem === undefined ? [entry.message] : [],
            ),
          });
    // Recall stops at the newest gap until it has loaded the prompts inside it.
    const gap = history?.gaps?.at(-1);
    const cursor = gap?.cursor ?? (history?.hasMoreHistory ? history.historyCursor : null);
    return {
      entries: buildComposerPromptHistoryEntries(
        currentEntries.flatMap((entry) =>
          entry.kind === "message" &&
          (gap === undefined ||
            entry.projectedItem === undefined ||
            entry.projectedItem.item.ordinal >= gap.ordinal)
            ? [entry.message]
            : [],
        ),
      ),
      earlier:
        threadRef && cursor !== null
          ? {
              cursor,
              load: async () => {
                await runAtomCommand(
                  appAtomRegistry,
                  threadEnvironment.loadEarlierHistory,
                  {
                    environmentId: threadRef.environmentId,
                    input: {
                      threadId: threadRef.threadId,
                      ...(gap === undefined ? {} : { gapSeamItemId: gap.seamItemId }),
                    },
                  },
                  { reportFailure: false },
                );
              },
            }
          : null,
    };
  };
}

const selectShellTitle = (shell: EnvironmentThreadShell | null) => shell?.title ?? null;

export default function ChatView(props: ChatViewProps) {
  const gt = useGT();
  const messages = useMessages();
  const {
    environmentId,
    threadId,
    routeKind,
    reserveTitleBarControlInset = true,
    forceExpandedMobileComposer = false,
    embedded: parentPanel,
  } = props;
  const embedded = parentPanel !== undefined;
  const view = useOwnerWindow();
  // A thread pop-out draws the whole workspace in its own window. It is pinned to its thread:
  // only the main window's chat follows the app's route and takes app-wide actions.
  const poppedOut = !embedded && view !== window;
  const canOperateThread = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const draftId = routeKind === "draft" ? props.draftId : null;
  const handleNewThread = useNewThreadHandler();
  const routeThreadRef = scopeThreadRef(environmentId, threadId);
  const routeThreadKey = scopedThreadKey(routeThreadRef);
  const currentRouteThreadKeyRef = useRef<string | null>(routeThreadKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed route thread key to a ref that async handlers check before applying results
  useLayoutEffect(() => {
    currentRouteThreadKeyRef.current = routeThreadKey;
    return () => {
      currentRouteThreadKeyRef.current = null;
    };
  }, [routeThreadKey]);
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const setThreadInteractionMode = useOrchestrationCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const createAttachmentAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const interruptThreadTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const loadEarlierThreadHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    label: "load earlier thread history",
    reportFailure: false,
  });
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const primaryEnvironment = usePrimaryEnvironment();
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const baseComposerDraftTarget: ScopedThreadRef | DraftId =
    routeKind === "server" ? routeThreadRef : props.draftId;
  const draftThread = useComposerDraftStore((store) =>
    routeKind === "server"
      ? store.getDraftSessionByRef(routeThreadRef)
      : draftId
        ? store.getDraftSession(draftId)
        : null,
  );
  const serverThreadShell = useQuietThreadShell(routeThreadRef);
  const routeThreadDetailRef = resolveThreadDetailRef(routeThreadRef, {
    shellExists: serverThreadShell !== null,
    waitForShell: draftThread !== null,
  });
  const serverThreadProjection = useQuietThreadProjection(routeThreadDetailRef);
  const serverProjection = serverThreadProjection?.projection ?? null;
  // Only the shell-less fallback needs these; with a shell, the shell carries them.
  const fallbackDetailRef = serverThreadShell === null ? routeThreadDetailRef : null;
  const fallbackUpdatedAt = useThreadUpdatedAt(fallbackDetailRef);
  const fallbackLastVisitedAt = useThreadLastVisitedAt(fallbackDetailRef);
  const serverThread =
    serverThreadShell !== null || serverProjection === null || fallbackUpdatedAt === null
      ? serverThreadShell
      : presentThreadShellFromProjection(environmentId, threadId, serverProjection, {
          updatedAt: fallbackUpdatedAt,
          lastVisitedAt: fallbackLastVisitedAt,
        });
  const promptRef = useRef("");
  const localComposerRef = useRef<ChatComposerHandle | null>(null);
  const composerRef = useComposerHandleContext() ?? localComposerRef;
  const queuedRunEdit = useQueuedRunEdit({
    environmentId,
    routeThreadRef,
    currentRouteThreadKeyRef,
    threadDraftTarget: baseComposerDraftTarget,
    activeThreadId: serverThread !== null || draftThread !== null ? threadId : null,
    serverProjection,
    promptRef,
    composerRef,
  });
  const composerDraftTarget = queuedRunEdit.draftTarget;
  const reportedModelSelection = serverProjection
    ? deriveReportedModelSelection(serverProjection)
    : null;
  const threadStatus = useThreadStatus(routeThreadDetailRef);
  const threadSyncError = useThreadError(routeThreadDetailRef);
  const threadSyncPhase = resolveThreadSyncPhase({
    detailExists: serverProjection !== null,
    shellExists: serverThread !== null,
    status: threadStatus,
    hasError: threadSyncError !== null,
  });
  const syncingPrimaryThread =
    environmentId === primaryEnvironment?.environmentId &&
    threadSyncError === null &&
    (threadSyncPhase === "loading" || threadSyncPhase === "syncing");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep telemetry off the link while this view catches up.
  useEffect(
    () => (syncingPrimaryThread ? holdBrowserTraceUploads() : undefined),
    [syncingPrimaryThread],
  );
  const threadDetailLoading = threadSyncPhase === "loading";
  // Held back briefly, so a quick sync does not flash a status line at the end of the timeline.
  const delayedThreadSyncPhase = useDelayedStatus(routeThreadKey, threadSyncPhase);
  const activeProviderThread = serverProjection?.providerThreads.find(
    (thread) => thread.id === serverProjection.thread.activeProviderThreadId,
  );
  const activeThreadLiveTokenUsage = latestProviderTurnTokenUsage(
    serverProjection ? keptProviderTurns(serverProjection) : [],
    serverProjection,
    activeProviderThread,
  );
  const serverVisibleTurnItems = useQuietThreadVisibleTurnItems(routeThreadDetailRef);
  const serverThreadHistory = useThreadHistory(routeThreadDetailRef);
  const loadOldestTimelineHistory = (signal: AbortSignal) => {
    if (routeThreadDetailRef === null) return;
    return loadEarlierThreadHistory(
      {
        environmentId: routeThreadDetailRef.environmentId,
        input: { threadId: routeThreadDetailRef.threadId, throughStart: true },
      },
      { signal },
    );
  };
  const hasDeferredTurnWork = serverVisibleTurnItems.some(
    (row) => row.item.deferredWork?.deferredTurn === true,
  );
  const threadHistoryControls = (() => {
    const historyGaps = serverThreadHistory.gaps ?? [];
    if (
      routeThreadDetailRef === null ||
      (!shouldShowLoadEarlierControl(serverThreadHistory) &&
        historyGaps.length === 0 &&
        !hasDeferredTurnWork)
    ) {
      return undefined;
    }
    return {
      hasMoreHistory: serverThreadHistory.hasMoreHistory,
      loading: serverThreadHistory.loading,
      error: serverThreadHistory.error,
      gaps: historyGaps,
      onLoadEarlier: (throughEntryId, runId) => {
        void loadEarlierThreadHistory({
          environmentId: routeThreadDetailRef.environmentId,
          input: {
            threadId: routeThreadDetailRef.threadId,
            // This timeline draws gaps, so a target far back loads as the page around it.
            ...(throughEntryId === undefined ? {} : { throughEntryId, detach: true }),
            ...(runId === undefined ? {} : { runId }),
          },
        });
      },
      onLoadGap: (gapSeamItemId) =>
        loadEarlierThreadHistory({
          environmentId: routeThreadDetailRef.environmentId,
          input: { threadId: routeThreadDetailRef.threadId, gapSeamItemId },
        }),
    };
  })() as MessagesTimelineHistoryControls | undefined;
  const committedServerMessageIds = deriveCommittedServerUserMessageIds(serverVisibleTurnItems);
  // Queued messages have no turn item until starting, so cancellation must retire their optimistic rows
  // separately.
  const serverAcknowledgedUserMessageIds = (() => {
    const ids = new Set(committedServerMessageIds);
    for (const message of serverProjection?.messages ?? []) {
      if (message.role === "user") ids.add(message.id);
    }
    return ids;
  })();
  const settings = useEnvironmentSettings(environmentId);
  const clientSettingsHydrated = useClientSettingsHydrated();
  const timestampFormat = settings.timestampFormat;
  const navigate = useNavigate();
  // Selects a quote link's location only: any other navigation would render the outgoing
  // thread once more before the route's params change.
  const routeCitationHref = useLocation({ select: selectAssistantCitationHref });
  const routeCitationKey = useLocation({ select: selectAssistantCitationKey });
  // A pop-out's quote is its own: the URL belongs to the main window.
  const popoutCitation = useThreadPopoutStore((state) =>
    poppedOut ? state.citations[routeThreadKey] : undefined,
  );
  const routeCitation =
    routeCitationHref === null ? null : assistantCitationFromLocation(routeCitationHref);
  const locationCitation = poppedOut ? (popoutCitation?.citation ?? null) : routeCitation;
  const citationActivation = poppedOut
    ? (popoutCitation?.activation ?? "")
    : (routeCitationKey ?? routeCitationHref ?? "");
  const citationRequest = (
    locationCitation &&
    locationCitation.environmentId === environmentId &&
    locationCitation.threadId === threadId
      ? { citation: locationCitation, key: citationActivation }
      : null
  ) as AssistantCitationRequest | null;
  useSideChatCitationReveal(
    embedded || poppedOut ? null : routeThreadRef,
    locationCitation,
    citationActivation,
  );
  const citationHistory = useCitedHistory(citationRequest);
  const { resolvedTheme } = useTheme();
  const composerRuntimeMode = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.runtimeMode ?? null,
  );
  const composerActiveProvider = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.activeProvider ?? null,
  );
  const composerModelSelectionExplicit = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.modelSelectionExplicit === true,
  );
  const composerSelectedModelSelection = useComposerDraftStore((store) => {
    const draft = store.getComposerDraft(composerDraftTarget);
    return draft?.activeProvider
      ? (draft.modelSelectionByProvider[draft.activeProvider] ?? null)
      : null;
  });
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const composerImagesRef = useRef<ComposerImageAttachment[]>([]);
  const composerFilesRef = useRef<ComposerFileAttachment[]>([]);
  const citeAssistantText = (
    citation: AssistantCitation,
    sourceAnchor: AssistantCitationSourceAnchor,
  ) => {
    const inserted = composerRef.current?.citeAssistantText(citation, sourceAnchor) ?? false;
    if (!inserted) {
      toastManager.add({
        type: "warning",
        title: gt`The composer is not ready`,
        description: gt`Try citing the selection after the connection or pending input is resolved.`,
      });
    }
    return inserted;
  };
  const citeAssistantTextStable = useStableCallback(citeAssistantText);
  const replyToResponseStable = useStableCallback((response: ResponseContextRecord) => {
    const accepted = composerRef.current?.replyToResponse(response) ?? false;
    if (!accepted) {
      toastManager.add({
        type: "warning",
        title: gt`The composer is not ready`,
        description: gt`Try replying after the connection or pending input is resolved.`,
      });
    }
    return accepted;
  });
  const [isWorkspaceFileDragActive, setIsWorkspaceFileDragActive] = useState(false);
  const [optimisticBlobPreviews] = useState(createOptimisticBlobPreviews);
  const [heldOptimisticUserMessages, setHeldOptimisticUserMessages] = useState(() =>
    emptyOptimisticUserMessages(threadId),
  );
  // Acknowledged messages leave the timeline in the same render the server's copy enters it.
  const optimisticState = reconcileOptimisticUserMessages(
    heldOptimisticUserMessages,
    threadId,
    serverAcknowledgedUserMessageIds,
  );
  if (optimisticState !== heldOptimisticUserMessages) {
    // Idempotent, and a discarded render only delays revocation to the thread's end.
    optimisticBlobPreviews.handOff(optimisticState);
    setHeldOptimisticUserMessages(optimisticState);
  }
  const optimisticUserMessages = optimisticState.messages;
  const setOptimisticUserMessages = (action: SetStateAction<ChatMessage[]>) =>
    setHeldOptimisticUserMessages((state) =>
      applyOptimisticUserMessagesAction(state, threadId, action),
    );
  const [localDraftErrorsByDraftId, setLocalDraftErrorsByDraftId] = useState<
    Record<string, LocalThreadErrorEntry>
  >({});
  const [localServerErrorsByThreadKey, setLocalServerErrorsByThreadKey] = useState<
    Record<string, LocalThreadErrorEntry>
  >({});

  const workspaceFileDragRouteKey = `${routeThreadKey}:${draftId ?? ""}`;
  const [workspaceFileDragRoute, setWorkspaceFileDragRoute] = useState(workspaceFileDragRouteKey);
  if (workspaceFileDragRoute !== workspaceFileDragRouteKey) {
    setWorkspaceFileDragRoute(workspaceFileDragRouteKey);
    setIsWorkspaceFileDragActive(false);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window dragend listener that clears the workspace file drag state
  useEffect(() => {
    if (!isWorkspaceFileDragActive) return;
    const clearWorkspaceFileDrag = () => setIsWorkspaceFileDragActive(false);
    view.addEventListener("dragend", clearWorkspaceFileDrag);
    return () => view.removeEventListener("dragend", clearWorkspaceFileDrag);
  }, [isWorkspaceFileDragActive, view]);
  const viewportNeedsSheet = useRightPanelSheetLayout();
  const isMobileViewport = useMediaQuery("max-sm");
  // Focusing the composer without a tap raises the on-screen keyboard on touch devices.
  const isCoarsePointer = useMediaQuery({ pointer: "coarse" });
  const [workspaceLayoutElement, setWorkspaceLayoutElement] = useState<HTMLDivElement | null>(null);
  const threadPanelPopoverAnchorRef = useRef<HTMLElement | null>(null);
  const legendListRef = useRef<LegendListRef | null>(null);
  const conversationArea = workspaceAreaProps("conversation", 1, gt`Conversation`);
  const [composerOverlayElement, setComposerOverlayElement] = useState<HTMLDivElement | null>(null);
  const [composerTimelineInset, setComposerTimelineInset] = useState(0);
  const composerTimelineInsetRef = useRef(0);
  const [composerReservedHeight, setComposerReservedHeight] = useState(0);
  const composerReservedHeightRef = useRef(0);
  const composerExpandedHeightRef = useRef(0);
  const [scrollToEndClearance, setScrollToEndClearance] = useState(0);
  const { sendInFlight: sendInFlightRef } = draftSendState(routeThreadKey);

  const fallbackDraftProjectRef = draftThread
    ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
    : null;
  const fallbackDraftProject = useProject(fallbackDraftProjectRef);
  const localDraftError = serverThread
    ? null
    : ((draftId ? localDraftErrorsByDraftId[draftId]?.message : null) ?? null);
  const localServerError = localServerErrorsByThreadKey[routeThreadKey]?.message ?? null;
  const promotedDraftError =
    serverThread && draftId ? localDraftErrorsByDraftId[draftId] : undefined;
  if (promotedDraftError !== undefined && draftId) {
    const remainingDraftErrors = { ...localDraftErrorsByDraftId };
    delete remainingDraftErrors[draftId];
    setLocalDraftErrorsByDraftId(remainingDraftErrors);
    const currentEntry = localServerErrorsByThreadKey[routeThreadKey];
    if (
      currentEntry === undefined ||
      (currentEntry.at <= promotedDraftError.at &&
        currentEntry.message !== promotedDraftError.message)
    ) {
      setLocalServerErrorsByThreadKey({
        ...localServerErrorsByThreadKey,
        [routeThreadKey]: promotedDraftError,
      });
    }
  }
  const draftDefaultModelSelection = draftThread
    ? resolveProjectSettings(
        settings,
        fallbackDraftProject?.id ?? null,
        fallbackDraftProject ?? undefined,
      ).settings.defaultModelSelection
    : null;
  const localDraftThread = draftThread
    ? buildLocalDraftThread(
        threadId,
        draftThread,
        draftDefaultModelSelection ?? NO_PROVIDER_MODEL_SELECTION,
        messages,
      )
    : undefined;
  const isServerThread = serverThread !== null;
  const serverThreadProviders = serverThread
    ? (providersByEnvironment.get(serverThread.environmentId) ?? [])
    : [];
  const serverThreadModelSelection = serverThread
    ? resolveUnstartedThreadModelSelection(serverThread, serverThreadProviders, () =>
        resolveProjectDefaultProviderModelSelection(
          serverThreadProviders.filter((provider) => provider.installed),
          settings,
          serverThread.projectId,
        ),
      )
    : null;
  const activeThread =
    serverThread && serverThreadModelSelection
      ? serverThreadModelSelection === serverThread.modelSelection
        ? serverThread
        : { ...serverThread, modelSelection: serverThreadModelSelection }
      : localDraftThread;
  const serverLatestRun =
    serverProjection === null ? null : deriveLatestThreadRun(serverProjection);
  const activityProviders = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const serverActivityRun =
    serverProjection === null
      ? null
      : deriveThreadActivityRun(
          serverProjection,
          serverThread === null ? undefined : activityProviders,
        );
  const serverRuntime =
    serverProjection === null ? null : deriveThreadStructureRuntime(serverProjection);
  const runlessWorkStartedAt =
    serverProjection === null ? null : deriveRunlessWorkStartedAt(serverProjection);
  const providerSubagentStatus =
    serverProjection === null ? null : deriveProviderSubagentStatus(serverProjection);
  const sideThreadKind = serverThread === null ? null : sideThreadKindOf(serverThread.source);
  const isProviderSubagent =
    sideThreadKind !== null && sideThreadComposer(sideThreadKind) === "read-only";
  const supportsProviderSwitchingViaHandoff = threadSupportsProviderHandoff(serverProjection);
  const activeLatestRun = isServerThread ? serverLatestRun : (activeThread?.latestRun ?? null);
  const activeActivityRun = isServerThread ? serverActivityRun : (activeThread?.latestRun ?? null);
  const activeRuntime = isServerThread ? serverRuntime : (activeThread?.runtime ?? null);
  const hasHeldQueuedRuns =
    isServerThread &&
    serverProjection?.runs.some((run) => run.status === "queued" && run.queueHeld === true) ===
      true;
  const resumableRunId =
    !isServerThread || serverProjection === null
      ? null
      : deriveResumableRunId(serverProjection, serverRuntime);
  const canResume =
    serverProjection !== null &&
    canResumeThread(serverProjection, resumableRunId, hasHeldQueuedRuns);
  const parentSubagentThreadId =
    activeThread?.lineage.relationshipToParent === "subagent"
      ? activeThread.lineage.parentThreadId
      : null;
  const parentSubagentEnvironmentId = activeThread?.environmentId ?? null;
  const parentSubagentThreadRef = (() => {
    if (parentSubagentEnvironmentId === null || parentSubagentThreadId === null) {
      return null;
    }
    return scopeThreadRef(parentSubagentEnvironmentId, parentSubagentThreadId);
  })();
  const parentSubagentTitle = useQuietThreadShellSelector(
    parentSubagentThreadRef,
    selectShellTitle,
  );
  // Workflow threads open with a script; their replacement plan lives on the parent's coordinator row.
  const workflowOpeningParentId =
    serverProjection === null
      ? null
      : workflowOpeningParentThreadId({
          thread: serverProjection.thread,
          messages: serverProjection.messages,
        });
  const workflowOpeningParentProjection = useQuietThreadProjection(
    workflowOpeningParentId === null || parentSubagentEnvironmentId === null
      ? null
      : scopeThreadRef(parentSubagentEnvironmentId, workflowOpeningParentId),
  );
  const workflowOpening =
    serverProjection === null || workflowOpeningParentId === null
      ? null
      : resolveWorkflowOpening(
          {
            thread: serverProjection.thread,
            messages: serverProjection.messages,
            parentSubagents: workflowOpeningParentProjection?.projection.subagents ?? null,
          },
          messages,
        );
  const sideChatParentRef =
    activeThread?.lineage.sideChat === true && activeThread.lineage.parentThreadId !== null
      ? scopeThreadRef(activeThread.environmentId, activeThread.lineage.parentThreadId)
      : null;
  const sideChatParentTitle = useQuietThreadShellSelector(sideChatParentRef, selectShellTitle);
  const parentThreadLink = (() => {
    if (sideChatParentRef !== null) {
      const title = sideChatParentTitle ?? gt`Parent thread`;
      // Embedded, the parent is the view around it.
      if (embedded) return { title, sideChat: true };
      return {
        title,
        sideChat: true,
        open: (): void => {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(sideChatParentRef),
          });
        },
      };
    }
    if (parentSubagentThreadRef !== null) {
      const title = parentSubagentTitle ?? gt`Parent thread`;
      // Embedded in its parent's panel, the parent is the view around it.
      if (
        parentPanel !== undefined &&
        scopedThreadKey(parentPanel.hostRef) === scopedThreadKey(parentSubagentThreadRef)
      ) {
        return { title };
      }
      return {
        title,
        open: (): void => {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(
              resolveThreadOpenRoute(
                parentSubagentThreadRef,
                readThreadShell(parentSubagentThreadRef),
                view !== window,
              ),
            ),
          });
        },
      };
    }
    return null;
  })();
  const headerParentThreadLink =
    parentSubagentThreadRef === null
      ? null
      : {
          threadId: parentSubagentThreadRef.threadId,
          title: parentSubagentTitle ?? gt`Parent thread`,
        };
  const { threadError, sessionDismissal: threadErrorSessionDismissal } = resolveThreadErrorBanner({
    isServerThread,
    localServerError,
    localDraftError,
    runtimeError: serverRuntime?.lastError ?? null,
    runtimeErrorSource: serverRuntime?.lastErrorSource ?? null,
  });
  const threadErrorBannerKey =
    threadErrorSessionDismissal === null
      ? null
      : getThreadErrorBannerKey(
          routeThreadKey,
          threadErrorSessionDismissal.error,
          threadErrorSessionDismissal.source,
        );
  const visibleThreadError = shouldShowThreadErrorBanner(
    routeThreadKey,
    threadError,
    isThreadErrorBannerDismissedForSession(threadErrorBannerKey),
  )
    ? threadError
    : null;
  const [, setThreadErrorBannerDismissTick] = useState(0);
  const threadErrorIsServerRuntimeError =
    localServerError === null && visibleThreadError === serverRuntime?.lastError;
  const defaultRuntimeMode = resolveProjectSettings(settings, activeThread?.projectId ?? null)
    .settings.defaultRuntimeMode;
  const runtimeMode =
    composerRuntimeMode ??
    (isServerThread ? activeThread?.runtimeMode : undefined) ??
    defaultRuntimeMode;
  const isLocalDraftThread = !isServerThread && localDraftThread !== undefined;
  const activeThreadId = activeThread?.id ?? null;
  const activeMessageCount = isServerThread
    ? Math.max(committedServerMessageIds.size, serverProjection?.messages.length ?? 0)
    : 0;
  const activeThreadRef = useActiveThreadRef(activeThread);
  const activeThreadKey = activeThreadRef ? scopedThreadKey(activeThreadRef) : null;
  const activeEnvironmentServerBrowser = useEnvironmentSupportsServerBrowser(
    activeThreadRef?.environmentId ?? null,
  );
  const browserAvailable = isPreviewSupportedInRuntime() || activeEnvironmentServerBrowser;
  const activeThreadShell = serverThread;
  const limitRecoveryRun =
    serverRuntime?.status === "failed" && serverRuntime.lastErrorClass === "usage_limit"
      ? (activeThreadShell?.latestRun ?? null)
      : null;
  const timelineThreadError =
    limitRecoveryRun !== null && visibleThreadError === serverRuntime?.lastError
      ? null
      : visibleThreadError;

  const [timelineAnchor, setTimelineAnchor] = useState<{
    readonly threadKey: string | null;
    readonly messageId: MessageId | null;
  }>({ threadKey: activeThreadKey, messageId: null });
  if (timelineAnchor.threadKey !== activeThreadKey) {
    setTimelineAnchor({ threadKey: activeThreadKey, messageId: null });
  }
  const timelineAnchorMessageId = timelineAnchor.messageId;
  // LegendList never recomputes anchored end-space geometry, leaving phantom scroll range after content fits.
  const anchorRunSettled = (() => {
    if (timelineAnchorMessageId === null) return false;
    const anchorRun = serverProjection?.runs.find(
      (run) => run.userMessageId === timelineAnchorMessageId,
    );
    if (anchorRun === undefined) return false;
    return (
      anchorRun.status !== "preparing" &&
      anchorRun.status !== "queued" &&
      anchorRun.status !== "starting" &&
      anchorRun.status !== "running" &&
      anchorRun.status !== "waiting"
    );
  })();
  if (anchorRunSettled) {
    setTimelineAnchor({ threadKey: activeThreadKey, messageId: null });
  }
  const storedRightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, activeThreadRef),
  );
  const rightPanelState = poppedOut
    ? withoutConversationSurfaces(storedRightPanelState)
    : storedRightPanelState;
  const roomForSplit = useRoomForSplit(workspaceLayoutElement);
  const cadCoversChat = viewportNeedsSheet || !roomForSplit;
  // A paste can arrive after the layout changes but before either subscription fires.
  const canAutoOpenCad = useStableCallback(
    () => !readSheetLayout(view) && hasRoomForSplit(workspaceLayoutElement),
  );
  const activeRightPanelSurface = rightPanelState.isOpen
    ? (rightPanelState.surfaces.find((surface) => surface.id === rightPanelState.activeSurfaceId) ??
      null)
    : null;
  const activePreviewMiniPlayer = usePreviewMiniPlayerStore((state) =>
    selectThreadPreviewMiniPlayer(state.byThreadKey, activeThreadRef),
  );
  const previewPanelOpen = activeRightPanelSurface?.kind === "preview" && browserAvailable;
  const rightPanelOpen = rightPanelState.isOpen;
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  // `usePanelPresence` keeps the last open value and compares it by identity, so it takes the
  // store's own object. An object built in this render is new each time, and renders forever.
  const rightPanelPresence = usePanelPresence(
    rightPanelOpen && activeThreadRef !== null,
    storedRightPanelState,
    panelAnimationsActive,
    activeThreadKey,
    panelAnimationDurationMs,
  );
  const rightPanelPresent = rightPanelPresence.present;
  // What the panel draws, which outlives `rightPanelState` while the panel animates closed.
  const renderedRightPanelState =
    rightPanelPresence.value !== null && poppedOut
      ? withoutConversationSurfaces(rightPanelPresence.value)
      : rightPanelPresence.value;
  const renderedRightPanelSurfaces = renderedRightPanelState?.surfaces ?? [];
  const renderedRightPanelSurface =
    renderedRightPanelSurfaces.find(
      (surface) => surface.id === renderedRightPanelState?.activeSurfaceId,
    ) ?? null;
  const shouldUsePlanSidebarSheet =
    (renderedRightPanelSurface?.kind === "cad" ? cadCoversChat : viewportNeedsSheet) &&
    rightPanelState.maximized !== true;
  const rightPanelControlsInPanel =
    shouldUsePlanSidebarSheet && rightPanelPresent && rightPanelOpen;
  // One mount point for open and closed, so the toggles are not remounted.
  const rightPanelControlsAtRoot = !rightPanelControlsInPanel;
  const previewMiniPlayerVisible = shouldRenderPreviewMiniPlayer(
    activePreviewMiniPlayer?.source ?? null,
    renderedRightPanelSurface,
  );
  const canMaximizeRightPanel = rightPanelOpen;
  // An embedded side chat has no panel; a stale maximized flag would hide its own column.
  const rightPanelMaximized =
    !embedded && canMaximizeRightPanel && rightPanelState.maximized === true;
  const inlineRightPanelOwnsTitleBar = rightPanelOpen && !shouldUsePlanSidebarSheet;
  const [threadPanelPopoverHandle] = useState(PopoverCreateHandle);
  const [chatCanvasStore] = useState(createChatCanvasStore);

  const activeThreadEnvironmentId = activeThread?.environmentId;
  const activeThreadProjectId = activeThread?.projectId;
  const activeProjectRef =
    activeThreadEnvironmentId !== undefined && activeThreadProjectId !== undefined
      ? scopeProjectRef(activeThreadEnvironmentId, activeThreadProjectId)
      : null;
  const activeProject = useProject(activeProjectRef);
  const canMoveWorkspace = useAtomValue(canMoveThreadWorkspaceAtom(environmentId));
  const workspacePath = activeThread?.worktreePath ?? activeProject?.workspaceRoot;
  const missingPath = missingWorkspacePath(serverRuntime?.lastError);
  const workspaceError =
    missingPath !== undefined || serverRuntime?.lastErrorCode === WORKSPACE_MISSING_ERROR_CODE;
  const workspaceRecovery = useEnvironmentQuery(
    isServerThread && workspacePath !== undefined && missingPath === workspacePath
      ? filesystemEnvironment.workspaceRecovery({
          environmentId,
          input: {
            path: workspacePath,
            failureKey: serverRuntime?.lastErrorSource ?? activeLatestRun?.runId ?? routeThreadKey,
          },
        })
      : null,
  );
  const missingWorkspace =
    isServerThread &&
    workspacePath !== undefined &&
    missingPath === workspacePath &&
    // A failed check, such as on a connection without filesystem read, must not block sending.
    workspaceRecovery.error === null &&
    workspaceRecovery.data?.entries[0]?.kind !== "directory"
      ? {
          path: workspacePath,
          changeProject: !activeThread?.worktreePath && activeProject?.isScratch !== true,
          canMove:
            canMoveWorkspace &&
            canOperateThread &&
            activeThreadShell?.archivedAt === null &&
            activeThreadShell.lineage.relationshipToParent !== "subagent",
        }
      : null;
  const activeProjectSettings = resolveProjectSettings(
    settings,
    activeProject?.id ?? null,
    activeProject ?? undefined,
  );
  const activeProjectDefaultModelSelection = activeProjectSettings.settings.defaultModelSelection;
  const handleNewThreadInActiveProject = () => {
    startNewThreadForProject(activeProjectRef, handleNewThread);
  };
  const handleNewThreadInActiveProjectStable = useStableCallback(handleNewThreadInActiveProject);
  const activeDraftLogicalProjectKey =
    !isServerThread && activeProject ? deriveLogicalProjectKey(activeProject) : undefined;
  const handleOpenDraftProjectSettings = () => {
    if (!activeDraftLogicalProjectKey) return;
    void navigate({
      to: "/projects/$projectKey",
      params: { projectKey: activeDraftLogicalProjectKey },
    });
  };
  const handleOpenDraftProjectSettingsStable = useStableCallback(handleOpenDraftProjectSettings);
  const activeEnvironmentBootstrapComplete = useEnvironmentShellHasSnapshot(
    activeThread?.environmentId ?? null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops file surfaces from the right panel store once bootstrap shows the thread has no workspace
  useEffect(() => {
    if (!activeThreadRef || !activeEnvironmentBootstrapComplete) return;
    useRightPanelStore.getState().reconcileFileSurfaces(activeThreadRef, activeProject !== null);
  }, [activeEnvironmentBootstrapComplete, activeProject, activeThreadRef]);

  const activeEnvironment =
    activeThread == null ? null : (environmentById.get(activeThread.environmentId) ?? null);
  const activeEnvironmentUnavailable =
    activeEnvironment !== null && activeEnvironment.connection.phase !== "connected";
  const activeEnvironmentUnavailableState = (() => {
    if (!activeEnvironmentUnavailable || !activeEnvironment) {
      return null;
    }

    return {
      environmentId: activeEnvironment.environmentId,
      connection: activeEnvironment.connection,
    };
  })() as EnvironmentUnavailableState | null;
  const serverConfig = activeThread
    ? (activeEnvironment?.serverConfig ?? null)
    : (primaryEnvironment?.serverConfig ?? null);
  const providerEnvironmentId = (activeThread ? activeEnvironment : primaryEnvironment)
    ?.environmentId;
  const workspaceCwd = activeProject
    ? (activeThread?.worktreePath ?? activeProject.workspaceRoot)
    : null;
  const providerStatuses = resolveProvidersForCwd(
    (providerEnvironmentId === undefined
      ? undefined
      : providersByEnvironment.get(providerEnvironmentId)) ?? EMPTY_PROVIDERS,
    workspaceCwd,
  );
  const composerModelSelectionApplies = draftModelSelectionApplies(
    { modelSelectionExplicit: composerModelSelectionExplicit },
    threadHasStarted(activeThread),
  );
  const selectedProviderByThreadId = composerModelSelectionApplies ? composerActiveProvider : null;
  // A handoff can start in the detail projection before the shell catches up.
  const composerThreadModelSelection =
    serverProjection &&
    serverProjection.thread.modelSelection.instanceId !== activeThread?.modelSelection.instanceId &&
    serverLatestRun?.requestedAt &&
    serverLatestRun.requestedAt > (activeThread?.latestRun?.requestedAt ?? "")
      ? serverProjection.thread.modelSelection
      : activeThread?.modelSelection;
  const threadProvider =
    composerThreadModelSelection?.instanceId ??
    activeProjectDefaultModelSelection?.instanceId ??
    null;
  const lockedProvider = deriveLockedProvider({
    thread: activeThread,
    selectedProvider: selectedProviderByThreadId,
    threadProvider,
    providers: providerStatuses,
  });
  const modelPickerLockedProvider = supportsProviderSwitchingViaHandoff ? null : lockedProvider;
  const attachmentEnvironmentConfig = environmentById.get(environmentId)?.serverConfig ?? null;
  const attachmentUploadsCapabilityKnown = attachmentEnvironmentConfig !== null;
  const supportsQuestionAttachments = attachmentEnvironmentConfig !== null;
  const supportsAttachmentUploads = attachmentEnvironmentConfig !== null;
  const maxFileAttachmentBytes = environmentFileAttachmentBytes(attachmentEnvironmentConfig);
  const systemComposerBannerItems = useSystemComposerBanners({
    activeEnvironment,
    activeEnvironmentUnavailableState,
  });
  const providerInstanceEntries = providerInstanceEntriesFor(
    providerStatuses,
    settings,
    activeProject?.id ?? null,
  );
  const activeThreadModelInstanceId = activeThread?.modelSelection.instanceId;
  const { selectedProviderEntry, requestedDriverKind } = resolveComposerProviderSelection({
    entries: providerInstanceEntries,
    candidateInstanceIds: [
      selectedProviderByThreadId,
      activeRuntime?.providerInstanceId,
      activeThreadModelInstanceId,
      activeProjectDefaultModelSelection?.instanceId,
    ],
    lockedProvider,
    lockedInstanceId: activeRuntime?.providerInstanceId ?? activeThreadModelInstanceId,
  });
  const selectedProvider = selectedProviderEntry?.driverKind ?? requestedDriverKind;
  const activeProviderInstanceId = selectedProviderEntry?.instanceId ?? null;
  const activeProviderStatus = selectedProviderEntry?.snapshot ?? null;
  const phase = derivePhase(activeRuntime);
  const serverThreadId = serverThread?.id;
  const serverThreadEnvironmentId = serverThread?.environmentId;
  const setThreadError = makeThreadErrorSetter({
    routeThreadRef,
    routeThreadKey,
    draftId,
    serverThreadRef:
      serverThreadId !== undefined && serverThreadEnvironmentId !== undefined
        ? { threadId: serverThreadId, environmentId: serverThreadEnvironmentId }
        : null,
    setLocalServerErrorsByThreadKey,
    setLocalDraftErrorsByDraftId,
  });
  const {
    pendingApprovals,
    pendingUserInputs,
    activePendingApproval,
    activePendingUserInput,
    activePendingIsResponding,
    respondingRequestIds,
    onRespondToApproval: onRespondToApprovalStable,
    onDismissUserInput: onDismissUserInputStable,
    onSelectActivePendingUserInputOption: onSelectActivePendingUserInputOptionStable,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onAdvanceActivePendingUserInputStable,
    onPreviousActivePendingUserInputQuestion: onPreviousActivePendingUserInputQuestionStable,
  } = usePendingThreadRequests({
    environmentId,
    activeThreadId,
    serverProjection,
    supportsQuestionAttachments,
    composerDraftTarget,
    setComposerDraftPrompt,
    promptRef,
    composerRef,
    setThreadError,
  });
  const [heldApprovalRequestIds, setHeldApprovalRequestIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const onHeldRequestIdsChange = useStableCallback((requestIds: ReadonlySet<string>) => {
    setHeldApprovalRequestIds((current) => (shallow(current, requestIds) ? current : requestIds));
  });
  const {
    beginLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt,
    isSendBusy,
    localDispatchProviderInstanceId,
    backgroundSubmissionPending,
  } = useLocalDispatchState({
    environmentId,
    threadKey: routeThreadKey,
    activeThread,
    activeLatestRun,
    latestUserMessageId:
      serverProjection?.messages.findLast((message) => message.role === "user")?.id ?? null,
    phase,
    activePendingApproval: activePendingApproval?.requestId ?? null,
    activePendingUserInput: activePendingUserInput?.requestId ?? null,
    threadError,
  });
  const optimisticCompactionMessage = optimisticUserMessages.at(-1);
  const latestServerUserItem = serverVisibleTurnItems.findLast(
    (row) => row.item.type === "user_message",
  )?.item;
  const compactRequestIsActive =
    (isSendBusy &&
      optimisticCompactionMessage !== undefined &&
      isCompactCommandMessage(optimisticCompactionMessage)) ||
    (latestServerUserItem?.type === "user_message" &&
      latestServerUserItem.text.trim().toLowerCase() === "/compact" &&
      latestServerUserItem.attachments.length === 0 &&
      latestServerUserItem.runId === activeActivityRun?.runId &&
      !isLatestRunSettled(activeActivityRun, activeRuntime));
  const compactionSettled = serverVisibleTurnItems.some(
    ({ item }) =>
      item.type === "compaction" &&
      item.runId === activeActivityRun?.runId &&
      (item.status === "completed" ||
        item.status === "failed" ||
        item.status === "interrupted" ||
        item.status === "cancelled"),
  );
  const compactionRunning = serverVisibleTurnItems.some(
    ({ item }) =>
      item.type === "compaction" &&
      item.runId !== null &&
      item.runId === activeRuntime?.activeRunId &&
      item.status === "running",
  );
  const compactCommandIsActive = compactRequestIsActive && !compactionSettled;
  const isCompacting =
    (isSendBusy || phase === "connecting" || phase === "running") &&
    (compactionRunning || compactCommandIsActive);
  const canSteer = threadCanSteer(serverProjection, {
    compactCommandIsActive,
    compactionRunning,
    activeRunId: activeRuntime?.activeRunId,
  });
  // The shell can acknowledge the send before the thread detail includes its first run.
  // Keep the status beside the optimistic message using the same live run.
  const timelineRuntime =
    activeRuntime === null && optimisticUserMessages.length > 0
      ? (activeThreadShell?.runtime ?? null)
      : activeRuntime;
  const isWorking = deriveTimelineWorking({
    phase: derivePhase(timelineRuntime),
    isSendBusy,
    isCompacting,
    runlessWorkStartedAt,
  });
  const activeContextWindow = deriveLatestContextWindowSnapshot(
    serverVisibleTurnItems ?? [],
    activeThreadLiveTokenUsage,
    activeProviderThread,
  );
  const pendingBackgroundTasks = deriveThreadPendingBackgroundTasks(
    serverProjection,
    serverThreadShell,
  );
  const activeWorkStartedAt =
    deriveActiveWorkStartedAt(activeActivityRun, timelineRuntime, localDispatchStartedAt) ??
    runlessWorkStartedAt;
  // Until the server has the run, a send shows the provider it is starting, not the thinking brain.
  const dispatchedProviderEntry =
    providerInstanceEntries.find((entry) => entry.instanceId === localDispatchProviderInstanceId) ??
    selectedProviderEntry;
  const dispatchedProviderStartup =
    dispatchedProviderEntry === undefined
      ? null
      : pendingProviderStartup(serverProjection, dispatchedProviderEntry.instanceId);
  const providerStartingRun =
    activeActivityRun?.providerStartingLabelMsg !== undefined
      ? activeActivityRun
      : isSendBusy &&
          dispatchedProviderEntry !== undefined &&
          dispatchedProviderStartup !== null &&
          (activeActivityRun === null || !ACTIVE_RUN_STATUSES.has(activeActivityRun.status))
        ? presentProviderStarting({
            instanceId: dispatchedProviderEntry.instanceId,
            driver: dispatchedProviderEntry.driverKind,
            displayName: dispatchedProviderEntry.snapshot.displayName,
            phase: dispatchedProviderStartup.phase,
          })
        : null;
  const downloadFileAttachment = async (attachment: ChatFileAttachment) => {
    const connection = readPreparedConnection(environmentId);
    if (!connection) {
      toastManager.add({ type: "error", title: gt`The environment is not connected.` });
      return;
    }

    try {
      const url = await resolveFileAttachmentUrl({
        attachment,
        environmentId,
        httpBaseUrl: connection.httpBaseUrl,
        createAssetUrl: createAttachmentAssetUrl,
      });
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = attachment.name;
      anchor.click();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not download ${{ name: attachment.name }}`,
        description: thrownErrorMessage(error, messages) ?? gt`The attachment is unavailable.`,
      });
    }
  };
  const downloadFileAttachmentStable = useStableCallback(downloadFileAttachment);
  const openFileAttachment = (attachment: ChatFileAttachment) => {
    if (activeThreadRef) {
      useRightPanelStore.getState().openAttachment(activeThreadRef, attachment);
      return;
    }
  };
  const openFileAttachmentStable = useStableCallback(openFileAttachment);
  const { timelineAttachmentUrlById } = useAttachmentPreviewHandoff({
    environmentId,
    threadId,
    serverVisibleTurnItems,
    handoff: optimisticState.handoff,
    blobPreviews: optimisticBlobPreviews,
    setOptimisticUserMessages: setHeldOptimisticUserMessages,
  });
  const timelineEntriesInput = {
    optimisticMessages: optimisticUserMessages,
    // Unread steers stay the last rows of the timeline until the agent reads them.
    unreadSteers: {
      activeRunId: serverProjection ? (resolveActiveThreadRun(serverProjection)?.id ?? null) : null,
    },
    attachmentUrlById: timelineAttachmentUrlById,
    ...(serverProjection === null
      ? {}
      : {
          attempts: serverProjection.attempts,
          nodes: serverProjection.nodes,
          plans: serverProjection.plans,
        }),
  };
  const needsChatViewWorkEntries = timelineAnchorMessageId !== null;
  // ThreadTimeline derives the full work log. ChatView only needs work rows for scroll
  // anchoring; otherwise keep user messages and question cards (for answer folding).
  const serverTimelineRows = serverVisibleTurnItems.filter(
    (row): row is OrchestrationV2ProjectedTurnItem =>
      isCompleteTurnItemRow(row) &&
      (needsChatViewWorkEntries ||
        row.item.type === "user_message" ||
        row.item.type === "user_input_request"),
  );
  const serverTimelineEntries = useIncrementalTimelineEntries(activeThreadKey, {
    ...timelineEntriesInput,
    visibleTurnItems: serverTimelineRows,
  });
  const draftTimelineEntries = optimisticUserMessages.map(
    (message) =>
      ({
        id: message.id,
        kind: "message",
        createdAt: message.createdAt,
        message,
      }) as const,
  );
  const timelineEntries = isServerThread ? serverTimelineEntries : draftTimelineEntries;
  const readPromptHistory = createPromptHistoryReader({
    threadRef: isServerThread ? routeThreadDetailRef : null,
    entries: timelineEntries,
    renderedRows: serverVisibleTurnItems,
  });
  const displayedTimelineKey = activeThreadKey ?? routeThreadKey;
  const displayedThreadRef = parseScopedThreadKey(displayedTimelineKey);
  const [dockedDraftHeroThreadKey, setDockedDraftHeroThreadKey] = useState<string | null>(null);
  const draftHeroDockRequested =
    activeThreadKey !== null && dockedDraftHeroThreadKey === activeThreadKey;
  const isDraftHeroState = resolveDraftHeroState({
    isLocalDraftThread,
    hasTimelineEntries: draftTimelineEntries.length > 0,
    isWorking,
    draftHeroDockRequested,
    backgroundSubmissionPending,
  });
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  // Only this computer has the CAD, and only this page the panel and the first screen to open it.
  const opensLinksIn =
    startSlots.isOffered && environmentId === primaryEnvironmentId && !embedded && !poppedOut
      ? // Not any more while its first message is on the way, also in the background. In a narrow window the
        // panel would cover the chat, which only a click may do.
        isDraftHeroState && !backgroundSubmissionPending && !cadCoversChat
        ? "empty"
        : "started"
      : null;
  const {
    transitionGroupRef: draftHeroTransitionGroupRef,
    composerAnchorRef: draftHeroComposerAnchorRef,
    captureComposerRect: captureDraftHeroComposerRect,
  } = useDraftHeroLayoutTransition(
    isDraftHeroState,
    panelAnimationsActive,
    panelAnimationDurationMs,
  );
  const workspaceMutationId = deriveWorkspaceMutationId(serverVisibleTurnItems);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const backgroundThread = use(BackgroundThreadContext);
  const ownerDocument = view.document;
  const manualCompactionProviderAvailable = hasAvailableCompactionProvider({
    providers: providerInstanceEntries,
    driverKind: selectedProvider,
    instanceId: activeProviderInstanceId,
    lockedInstanceId: lockedProvider
      ? (activeRuntime?.providerInstanceId ?? activeThread?.modelSelection.instanceId ?? null)
      : null,
  });
  const [resumeCompactionPermanentlyDismissed, setResumeCompactionPermanentlyDismissed] =
    useLocalStorage(
      `t3code:resume-compaction-dismissed:${environmentId}:${activeProviderInstanceId ?? "claudeAgent"}`,
      false,
      Schema.Boolean,
    );
  const nativeResumeCompactionDismissed = hasDismissedResumeCompaction(
    (serverProjection?.runtimeRequests ?? [])
      .filter((request) => request.kind === "user_input" && request.status === "resolved")
      .map((request) => ({
        kind: "user-input.resolved",
        payload: { answers: request.answers },
      })),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the server-reported resume compaction dismissal to localStorage
  useEffect(() => {
    if (nativeResumeCompactionDismissed && !resumeCompactionPermanentlyDismissed) {
      setResumeCompactionPermanentlyDismissed(true);
    }
  }, [
    nativeResumeCompactionDismissed,
    resumeCompactionPermanentlyDismissed,
    setResumeCompactionPermanentlyDismissed,
  ]);
  const providerStatusDismissalKey = getProviderStatusDismissalKey(
    providerEnvironmentId,
    activeProviderStatus,
  );
  const providerStatusDismissed = useProviderStatusBannerDismissed(providerStatusDismissalKey);
  const visibleProviderStatus = shouldShowProviderStatusBanner(
    activeProviderStatus,
    providerStatusDismissed,
  )
    ? activeProviderStatus
    : null;
  const hasTimelineTopBanner = Boolean(timelineThreadError) || visibleProviderStatus !== null;
  // Provider-native subagents cannot take messages; approvals and questions go to the top-level parent.
  const showProviderSubagentBar = isProviderSubagent;
  const composerMounted = !showProviderSubagentBar;
  const providerSubagentModels = selectedProviderEntry?.models ?? EMPTY_PROVIDER_MODELS;
  // Providers can report dated model ids or aliases.
  const providerSubagentModelSlug = selectedProviderEntry
    ? resolveSelectableModel(
        selectedProviderEntry.driverKind,
        activeThread?.modelSelection.model,
        providerSubagentModels,
      )
    : null;
  const providerSubagentCatalogModel = providerSubagentModels.find(
    (model) => model.slug === providerSubagentModelSlug,
  );
  const providerSubagentModelLabel = providerSubagentCatalogModel
    ? getTriggerDisplayModelName(providerSubagentCatalogModel, selectedProviderEntry?.driverKind)
    : formatModelSlugName(activeThread?.modelSelection.model ?? "");
  const providerSubagentEffortLabel =
    activeThread === undefined
      ? null
      : formatModelSelectionEffort(
          activeThread.modelSelection,
          providerSubagentModels,
          reportedModelSelection,
        );

  const { focusComposer: focusComposerStable, scheduleComposerFocus: scheduleComposerFocusStable } =
    useComposerFocus(composerRef);
  const canInterruptRunningThread =
    canOperateThread && deriveCanInterruptRunningThread(activeThread !== undefined, activeRuntime);
  const onInterrupt = async () => {
    if (
      !activeThread ||
      !readEnvironmentScope(activeThread.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const result = await interruptThreadTurn({
      environmentId,
      input: { threadId: activeThread.id },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThread.id,
        thrownErrorMessage(error, messages) ?? gt`Failed to interrupt the current turn.`,
      );
    }
  };
  const onInterruptStable = useStableCallback(onInterrupt);
  const insertArtifactTemplate = (template: CodexArtifactTemplate) => {
    const composer = composerRef.current;
    if (!composer) return;

    const currentDraft = composer.getSendContext().prompt;
    const prompt = codexArtifactTemplatePromptToAppend(currentDraft, template);
    if (prompt !== null && !composer.insertTextAtEnd(prompt, { ensureLeadingBoundary: true })) {
      toastManager.add({
        type: "error",
        title: gt`Unable to add to chat`,
        description: gt`The composer is busy; try again once it is ready.`,
      });
      return;
    }
    scheduleComposerFocusStable();
  };
  const insertArtifactTemplateStable = useStableCallback(insertArtifactTemplate);
  const sendAppMessage = async (text: string) => {
    if (!isServerThread || activeThreadId === null) {
      throw new Error(gt`Messages from apps need a started thread.`);
    }
    const result = await startThreadTurn({
      environmentId,
      input: {
        threadId: activeThreadId,
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        dispatchMode: "queue",
      },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      throw error instanceof Error ? error : new Error(gt`Could not send the app's message.`);
    }
  };
  const sendAppMessageStable = useStableCallback(sendAppMessage);
  const queuedRunsControlRef = useRef<QueuedRunsControlHandle>(null);
  const steerNextQueuedMessage = (repeat = false) =>
    routeKind !== "draft" && queuedRunsControlRef.current?.steerNext(repeat) === true;
  const steerNextQueuedMessageStable = useStableCallback(steerNextQueuedMessage);

  const canOperatePreview = useEnvironmentScope(
    activeThreadRef?.environmentId ?? null,
    AuthPreviewOperateScope,
  );
  const shownPreviewMiniPlayer =
    activeThreadRef && activePreviewMiniPlayer && previewMiniPlayerVisible && canOperatePreview
      ? activePreviewMiniPlayer
      : null;
  const canvasPreview = useThreadPreviewCanvasSource(activeThreadRef, shownPreviewMiniPlayer);
  const detailsCardThread = embedded ? null : activeThreadRef;
  const threadPanelInlineOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, detailsCardThread, "inline"),
  );
  // Selects only the mode, so canvas resizes rerender the chat view only when the
  // card switches presentation.
  const threadPanelPresentation = useStore(
    chatCanvasStore,
    (state) =>
      resolveChatCanvasModel({
        measurements: selectCanvasMeasurements(state, rightPanelOpen),
        detailsCardMeasurement: state.detailsCardMeasurement,
        threadRef: detailsCardThread,
        preview: canvasPreview,
        detailsCardInlineOpen: threadPanelInlineOpen,
      }).detailsCardMode,
  );
  const threadPanelOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(
      state.threadPanelVisibilityByThreadKey,
      activeThreadRef,
      threadPanelPresentation,
    ),
  );
  const { eligible: projectedSubagents, rolledBackOnlyChildThreadIds } =
    partitionProjectionSubagents(serverProjection);
  const pendingSubagentTasks = (activeThreadShell?.pendingBackgroundTasks ?? []).flatMap((task) =>
    task.kind === "subagent" ? [task] : [],
  );
  const subagentsOwnerRef = isServerThread && !embedded ? activeThreadRef : null;
  const rawChildSubagentShells = useDescendantSubagentShells(subagentsOwnerRef);
  const childSubagentShells = filterNonRolledBackSubagentShells(
    rawChildSubagentShells,
    rolledBackOnlyChildThreadIds,
  );
  const hasActiveSubagents = hasActiveFamilySubagents({
    projectedSubagents,
    pendingSubagentTasks,
    runningSubagentCount: activeThreadShell?.runningSubagentCount ?? 0,
    childSubagentShells,
  });
  const subagentsSurfaceAvailable =
    isServerThread &&
    activeThreadId !== null &&
    (pendingSubagentTasks.length > 0 ||
      (activeThreadShell?.runningSubagentCount ?? 0) > 0 ||
      hasAnyThreadSubagents({
        currentThreadId: activeThreadId,
        projection: serverProjection,
        shells: childSubagentShells,
      }));
  // Built only from hook outputs that keep their identity, so the compiler reuses the map and
  // timeline rows skip a render each time this view does.
  let subagentRequests: ReadonlyMap<ThreadId, "approval" | "user_input"> | undefined;
  if (rawChildSubagentShells.length > 0) {
    const runs = serverProjection?.runs;
    const subagents = serverProjection?.subagents;
    const rolledBack = partitionProjectionSubagents(
      runs && subagents ? { runs, subagents } : null,
    ).rolledBackOnlyChildThreadIds;
    const next = new Map<ThreadId, "approval" | "user_input">();
    for (const shell of filterNonRolledBackSubagentShells(rawChildSubagentShells, rolledBack)) {
      const request = subagentRequest(shell);
      if (request) next.set(shell.id, request);
    }
    if (next.size > 0) subagentRequests = next;
  }
  const subagentsTabStatus = [...(subagentRequests?.values() ?? [])].includes("approval")
    ? ("approval" as const)
    : subagentRequests !== undefined
      ? ("user_input" as const)
      : hasActiveSubagents
        ? ("running" as const)
        : null;
  const proactiveSubagents =
    isServerThread && !embedded
      ? deriveProactiveSubagentsKey({
          subagents: projectedSubagents,
          childSubagentShells,
        })
      : { key: null, activeKey: null };
  const activeRunningTurnId = activeRuntime?.activeRunId ?? null;
  useProactivePanels({
    threadRef: isServerThread && !embedded ? activeThreadRef : null,
    enabled: settings.proactivePanelsEnabled && !shouldUsePlanSidebarSheet && !embedded,
    poppedOut,
    settingsHydrated: clientSettingsHydrated,
    threadDetailLoading,
    runningTurnId: activeRunningTurnId,
    subagentsKey: proactiveSubagents.key,
    activeSubagentsKey: proactiveSubagents.activeKey,
  });
  useShowAgentsPart({
    // In a narrow window the panel would cover the chat.
    threadRef:
      CAD_ENABLED &&
      isServerThread &&
      !embedded &&
      !backgroundThread &&
      workspaceLayoutElement !== null &&
      !cadCoversChat
        ? activeThreadRef
        : null,
    isPanelVisible: rightPanelOpen,
    draftTarget: composerDraftTarget,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- consumes a pending maximize request from the right panel store once the panel can maximize
  useEffect(() => {
    if (!canMaximizeRightPanel) return;
    if (useRightPanelStore.getState().consumeMaximizeRequest(routeThreadRef)) {
      useRightPanelStore.getState().setMaximized(routeThreadRef, true);
    }
  }, [canMaximizeRightPanel, routeThreadRef]);
  const {
    closeSurface: closeRightPanelSurface,
    closeSelectedSurfaces: closeSelectedRightPanelSurfaces,
    closeOtherSurfaces: closeOtherRightPanelSurfacesStable,
    closeSurfacesToRight: closeRightPanelSurfacesToRightStable,
    closeAllSurfaces: closeAllRightPanelSurfacesStable,
  } = useRightPanelSurfaceClose({
    threadRef: activeThreadRef,
  });
  const closeRightPanelSurfaceStable = closeRightPanelSurface;
  const persistThreadSettingsForNextTurn = async (input: {
    threadId: ThreadId;
    createdAt: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
  }): Promise<AtomCommandResult<void, unknown>> => {
    if (!serverThread) {
      return AsyncResult.success(undefined);
    }

    let result: AtomCommandResult<void, unknown> = AsyncResult.success(undefined);
    const metadataUpdate = resolveThreadMetadataUpdateForNextTurn({
      currentModelSelection: serverThread.modelSelection,
    });
    if (metadataUpdate) {
      result = mapAtomCommandResult(
        await updateThreadMetadata({
          environmentId,
          input: {
            threadId: input.threadId,
            ...metadataUpdate,
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        return result;
      }
    }

    if (input.runtimeMode !== serverThread.runtimeMode) {
      result = mapAtomCommandResult(
        await setThreadRuntimeMode({
          environmentId,
          input: {
            threadId: input.threadId,
            runtimeMode: input.runtimeMode,
            createdAt: input.createdAt,
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        return result;
      }
    }

    if (input.interactionMode !== serverThread.interactionMode) {
      result = mapAtomCommandResult(
        await setThreadInteractionMode({
          environmentId,
          input: {
            threadId: input.threadId,
            interactionMode: input.interactionMode,
            createdAt: input.createdAt,
          },
        }),
        () => undefined,
      );
    }
    return result;
  };

  const {
    showScrollToBottom,
    timelineLiveFollowEnabled,
    onComposerPageScrollKeyDownStable,
    onComposerPageScrollKeyUpStable,
    onComposerPageScrollReleaseStable,
    scrollToEnd,
    onTimelineAnchorReadyStable,
    onTimelineAnchorSizeChangedStable,
    onTimelineFooterGrowStable,
    onIsAtEndChangeStable,
    anchorNewTurn,
    attachTimelineViewport,
    attachComposerOverlay: attachFollowComposerOverlay,
  } = useTimelineFollow({
    legendListRef,
    loadOldestHistory: serverThreadHistory.hasMoreHistory ? loadOldestTimelineHistory : undefined,
    composerTimelineInset,
    routeThreadKey,
    activeThreadKey,
    isServerThread,
    serverProjection,
    threadStatus,
    activeActivityRun,
    activeRunningTurnId,
    timelineEntries,
    timelineAnchorMessageId,
    setTimelineAnchor,
  });

  useFocusComposerOnThreadOpen(
    activeThreadRef,
    workspaceLayoutElement,
    !embedded,
    isCoarsePointer ? ignoreComposerFocus : focusComposerStable,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window focus listener that refocuses the composer after the window regains focus on a fine pointer
  useEffect(() => {
    if (embedded || !activeThread?.id || isMobileViewport || isCoarsePointer) {
      return;
    }
    let frame: number | null = null;
    const doc = view.document;
    let focusedOnBlur = doc.activeElement;
    const onWindowBlur = () => {
      focusedOnBlur = doc.activeElement;
    };
    const onWindowFocus = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      // Wait an extra frame after window focus so the composer treats focus as an expansion request.
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(() => {
          frame = null;
          if (doc.querySelector("[data-mcp-app-fullscreen]") !== null) return;
          // Tab in from the browser toolbar focuses a new control; switching windows back
          // restores the old one, which still yields to the composer.
          const active = doc.activeElement;
          if (active !== focusedOnBlur && active?.matches(":focus-visible")) return;
          if (
            !isInSideChatPane(doc.activeElement) &&
            shouldRefocusComposerOnWindowFocus(doc.activeElement, doc.getSelection())
          ) {
            focusComposerStable();
          }
        });
      });
    };
    view.addEventListener("blur", onWindowBlur);
    view.addEventListener("focus", onWindowFocus);
    return () => {
      view.removeEventListener("blur", onWindowBlur);
      view.removeEventListener("focus", onWindowFocus);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [activeThread?.id, embedded, focusComposerStable, isCoarsePointer, isMobileViewport, view]);

  const publishComposerOverlayHeight = (height: number) => {
    const nextHeight = Math.ceil(height);
    if (nextHeight <= 0) return;
    if (composerTimelineInsetRef.current !== nextHeight) {
      composerTimelineInsetRef.current = nextHeight;
      setComposerTimelineInset(nextHeight);
    }
    // Reserve the expanded composer height for the empty placeholder.
    // Keep it while the mobile strip collapses, but allow growth from approvals or tasks.
    // A hero overlay fills the pane, so reserve only its stack.
    const stack = composerOverlayElement?.querySelector<HTMLElement>(
      '[data-chat-composer-stack="true"]',
    );
    const expandedComposerHeight =
      isDraftHeroState && stack ? Math.ceil(stack.getBoundingClientRect().height) : nextHeight;
    const mobileCollapsed = Boolean(
      stack?.querySelector('[data-chat-composer-mobile-collapsed="true"]'),
    );
    if (!mobileCollapsed) composerExpandedHeightRef.current = expandedComposerHeight;
    const reservedHeight = Math.max(composerExpandedHeightRef.current, expandedComposerHeight);
    if (composerReservedHeightRef.current !== reservedHeight) {
      composerReservedHeightRef.current = reservedHeight;
      setComposerReservedHeight(reservedHeight);
    }
    const mainSurface = composerOverlayElement?.querySelector<HTMLElement>(
      '[data-chat-composer-main-surface="true"]',
    );
    const button =
      composerOverlayElement?.parentElement?.querySelector<HTMLElement>("[data-scroll-to-end]");
    const clearance =
      composerOverlayElement && mainSurface && button
        ? resolveScrollToEndClearance({
            overlayHeight: nextHeight,
            mainSurfaceTop: mainSurface.getBoundingClientRect().top,
            button: button.getBoundingClientRect(),
            attachments: Array.from(
              composerOverlayElement.querySelectorAll<HTMLElement>(
                '[data-composer-banner-surface="attached"]',
              ),
              (element) => element.getBoundingClientRect(),
            ),
          })
        : nextHeight;
    setScrollToEndClearance(clearance);
  };
  const publishComposerOverlayHeightStable = useStableCallback(publishComposerOverlayHeight);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the composer overlay element before paint for a new thread or composer mount
  useLayoutEffect(() => {
    if (!composerOverlayElement) return;
    composerTimelineInsetRef.current = 0;
    composerReservedHeightRef.current = 0;
    composerExpandedHeightRef.current = 0;
    publishComposerOverlayHeightStable(composerOverlayElement.getBoundingClientRect().height);
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A thread switch or a composer mount/unmount must re-measure the overlay for the new timeline.
    activeThreadKey,
    composerMounted,
    composerOverlayElement,
    publishComposerOverlayHeightStable,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the composer overlay element's size before paint and publishes its height
  useLayoutEffect(() => {
    if (!composerOverlayElement) return;

    const updateHeight = () => {
      publishComposerOverlayHeightStable(composerOverlayElement.getBoundingClientRect().height);
    };

    updateHeight();
    // The hero overlay fills the pane, so the composer's own growth only shows on its stack.
    const stack = isDraftHeroState
      ? composerOverlayElement.querySelector<HTMLElement>('[data-chat-composer-stack="true"]')
      : null;
    return observeResize(
      stack ? [composerOverlayElement, stack] : composerOverlayElement,
      updateHeight,
    );
  }, [
    composerOverlayElement,
    isDraftHeroState,
    publishComposerOverlayHeightStable,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The scroll-to-bottom button changes the overlay's height without resizing the observed node first.
    showScrollToBottom,
  ]);
  const readActiveThreadReferenceCopyTarget = useActiveCopyReferenceReader({
    panelRef: embedded ? null : activeThreadRef,
    workspaceRoot: workspaceCwd,
    thread:
      activeThreadRef === null || !isServerThread
        ? null
        : {
            threadRef: activeThreadRef,
            title: activeThread?.title ?? "",
          },
  });
  const copyActiveThreadReference = () => {
    const target = readActiveThreadReferenceCopyTarget();
    if (target === null) return;
    void copyActiveReference(target, { notifySuccess: true });
  };
  const copyActiveThreadReferenceStable = useStableCallback(copyActiveThreadReference);
  const {
    activateRightPanelSurfaceStable,
    addCadSurfaceStable,
    addFilesSurfaceStable,
    addSubagentsSurfaceStable,
    closePreviewPanelStable,
    copyRightPanelFilePathStable,
    createBrowserSurface,
    createBrowserSurfaceStable,
    duplicateBrowserSurfaceStable,
    keepFileSurfaceStable,
    moveRightPanelSurfacesStable,
    openFileSurfaceStable,
    toggleRightPanelMaximizedStable,
    toggleRightPanelStable,
    toggleThreadPanelStable,
    shortcuts: rightPanelShortcuts,
  } = useRightPanelActions({
    activeThreadRef,
    activeProject,
    activeRightPanelSurface,
    threadPanelPresentation,
    embedded,
    browserAvailable,
    canOperatePreview,
    previewPanelOpen,
    rightPanelOpen,
    canMaximizeRightPanel,
    rightPanelMaximized,
    subagentsSurfaceAvailable,
    workspaceCwd,
  });
  const {
    attentionNow,
    workNow,
    childInputNow,
    goalNow,
    onOpenRelatedThreadStable,
    sendStandaloneCommand,
    threadStatusLine,
    shortcuts: threadLifecycleShortcuts,
  } = useThreadLifecycle({
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    canOperateThread,
    clientSettingsHydrated,
    activeThread,
    activeThreadId,
    activeThreadRef,
    threadDetailRef: routeThreadDetailRef,
    activeThreadKey,
    activeThreadShell,
    threadDriver: lockedProvider,
    serverConfig,
    runtimeMode,
    isWorking,
    // A waiting run is checkpoint drain; Stop there reaches its background work.
    runIsLive: (isWorking && activeRuntime?.status !== "waiting") || phase === "connecting",
    pendingBackgroundTasks,
    turnItems: serverProjection?.turnItems ?? EMPTY_TURN_ITEMS,
    activePendingApproval,
    activePendingUserInput,
    composerRef,
    sendInFlightRef,
    setOptimisticUserMessages,
    setThreadError,
    beginLocalDispatch,
    resetLocalDispatch,
    scrollToEnd,
    persistThreadSettingsForNextTurn,
  });
  const activeThreadHasCompactableConversation = hasCompactableConversation({
    visibleTurnItems: serverVisibleTurnItems,
    hasMoreHistory: serverThreadHistory.hasMoreHistory,
    latestUserMessageAt: serverThread?.latestUserMessageAt ?? null,
  });
  const freshSessionAvailable =
    activeMessageCount > 0 && serverConfig?.environment.capabilities.freshContext === true;
  const freshSessionArmed = useFreshSessionArmed(routeThreadKey);
  const freshSessionPending = freshSessionAvailable && freshSessionArmed;
  const pendingHandoffSelection =
    (composerModelSelectionApplies ? composerSelectedModelSelection : null) ??
    composerThreadModelSelection;
  const pendingHandoffSelectionUsable = providerInstanceEntries.some(
    (entry) =>
      entry.instanceId === pendingHandoffSelection?.instanceId &&
      entry.enabled &&
      entry.isAvailable,
  );
  const pendingHandoff = usePendingHandoffRow(
    environmentId,
    providerEnvironmentId,
    workspaceCwd,
    serverProjection,
    pendingHandoffSelectionUsable ? pendingHandoffSelection : null,
    freshSessionPending,
  );
  const compactThreadUnavailable =
    !canOperateThread ||
    !activeThread ||
    !activeThreadHasCompactableConversation ||
    !activeProject ||
    !isServerThread ||
    !manualCompactionProviderAvailable ||
    threadDetailLoading ||
    activeEnvironmentUnavailable ||
    pendingApprovals.length > 0 ||
    pendingUserInputs.length > 0;
  // A typed /compact queues behind a running turn, so only the immediate compaction waits for idle.
  const compactDisabled = compactThreadUnavailable || isWorking || missingWorkspace !== null;
  // The context window is the current conversation's, so neither a handoff destination nor
  // the fresh session armed by /clear inherits it.
  const resumeCompactionDeadlineMs =
    activeContextWindow &&
    pendingHandoff === null &&
    !freshSessionPending &&
    resolveIdleCompaction(
      settings,
      activeProviderInstanceId ?? ProviderInstanceId.make("claudeAgent"),
    ) !== "off" &&
    !resumeCompactionPermanentlyDismissed &&
    !nativeResumeCompactionDismissed &&
    !compactDisabled &&
    !hasHeldQueuedRuns
      ? resumeCompactionAvailableAtMs({
          provider: selectedProvider,
          usedTokens: activeContextWindow.usedTokens,
          updatedAt: activeContextWindow.updatedAt,
          promptCacheTtlMs: activeThreadLiveTokenUsage?.promptCacheTtlMs,
        })
      : null;
  const resumeCompactionAvailable = useDeadlinePassed(resumeCompactionDeadlineMs);
  const resumeCompactionTokens =
    activeContextWindow && resumeCompactionAvailable ? activeContextWindow.usedTokens : null;
  const [fullHistoryThreadKeys, setFullHistoryThreadKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const keepFullHistory = fullHistoryThreadKeys.has(routeThreadKey);
  const setKeepFullHistory = (threadKey: string, keep: boolean) => {
    setFullHistoryThreadKeys((current) => {
      if (current.has(threadKey) === keep) return current;
      const next = new Set(current);
      if (keep) next.add(threadKey);
      else next.delete(threadKey);
      return next;
    });
  };
  // While a question, approval or queued edit owns the composer, its text belongs to that, not the next send.
  const canRunThreadCommand =
    activePendingApproval === null && pendingUserInputs.length === 0 && !queuedRunEdit.isEditing;
  const freshSessionCommandAvailable = freshSessionAvailable && canRunThreadCommand;
  const composerDraftTargetKey = composerTargetKey(composerDraftTarget);
  const composerSendHeld = useComposerSendHeld(composerDraftTargetKey);
  const cancelHeldSendStable = useStableCallback(() => {
    cancelHeldComposerSend(composerDraftTargetKey);
    focusComposerStable();
  });
  const toggleKeepFullHistory = () => {
    cancelHeldComposerSend(composerDraftTargetKey);
    setKeepFullHistory(routeThreadKey, !keepFullHistory);
  };
  const toggleKeepFullHistoryStable = useStableCallback(toggleKeepFullHistory);
  const armFreshSessionStable = useStableCallback(() => armFreshSession(routeThreadKey));
  const limitRecoveryBanner = useUsageLimitRecoveryBannerItem(
    limitRecoveryRun !== null && activeThreadShell !== null
      ? {
          runId: limitRecoveryRun.runId,
          errorCode: serverRuntime?.lastErrorCode ?? null,
          resetAt: serverRuntime?.usageLimitResetAt ?? null,
          stoppedAt: limitRecoveryRun.completedAt ?? activeThreadShell.updatedAt,
          settled: activeThreadShell.settledOverride === "settled",
          requestPending: pendingApprovals.length > 0 || pendingUserInputs.length > 0,
          recovery: activeThreadShell.limitRecovery ?? null,
          timestampFormat,
          onChange: async (limitRecovery) => {
            const result = await updateThreadMetadata({
              environmentId,
              input: { threadId: activeThreadShell.id, limitRecovery },
            });
            if (result._tag === "Failure") throw squashAtomCommandFailure(result);
          },
        }
      : null,
    messages,
  );
  const composerBannerItems = (() => {
    const limitRecoveryItems = limitRecoveryBanner === null ? [] : [limitRecoveryBanner];
    // An approval's feedback goes to that approval; the armed session waits for the next message.
    const freshSessionItems =
      freshSessionPending && activePendingApproval === null
        ? [freshSessionBannerItem(() => disarmFreshSession(routeThreadKey), messages)]
        : [];
    const heldSendItems = composerSendHeld
      ? [
          heldComposerSendBannerItem(
            {
              draftTarget: composerDraftTarget,
              threadKey: routeThreadKey,
              onCancel: cancelHeldSendStable,
            },
            messages,
          ),
        ]
      : [];
    return [
      ...limitRecoveryItems,
      ...freshSessionItems,
      ...heldSendItems,
      ...systemComposerBannerItems,
    ];
  })() as ComposerBannerStackItem[];

  const getShortcutContext = (target?: EventTarget | null) => {
    // Each window has its own focus: a thread pop-out's panel is in its window.
    const activeElement = ownerDocument.activeElement;
    const eventTarget = target === undefined ? activeElement : target;
    return {
      previewFocus: isPreviewFocused(ownerDocument),
      previewOpen: previewPanelOpen,
      rightPanelOpen,
      editableFocus: isEditableFocused(eventTarget),
      modelPickerOpen: composerRef.current?.isModelPickerOpen() ?? false,
      composerFocus:
        activeElement?.getAttribute("data-testid") === "composer-editor" &&
        isInSideChatPane(activeElement) === embedded,
      draftThreadRoute: routeKind === "draft",
      turnRunning: phase === "running" || phase === "connecting",
      composerEmpty: composerShortcutEmpty({
        editingQueuedMessage: queuedRunEdit.isEditing,
        pendingQuestion: pendingUserInputs.length > 0,
        hasNonPromptContent: composerDraftHasNonPromptContent(
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
        ),
        preparingImages: countPreparingComposerImages(composerDraftTargetKey) > 0,
        pendingDraftWork: pendingDraftWork.has(composerDraftTargetKey),
        prompt: promptRef.current,
      }),
      composerRequiresModifier: composerRequiresModifier(settings.sendShortcut, promptRef.current),
      isWeb: !isElectron,
      isDesktop: isElectron,
    };
  };
  const getShortcutContextStable = useStableCallback(getShortcutContext);
  const retainedSkillMentions = useAtomValue(serverEnvironment.skillMentionsAtom(environmentId));
  const timelineSkills = activeProviderStatus
    ? resolveProviderMentionSkillsForCwd(activeProviderStatus, workspaceCwd, retainedSkillMentions)
    : EMPTY_PROVIDER_SKILLS;
  const threadFindEnabled = isServerThread && serverConfig?.threadFind === true;
  const isThreadFindActive = useThreadFindOpen(activeThreadRef, threadFindEnabled);
  const openThreadFindStable = useStableCallback((threadRef: ScopedThreadRef) => {
    if (threadFindEnabled && scopedThreadKey(threadRef) === activeThreadKey) {
      openThreadFind(activeThreadKey);
    }
  });

  const rightPanelTabsRef = useRef<RightPanelTabsHandle>(null);
  const turnNavigationRef = useRef<TimelineTurnNavigation>(null);
  const closeActiveRightPanelSurfaceStable = useStableCallback(() => {
    if (rightPanelTabsRef.current?.closeSelectedTabs()) return;
    if (activeRightPanelSurface) closeRightPanelSurface(activeRightPanelSurface);
  });

  const findStepRef = useChatShortcuts({
    enabled: activeThreadId !== null && !backgroundThread,
    embedded,
    composerElement: composerOverlayElement,
    keybindings,
    getShortcutContext,
    threadFindActive: isThreadFindActive,
    threadFindKey: threadFindEnabled ? activeThreadKey : null,
    composerRef,
    closeThreadFind: () => {
      if (activeThreadKey !== null) closeThreadFindIn(activeThreadKey);
      focusComposerStable();
    },
    commands: {
      ...rightPanelShortcuts,
      ...threadLifecycleShortcuts,
      "rightPanel.close": ({ event }) => {
        if (!activeRightPanelSurface) return false;
        if (!event.repeat) closeActiveRightPanelSurfaceStable();
      },
      "thread.copyReference": ({ event }) => {
        if (!event.repeat) copyActiveThreadReference();
      },
      "thread.previousTurn": ({ event }) =>
        !event.isComposing &&
        event.keyCode !== 229 &&
        turnNavigationRef.current?.step("previous") === true,
      "thread.nextTurn": ({ event }) =>
        !event.isComposing &&
        event.keyCode !== 229 &&
        turnNavigationRef.current?.step("next") === true,
      "chat.find": () => {
        if (!isServerThread || serverConfig?.threadFind !== true || activeThreadKey === null)
          return false;
        openThreadFind(activeThreadKey);
      },
      "thread.steerQueuedMessage": ({ event }) => {
        if (event.isComposing || event.keyCode === 229) return false;
        return steerNextQueuedMessage(event.repeat);
      },
      "thread.editQueuedMessage": ({ event }) =>
        routeKind !== "draft" &&
        composerRef.current?.isCaretAtStart() === true &&
        queuedRunsControlRef.current?.editLatest(event.repeat) === true,
      "thread.stop": ({ event }) => {
        if (!canInterruptRunningThread) return false;
        if (!event.repeat && composerRef.current?.requestStop() !== true) void onInterruptStable();
      },
    },
  });

  // A focused desktop browser page forwards these chords as menu actions. The page is in the
  // main window, so they are the main chat's.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop bridge menu actions that toggle or close the right panel
  useEffect(() => {
    if (embedded || backgroundThread || poppedOut) return;
    return window.desktopBridge?.onMenuAction((action) => {
      if (action === "rightPanel.toggle") toggleRightPanelStable();
      else if (action === "rightPanel.toggleMaximized") toggleRightPanelMaximizedStable();
      else if (action === "rightPanel.close") closeActiveRightPanelSurfaceStable();
      else if (action === "thread.copyReference" && !isCommandPaletteOpen()) {
        copyActiveThreadReferenceStable();
      }
    });
  }, [
    embedded,
    backgroundThread,
    poppedOut,
    toggleRightPanelStable,
    toggleRightPanelMaximizedStable,
    closeActiveRightPanelSurfaceStable,
    copyActiveThreadReferenceStable,
  ]);

  usePasteToFocusComposer(embedded ? null : activeThreadId, composerRef);
  const isSubagentThread = activeThread?.lineage.relationshipToParent === "subagent";
  // Side chats do not nest or start from subagents, and older servers would fork a listed thread.
  const sideChatsOffered =
    !embedded &&
    // A pop-out shows one conversation.
    !poppedOut &&
    canOperateThread &&
    activeThread?.lineage.sideChat !== true &&
    !isSubagentThread &&
    serverConfig?.environment.capabilities.sideChats === true;
  const sideChat = useSideChat({
    threadRef: sideChatsOffered && isServerThread ? activeThreadRef : null,
    readSettings: () => ({
      runtimeMode,
      modelSelection: composerRef.current?.getSendContext().selectedModelSelection,
    }),
    onError: (message) => {
      if (activeThread) setThreadError(activeThread.id, message);
    },
  });
  // Main-thread surfaces show this reason; `/side` sent anyway gets it as a toast.
  const sideChatDisabledReason =
    activeThread?.lineage.sideChat === true
      ? gt`Side chats cannot start side chats.`
      : isSubagentThread
        ? gt`Subagent threads cannot start side chats.`
        : serverConfig === null
          ? gt`Side chats are not ready yet. Try again in a moment.`
          : serverConfig.environment.capabilities.sideChats !== true
            ? gt`Side chats are not available.`
            : poppedOut
              ? gt`Return to the main window to start a side chat.`
              : sideChatsOffered && !isServerThread
                ? gt`Side chats start after the first message.`
                : null;
  const openSideChatStable = useStableCallback(() => void sideChat.open());
  // The citation goes to the side chat's own draft, unsent; this thread's draft stays as it is.
  const askInSideChatStable = useStableCallback((citation: AssistantCitation) =>
    sideChat.openDraft(formatAssistantCitationForComposer(citation)),
  );
  const openSurfaceInMainView = useOpenSurfaceInMainView(activeThreadRef);
  const sendSideChatStable = useStableCallback(sideChat.open);
  const onForkFromRunStable = useForkFromRun({
    environmentId,
    activeThread,
    activeEnvironmentUnavailable,
    setThreadError,
  });
  const forkEnabled = Boolean(
    activeThread &&
    canRunThreadCommand &&
    canOperateThread &&
    !embedded &&
    !activeEnvironmentUnavailable,
  );
  const forkTargetAtom = environmentThreadDetails.latestForkTargetAtom(
    forkEnabled ? routeThreadDetailRef : null,
  );
  const canStillFork = useStableCallback(
    (draftKey: string) => forkEnabled && composerDraftTargetKey === draftKey,
  );
  const forkTarget = useAtomValue(forkTargetAtom);
  const forkLatest = useStableCallback(async (consumeCommand: () => boolean) => {
    const target = await resolveLatestForkTarget(
      appAtomRegistry,
      forkTargetAtom,
      threadEnvironment.loadEarlierHistory,
    );
    if (currentRouteThreadKeyRef.current !== routeThreadKey) return;
    if (!target || !canStillFork(composerDraftTargetKey))
      toastManager.add({ type: "info", title: messages(FORK_UNAVAILABLE) });
    else if (consumeCommand()) await onForkFromRunStable(target);
  });
  const onForkLatest = forkTarget ? forkLatest : undefined;
  const onCompactContext = () => {
    if (compactDisabled) return;
    void sendStandaloneCommand("/compact", gt`Failed to compact context.`);
  };

  const {
    getModelDisabledReason,
    handleRuntimeModeChangeStable,
    onProviderModelSelectStable,
    openProviderSetupStable,
  } = useComposerSelection({
    composerDraftTarget,
    activeThread,
    activeRuntime,
    settings,
    providerStatuses,
    lockedProvider,
    supportsProviderSwitchingViaHandoff,
    runtimeMode,
    isLocalDraftThread,
    scheduleComposerFocus: scheduleComposerFocusStable,
  });
  const { onResume, isResuming } = useComposerResume({
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    activeThread,
    resumableRunId,
    hasHeldQueuedRuns,
    canResume: canResume && missingWorkspace === null,
    isSendBusy,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    runtimeMode,
    composerRef,
    persistThreadSettingsForNextTurn,
    scrollToEnd,
    setThreadError,
  });
  const { onSend } = useComposerSend({
    environmentId,
    workspaceMissing: missingWorkspace !== null,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    draftThread,
    activeThread,
    activeThreadKey,
    activeProject,
    activeProjectDefaultModelSelection,
    isServerThread,
    isLocalDraftThread,
    phase,
    runtimeMode,
    composerRef,
    composerDraftTarget,
    promptRef,
    composerImagesRef,
    composerFilesRef,
    queuedRunEdit,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    isSendBusy,
    isDraftHeroState,
    panelAnimationsActive,
    panelAnimationDurationMs,
    keepFullHistory,
    freshSessionAvailable: freshSessionCommandAvailable,
    onForkLatest,
    resumeCompactionTokens,
    pendingApprovals,
    respondingRequestIds,
    activePendingUserInput,
    onAdvanceActivePendingUserInput,
    onRespondToApproval: onRespondToApprovalStable,
    beginLocalDispatch,
    resetLocalDispatch,
    captureDraftHeroComposerRect,
    setDockedDraftHeroThreadKey,
    setOptimisticUserMessages,
    optimisticBlobPreviews: {
      track: (message) => optimisticBlobPreviews.track(threadId, message),
      release: (message) => optimisticBlobPreviews.release(threadId, message),
    },
    setThreadError,
    setKeepFullHistory,
    anchorNewTurn,
    onSideChat: sideChat.available ? sendSideChatStable : undefined,
    sideChatDisabledReason,
    handleNewThreadInActiveProject,
    persistThreadSettingsForNextTurn,
  });
  const onComposerSendStable = useStableCallback(onSend);
  const onComposerResumeStable = useStableCallback(onResume);
  const onComposerCompactContextStable = useStableCallback(onCompactContext);
  // Rebuilt on every item update but only read from key handlers, so the composer can skip those.
  const readPromptHistoryStable = useStableCallback(readPromptHistory);
  const onExpandTimelineImage = (preview: ExpandedImagePreview) => {
    openExpandedImagePreview(routeThreadKey, preview, true);
  };
  const onExpandTimelineImageStable = useStableCallback(onExpandTimelineImage);
  const onExpandDraftImage = useStableCallback((preview: ExpandedImagePreview) => {
    openExpandedImagePreview(routeThreadKey, preview);
  });
  const canAttachPreviewFile =
    canOperateThread &&
    supportsAttachmentUploads &&
    !isProviderSubagent &&
    activeThreadRef !== null;
  const onAttachPreviewFile = useStableCallback(async (readFile: () => Promise<File>) => {
    const composer = composerRef.current;
    if (!canAttachPreviewFile || !composer) return;
    const draftKey = composer.getAttachmentTargetKey();
    // Claims the clicked draft so it cannot be sent or stashed while the file is read.
    pendingDraftWork.begin(draftKey);
    let staged = false;
    const attach = async () => {
      const file = await readFile();
      if (
        currentRouteThreadKeyRef.current !== routeThreadKey ||
        composerRef.current?.getAttachmentTargetKey() !== draftKey ||
        !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
      )
        return;
      const staging = composerRef.current?.attachFilesToThread(routeThreadRef, [file], {
        focus: false,
      });
      if (staging) {
        staged = await staging;
        return;
      }
      toastManager.add({
        type: "error",
        title: gt`Unable to add to chat`,
        description: gt`The chat isn't ready to accept input right now.`,
      });
    };
    // A .finally() call, since the React Compiler cannot compile try/finally.
    await attach()
      .catch((error: unknown) => {
        if (
          currentRouteThreadKeyRef.current !== routeThreadKey ||
          composerRef.current?.getAttachmentTargetKey() !== draftKey
        )
          return;
        toastManager.add({
          type: "error",
          title: gt`Unable to add to chat`,
          description: thrownErrorMessage(error, messages) ?? gt`The attachment is unavailable.`,
        });
      })
      .finally(() => {
        if (!staged) invalidatePendingSubmit(draftKey);
        pendingDraftWork.end(draftKey);
      });
  });
  const steerShortcuts = effectiveShortcutsForCommand(keybindings, "thread.steerQueuedMessage");
  const steerShortcut =
    (steerShortcuts[0]?.key === "enter" &&
    steerShortcuts[0].modKey &&
    steerShortcuts[0].shiftKey &&
    !steerShortcuts[0].altKey &&
    !steerShortcuts[0].ctrlKey &&
    !steerShortcuts[0].metaKey
      ? steerShortcuts.find(
          (shortcut) =>
            shortcut.key === "enter" &&
            shortcut.ctrlKey &&
            !shortcut.metaKey &&
            !shortcut.shiftKey &&
            !shortcut.altKey,
        )
      : undefined) ??
    steerShortcuts[0] ??
    null;
  const queuedRunsControl =
    isServerThread && activeThread ? (
      <>
        <QueuedRunsControl
          ref={queuedRunsControlRef}
          canOperateThread={canOperateThread}
          steerShortcut={steerShortcut}
          editShortcutLabel={shortcutLabelForCommand(keybindings, "thread.editQueuedMessage", {
            context: { composerFocus: true },
          })}
          environmentId={activeThread.environmentId}
          threadId={activeThread.id}
          optimisticMessages={optimisticUserMessages}
          editingRunId={queuedRunEdit.editingRunId}
          workspaceMissing={missingWorkspace !== null}
          editBlockedReason={queuedRunEditBlockedReason(
            { openQuestionCount: pendingUserInputs.length },
            messages,
          )}
          onEditQueuedRun={queuedRunEdit.beginEdit}
          onCancelEdit={queuedRunEdit.cancelEdit}
          timestampFormat={timestampFormat}
          onOpenThread={onOpenRelatedThreadStable}
          onImageExpand={onExpandDraftImage}
        />
      </>
    ) : null;

  const shownThreadSyncPhase = activeEnvironmentUnavailable ? null : delayedThreadSyncPhase;
  const hasThreadNow = attentionNow !== null || workNow !== null || goalNow !== null;
  const queuedRunCount = serverProjection ? getUserQueuedThreadRuns(serverProjection).length : 0;
  // The queue control is mounted for every server thread but joins the footer only while it shows
  // something, by its own rule: an optimistic message stops counting once the server has it.
  const hasQueuedTurns =
    queuedRunCount > 0 ||
    optimisticUserMessages.some(
      (message) =>
        message.inputIntent === "queued_turn" &&
        !serverProjection?.messages.some((committed) => committed.id === message.id),
    );
  const scrollToEndSummary =
    [
      childInputNow?.waitingLabel ?? null,
      queuedRunCount === 0
        ? null
        : gt`${plural(
            { count: queuedRunCount },
            {
              one: gtPart`${{ count: queuedRunCount }} queued`,
              other: gtPart`${{ count: queuedRunCount }} queued`,
            },
          )}`,
    ]
      .filter((part) => part !== null)
      .join(" · ") || null;
  // The end of the timeline holds the thread's present and next turns: what it is doing now,
  // its lifecycle status, then your queued messages.
  const timelineFooter =
    !hasThreadNow &&
    threadStatusLine === null &&
    !hasQueuedTurns &&
    missingWorkspace === null ? null : (
      <>
        <ThreadNow key={routeThreadKey} attention={attentionNow} work={workNow} goal={goalNow} />
        {threadStatusLine}
        {hasQueuedTurns ? queuedRunsControl : null}
        {missingWorkspace !== null && activeThreadRef !== null ? (
          <MissingWorkspaceWarning
            thread={activeThreadRef}
            {...missingWorkspace}
            checking={workspaceRecovery.isPending}
            onCheck={workspaceRecovery.refresh}
          />
        ) : null}
      </>
    );

  const pendingSidebarFileDrops = useSidebarPendingFileDropStore((state) => state.pending);
  const consumePendingFileDrop = useSidebarPendingFileDropStore(
    (state) => state.consumePendingFileDrop,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands pending sidebar file drops to the composer's imperative API once it mounts
  useEffect(() => {
    if (pendingSidebarFileDrops.length === 0) return;
    if (
      !pendingSidebarFileDrops.some((drop) =>
        isSameFileDropTarget(composerDraftTarget, drop.target),
      )
    ) {
      return;
    }
    if (!activeThread) return;
    if (!composerRef.current) {
      const raf = window.requestAnimationFrame(() => {
        if (!composerRef.current) return;
        const files = consumePendingFileDrop(composerDraftTarget);
        if (files !== null) composerRef.current?.addDroppedFiles(files);
      });
      return () => window.cancelAnimationFrame(raf);
    }
    const files = consumePendingFileDrop(composerDraftTarget);
    if (files !== null) composerRef.current.addDroppedFiles(files);
  }, [
    activeThread,
    composerDraftTarget,
    composerRef,
    consumePendingFileDrop,
    pendingSidebarFileDrops,
  ]);

  const addDroppedFilesToComposer = useStableCallback(
    (files: Parameters<ChatComposerHandle["addDroppedFiles"]>[0]) =>
      composerRef.current?.addDroppedFiles(files),
  );
  const addDroppedFoldersToComposer = useStableCallback(
    (folders: Parameters<ChatComposerHandle["addDroppedFolders"]>[0]) =>
      composerRef.current?.addDroppedFolders(folders),
  );
  const handleUnreadyDroppedImages = () => {
    if (activeThreadId) {
      setThreadError(
        activeThreadId,
        messages(msg("The pasted image has not finished copying. Paste again in a moment.")),
      );
    }
  };
  const handleUnreadyDroppedImagesStable = useStableCallback(handleUnreadyDroppedImages);
  // Above the early return, where React Compiler can cache it for the side chat pane.
  const sideChatParentPanel = { hostRef: scopeThreadRef(environmentId, threadId) };

  if (!activeThread) {
    return embedded ? null : <NoActiveThreadState />;
  }

  const rightPanelContent = activeThreadRef ? (
    <RightPanelSurfaceContent
      surface={renderedRightPanelSurface}
      threadRef={activeThreadRef}
      environmentId={activeThread.environmentId}
      visible={rightPanelOpen}
      draft={typeof composerDraftTarget === "string"}
      workspaceMutationId={workspaceMutationId}
      onCloseSurface={closeRightPanelSurface}
      sideChatParentPanel={sideChatParentPanel}
      onBackToSubagents={subagentsSurfaceAvailable ? addSubagentsSurfaceStable : undefined}
      onOpenInMainView={openSurfaceInMainView}
      files={{
        projectName: activeProject?.title ?? null,
        workspaceRoot: workspaceCwd ?? undefined,
        onOpenFile: openFileSurfaceStable,
        onAttachFile: canAttachPreviewFile ? onAttachPreviewFile : undefined,
      }}
    />
  ) : null;
  const panelToggleControlProps = {
    threadPanelOpen,
    threadPanelPresentation,
    threadPanelPopoverHandle,
    threadPanelShortcutLabel: shortcutLabelForCommand(keybindings, "threadPanel.toggle"),
    rightPanelAvailable: activeProject !== null,
    rightPanelOpen,
    rightPanelShortcutLabel: shortcutLabelForCommand(keybindings, "rightPanel.toggle"),
    onToggleThreadPanel: toggleThreadPanelStable,
    onToggleRightPanel: toggleRightPanelStable,
  } satisfies PanelLayoutControlsProps;
  const rightPanelMaximizeShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "rightPanel.toggleMaximized",
  );
  const panelToggleControls = (
    <PanelLayoutControls
      {...panelToggleControlProps}
      showThreadPanelControl={!inlineRightPanelOwnsTitleBar}
    />
  );
  const threadPanelHeaderControl = <ThreadPanelHeaderControl {...panelToggleControlProps} />;
  const panelLayoutControls = (
    <WorkspaceTitlebarControls
      showMaximizeControl={!shouldUsePlanSidebarSheet}
      rightPanelOpen={rightPanelOpen}
      animationsActive={panelAnimationsActive}
      maximized={rightPanelMaximized}
      onToggleMaximized={toggleRightPanelMaximizedStable}
      maximizeShortcutLabel={rightPanelMaximizeShortcutLabel}
    >
      {panelToggleControls}
    </WorkspaceTitlebarControls>
  );
  const workspaceFileDropHandlers = makeWorkspaceFileDropHandlers({
    setDragActive: setIsWorkspaceFileDragActive,
    addFiles: addDroppedFilesToComposer,
    addFolders: addDroppedFoldersToComposer,
    onUnreadyImages: handleUnreadyDroppedImagesStable,
  });

  // The details fragment's compiler cache depends on these values instead of the whole thread.
  const { environmentId: detailsEnvironmentId, id: detailsThreadId } = activeThread;
  const detailsTaskList = embedded ? null : findLatestTaskList(serverProjection);

  const content = (
    <div
      ref={setWorkspaceLayoutElement}
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
    >
      {rightPanelControlsAtRoot && !embedded ? panelLayoutControls : null}
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-col overflow-x-hidden",
          rightPanelMaximized ? "w-0 flex-none" : "flex-1",
        )}
        data-chat-column-maximized-away={rightPanelMaximized ? "true" : "false"}
        data-chat-column
        style={
          {
            "--chat-header-height": embedded ? "0px" : "var(--workspace-topbar-height)",
          } as CSSProperties
        }
        inert={rightPanelMaximized}
        onMouseUp={preventMiddleClickPasteOutsideEditable}
      >
        {embedded ? null : (
          <header
            ref={threadPanelPopoverAnchorRef}
            data-chat-header
            className={cn(
              "relative bg-background [[data-panel-animations=true]_&]:motion-safe:transition-[padding-left] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-out",
              isElectron
                ? cn(
                    "drag-region flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center px-3 sm:px-5",
                    reserveTitleBarControlInset &&
                      !inlineRightPanelOwnsTitleBar &&
                      "wco:pr-(--workspace-native-controls-inset)",
                  )
                : "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center pl-(--workspace-gutter-start) pr-(--workspace-gutter-end)",
              COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
            )}
          >
            {isElectron && rightPanelControlsAtRoot ? (
              <span
                aria-hidden
                className="pointer-events-none fixed top-[var(--workspace-controls-top)] right-[var(--workspace-controls-right)] h-[var(--workspace-topbar-height)] w-28 [-webkit-app-region:no-drag]"
              />
            ) : null}
            {inlineRightPanelOwnsTitleBar ? threadPanelHeaderControl : null}
            <ChatHeader
              activeThreadEnvironmentId={activeThread.environmentId}
              activeThreadId={activeThread.id}
              isServerThread={isServerThread}
              activeThreadTitle={activeThread.title}
              activeProject={activeProject ?? null}
              parentThreadLink={headerParentThreadLink}
              onOpenThread={onOpenRelatedThreadStable}
              rightPanelOpen={inlineRightPanelOwnsTitleBar}
              // A pop-out is pinned to its thread, so its project is a label there.
              {...(poppedOut ? {} : { onNewThreadInProject: handleNewThreadInActiveProjectStable })}
              {...(activeDraftLogicalProjectKey
                ? { onOpenProjectSettings: handleOpenDraftProjectSettingsStable }
                : {})}
              {...(threadFindEnabled ? { onFindInThread: openThreadFindStable } : {})}
            />
          </header>
        )}

        <div className="relative flex min-h-0 min-w-0 flex-1">
          <ThreadFindCanvas
            findOptions={{
              skills: timelineSkills,
              progressive: serverConfig?.threadFindProgressive === true,
              serverSkills: serverConfig?.threadFindServerSkills === true,
              providerInstanceId: activeProviderInstanceId,
              thread: activeThreadRef,
              enabled: threadFindEnabled,
            }}
            store={chatCanvasStore}
            rightPanelOpen={rightPanelOpen}
            threadRef={detailsCardThread}
            preview={canvasPreview}
            detailsCardTopInset={isThreadFindActive ? THREAD_FIND_BAR_RESERVED_HEIGHT : 0}
            composerOverlayElement={isDraftHeroState ? null : composerOverlayElement}
            data-chat-workspace-drop-target="true"
            onDragEnter={workspaceFileDropHandlers.onDragEnter}
            onDragOver={workspaceFileDropHandlers.onDragOver}
            onDragLeave={workspaceFileDropHandlers.onDragLeave}
            onDrop={workspaceFileDropHandlers.onDrop}
          >
            <ThreadFind stepRef={findStepRef} onClose={focusComposerStable} />
            {isWorkspaceFileDragActive ? <WorkspaceFileDropOverlay /> : null}
            <ChatBannerLane
              environmentId={activeThread.environmentId}
              providerStatus={visibleProviderStatus}
              providerStatusDismissalKey={providerStatusDismissalKey}
              onOpenProviderSetup={openProviderSetupStable}
              threadId={activeThread.id}
              threadError={
                workspaceError && threadErrorIsServerRuntimeError ? null : timelineThreadError
              }
              threadErrorClass={
                threadErrorIsServerRuntimeError ? (serverRuntime?.lastErrorClass ?? null) : null
              }
              threadErrorCode={
                threadErrorIsServerRuntimeError ? (serverRuntime?.lastErrorCode ?? null) : null
              }
              threadErrorBannerKey={threadErrorBannerKey}
              setThreadError={setThreadError}
              setThreadErrorBannerDismissTick={setThreadErrorBannerDismissTick}
            />
            <div
              {...conversationArea}
              className="relative flex min-h-0 flex-1 flex-col bg-background"
            >
              <WorkspaceMutationIdContext value={workspaceMutationId}>
                <ThreadTimeline
                  turnNavigationRef={turnNavigationRef}
                  pendingApprovals={pendingApprovals}
                  heldApprovalRequestIds={heldApprovalRequestIds}
                  respondingRequestIds={respondingRequestIds}
                  onRespondToApproval={onRespondToApprovalStable}
                  canOperateThread={canOperateThread}
                  threadDetailRef={routeThreadDetailRef}
                  entriesInput={timelineEntriesInput}
                  draftEntries={isServerThread ? null : draftTimelineEntries}
                  activeThreadKey={activeThreadKey}
                  syncing={threadSyncPhase !== null}
                  detailLoading={threadDetailLoading}
                  citationRequest={citationRequest}
                  citationHistory={citationHistory}
                  onCiteAssistantText={citeAssistantTextStable}
                  getShortcutContext={getShortcutContextStable}
                  {...(sideChat.available && sideChatDisabledReason === null
                    ? { onAskAssistantTextInSideChat: askInSideChatStable }
                    : {})}
                  onReplyToResponse={replyToResponseStable}
                  isWorking={isWorking}
                  runlessWorkActive={runlessWorkStartedAt !== null}
                  isCompacting={isCompacting}
                  awaitingUser={
                    activePendingApproval !== null
                      ? "approval"
                      : activePendingUserInput !== null ||
                          // A secret request has no runtime request; the shell carries it.
                          activeThreadShell?.hasPendingUserInput === true
                        ? "input"
                        : null
                  }
                  awaitingRequestId={
                    activePendingApproval?.requestId ?? activePendingUserInput?.requestId ?? null
                  }
                  activeTurnStartedAt={activeWorkStartedAt}
                  providerStartingLabel={
                    providerStartingRun?.providerStartingLabelMsg
                      ? messages(providerStartingRun.providerStartingLabelMsg)
                      : null
                  }
                  providerStarting={
                    providerStartingRun?.providerStartingLabelMsg
                      ? (providerStartingRun.providerStarting ?? null)
                      : null
                  }
                  footer={timelineFooter}
                  pendingHandoff={pendingHandoff}
                  queuedTurnWaiting={hasQueuedTurns}
                  footerStatus={
                    shownThreadSyncPhase === null ? null : (
                      <ThreadSyncStatus phase={shownThreadSyncPhase} />
                    )
                  }
                  listRef={legendListRef}
                  runs={serverProjection?.runs ?? []}
                  latestRun={activeActivityRun}
                  announcedRun={announcedRun(activeActivityRun, serverProjection?.runs ?? [])}
                  detailBehindShell={isDetailBehindShell(
                    activeLatestRun,
                    activeThreadShell?.latestRun ?? null,
                  )}
                  runningRunId={activeRunningTurnId}
                  activeThreadEnvironmentId={
                    displayedThreadRef?.environmentId ?? activeThread.environmentId
                  }
                  routeThreadKey={displayedTimelineKey}
                  displayThreadKey={displayedTimelineKey}
                  announceTurnStatus={!isProviderSubagent}
                  // A fork would promote the side chat.
                  {...(embedded ? {} : { onForkFromRun: onForkFromRunStable })}
                  onOpenThread={onOpenRelatedThreadStable}
                  subagentRequests={subagentRequests}
                  parentThreadLink={parentThreadLink}
                  workflowOpening={workflowOpening}
                  onUseArtifactTemplate={insertArtifactTemplateStable}
                  onSendAppMessage={sendAppMessageStable}
                  onImageExpand={onExpandTimelineImageStable}
                  onFileOpen={openFileAttachmentStable}
                  onFileDownload={downloadFileAttachmentStable}
                  markdownCwd={workspaceCwd ?? undefined}
                  resolvedTheme={resolvedTheme}
                  timestampFormat={timestampFormat}
                  workspaceRoot={workspaceCwd ?? undefined}
                  skills={timelineSkills}
                  anchorMessageId={timelineAnchorMessageId}
                  onAnchorReady={onTimelineAnchorReadyStable}
                  onAnchorSizeChanged={onTimelineAnchorSizeChangedStable}
                  contentInsetEndAdjustment={composerTimelineInset}
                  liveFollowEnabled={timelineLiveFollowEnabled}
                  onIsAtEndChange={onIsAtEndChangeStable}
                  onViewportAttach={attachTimelineViewport}
                  onFooterGrow={onTimelineFooterGrowStable}
                  hideEmptyPlaceholder={isDraftHeroState || threadDetailLoading}
                  emptyPlaceholderInset={composerReservedHeight}
                  topFadeEnabled={!hasTimelineTopBanner}
                  {...(threadHistoryControls === undefined
                    ? {}
                    : { historyControls: threadHistoryControls })}
                />
              </WorkspaceMutationIdContext>

              {showScrollToBottom && !isThreadFindActive && (
                <ScrollToEndButton
                  bottom={scrollToEndClearance + 4}
                  summary={scrollToEndSummary}
                  onScrollToEnd={() => scrollToEnd(true)}
                />
              )}
            </div>

            <div
              {...workspaceAreaProps(
                "composer",
                2,
                showProviderSubagentBar ? "Subagent" : undefined,
              )}
              ref={(overlay: HTMLDivElement | null) => {
                setComposerOverlayElement(overlay);
                attachFollowComposerOverlay(overlay);
              }}
              data-chat-composer-overlay="true"
              className={
                isDraftHeroState
                  ? "pointer-events-none absolute inset-0 z-20 flex flex-col before:basis-[max(0px,calc(50%-5rem))] *:shrink-0 [@media(max-height:34rem)]:before:basis-[max(0px,calc(100%-12rem))]"
                  : "pointer-events-none absolute inset-x-0 bottom-0 z-20 pt-1.5 sm:pt-2"
              }
            >
              <div ref={draftHeroTransitionGroupRef} className="chat-composer-lane w-full">
                <div
                  data-chat-composer-stack="true"
                  className="group/composer-stack pointer-events-auto relative z-10 mx-auto w-full max-w-(--chat-content-max-width)"
                >
                  {isDraftHeroState ? (
                    <div className="absolute inset-x-0 bottom-full">
                      <div
                        className="pb-4 group-has-data-[composer-shoulder-tab]/composer-stack:pb-0"
                        style={
                          forceExpandedMobileComposer
                            ? { viewTransitionName: MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME }
                            : undefined
                        }
                      >
                        <DraftHeroHeadline
                          draftId={draftId}
                          activeProjectRef={activeProjectRef}
                          activeProjectTitle={activeProject?.title ?? null}
                        />
                      </div>
                    </div>
                  ) : null}
                  <div
                    ref={draftHeroComposerAnchorRef}
                    className="relative z-10"
                    style={
                      forceExpandedMobileComposer
                        ? { viewTransitionName: MOBILE_COMPOSER_VIEW_TRANSITION_NAME }
                        : undefined
                    }
                  >
                    <ChildThreadApprovals threadRef={activeThreadRef} />
                    <div className="relative">
                      <ComposerSurface.Shell>
                        <ComposerSurface.Host
                          inert={queuedRunEdit.isSaving}
                          aria-busy={queuedRunEdit.isSaving}
                        >
                          <div className="relative z-10">
                            {showProviderSubagentBar ? (
                              <ProviderSubagentBar
                                provider={selectedProviderEntry ?? null}
                                showInstanceBadge={
                                  selectedProviderEntry !== undefined &&
                                  shouldShowInstanceBadge(
                                    selectedProviderEntry,
                                    providerInstanceEntries,
                                  )
                                }
                                modelLabel={providerSubagentModelLabel}
                                effortLabel={providerSubagentEffortLabel}
                                status={providerSubagentStatus}
                                onOpenParent={parentThreadLink?.open ?? null}
                                actions={
                                  selectedProviderEntry?.driverKind === "antigravity" ? (
                                    <NativeChildWorkDialog
                                      environmentId={environmentId}
                                      threadId={threadId}
                                    />
                                  ) : null
                                }
                              />
                            ) : null}
                            {!composerMounted ? null : (
                              <ChatComposer
                                canOperateThread={canOperateThread}
                                reportedModelSelection={reportedModelSelection}
                                composerRef={composerRef}
                                composerDraftTarget={composerDraftTarget}
                                opensLinksIn={opensLinksIn}
                                canAutoOpenCad={canAutoOpenCad}
                                environmentId={environmentId}
                                attachmentUploadsCapabilityKnown={attachmentUploadsCapabilityKnown}
                                supportsAttachmentUploads={supportsAttachmentUploads}
                                supportsQuestionAttachments={supportsQuestionAttachments}
                                maxFileAttachmentBytes={maxFileAttachmentBytes}
                                routeKind={routeKind}
                                routeThreadRef={routeThreadRef}
                                draftId={draftId}
                                activeThreadId={activeThreadId}
                                activeThread={activeThread}
                                activeThreadRuns={serverProjection?.runs ?? EMPTY_RUNS}
                                readPromptHistory={readPromptHistoryStable}
                                forceExpandedOnMobile={
                                  forceExpandedMobileComposer && isDraftHeroState
                                }
                                projectSelectionRequired={
                                  isLocalDraftThread && activeProject === null
                                }
                                phase={phase}
                                canSteer={canSteer}
                                canInterrupt={canInterruptRunningThread}
                                isSendBusy={isSendBusy || queuedRunEdit.isSaving || isResuming}
                                canResume={canResume && missingWorkspace === null}
                                sendDisabledReason={
                                  !canOperateThread
                                    ? gt`This connection cannot change threads.`
                                    : missingWorkspace && !queuedRunEdit.isEditing
                                      ? gt`Workspace folder missing`
                                      : threadDetailLoading
                                        ? gt`Messages loading`
                                        : null
                                }
                                bannerItems={
                                  isDraftHeroState || composerBannerItems.length === 0
                                    ? EMPTY_COMPOSER_BANNER_ITEMS
                                    : composerBannerItems
                                }
                                resumeCompactionTokens={resumeCompactionTokens}
                                keepFullHistory={keepFullHistory}
                                onToggleKeepFullHistory={toggleKeepFullHistoryStable}
                                sideChatAvailable={sideChat.available}
                                sideChatDisabledReason={sideChatDisabledReason}
                                onForkLatest={onForkLatest}
                                onFreshSession={
                                  freshSessionCommandAvailable ? armFreshSessionStable : undefined
                                }
                                environmentUnavailable={activeEnvironmentUnavailableState}
                                activePendingApproval={activePendingApproval}
                                pendingApprovals={pendingApprovals}
                                onHeldRequestIdsChange={onHeldRequestIdsChange}
                                pendingUserInputs={pendingUserInputs}
                                activePendingIsResponding={activePendingIsResponding}
                                respondingRequestIds={respondingRequestIds}
                                runtimeMode={runtimeMode}
                                defaultRuntimeMode={defaultRuntimeMode}
                                lockedProvider={modelPickerLockedProvider}
                                providerStatuses={providerStatuses as ServerProvider[]}
                                providerCatalogKnown={serverConfig !== null}
                                activeProjectDefaultModelSelection={
                                  activeProjectDefaultModelSelection
                                }
                                activeThreadModelSelection={composerThreadModelSelection}
                                activeProjectId={activeProject?.id ?? null}
                                compactThreadUnavailable={compactThreadUnavailable}
                                compactDisabled={compactDisabled}
                                resolvedTheme={resolvedTheme}
                                settings={settings}
                                keybindings={keybindings}
                                getShortcutContext={getShortcutContextStable}
                                workspaceCwd={workspaceCwd}
                                onComposerOverlayHeightChange={publishComposerOverlayHeightStable}
                                promptRef={promptRef}
                                composerImagesRef={composerImagesRef}
                                composerFilesRef={composerFilesRef}
                                onPageScrollKeyDown={onComposerPageScrollKeyDownStable}
                                onPageScrollKeyUp={onComposerPageScrollKeyUpStable}
                                onPageScrollRelease={onComposerPageScrollReleaseStable}
                                onCompactContext={onComposerCompactContextStable}
                                onSend={onComposerSendStable}
                                onSteerNextQueuedMessage={steerNextQueuedMessageStable}
                                onResume={onComposerResumeStable}
                                onInterrupt={onInterruptStable}
                                onSelectActivePendingUserInputOption={
                                  onSelectActivePendingUserInputOptionStable
                                }
                                onAdvanceActivePendingUserInput={
                                  onAdvanceActivePendingUserInputStable
                                }
                                onDismissActivePendingUserInput={onDismissUserInputStable}
                                onPreviousActivePendingUserInputQuestion={
                                  onPreviousActivePendingUserInputQuestionStable
                                }
                                onChangeActivePendingUserInputCustomAnswer={
                                  onChangeActivePendingUserInputCustomAnswer
                                }
                                onProviderModelSelect={onProviderModelSelectStable}
                                onOpenProviderSetup={openProviderSetupStable}
                                getModelDisabledReason={getModelDisabledReason}
                                handleRuntimeModeChange={handleRuntimeModeChangeStable}
                                focusComposer={focusComposerStable}
                                scheduleComposerFocus={scheduleComposerFocusStable}
                                setThreadError={setThreadError}
                                onExpandImage={onExpandDraftImage}
                                onFileOpen={openFileAttachmentStable}
                                editingQueuedAttachments={queuedRunEdit.editingAttachments}
                                removedEditingQueuedAttachments={
                                  queuedRunEdit.removedEditingAttachments
                                }
                                onRemoveEditingQueuedAttachment={
                                  queuedRunEdit.removeEditingAttachment
                                }
                                onRestoreEditingQueuedAttachment={
                                  queuedRunEdit.restoreEditingAttachment
                                }
                                canMoveEditingQueuedMessageToStash={
                                  queuedRunEdit.canMoveEditToStash
                                }
                                onMoveEditingQueuedMessageToStash={queuedRunEdit.removeEditedRun}
                              />
                            )}
                          </div>
                        </ComposerSurface.Host>
                      </ComposerSurface.Shell>
                      {isDraftHeroState && composerBannerItems.length > 0 ? (
                        // Out of flow, like the headline, so a notice never moves the centered composer.
                        // Short windows keep the notice in flow so it can use the space above.
                        <div className="absolute inset-x-0 top-full flex flex-col gap-1 pt-4 [@media(max-height:34rem)]:static">
                          <ComposerBannerStack items={composerBannerItems} detached />
                        </div>
                      ) : null}
                    </div>
                    <div
                      aria-hidden
                      className="h-[calc(env(safe-area-inset-bottom)+1rem)] sm:h-[calc(env(safe-area-inset-bottom)+1.25rem)]"
                    />
                  </div>
                </div>
              </div>
            </div>

            {canOperatePreview && activeThreadRef && activeEnvironmentServerBrowser ? (
              <PreviewSessionSync threadRef={activeThreadRef} />
            ) : null}
            {activeThreadRef && shownPreviewMiniPlayer && !embedded ? (
              <ThreadPreviewMiniPlayerHost
                key={`${activeThreadKey}:${previewMiniPlayerSourceKey(shownPreviewMiniPlayer.source)}`}
                threadRef={activeThreadRef}
                miniPlayer={shownPreviewMiniPlayer}
              />
            ) : null}

            {embedded ? null : (
              <ThreadDetailsPanel
                anchor={threadPanelPopoverAnchorRef}
                handle={threadPanelPopoverHandle}
                environmentId={detailsEnvironmentId}
                threadId={detailsThreadId}
                isServerThread={isServerThread}
                contextWindow={activeContextWindow}
                taskList={detailsTaskList}
              />
            )}
          </ThreadFindCanvas>
        </div>
      </div>

      {rightPanelPresent && activeThreadRef && !embedded ? (
        <ChatRightPanel
          ref={rightPanelTabsRef}
          threadRef={activeThreadRef}
          sheet={shouldUsePlanSidebarSheet}
          workspaceLayoutElement={workspaceLayoutElement}
          // `undefined` selects the hook's single app-wide key.
          widthStorageKey={
            settings.sharedPanelWidth ? undefined : `t3code:preview-panel-width:${activeThreadKey}`
          }
          sheetAnimationDurationMs={panelAnimationsActive ? panelAnimationDurationMs : 0}
          onCloseSheet={closePreviewPanelStable}
          open={rightPanelOpen}
          keybindings={keybindings}
          getShortcutContext={getShortcutContextStable}
          maximized={rightPanelMaximized}
          layoutControls={
            rightPanelOpen ? (
              <div className="mr-px flex items-center gap-1">
                <RightPanelMaximizeControl
                  maximized={rightPanelMaximized}
                  onToggle={toggleRightPanelMaximizedStable}
                  shortcutLabel={rightPanelMaximizeShortcutLabel}
                />
                {panelToggleControls}
              </div>
            ) : null
          }
          surfaces={renderedRightPanelSurfaces}
          selectionScope={activeThreadKey}
          environmentId={activeThreadRef.environmentId}
          activeSurfaceId={renderedRightPanelSurface?.id ?? null}
          onActivate={activateRightPanelSurfaceStable}
          onKeepFile={keepFileSurfaceStable}
          onCloseSurface={closeRightPanelSurfaceStable}
          onCloseSelectedSurfaces={closeSelectedRightPanelSurfaces}
          onOpenInMainView={openSurfaceInMainView}
          onCloseOtherSurfaces={closeOtherRightPanelSurfacesStable}
          onCloseSurfacesToRight={closeRightPanelSurfacesToRightStable}
          onCloseAllSurfaces={closeAllRightPanelSurfacesStable}
          onMoveSurfaces={moveRightPanelSurfacesStable}
          onCopyFilePath={copyRightPanelFilePathStable}
          onAddBrowser={() => createBrowserSurface()}
          onAddBrowserInProfile={createBrowserSurfaceStable}
          onDuplicateBrowser={duplicateBrowserSurfaceStable}
          onAddFiles={addFilesSurfaceStable}
          onAddSubagents={isServerThread ? addSubagentsSurfaceStable : undefined}
          onAddSideChat={sideChatsOffered ? openSideChatStable : undefined}
          // Also before the first message, which makes the thread under the id the draft already has.
          onAddCad={
            (isServerThread || isLocalDraftThread) && CAD_ENABLED && isElectron
              ? addCadSurfaceStable
              : undefined
          }
          browserAvailable={canOperatePreview && browserAvailable}
          filesAvailable={activeProject !== null}
          subagentsAvailable={subagentsSurfaceAvailable}
          subagentsStatus={subagentsTabStatus}
          sideChatAvailable={sideChat.available}
          sideChatDisabledReason={sideChatDisabledReason}
        >
          <CadCoversChat value={cadCoversChat}>{rightPanelContent}</CadCoversChat>
        </ChatRightPanel>
      ) : null}

      <ThreadVisitWatermark threadRef={routeThreadRef} />
      <ExpandedImageDialogHost
        threadKey={routeThreadKey}
        onAttachFile={canAttachPreviewFile ? onAttachPreviewFile : undefined}
      />
    </div>
  );
  return (
    <FileMetadataThreadProvider threadRef={routeThreadDetailRef} cwd={workspaceCwd ?? undefined}>
      {content}
    </FileMetadataThreadProvider>
  );
}

// Keep a standalone handoff footer stable when provider checks only change timestamps.
function usePendingHandoffRow(
  environmentId: EnvironmentId,
  providerEnvironmentId: EnvironmentId | undefined,
  cwd: string | null,
  projection: ThreadStructure | null,
  selection: ModelSelection | null | undefined,
  freshSession: boolean,
) {
  const providers = useAtomValue(
    providersIgnoringCheckedAtAtom(providerEnvironmentId ?? environmentId),
  );
  const available = providerEnvironmentId === undefined ? EMPTY_PROVIDERS : providers;
  const endpoints = resolvePendingHandoff(projection, selection, available, freshSession);
  if (endpoints === null) return null;
  return (
    <div className="chat-content-lane">
      <HandoffRow
        environmentId={environmentId}
        endpoints={endpoints}
        providers={resolveProvidersForCwd(available, cwd)}
        pending
      />
    </div>
  );
}

// Chromium on Linux pastes PRIMARY into the focused editable unless the middle mouseup is cancelled.
function preventMiddleClickPasteOutsideEditable(event: ReactMouseEvent) {
  if (event.button !== 1 || isEditableFocused(event.target)) return;
  event.preventDefault();
}

function PreviewSessionSync(props: { readonly threadRef: ScopedThreadRef }) {
  usePreviewSession(props.threadRef);
  return null;
}
