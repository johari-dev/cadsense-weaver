import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { asOnshapeLink, useOpenStartLink } from "../cad/start/startLink";
import { startSlots } from "../cad/start/startSlots";
import { type MessageResolver } from "../i18n/messages";
import { ThreadContextDragGhost } from "./chat/ThreadContextDragGhost";

import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  canCreateProjectInEnvironment,
  getNewProjectPathPreview,
  getAddProjectInitialQuery,
} from "@t3tools/client-runtime/operations/projects";
import {
  canPreloadBrowsePath,
  createBrowseNavigationCoordinator,
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
  getFilesystemBrowseTabCompletion,
} from "@t3tools/client-runtime/state/filesystem";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthFilesystemReadScope,
  type EnvironmentId,
  type FilesystemBrowseResult,
  type Project,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  BotIcon,
  BoxIcon,
  ChevronRightIcon,
  CornerLeftUpIcon,
  FileSearchIcon,
  FolderIcon,
  FolderPlusIcon,
  MessageSquareDashedIcon,
  LinkIcon,
  RotateCcwIcon,
  SettingsIcon,
  MonitorIcon,
  PinIcon,
  PinOffIcon,
  SquarePenIcon,
  TextSearchIcon,
} from "lucide-react";
import { openThreadFind } from "./chat/threadFindStore";
import { dispatchPreviewAction } from "./preview/previewActionBus";
import { previewBridge } from "./preview/previewBridge";
import {
  useDeferredValue,
  useEffect,
  useId,
  useImperativeHandle,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type { LegendListRef } from "@legendapp/list/react";
import { useAtomValue } from "@effect/atom-react";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useActiveCopyReferenceTarget } from "../hooks/useActiveCopyReferenceTarget";
import { copyActiveReference, resolveActiveReferenceCopyTarget } from "../lib/copyThreadReference";
import { moveDraftToProject } from "../lib/moveDraftToProject";
import {
  queueWorkspaceFocusFromPalette,
  restoreWorkspaceFocusFromPalette,
} from "../lib/workspaceFocus";
import { useClientSettings } from "../hooks/useSettings";
import { useStableCallback } from "../hooks/useStableCallback";
import { readLocalApi } from "../localApi";
import { filesystemEnvironment, useFilesystemReadAccess } from "../state/filesystem";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { threadEnvironment } from "../state/threads";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { useScratchProject } from "../hooks/useScratchProject";
import { useOrderWhileOpen } from "../hooks/useOrderWhileOpen";
import { reportProjectFailure, useProjectPin } from "../hooks/useProjectGroupUpdate";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import {
  readVisibleThreadShells,
  useProjects,
  useThreadHasSubagents,
  waitForProject,
} from "../state/entities";
import { filterSearchableThreads } from "@t3tools/client-runtime/state/thread-search";
import { resolveThreadActionProjectRef, startNewThreadFromContext } from "../lib/chatThreadActions";
import {
  appendBrowsePathSegment,
  findProjectByPath,
  getBrowseDirectoryPath,
  hasTrailingPathSeparator,
  inferProjectTitleFromPath,
  isExplicitRelativeProjectPath,
  isFilesystemBrowseQuery,
  isScratchProject,
  isUnrepresentablePickedProjectPath,
  isUnsupportedWindowsProjectPath,
  resolveProjectPathForDispatch,
} from "@t3tools/client-runtime/state/projects";
import { resolvePastedPath } from "@t3tools/shared/path";
import {
  dispatchCommandPalette,
  getCommandPaletteReturnFocus,
  useCommandPaletteMount,
  useCommandPalettePopupMount,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { selectActiveRightPanel, useRightPanelStore } from "../rightPanelStore";
import { getLatestThreadForProject, sortThreads } from "@t3tools/client-runtime/state/thread-sort";
import { cn, getLocalFileManagerName, isMacPlatform, newProjectId } from "../lib/utils";
import { buildThreadRouteParams } from "../threadRoutes";
import {
  resolveCommandPaletteProject,
  ADDON_ICON_CLASS,
  browseInputEndPaddingClass,
  buildBrowseGroups,
  buildRootGroups,
  buildCommandPaletteRows,
  enumerateCommandPaletteItems,
  newThreadNoProjectIndex,
  findHighlightedCommandPaletteItem,
  type CommandPaletteActionItem,
  type CommandPaletteOpenIntent,
  type CommandPaletteProject,
  type CommandPaletteReturnContext,
  type CommandPaletteSubmenuItem,
  type CommandPaletteView,
  filterCommandPaletteGroups,
  buildNestedSearchItems,
  getCommandPaletteInputPlaceholder,
  getCommandPaletteMode,
  ITEM_ICON_CLASS,
  RECENT_THREAD_LIMIT,
  createCommandPaletteSearchState,
  getEnvironmentBrowsePlatform,
  reduceCommandPaletteSearchState,
  type SearchOverlayMode,
} from "./CommandPalette.logic";
import { CommandPaletteContent, type PendingInputSelection } from "./CommandPaletteContent";
import {
  selectCommandPaletteClientSettings,
  useProjectLookups,
  useSortedProjectGroups,
} from "./CommandPaletteLookups";
import {
  buildNewThreadInProjectItems,
  buildProjectSearchItems,
} from "./CommandPaletteProjectItems";
import { CommandPaletteSubmitButton, NewProjectSummary } from "./CommandPaletteAddProject";
import { useCommandPaletteThreadActions } from "./CommandPaletteThreadActions";
import { useCommandPaletteThreadItems } from "./CommandPaletteThreadItems";
import { useCommandPaletteSettingsItems } from "./CommandPaletteSettingsItems";
import { useCommandPaletteAppearanceItem } from "./CommandPaletteAppearanceItems";
import {
  CommandPaletteVirtualizedResults,
  scrollCommandPaletteRowIntoView,
} from "./CommandPaletteResults";
import { ProjectFilePicker } from "./files/ProjectFilePicker";
import { ProjectContentSearchDialog } from "./search/ProjectContentSearchDialog";
import { primaryServerKeybindingsAtom } from "../state/server";
import { resolveShortcutCommand, threadJumpIndexFromCommand } from "../keybindings";
import { CommandDialog, CommandDialogPopup, CommandFooterAction } from "./ui/command";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { ComposerHandleContext, useComposerHandleContext } from "../composerHandleContext";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import {
  isPickableProjectMember,
  pickableProjectGroups,
} from "@t3tools/client-runtime/state/project-grouping";
import { buildSidebarProjectPickerEntries } from "../sidebarProjectGrouping";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { threadRecentUse } from "@t3tools/shared/paletteSearch";

const EMPTY_BROWSE_ENTRIES: FilesystemBrowseResult["entries"] = [];
const NEW_THREAD_IN_GROUP = "projects";
const latestProjectOpen = new Map<DraftId | null, symbol>();

/** The submenu an open intent starts in; its groups resolve while rendering. */
function openIntentView(
  intent: CommandPaletteOpenIntent | null,
  addProjectPath: string,
  resolve: MessageResolver,
): CommandPaletteView | null {
  switch (intent?.kind) {
    case "add-project":
      return {
        addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
        groups: [],
        initialQuery: addProjectPath,
      };
    case "new-thread-in":
      return {
        addonIcon: <SquarePenIcon className={ADDON_ICON_CLASS} />,
        groups: [{ value: NEW_THREAD_IN_GROUP, label: resolve(msg("Projects")), items: [] }],
      };
    case "change-workspace-folder":
    case undefined:
      return null;
  }
}

const NEW_THREAD_NO_PROJECT_VALUE = "new-thread-in:no-project";

export function CommandPalette({ children }: { children: ReactNode }) {
  useCommandPaletteMount();
  const state = useCommandPaletteStore();
  const setOpen = (open: boolean) => dispatchCommandPalette({ _tag: "SetOpen", open });
  const openChildSearch = (mode: "files" | "content", context: CommandPaletteReturnContext) =>
    dispatchCommandPalette({ _tag: "OpenChildSearch", mode, context });
  const composerHandleRef = useRef<ChatComposerHandle | null>(null);
  const submenuEscapeRef = useRef<(() => boolean) | null>(null);

  return (
    <ComposerHandleContext value={composerHandleRef}>
      <ThreadContextDragGhost />
      <CommandDialog
        open={state.open}
        onOpenChange={(open, eventDetails) => {
          // Held Escape emits repeat keydowns; only a fresh press should step back or close.
          if (!open && eventDetails.reason === "escape-key" && eventDetails.event.repeat) {
            eventDetails.cancel();
            return;
          }
          if (!open && eventDetails.reason === "escape-key" && state.mode !== "command") {
            eventDetails.cancel();
            dispatchCommandPalette({ _tag: "BackToCommand" });
            return;
          }
          if (
            !open &&
            eventDetails.reason === "escape-key" &&
            state.mode === "command" &&
            submenuEscapeRef.current?.()
          ) {
            eventDetails.cancel();
            return;
          }
          setOpen(open);
        }}
      >
        <div className="contents" inert={state.open}>
          {children}
        </div>
        <CommandPaletteDialog
          mode={state.mode}
          session={state.session}
          openIntent={state.openIntent}
          setOpen={setOpen}
          openChildSearch={openChildSearch}
          initialContext={state.restoredSearch}
          submenuEscapeRef={submenuEscapeRef}
        />
      </CommandDialog>
    </ComposerHandleContext>
  );
}

function CommandPalettePopupMountMarker() {
  useCommandPalettePopupMount();
  return null;
}

function CommandPaletteDialog(props: {
  readonly mode: SearchOverlayMode;
  readonly session: number;
  readonly openIntent: CommandPaletteOpenIntent | null;
  readonly setOpen: (open: boolean) => void;
  readonly openChildSearch: (
    mode: "files" | "content",
    context: CommandPaletteReturnContext,
  ) => void;
  readonly initialContext: CommandPaletteReturnContext | undefined;
  readonly submenuEscapeRef: RefObject<(() => boolean) | null>;
}) {
  const gt = useGT();
  const composerHandleRef = useComposerHandleContext();

  return (
    <CommandDialogPopup
      aria-label={
        props.mode === "files"
          ? gt`File picker`
          : props.mode === "content"
            ? gt`Search project contents`
            : gt`Command palette`
      }
      className={cn("overflow-hidden", props.mode === "content" && "h-105")}
      data-command-palette="true"
      data-palette-mode={props.mode}
      data-testid="command-palette"
      finalFocus={() => {
        if (restoreWorkspaceFocusFromPalette()) return false;
        const returnFocus = getCommandPaletteReturnFocus();
        if (returnFocus === false) return false;
        const composer = composerHandleRef?.current;
        // Behind the Settings modal the composer is inert and cannot take focus.
        if (!composer || document.querySelector("[data-app-modal]")) return returnFocus;
        composer.focusAtEnd();
        return false;
      }}
      onBackdropPointerDown={() => {
        props.setOpen(false);
      }}
    >
      <CommandPalettePopupMountMarker />
      {props.mode === "files" ? (
        <ProjectFilePicker setOpen={props.setOpen} />
      ) : props.mode === "content" ? (
        <ProjectContentSearchDialog onOpenChange={props.setOpen} />
      ) : (
        <OpenCommandPaletteDialog
          key={props.session}
          openIntent={props.openIntent}
          setOpen={props.setOpen}
          openChildSearch={props.openChildSearch}
          initialContext={props.initialContext}
          submenuEscapeRef={props.submenuEscapeRef}
        />
      )}
    </CommandDialogPopup>
  );
}

function OpenCommandPaletteDialog(props: {
  readonly openIntent: CommandPaletteOpenIntent | null;
  readonly setOpen: (open: boolean) => void;
  readonly openChildSearch: (
    mode: "files" | "content",
    context: CommandPaletteReturnContext,
  ) => void;
  readonly initialContext: CommandPaletteReturnContext | undefined;
  readonly submenuEscapeRef: RefObject<(() => boolean) | null>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const router = useRouter();
  const navigate = useNavigate();
  const { openChildSearch, setOpen } = props;
  const { environments } = useEnvironments();
  const [workspaceFolder] = useState(() =>
    props.openIntent?.kind === "change-workspace-folder" ? props.openIntent.target : null,
  );
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const browseEnvironmentId = workspaceFolder?.thread.environmentId ?? primaryEnvironmentId;
  const browseEnvironment =
    environments.find((environment) => environment.environmentId === browseEnvironmentId) ?? null;
  const addProjectInitialQuery = getAddProjectInitialQuery(
    browseEnvironment?.serverConfig?.settings.addProjectBaseDirectory,
  );
  // Keyed by palette session: the intent and restored search only seed this
  // mount, and closing must not change what the closing palette shows.
  const [searchState, dispatchSearch] = useReducer(reduceCommandPaletteSearchState, null, () => {
    if (props.initialContext) return createCommandPaletteSearchState(props.initialContext.query);
    if (workspaceFolder !== null) {
      return createCommandPaletteSearchState(
        isExplicitRelativeProjectPath(addProjectInitialQuery) ? "~/" : addProjectInitialQuery,
      );
    }
    const view = openIntentView(props.openIntent, addProjectInitialQuery, messages);
    return view
      ? { query: view.initialQuery ?? "", views: [{ view, parentQuery: "" }] }
      : createCommandPaletteSearchState();
  });
  const { query, views: viewStack } = searchState;
  const viewGeneration = useRef(0);
  const setQuery = (query: string) => dispatchSearch({ type: "query", query });
  const deferredQuery = useDeferredValue(query);
  const isActionsOnly = deferredQuery.startsWith(">");
  const [highlightedItemValue, setHighlightedItemValue] = useState<string | null>(null);
  const [interactedSearchQuery, setInteractedSearchQuery] = useState<string | null>(null);
  const resultListRef = useRef<LegendListRef | null>(null);
  // A pushed view drops the typed highlight until the user moves it again.
  const highlightClearedRef = useRef(viewStack.length > 0);
  // Entering or leaving browse mode remounts the input; carry the caret across it.
  const remountSelectionRef = useRef<PendingInputSelection | null>(null);
  function clearTypedHighlight(): void {
    highlightClearedRef.current = true;
    setHighlightedItemValue(null);
  }
  const clientSettings = useClientSettings(selectCommandPaletteClientSettings);
  const moveWorkspace = useAtomCommand(projectEnvironment.moveThreadWorkspace, {
    reportFailure: false,
  });
  const [workspaceFolderPending, setWorkspaceFolderPending] = useState(false);
  const [workspaceFolderError, setWorkspaceFolderError] = useState<string | null>(null);
  const workspaceFolderSubmitting = useRef(false);
  const createProject = useAtomCommand(projectEnvironment.create, {
    reportFailure: false,
  });
  const createNewProject = useAtomCommand(projectEnvironment.createNew, {
    reportFailure: false,
  });
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    label: "project unarchive",
  });
  const { scratchEnvironmentId, scratchWorkspaceRootFor, startScratchThread } = useScratchProject();
  const loadBrowsePath = useAtomQueryRunner(filesystemEnvironment.browse, {
    reportFailure: false,
    reportDefect: false,
  });
  const stopThreadSession = useAtomCommand(threadEnvironment.stopSession, {
    reportFailure: false,
  });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const settingsSearchItems = useCommandPaletteSettingsItems(deferredQuery.trim().length > 0);
  const { activeDraftThread, activeThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();
  const paletteRouteTarget = useThreadRouteTarget();
  const projects = useProjects();
  const referencePanelRef = activeThread
    ? scopeThreadRef(activeThread.environmentId, activeThread.id)
    : paletteRouteTarget?.kind === "draft" && activeDraftThread?.threadId
      ? scopeThreadRef(activeDraftThread.environmentId, activeDraftThread.threadId)
      : null;
  const activeCopyThreadOrDraft =
    activeThread ?? (paletteRouteTarget?.kind === "draft" ? activeDraftThread : null);
  const activeCopyProject = activeCopyThreadOrDraft
    ? projects.find(
        (project) =>
          project.environmentId === activeCopyThreadOrDraft.environmentId &&
          project.id === activeCopyThreadOrDraft.projectId,
      )
    : undefined;
  const activeThreadReferenceCopyTarget = useActiveCopyReferenceTarget({
    panelRef: referencePanelRef,
    workspaceRoot: activeThread?.worktreePath ?? activeCopyProject?.workspaceRoot ?? null,
    thread: activeThread
      ? {
          threadRef: scopeThreadRef(activeThread.environmentId, activeThread.id),
          title: activeThread.title,
        }
      : null,
  });
  const copyActiveThreadReference = async () => {
    if (activeThreadReferenceCopyTarget === null) return;
    await copyActiveReference(activeThreadReferenceCopyTarget, { notifySuccess: true });
  };
  // The thread menu's Copy link, kept findable when the context-sensitive row copies something else.
  const activeThreadLinkCopyTarget = activeThread
    ? resolveActiveReferenceCopyTarget(
        {
          activeSurface: null,
          thread: {
            threadRef: scopeThreadRef(activeThread.environmentId, activeThread.id),
            title: activeThread.title,
          },
        },
        messages,
      )
    : null;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const activeThreadHasSubagents = useThreadHasSubagents(
    activeThread ? scopeThreadRef(activeThread.environmentId, activeThread.id) : null,
  );
  const changeAppearanceItem = useCommandPaletteAppearanceItem();
  const currentView = viewStack.at(-1)?.view ?? null;
  const threadSearchQuery = currentView === null && !isActionsOnly ? deferredQuery : "";
  const [previousThreadSearchQuery, setPreviousThreadSearchQuery] = useState(threadSearchQuery);
  if (previousThreadSearchQuery !== threadSearchQuery) {
    setPreviousThreadSearchQuery(threadSearchQuery);
    if (interactedSearchQuery !== null) {
      setInteractedSearchQuery(null);
    }
  }
  const [browseGeneration, setBrowseGeneration] = useState(0);
  const [browseNavigation] = useState(createBrowseNavigationCoordinator);
  const [pendingBrowseItemValue, setPendingBrowseItemValue] = useState<string | null>(null);
  const [isPickingProjectFolder, setIsPickingProjectFolder] = useState(false);
  /** Naming a new project, whose folder is made where new projects go. */
  const [isNewProjectView, setIsNewProjectView] = useState(false);
  // State lags a render behind, so a repeated Enter could start a second create.
  const newProjectSubmitting = useRef(false);
  // "Add project" from a draft's project picker picks the new project for that draft.
  const [addProjectDraftId] = useState(() =>
    props.openIntent?.kind === "add-project" ? (props.openIntent.draftId ?? null) : null,
  );
  const captureProjectOpen = () => {
    const draftId = addProjectDraftId;
    const request = Symbol();
    latestProjectOpen.set(draftId, request);
    let draftProjectChanged = false;
    const assignment =
      draftId === null ? null : useComposerDraftStore.getState().getDraftSession(draftId);
    // A draft can move away and back before this project is ready.
    const unsubscribe =
      draftId === null
        ? undefined
        : useComposerDraftStore.subscribe((state) => {
            const draft = state.getDraftSession(draftId);
            draftProjectChanged ||=
              draft?.environmentId !== assignment?.environmentId ||
              draft?.projectId !== assignment?.projectId;
          });
    return {
      pathname: router.latestLocation.pathname,
      claim: () => {
        latestProjectOpen.set(draftId, request);
      },
      isCurrent: () => !draftProjectChanged && latestProjectOpen.get(draftId) === request,
      [Symbol.dispose]: () => {
        unsubscribe?.();
        if (latestProjectOpen.get(draftId) === request) {
          latestProjectOpen.delete(draftId);
        }
      },
    };
  };
  const moveDraftToAddedProject = async (
    project: EnvironmentProject,
    pathnameAtSubmit: string,
  ): Promise<boolean> => {
    if (addProjectDraftId === null || !moveDraftToProject(addProjectDraftId, project)) {
      return false;
    }
    if (router.latestLocation.pathname === pathnameAtSubmit) {
      await navigate({ to: "/draft/$draftId", params: { draftId: addProjectDraftId } });
    }
    return true;
  };
  const openSyncedProject = async (
    projectRef: ScopedProjectRef,
    project: EnvironmentProject | null,
    projectOpen: ReturnType<typeof captureProjectOpen>,
  ): Promise<void> => {
    if (!projectOpen.isCurrent()) return;
    if (project !== null && (await moveDraftToAddedProject(project, projectOpen.pathname))) return;
    if (router.latestLocation.pathname === projectOpen.pathname) {
      await handleNewThread(projectRef);
    }
  };
  const openAddedProject = async (
    projectRef: ScopedProjectRef,
    created: Project,
    projectOpen: ReturnType<typeof captureProjectOpen>,
  ): Promise<void> => {
    // Project defaults read the synced record, but a lagging shell must not strand the draft.
    const project =
      addProjectDraftId === null
        ? null
        : ((await waitForProject(projectRef, 3_000).catch(() => null)) ?? {
            ...created,
            environmentId: projectRef.environmentId,
          });
    await openSyncedProject(projectRef, project, projectOpen);
  };
  /** Bumped when the palette session ends, so a late folder pick is dropped. */
  const folderPickGeneration = useRef(0);
  const projectGroups = useSortedProjectGroups();
  const contextualProjectRef = resolveThreadActionProjectRef({
    activeDraftThread,
    activeThread: activeThread ?? undefined,
    defaultProjectRef,
    handleNewThread,
  });
  const projectPickerEntries = buildSidebarProjectPickerEntries({
    groups: pickableProjectGroups(projectGroups),
    preferredProjectRef: contextualProjectRef,
  });
  const pickerProjects = projectPickerEntries.map(({ group, targetProject }) => ({
    ...targetProject,
    displayName: group.displayName,
  }));
  const projectGroupByTargetKey = new Map(
    projectPickerEntries.map(({ group, targetProject }) => [
      `${targetProject.environmentId}:${targetProject.id}`,
      group,
    ]),
  );
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  // The kept order follows the project group, not the row's target record.
  const rowOrderKey = (prefix: string) => (item: CommandPaletteActionItem) =>
    projectGroupByTargetKey.get(item.value.slice(prefix.length + 1))?.projectKey ?? item.value;
  const projectPin = (project: CommandPaletteProject) => {
    const group = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`);
    return group && canPinProjectGroup(group)
      ? {
          name: group.displayName,
          pinned: group.pinned,
          toggle: () => toggleProjectGroupPin(group),
        }
      : null;
  };

  const canCreateProject = useEnvironmentScope(browseEnvironmentId, AuthOrchestrationOperateScope);
  const browseEnvironmentPlatform = getEnvironmentBrowsePlatform(
    browseEnvironment?.serverConfig?.environment.platform.os,
  );
  const openStartLink = useOpenStartLink();
  const isAddProjectView =
    currentView?.initialQuery !== undefined && currentView.groups.length === 0;
  // Behind the path that Add project starts with, a link is no folder.
  const startPath = isAddProjectView ? (currentView.initialQuery ?? "") : "";
  // Without its https:// it could be a folder there.
  const behindPath = query.slice(startPath.length);
  const linkQuery =
    query.startsWith(startPath) && /^https?:\/\//i.test(behindPath) ? behindPath : query;
  const startLink =
    startSlots.isOffered &&
    workspaceFolder === null &&
    !isNewProjectView &&
    (currentView === null || isAddProjectView)
      ? asOnshapeLink(linkQuery)
      : null;
  const canBrowsePaths = browseEnvironmentId !== null && !isNewProjectView && startLink === null;
  const browsePath = getFilesystemBrowsePath(query, browseEnvironmentPlatform, canBrowsePaths);
  const isBrowsing = browsePath.isBrowsing;
  const browseDirectoryPath = browsePath.directoryPath;
  const paletteMode = getCommandPaletteMode({ currentView, isBrowsing });
  const { projectByKey } = useProjectLookups();

  const activeThreadKey = activeThread
    ? scopedThreadKey(scopeThreadRef(activeThread.environmentId, activeThread.id))
    : null;
  const previewPanelThreadRef = activeThread
    ? scopeThreadRef(activeThread.environmentId, activeThread.id)
    : activeDraftThread
      ? scopeThreadRef(activeDraftThread.environmentId, activeDraftThread.threadId)
      : null;
  const activeThreadPreviewOpen = useRightPanelStore(
    (state) => selectActiveRightPanel(state.byThreadKey, previewPanelThreadRef) === "preview",
  );
  const currentProjectEnvironmentId =
    activeThread?.environmentId ?? activeDraftThread?.environmentId ?? null;
  const currentProjectId = activeThread?.projectId ?? activeDraftThread?.projectId ?? null;
  const scratchTargetEnvironmentId = scratchEnvironmentId(currentProjectEnvironmentId);
  const currentProject = resolveCommandPaletteProject(
    projectByKey,
    currentProjectEnvironmentId,
    currentProjectId,
  );
  const currentProjectCwd = currentProject?.workspaceRoot ?? null;
  const currentThreadActionItems = useCommandPaletteThreadActions({
    threadRef: activeThread ? scopeThreadRef(activeThread.environmentId, activeThread.id) : null,
    projectCwd: currentProjectCwd,
  });
  const currentProjectCwdForBrowse =
    workspaceFolder === null &&
    browseEnvironmentId &&
    currentProjectEnvironmentId === browseEnvironmentId
      ? currentProjectCwd
      : null;
  const relativePathNeedsActiveProject =
    isExplicitRelativeProjectPath(query.trim()) && currentProjectCwdForBrowse === null;
  const browseAccess = useFilesystemReadAccess(browseEnvironmentId, messages);
  const hasBrowseTarget =
    isBrowsing &&
    browsePath.directoryPath.length > 0 &&
    browseEnvironmentId !== null &&
    !relativePathNeedsActiveProject;
  const browseQuery = useEnvironmentQuery(
    browseAccess.canReadFiles && hasBrowseTarget
      ? filesystemEnvironment.browse({
          environmentId: browseEnvironmentId,
          input: {
            partialPath: browsePath.directoryPath,
            ...(currentProjectCwdForBrowse ? { cwd: currentProjectCwdForBrowse } : {}),
          },
        })
      : null,
  );
  const browseResult = browseQuery.data;
  const isBrowsePending = hasBrowseTarget && (browseAccess.isPending || browseQuery.isPending);
  const browseAccessError =
    hasBrowseTarget && !browseAccess.isPending && !browseAccess.canReadFiles
      ? (browseAccess.error ?? gt`This connection cannot browse host folders.`)
      : null;
  const browseEntries = browseResult?.entries ?? EMPTY_BROWSE_ENTRIES;
  const { visibleEntries: visibleBrowseEntries, exactEntry: exactBrowseEntry } =
    filterFilesystemBrowseEntries(browseEntries, browsePath.filterQuery);

  const prefetchBrowsePath = async (partialPath: string): Promise<void> => {
    if (
      browseEnvironmentId === null ||
      !readEnvironmentScope(browseEnvironmentId, AuthFilesystemReadScope) ||
      !canPreloadBrowsePath(browseEnvironment?.connection.phase)
    ) {
      return;
    }

    await loadBrowsePath({
      environmentId: browseEnvironmentId,
      input: {
        partialPath,
        ...(currentProjectCwdForBrowse ? { cwd: currentProjectCwdForBrowse } : {}),
      },
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates the browse navigation coordinator and an open folder picker when the palette session unmounts
  useEffect(
    () => () => {
      browseNavigation.invalidate();
      folderPickGeneration.current += 1;
    },
    [browseNavigation],
  );

  const openProjectFromSearch = async (project: (typeof projects)[number]) => {
    const group = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`);
    const groupedProjectKeys = group
      ? new Set(
          group.memberProjectRefs.map(
            (projectRef) => `${projectRef.environmentId}:${projectRef.projectId}`,
          ),
        )
      : null;
    // Exclude subagents, delegated tasks, side chats and workflow steps so opening a project lands on a top-level thread.
    const openableThreads = filterSearchableThreads(readVisibleThreadShells()).filter(
      (thread) => thread.settledOverride !== "settled",
    );
    const latestThread = groupedProjectKeys
      ? (sortThreads(
          openableThreads.filter(
            (thread) =>
              thread.archivedAt === null &&
              groupedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`),
          ),
          clientSettings.sidebarThreadSortOrder,
        )[0] ?? null)
      : getLatestThreadForProject(
          openableThreads.filter((thread) => thread.environmentId === project.environmentId),
          project.id,
          clientSettings.sidebarThreadSortOrder,
        );
    if (latestThread) {
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(latestThread.environmentId, latestThread.id)),
      });
      return;
    }

    await handleNewThread(scopeProjectRef(project.environmentId, project.id));
  };

  // Pinning from a row keeps rows in place while the palette is open.
  const projectSearchItems = useOrderWhileOpen(
    buildProjectSearchItems({
      projects: pickerProjects,
      projectGroupByTargetKey,
      runProject: openProjectFromSearch,
      pin: projectPin,
    }),
    rowOrderKey("project"),
    true,
  );

  const openingOrderThreadItems = useOrderWhileOpen(
    (() => {
      const isScratch = (project: CommandPaletteProject) =>
        isScratchProject(project, scratchWorkspaceRootFor(project.environmentId));
      const currentEntry =
        currentProjectId === null
          ? undefined
          : projectPickerEntries.find((entry) => entry.isPreferred);
      const projectItems = buildNewThreadInProjectItems({
        projects: pickerProjects.filter((project) => !isScratch(project)),
        currentProjectKey: currentEntry
          ? `${currentEntry.targetProject.environmentId}:${currentEntry.targetProject.id}`
          : null,
        projectGroupByTargetKey,
        pin: projectPin,
        runProject: async (project) => {
          const group = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`);
          const contextualProjectIsEligible =
            contextualProjectRef !== null &&
            group?.memberProjects.some(
              (member) =>
                member.environmentId === contextualProjectRef.environmentId &&
                member.id === contextualProjectRef.projectId &&
                isPickableProjectMember(member),
            );
          await handleNewThread(
            contextualProjectIsEligible
              ? contextualProjectRef
              : scopeProjectRef(project.environmentId, project.id),
          );
        },
      });
      if (scratchTargetEnvironmentId === null) return projectItems;

      const noProjectIndex = newThreadNoProjectIndex(
        projectPickerEntries.map(({ group, targetProject, isPreferred }) => ({
          isScratch: isScratchProject(
            targetProject,
            scratchWorkspaceRootFor(targetProject.environmentId),
          ),
          pinned: group.pinned,
          isPreferred,
        })),
      );
      return [
        ...projectItems.slice(0, noProjectIndex),
        {
          kind: "action" as const,
          value: NEW_THREAD_NO_PROJECT_VALUE,
          searchTerms: ["no project", "without project", "none"],
          title: gt`No project`,
          icon: <MessageSquareDashedIcon className={ITEM_ICON_CLASS} />,
          shortcutCommand: "chat.newWithoutProject" as const,
          run: () => startScratchThread(scratchTargetEnvironmentId),
        },
        ...projectItems.slice(noProjectIndex),
      ];
    })(),
    rowOrderKey("new-thread-in"),
    true,
  );
  // Root search suggestions copy these numbers; the picker renumbers its shown rows below.
  const projectJumpItems = new Map(
    enumerateCommandPaletteItems(
      openingOrderThreadItems.filter((item) => item.value !== NEW_THREAD_NO_PROJECT_VALUE),
    ).map((item) => [item.value, item] as const),
  );
  const projectThreadItems = openingOrderThreadItems.map(
    (item) => projectJumpItems.get(item.value) ?? item,
  );

  const {
    threadItems: allThreadItems,
    threadMessageItems,
    now: searchNow,
    isSearchPending: isThreadSearchPending,
    isSearchFailed: isThreadSearchFailed,
  } = useCommandPaletteThreadItems({
    activeThread: activeThread ?? null,
    threadSearchQuery,
    hasInteractedWithResults:
      threadSearchQuery.length > 0 && interactedSearchQuery === threadSearchQuery,
  });
  // Recent means used recently: written in or opened, whichever is later. The
  // open thread would always lead that list, so it is left out.
  const activeThreadValue = activeThread
    ? `thread:${activeThread.environmentId}:${activeThread.id}`
    : null;
  const recentThreadItems = allThreadItems
    .filter((item) => item.value !== activeThreadValue)
    .toSorted(
      (left, right) =>
        (right.threadSearch ? threadRecentUse(right.threadSearch) : 0) -
        (left.threadSearch ? threadRecentUse(left.threadSearch) : 0),
    )
    .slice(0, RECENT_THREAD_LIMIT);

  const pushPaletteView = useStableCallback((view: CommandPaletteView): void => {
    viewGeneration.current += 1;
    browseNavigation.invalidate();
    setPendingBrowseItemValue(null);
    dispatchSearch({ type: "push", view });
    highlightClearedRef.current = true;
    setHighlightedItemValue(null);
  });

  const popView = useStableCallback((): void => {
    viewGeneration.current += 1;
    browseNavigation.invalidate();
    setPendingBrowseItemValue(null);
    folderPickGeneration.current += 1;
    setIsNewProjectView(false);
    dispatchSearch({ type: "back" });
    setHighlightedItemValue(null);
  });

  function handleQueryChange(nextQuery: string, source: EventTarget | null): void {
    browseNavigation.invalidate();
    setPendingBrowseItemValue(null);
    clearTypedHighlight();
    const resolvedQuery = canBrowsePaths ? resolvePastedPath(query, nextQuery) : nextQuery;
    // A rewritten paste has no matching offsets, so its caret lands at the end.
    if (
      source instanceof HTMLInputElement &&
      resolvedQuery === nextQuery &&
      (canBrowsePaths && isFilesystemBrowseQuery(resolvedQuery, browseEnvironmentPlatform)) !==
        isBrowsing
    ) {
      remountSelectionRef.current = {
        value: resolvedQuery,
        start: source.selectionStart,
        end: source.selectionEnd,
        direction: source.selectionDirection,
      };
    }
    setQuery(resolvedQuery);
    if (nextQuery === "" && currentView?.initialQuery) {
      popView();
    }
  }

  const runBrowseNavigation = async (
    pendingItemValue: string | null,
    load: () => Promise<void>,
    commit: () => void,
  ): Promise<void> => {
    setPendingBrowseItemValue(pendingItemValue);
    await browseNavigation.run(load, () => {
      setPendingBrowseItemValue(null);
      commit();
    });
  };

  const startAddProjectBrowse = async (pendingItemValue: string): Promise<void> => {
    const initialBrowsePath = getBrowseDirectoryPath(addProjectInitialQuery);
    await runBrowseNavigation(
      pendingItemValue,
      () =>
        initialBrowsePath.length > 0 ? prefetchBrowsePath(initialBrowsePath) : Promise.resolve(),
      () => {
        setIsNewProjectView(false);
        pushPaletteView({
          addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
          groups: [],
          initialQuery: addProjectInitialQuery,
        });
      },
    );
  };

  const newProjectsRoot = browseEnvironment?.serverConfig?.newProjectsRoot ?? null;

  const actionItems: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [];

  if (projects.length > 0) {
    const activeProjectTitle =
      projectPickerEntries.find((entry) => entry.isPreferred)?.group.displayName ??
      currentProject?.title ??
      null;

    if (activeProjectTitle) {
      actionItems.push({
        kind: "action",
        value: "action:new-thread",
        searchTerms: ["new thread", "chat", "create", "draft"],
        title: (
          <T>
            New thread in{" "}
            <span className="font-semibold">
              <Var>{activeProjectTitle}</Var>
            </span>
          </T>
        ),
        searchTitle: gt`New thread in ${{ project: activeProjectTitle }}`,
        icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "chat.newLocal",
        run: async () => {
          await startNewThreadFromContext({
            activeDraftThread,
            activeThread: activeThread ?? undefined,
            defaultProjectRef,
            handleNewThread,
          });
        },
      });
    }

    actionItems.push({
      kind: "submenu",
      value: "action:new-thread-in",
      searchTerms: ["new thread", "project", "pick", "choose", "select"],
      title: gt`New thread in...`,
      icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <SquarePenIcon className={ADDON_ICON_CLASS} />,
      groups: [{ value: NEW_THREAD_IN_GROUP, label: gt`Projects`, items: projectThreadItems }],
    });
  }

  if (scratchTargetEnvironmentId !== null) {
    actionItems.push({
      kind: "action",
      value: "action:new-thread-without-project",
      searchTerms: ["new thread", "no project", "without project", "none", "chat"],
      title: gt`New thread without a project`,
      icon: <MessageSquareDashedIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "chat.newWithoutProject",
      run: () => startScratchThread(scratchTargetEnvironmentId),
    });
  }

  if (activeThreadKey !== null) {
    actionItems.push({
      kind: "action",
      value: "find-current-thread",
      title: gt`Find in current thread`,
      searchTerms: ["find", "search", "messages", "plans"],
      icon: <TextSearchIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "chat.find",
      run: async () => {
        openThreadFind(activeThreadKey);
      },
    });
  }

  if (activeThreadPreviewOpen && previewBridge) {
    actionItems.push({
      kind: "action",
      value: "find-in-browser-page",
      title: gt`Find on page in browser`,
      searchTerms: ["find", "search", "browser", "preview", "page"],
      icon: <TextSearchIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "preview.find",
      shortcutContext: { previewFocus: true },
      run: async () => {
        dispatchPreviewAction("find");
      },
    });
  }

  if (activeThreadReferenceCopyTarget !== null) {
    actionItems.push({
      kind: "action",
      value: "action:copy-thread-reference",
      searchTerms: [...activeThreadReferenceCopyTarget.paletteSearchTerms],
      title: activeThreadReferenceCopyTarget.paletteTitle,
      description: activeThreadReferenceCopyTarget.description,
      icon: <LinkIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "thread.copyReference",
      run: copyActiveThreadReference,
    });
  }

  if (
    activeThreadLinkCopyTarget !== null &&
    activeThreadLinkCopyTarget.value !== activeThreadReferenceCopyTarget?.value
  ) {
    const target = activeThreadLinkCopyTarget;
    actionItems.push({
      kind: "action",
      value: "action:copy-thread-link",
      searchTerms: [...target.paletteSearchTerms],
      title: target.paletteTitle,
      description: target.description,
      icon: <LinkIcon className={ITEM_ICON_CLASS} />,
      run: () => copyActiveReference(target, { notifySuccess: true }),
    });
  }

  if (activeThread != null) {
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    const hasSubagents =
      activeThread.pendingBackgroundTasks.some((task) => task.kind === "subagent") ||
      (activeThread.runningSubagentCount ?? 0) > 0 ||
      activeThreadHasSubagents;
    actionItems.push({
      kind: "action",
      value: "action:open-thread-subagents",
      searchTerms: ["subagents", "agents", "lineage", "children", "panel"],
      title: gt`Show subagents`,
      disabled: !hasSubagents,
      icon: <BotIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        useRightPanelStore.getState().open(threadRef, "subagents");
      },
    });
  }

  if (activeThread !== null) {
    const thread = activeThread;
    actionItems.push({
      kind: "action",
      value: "action:restart-agent-session",
      searchTerms: ["restart", "reset", "reload", "agent", "session", "skills", "plugins", "mcp"],
      title: gt`Restart agent session`,
      icon: <RotateCcwIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        const { environmentId } = thread;
        if (thread.runtime !== null) {
          const stopped = await stopThreadSession({
            environmentId,
            input: { threadId: thread.id },
          });
          if (stopped._tag === "Failure") throw squashAtomCommandFailure(stopped);
        }
        toastManager.add({
          type: "success",
          title: gt`Agent session will restart`,
          description: gt`Your next message restarts the agent. This conversation is kept.`,
        });
        const project = projectByKey.get(`${environmentId}:${thread.projectId}`);
        if (!project) return;
        const refreshed = await refreshProviders({
          environmentId,
          input: {
            instanceId: thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId,
            cwd: thread.worktreePath ?? project.workspaceRoot,
            fresh: true,
          },
        });
        if (refreshed._tag === "Failure") throw squashAtomCommandFailure(refreshed);
      },
    });
  }

  actionItems.push(...currentThreadActionItems);

  actionItems.push({
    kind: "action",
    value: "action:open-file-picker",
    searchTerms: ["go to file", "open file", "file picker", "find file", "quick open"],
    title: gt`Go to file`,
    icon: <FileSearchIcon className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    shortcutCommand: "filePicker.toggle",
    run: async () => {
      openChildSearch("files", { query });
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:search-project-contents",
    searchTerms: ["search project", "find in files", "grep", "content search", "text search"],
    title: gt`Search project contents`,
    icon: <TextSearchIcon className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    shortcutCommand: "projectSearch.toggle",
    run: async () => {
      openChildSearch("content", { query });
    },
  });

  if (startSlots.isOffered) {
    actionItems.push({
      kind: "action",
      value: "action:start-screen",
      searchTerms: [
        "new project",
        "create project",
        "onshape",
        "link",
        "cad",
        "part",
        "assembly",
        "robot",
      ],
      title: gt`New project`,
      icon: <BoxIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/new" });
      },
    });
  }

  if (newProjectsRoot !== null) {
    actionItems.push({
      kind: "action",
      value: "action:new-project",
      searchTerms: ["new project", "create project", "empty", "folder"],
      title: startSlots.isOffered ? gt`New empty folder` : gt`New project`,
      icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
      keepOpen: true,
      run: async () => {
        setIsNewProjectView(true);
        pushPaletteView({
          addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
          groups: [],
        });
      },
    });
  }

  const addProjectAction: CommandPaletteActionItem = {
    kind: "action",
    value: "action:add-project",
    searchTerms: ["add project", "folder", "directory", "browse", "open"],
    title: gt`Add project`,
    icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    run: async () => {
      await startAddProjectBrowse("action:add-project");
    },
  };
  actionItems.push(addProjectAction);

  actionItems.push(changeAppearanceItem);

  for (const direction of [1, -1] as const) {
    const title =
      direction === 1 ? gt`Focus Next Workspace Area` : gt`Focus Previous Workspace Area`;
    actionItems.push({
      kind: "action",
      value: `action:workspace-focus:${direction}`,
      title,
      searchTerms: [title, "accessibility", "navigation", "focus", "F6"],
      icon: <MonitorIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: direction === 1 ? "workspace.focusNext" : "workspace.focusPrevious",
      run: async () => {
        queueWorkspaceFocusFromPalette(direction);
      },
    });
  }

  actionItems.push({
    kind: "action",
    value: "action:settings",
    searchTerms: ["settings", "preferences", "configuration", "keybindings"],
    title: gt`Open settings`,
    icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({ to: "/settings" });
    },
  });

  // Every group, so an archived project's thread still opens its own settings.
  const currentProjectGroup =
    (contextualProjectRef
      ? projectGroups.find((group) =>
          group.memberProjectRefs.some(
            (ref) =>
              ref.environmentId === contextualProjectRef.environmentId &&
              ref.projectId === contextualProjectRef.projectId,
          ),
        )
      : null) ?? null;
  if (currentProjectGroup && canPinProjectGroup(currentProjectGroup)) {
    actionItems.push({
      kind: "action",
      value: "action:project-pin",
      searchTerms: ["pin", "unpin", "project", "favorite"],
      title: currentProjectGroup.pinned ? gt`Unpin project` : gt`Pin project`,
      description: currentProjectGroup.displayName,
      icon: currentProjectGroup.pinned ? (
        <PinOffIcon className={ITEM_ICON_CLASS} />
      ) : (
        <PinIcon className={ITEM_ICON_CLASS} />
      ),
      run: async () => toggleProjectGroupPin(currentProjectGroup),
    });
  }
  const contextualProjectGroup = currentProjectGroup ?? projectGroups[0] ?? null;
  if (contextualProjectGroup) {
    actionItems.push({
      kind: "action",
      value: "action:project-settings",
      searchTerms: ["project", "settings", "name", "icon", "model", "remove"],
      title: gt`Project settings`,
      description: contextualProjectGroup.displayName,
      icon: <FolderIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({
          to: "/projects/$projectKey",
          params: { projectKey: contextualProjectGroup.projectKey },
        });
      },
    });
  }

  const rootGroups = buildRootGroups({ actionItems, recentThreadItems }, messages);
  const activeGroups =
    currentView?.groups[0]?.value === NEW_THREAD_IN_GROUP
      ? [
          {
            value: NEW_THREAD_IN_GROUP,
            label: gt`Projects`,
            // Every project archived and no "No project" home leaves only adding one.
            items: projectThreadItems.length > 0 ? projectThreadItems : [addProjectAction],
          },
        ]
      : currentView?.groups[0]?.value === "appearance"
        ? changeAppearanceItem.groups
        : (currentView?.groups ?? rootGroups);

  const searchedGroups = filterCommandPaletteGroups(
    {
      activeGroups,
      query: deferredQuery,
      isInSubmenu: currentView !== null,
      ...(deferredQuery.trim().length > 0
        ? {
            allOptions: {
              rootGroups,
              nestedItems: buildNestedSearchItems(actionItems, deferredQuery),
            },
          }
        : {}),
      projectSearchItems: projectSearchItems,
      settingsSearchItems,
      threadSearchItems: allThreadItems,
      threadMessageItems,
      now: searchNow,
    },
    messages,
  );
  // Jump shortcuts number the project rows as shown, so a pin cannot move a number to another row.
  const filteredGroups = searchedGroups.map((group) => {
    if (group.value !== NEW_THREAD_IN_GROUP) return group;
    const jumpItems = new Map(
      enumerateCommandPaletteItems(
        group.items.filter(
          (item): item is CommandPaletteActionItem =>
            item.kind === "action" &&
            item.value !== NEW_THREAD_NO_PROJECT_VALUE &&
            item.value !== addProjectAction.value,
        ),
      ).map((item) => [item.value, item] as const),
    );
    return { ...group, items: group.items.map((item) => jumpItems.get(item.value) ?? item) };
  });

  function captureProjectViewCurrent(): () => boolean {
    const palette = useCommandPaletteStore.getState();
    const view = viewGeneration.current;
    return () => useCommandPaletteStore.getState() === palette && viewGeneration.current === view;
  }

  function captureProjectViewClose(): () => void {
    const isCurrent = captureProjectViewCurrent();
    return () => {
      if (isCurrent()) setOpen(false);
    };
  }

  type AddProjectInput = {
    readonly environmentId: EnvironmentId;
    readonly rawCwd: string;
    readonly platform: string;
    readonly currentProjectCwd: string | null;
    /** The native picker returned this physical folder instead of typed text. */
    readonly pathSource?: "typed" | "picked";
  };
  type AddProjectSubmission = {
    readonly isCurrentView: () => boolean;
    claimOpen: () => void;
  };
  // Submitting a folder whose add is still pending reuses that add; a second create
  // would fail on the claimed folder and supersede the add that succeeds.
  const addProjectSubmission = useRef<AddProjectSubmission | null>(null);
  const pendingAddProjects = useRef(new Map<string, AddProjectSubmission>());
  const handleAddProjectForEnvironment = async (
    input: AddProjectInput,
    closeProjectView = captureProjectViewClose(),
  ) => {
    // The trimmed path would name the folder's sibling and open or create the wrong project.
    if (
      input.pathSource === "picked" &&
      isUnrepresentablePickedProjectPath(input.rawCwd, input.platform)
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to add project`,
          description: gt`This folder's name ends in whitespace, which project paths cannot keep. Rename the folder, then choose it again.`,
        }),
      );
      return;
    }

    const key = `${input.environmentId}\0${resolveProjectPathForDispatch(
      input.rawCwd,
      input.currentProjectCwd,
      input.platform,
    )}`;
    const pending = pendingAddProjects.current.get(key);
    if (pending?.isCurrentView()) {
      addProjectSubmission.current = pending;
      pending.claimOpen();
      return;
    }
    const submission: AddProjectSubmission = {
      isCurrentView: captureProjectViewCurrent(),
      claimOpen: () => {},
    };
    pendingAddProjects.current.set(key, submission);
    addProjectSubmission.current = submission;
    const isLatest = () => addProjectSubmission.current === submission;
    try {
      await addProjectForEnvironment(
        input,
        () => {
          if (isLatest()) closeProjectView();
        },
        (claimOpen) => {
          submission.claimOpen = claimOpen;
        },
      );
    } finally {
      if (pendingAddProjects.current.get(key) === submission) {
        pendingAddProjects.current.delete(key);
      }
      if (isLatest()) addProjectSubmission.current = null;
    }
  };
  const addProjectForEnvironment = async (
    input: AddProjectInput,
    closeProjectView: () => void,
    onProjectOpen: (claim: () => void) => void,
  ) => {
    const environment = environments.find(
      (candidate) => candidate.environmentId === input.environmentId,
    );
    if (!canCreateProjectInEnvironment(environment?.connection.phase)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to add project`,
          description: gt`Cadsense Weaver is still connecting. Try again in a moment.`,
        }),
      );
      return;
    }
    const rawCwd = input.rawCwd;

    if (isUnsupportedWindowsProjectPath(rawCwd.trim(), input.platform)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to add project`,
          description: gt`Windows-style paths are only supported on Windows.`,
        }),
      );
      return;
    }

    if (isExplicitRelativeProjectPath(rawCwd.trim()) && !input.currentProjectCwd) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to add project`,
          description: gt`Relative paths require an active project.`,
        }),
      );
      return;
    }

    const cwd = resolveProjectPathForDispatch(rawCwd, input.currentProjectCwd, input.platform);
    if (cwd.length === 0) return;

    const existing = findProjectByPath(
      projects.filter((project) => project.environmentId === input.environmentId),
      cwd,
    );
    if (existing) {
      // Adding an archived project's folder again brings the project back.
      if (existing.archivedAt != null) {
        void updateProject({
          environmentId: existing.environmentId,
          input: { projectId: existing.id, archived: false },
        }).then((result) =>
          reportProjectFailure(gt`Failed to unarchive project`, result, messages),
        );
      }
      if (await moveDraftToAddedProject(existing, router.latestLocation.pathname)) {
        closeProjectView();
        return;
      }
      const latestThread = getLatestThreadForProject(
        filterSearchableThreads(readVisibleThreadShells()).filter(
          (thread) => thread.environmentId === existing.environmentId,
        ),
        existing.id,
        clientSettings.sidebarThreadSortOrder,
      );
      if (latestThread && latestThread.settledOverride !== "settled") {
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(
            scopeThreadRef(latestThread.environmentId, latestThread.id),
          ),
        });
      } else {
        const navigationResult = await settlePromise(() =>
          handleNewThread(scopeProjectRef(existing.environmentId, existing.id)),
        );
        if (navigationResult._tag === "Failure") {
          const error = squashAtomCommandFailure(navigationResult);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Failed to open project`,
              description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
            }),
          );
          return;
        }
      }
      closeProjectView();
      return;
    }

    if (!readEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Cannot add project`,
          description: gt`This connection cannot add projects.`,
        }),
      );
      return;
    }
    using projectOpen = captureProjectOpen();
    onProjectOpen(projectOpen.claim);
    const projectId = newProjectId();
    const createResult = await createProject({
      environmentId: input.environmentId,
      input: {
        projectId,
        title: inferProjectTitleFromPath(cwd),
        workspaceRoot: cwd,
        createWorkspaceRootIfMissing: true,
        defaultModelSelection: null,
      },
    });
    if (createResult._tag === "Failure") {
      if (!isAtomCommandInterrupted(createResult)) {
        const error = squashAtomCommandFailure(createResult);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to add project`,
            description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          }),
        );
      }
      return;
    }

    const navigationResult = await settlePromise(() =>
      openAddedProject(
        scopeProjectRef(input.environmentId, projectId),
        createResult.value,
        projectOpen,
      ),
    );
    if (navigationResult._tag === "Failure") {
      const error = squashAtomCommandFailure(navigationResult);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to add project`,
          description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
        }),
      );
      return;
    }
    closeProjectView();
  };

  const submitBrowseFolder = async (
    rawCwd: string,
    closeProjectView?: () => void,
    pathSource: "typed" | "picked" = "typed",
  ) => {
    if (!browseEnvironmentId) return;
    if (workspaceFolder !== null) {
      if (workspaceFolderSubmitting.current || !rawCwd.trim()) return;
      const path = resolveProjectPathForDispatch(
        rawCwd,
        currentProjectCwdForBrowse,
        browseEnvironmentPlatform,
      );
      if (path.length === 0) return;
      const close = closeProjectView ?? captureProjectViewClose();
      const isCurrent = captureProjectViewCurrent();
      workspaceFolderSubmitting.current = true;
      setWorkspaceFolderPending(true);
      setWorkspaceFolderError(null);
      const result = await moveWorkspace({
        environmentId: workspaceFolder.thread.environmentId,
        input: {
          threadId: workspaceFolder.thread.threadId,
          target: { type: workspaceFolder.mode, path },
        },
      });
      workspaceFolderSubmitting.current = false;
      setWorkspaceFolderPending(false);
      if (result._tag === "Failure") {
        const message =
          thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not change the workspace.`;
        if (isCurrent()) {
          setWorkspaceFolderError(message);
        } else {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Could not change the workspace.`,
              description: message,
            }),
          );
        }
        return;
      }
      toastManager.add({
        type: "success",
        title:
          workspaceFolder.mode === "project-directory"
            ? gt`Project folder updated`
            : gt`Thread workspace updated`,
      });
      close();
      return;
    }
    await handleAddProjectForEnvironment(
      {
        environmentId: browseEnvironmentId,
        rawCwd,
        platform: browseEnvironmentPlatform,
        currentProjectCwd: currentProjectCwdForBrowse,
        pathSource,
      },
      closeProjectView,
    );
  };

  const newProjectName = query.trim();
  const newProjectPath =
    isNewProjectView && newProjectsRoot !== null
      ? getNewProjectPathPreview(newProjectsRoot, newProjectName)
      : null;
  const canSubmitNewProject =
    newProjectPath !== null &&
    newProjectName.length > 0 &&
    canCreateProject &&
    canCreateProjectInEnvironment(browseEnvironment?.connection.phase);
  const submitNewProject = async (): Promise<void> => {
    if (browseEnvironmentId === null || !canSubmitNewProject || newProjectSubmitting.current)
      return;
    const closeProjectView = captureProjectViewClose();
    using projectOpen = captureProjectOpen();
    newProjectSubmitting.current = true;
    const created = await createNewProject({
      environmentId: browseEnvironmentId,
      input: { name: newProjectName },
    });
    newProjectSubmitting.current = false;
    if (created._tag === "Failure") {
      if (!isAtomCommandInterrupted(created)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not create the project`,
            description:
              thrownErrorMessage(squashAtomCommandFailure(created), messages) ??
              gt`An error occurred.`,
          }),
        );
      }
      return;
    }
    closeProjectView();
    // Wait for the stored project path; drafts use it as their key.
    const projectRef = scopeProjectRef(browseEnvironmentId, created.value.projectId);
    const project = await waitForProject(projectRef).catch(() => null);
    const opened = await settlePromise(() => openSyncedProject(projectRef, project, projectOpen));
    if (opened._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to open project`,
          description:
            thrownErrorMessage(squashAtomCommandFailure(opened), messages) ??
            gt`An error occurred.`,
        }),
      );
    }
  };

  const browseTo = async (name: string): Promise<void> => {
    const nextQuery = appendBrowsePathSegment(browsePath.directoryPath, name);
    const entry = visibleBrowseEntries.find((candidate) => candidate.name === name);
    await runBrowseNavigation(
      entry ? `browse:${entry.fullPath}` : null,
      () => prefetchBrowsePath(getBrowseDirectoryPath(nextQuery)),
      () => {
        setHighlightedItemValue(null);
        setQuery(nextQuery);
        setBrowseGeneration((generation) => generation + 1);
      },
    );
  };

  const browseUp = async (): Promise<void> => {
    const parentPath = browsePath.parentPath;
    if (parentPath === null) {
      return;
    }

    await runBrowseNavigation(
      "browse:up",
      () => prefetchBrowsePath(parentPath),
      () => {
        setHighlightedItemValue(null);
        setQuery(parentPath);
        setBrowseGeneration((generation) => generation + 1);
      },
    );
  };

  const resolvedAddProjectPath = hasTrailingPathSeparator(query)
    ? (browseResult?.parentPath ?? query.trim())
    : (exactBrowseEntry?.fullPath ?? query.trim());

  const canBrowseUp = !relativePathNeedsActiveProject && browsePath.canBrowseUp;

  const browseGroups = buildBrowseGroups(
    {
      browseEntries: visibleBrowseEntries,
      browseQuery: query,
      canBrowseUp,
      upIcon: <CornerLeftUpIcon className={ITEM_ICON_CLASS} />,
      directoryIcon: <FolderIcon className={ITEM_ICON_CLASS} />,
      browseUp,
      browseTo,
    },
    messages,
  );
  const newProjectGroups: CommandPaletteView["groups"] = [
    {
      value: "new-project-existing",
      label: "",
      items: [
        {
          kind: "action",
          value: "new-project:existing",
          searchTerms: [],
          title: gt`Add existing project`,
          description: gt`Open a folder on this computer`,
          icon: <FolderIcon className={ITEM_ICON_CLASS} />,
          titleTrailingContent: (
            <ChevronRightIcon className="-me-0.5 ms-auto size-4 shrink-0 text-muted-foreground/70" />
          ),
          keepOpen: true,
          run: async () => {
            popView();
            await startAddProjectBrowse("new-project:existing");
          },
        },
      ],
    },
  ];

  let displayedGroups: CommandPaletteView["groups"] = filteredGroups;
  if (isNewProjectView) {
    displayedGroups = newProjectGroups;
  } else if (isBrowsing || workspaceFolder !== null) {
    displayedGroups = isBrowsing && !relativePathNeedsActiveProject ? browseGroups : [];
  }
  if (startLink !== null) {
    const openLink: CommandPaletteView["groups"][number] = {
      value: "onshape-link",
      label: gt`Projects`,
      items: [
        {
          kind: "action",
          value: "action:onshape-link",
          searchTerms: [startLink],
          title: gt`Open this Onshape link in a project`,
          icon: <BoxIcon className={ITEM_ICON_CLASS} />,
          run: async () => {
            await openStartLink(startLink);
          },
        },
      ],
    };
    // A search for a link can also be for the thread it was sent in.
    displayedGroups = isAddProjectView ? [openLink] : [openLink, ...displayedGroups];
  }
  const resultRows = buildCommandPaletteRows(displayedGroups);
  const autoHighlightsFirstRow = !isBrowsing && !isNewProjectView;

  const inputPlaceholder =
    workspaceFolder !== null
      ? gt`Choose a workspace folder`
      : isNewProjectView
        ? gt`Project name`
        : getCommandPaletteInputPlaceholder(paletteMode, messages);
  const isSubmenu = paletteMode === "submenu" || paletteMode === "submenu-browse";
  const handleSubmenuEscape = useStableCallback((): boolean => {
    if (!isSubmenu) return false;
    popView();
    return true;
  });
  useImperativeHandle(props.submenuEscapeRef, () => handleSubmenuEscape, [handleSubmenuEscape]);
  const hasHighlightedBrowseItem = highlightedItemValue?.startsWith("browse:") ?? false;
  const canSubmitBrowsePath =
    isBrowsing &&
    !relativePathNeedsActiveProject &&
    canCreateProject &&
    (workspaceFolder === null || (!workspaceFolderPending && query.trim().length > 0)) &&
    canCreateProjectInEnvironment(browseEnvironment?.connection.phase);
  const willCreateProjectPath =
    workspaceFolder === null &&
    canSubmitBrowsePath &&
    !isBrowsePending &&
    browseAccessError === null &&
    query.trim().length > 0 &&
    !hasHighlightedBrowseItem &&
    (hasTrailingPathSeparator(query) ? !browseResult : exactBrowseEntry === null);
  const useMetaForMod = isMacPlatform(navigator.platform);
  const submitModifierLabel = useMetaForMod ? "\u2318" : "Ctrl";
  const submitActionLabel =
    workspaceFolder !== null ? gt`Use folder` : willCreateProjectPath ? gt`Create & Add` : gt`Add`;
  const addShortcutLabel = hasHighlightedBrowseItem ? `${submitModifierLabel} Enter` : "Enter";
  const hasHighlightedNewProjectItem = isNewProjectView && highlightedItemValue !== null;
  const createShortcutLabel = hasHighlightedNewProjectItem
    ? `${submitModifierLabel} Enter`
    : "Enter";
  const fileManagerName = getLocalFileManagerName(navigator.platform, messages);
  const canOpenProjectFromFileManager =
    isBrowsing && browseEnvironmentId !== null && window.desktopBridge !== undefined;
  const fileManagerInitialPath = (() => {
    if (!canOpenProjectFromFileManager) {
      return undefined;
    }

    const trimmedQuery = query.trim();
    if (trimmedQuery.length === 0) {
      return undefined;
    }

    const initialPath = hasTrailingPathSeparator(query)
      ? (browseResult?.parentPath ?? trimmedQuery)
      : browseDirectoryPath || trimmedQuery;

    const resolvedPath = resolveProjectPathForDispatch(
      initialPath,
      currentProjectCwdForBrowse,
      browseEnvironmentPlatform,
    );
    return resolvedPath.length > 0 ? resolvedPath : undefined;
  })();

  function isPrimaryModifierPressed(event: KeyboardEvent<HTMLInputElement>): boolean {
    return useMetaForMod ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) {
      // Confirming an IME candidate must not submit a path or select a row.
      (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
      return;
    }

    const command = resolveShortcutCommand(event, keybindings, {
      platform: navigator.platform,
      context: { modelPickerOpen: false, editableFocus: true },
    });
    if (command === "thread.pin") {
      const highlightedItem = findHighlightedCommandPaletteItem(
        displayedGroups,
        highlightedItemValue ??
          (autoHighlightsFirstRow ? (resultRows.itemValues[0] ?? null) : null),
      );
      if (highlightedItem?.kind === "action" && highlightedItem.pin) {
        event.preventDefault();
        event.stopPropagation();
        highlightedItem.pin.toggle();
        return;
      }
    }
    // Global new-thread handlers ignore shortcuts while the palette is open.
    const isJump = threadJumpIndexFromCommand(command ?? "") !== null;
    const isNewThread =
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229 &&
      (command === "chat.new" ||
        command === "chat.newLocal" ||
        command === "chat.newWithoutProject");
    const matchingItem =
      isJump || isNewThread
        ? displayedGroups
            // A setting row only shows its keybinding; pressing those keys never opens the setting.
            .flatMap((group) => (group.value === "settings-search" ? [] : group.items))
            .find((item) => item.shortcutCommand === command)
        : undefined;
    if (isJump || matchingItem) {
      (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
      event.preventDefault();
      event.stopPropagation();
      if (matchingItem) {
        executeItem(matchingItem);
      }
      return;
    }
    if (command === "thread.copyReference") {
      event.preventDefault();
      event.stopPropagation();
      if (activeThreadReferenceCopyTarget === null) return;
      setOpen(false);
      void copyActiveThreadReference();
      return;
    }
    // ChatView ignores shortcuts while the palette is open, so intercept find here.
    if (command === "chat.find" && activeThreadKey !== null && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      openThreadFind(activeThreadKey);
      return;
    }

    if (
      isNewProjectView &&
      event.key === "Enter" &&
      (!hasHighlightedNewProjectItem || isPrimaryModifierPressed(event)) &&
      // Enter that confirms an IME composition is part of typing the name.
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      // Base UI would otherwise also click the highlighted row.
      (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
      event.preventDefault();
      void submitNewProject();
      return;
    }

    const shouldSubmitBrowsePath =
      canSubmitBrowsePath &&
      event.key === "Enter" &&
      (!hasHighlightedBrowseItem || isPrimaryModifierPressed(event));

    if (shouldSubmitBrowsePath) {
      event.preventDefault();
      void submitBrowseFolder(resolvedAddProjectPath);
      return;
    }

    if (event.shiftKey && (event.key === "Home" || event.key === "End")) {
      // Base UI's list navigation would cancel these; they extend the text selection.
      (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
      return;
    }

    if (event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;

    if (
      event.key === "Backspace" &&
      query === "" &&
      isSubmenu &&
      !event.repeat &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      popView();
      return;
    }

    if (event.key === "Tab" && isBrowsing && !relativePathNeedsActiveProject) {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      const claimTab = () => {
        (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
        event.preventDefault();
      };
      if (highlightedItemValue === "browse:up") {
        claimTab();
        void browseUp();
        return;
      }
      const highlightedEntry = visibleBrowseEntries.find(
        (entry) => `browse:${entry.fullPath}` === highlightedItemValue,
      );
      const completion = highlightedEntry
        ? { name: highlightedEntry.name, isComplete: true }
        : getFilesystemBrowseTabCompletion(visibleBrowseEntries, browsePath.filterQuery);
      if (completion?.isComplete) {
        claimTab();
        void browseTo(completion.name);
      } else if (completion) {
        claimTab();
        setHighlightedItemValue(null);
        setQuery(`${browsePath.directoryPath}${completion.name}`);
      } else if (isBrowsePending) {
        // Nothing to complete yet; keep Tab so a fast typist is not thrown out while entries load.
        claimTab();
      }
      return;
    }

    const firstItemValue = autoHighlightsFirstRow ? resultRows.itemValues[0] : undefined;
    if (
      event.key === "ArrowDown" &&
      highlightClearedRef.current &&
      firstItemValue &&
      !event.nativeEvent.isComposing
    ) {
      (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
      event.preventDefault();
      highlightClearedRef.current = false;
      setHighlightedItemValue(firstItemValue);
      if (threadSearchQuery.length > 0) {
        setInteractedSearchQuery(threadSearchQuery);
      }
      scrollCommandPaletteRowIntoView(
        resultListRef.current,
        resultRows.rowIndexByItemIndex[0] ?? 0,
        true,
      );
      return;
    }

    // Virtualization may unmount the highlighted row; handle Enter directly instead of Base UI's click.
    if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      const highlightedItem = findHighlightedCommandPaletteItem(
        displayedGroups,
        highlightedItemValue ?? firstItemValue ?? null,
      );
      if (highlightedItem) {
        (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
        event.preventDefault();
        event.stopPropagation();
        executeItem(highlightedItem);
      }
    }
  }

  function executeItem(item: CommandPaletteActionItem | CommandPaletteSubmenuItem): void {
    if (item.disabled) {
      return;
    }

    if (item.kind === "submenu") {
      pushPaletteView(item);
      return;
    }

    if (!item.keepOpen) {
      setOpen(false);
    }

    void item.run().catch((error: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Unable to run command`,
          description: thrownErrorMessage(error, messages) ?? gt`An unexpected error occurred.`,
        }),
      );
    });
  }

  const handleOpenProjectFromFileManager = async () => {
    if (!canOpenProjectFromFileManager || isPickingProjectFolder) {
      return;
    }
    const api = readLocalApi();
    if (!api) {
      return;
    }

    const closeProjectView = captureProjectViewClose();
    const pickGeneration = folderPickGeneration.current;
    setIsPickingProjectFolder(true);
    const picked = await settlePromise(() =>
      api.dialogs.pickFolder(
        fileManagerInitialPath ? { initialPath: fileManagerInitialPath } : undefined,
      ),
    );
    setIsPickingProjectFolder(false);
    const pickedPath = picked._tag === "Success" ? picked.value : null;
    if (!pickedPath || folderPickGeneration.current !== pickGeneration) return;
    await submitBrowseFolder(pickedPath, closeProjectView, "picked");
  };

  const submitButtonId = useId();
  const browseSubmitLabel = canCreateProject
    ? `${submitActionLabel} (${addShortcutLabel})`
    : workspaceFolder !== null
      ? gt`This connection cannot change threads.`
      : gt`This connection cannot add projects.`;
  const inputAccessory = isNewProjectView ? (
    <CommandPaletteSubmitButton
      id={submitButtonId}
      label={gt`Create`}
      shortcutLabel={createShortcutLabel}
      ariaLabel={gt`Create (${{ shortcut: createShortcutLabel }})`}
      tooltip={gt`Create (${{ shortcut: createShortcutLabel }})`}
      disabled={!canSubmitNewProject}
      onSubmit={() => {
        void submitNewProject();
      }}
    />
  ) : isBrowsing ? (
    <CommandPaletteSubmitButton
      id={submitButtonId}
      label={workspaceFolderPending ? gt`Saving…` : submitActionLabel}
      shortcutLabel={addShortcutLabel}
      ariaLabel={browseSubmitLabel}
      tooltip={browseSubmitLabel}
      disabled={
        !canCreateProject ||
        !canCreateProjectInEnvironment(browseEnvironment?.connection.phase) ||
        relativePathNeedsActiveProject ||
        (workspaceFolder !== null && !canSubmitBrowsePath)
      }
      onSubmit={() => {
        if (relativePathNeedsActiveProject) {
          return;
        }
        void submitBrowseFolder(resolvedAddProjectPath);
      }}
    />
  ) : null;

  const footerActionLabel = isNewProjectView
    ? highlightedItemValue === null
      ? gt`Create`
      : gt`Select`
    : !canSubmitBrowsePath || hasHighlightedBrowseItem
      ? gt`Select`
      : undefined;

  const footerTrailing = canOpenProjectFromFileManager ? (
    <CommandFooterAction
      disabled={isPickingProjectFolder || workspaceFolderPending}
      onClick={() => {
        void handleOpenProjectFromFileManager();
      }}
    >
      {gt`Open in ${{ app: fileManagerName }}`}
    </CommandFooterAction>
  ) : isThreadSearchPending && !isBrowsing && resultRows.rows.length > 0 ? (
    // In the footer, so the list keeps its height while message results may
    // still arrive below it.
    <span className="text-muted-foreground text-xs">
      <T>Searching messages…</T>
    </span>
  ) : null;

  return (
    <CommandPaletteContent
      key={`${viewStack.length}-${browseGeneration}-${isBrowsing}-${isNewProjectView}`}
      aria-label={gt`Command palette`}
      autoHighlight={autoHighlightsFirstRow ? "always" : false}
      footerActionLabel={footerActionLabel}
      footerTrailing={footerTrailing}
      inputAccessory={inputAccessory}
      inputProps={{
        className:
          hasHighlightedNewProjectItem || workspaceFolder !== null
            ? "*:data-[slot=autocomplete-input]:pe-38!"
            : isNewProjectView
              ? "*:data-[slot=autocomplete-input]:pe-32!"
              : isBrowsing
                ? browseInputEndPaddingClass({
                    willCreateProjectPath,
                    hasHighlightedBrowseItem,
                  })
                : undefined,
        placeholder: inputPlaceholder,
        "aria-describedby": inputAccessory ? submitButtonId : undefined,
        ...(isSubmenu
          ? {
              startAddon: (
                <button
                  type="button"
                  className="flex cursor-pointer items-center"
                  aria-label={gt`Back`}
                  onClick={popView}
                >
                  <ArrowLeftIcon />
                </button>
              ),
            }
          : isBrowsing
            ? { startAddon: workspaceFolder === null ? <FolderPlusIcon /> : <FolderIcon /> }
            : {}),
        onKeyDown: handleKeyDown,
      }}
      mode="none"
      items={resultRows.itemValues}
      virtualized
      onItemHighlighted={(value, eventDetails) => {
        if (eventDetails.reason === "none" && highlightClearedRef.current) return;
        highlightClearedRef.current = false;
        setHighlightedItemValue(typeof value === "string" ? value : null);
        if (
          (eventDetails.reason === "keyboard" || eventDetails.reason === "pointer") &&
          threadSearchQuery.length > 0
        ) {
          setInteractedSearchQuery(threadSearchQuery);
        }
        const rowIndex = resultRows.rowIndexByItemIndex[eventDetails.index];
        if (eventDetails.reason === "keyboard" && rowIndex !== undefined) {
          scrollCommandPaletteRowIntoView(
            resultListRef.current,
            rowIndex,
            eventDetails.index === 0,
          );
        }
      }}
      onValueChange={(nextQuery, { event }) => handleQueryChange(nextQuery, event.target)}
      pendingSelectionRef={remountSelectionRef}
      escapeLabel={isSubmenu ? gt`Back` : undefined}
      showBackHint={isSubmenu}
      value={query}
    >
      {newProjectPath !== null ? (
        <NewProjectSummary
          name={newProjectName}
          path={newProjectName.length > 0 ? newProjectPath : newProjectsRoot}
        />
      ) : null}
      {workspaceFolderError ? (
        <div role="alert" className="px-4 py-3 text-sm text-destructive">
          {workspaceFolderError}
        </div>
      ) : null}
      {browseAccessError ? (
        <div role="alert" className="px-4 py-3 text-sm text-muted-foreground">
          {browseAccessError}
        </div>
      ) : isBrowsePending && browseResult === null ? (
        <div role="status" className="px-4 py-3 text-sm text-muted-foreground">
          <T>Loading folders...</T>
        </div>
      ) : null}
      <CommandPaletteVirtualizedResults
        rows={resultRows.rows}
        listRef={resultListRef}
        highlightedItemValue={highlightedItemValue}
        pendingItemValue={pendingBrowseItemValue}
        isActionsOnly={isActionsOnly}
        keybindings={keybindings}
        onExecuteItem={executeItem}
        {...(relativePathNeedsActiveProject
          ? { emptyStateMessage: gt`Relative paths require an active project.` }
          : willCreateProjectPath
            ? {
                emptyStateMessage: gt`Press Enter to create this folder and add it as a project.`,
              }
            : isThreadSearchPending
              ? { emptyStateMessage: gt`Searching thread messages…` }
              : isThreadSearchFailed
                ? { emptyStateMessage: gt`Couldn't search thread messages.` }
                : {})}
      />
    </CommandPaletteContent>
  );
}
