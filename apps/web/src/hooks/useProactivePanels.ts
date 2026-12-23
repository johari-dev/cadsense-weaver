import type { RunId, ScopedThreadRef } from "@t3tools/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { sideThreadComposer, sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import { useEffect, useRef } from "react";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { readThreadShell } from "../state/entities";
import { isThreadPoppedOut } from "../threadPopoutStore";
import {
  observeProactivePanelUserChoice,
  resolveProactiveSubagentsOfferRevision,
  shouldOpenProactiveSubagents,
} from "../components/ChatView.logic";

/**
 * Opens the right panel on its own when the thread starts new subagents. A panel the user opened
 * or closed since wins; see observeProactivePanelUserChoice.
 */
export function useProactivePanels(input: {
  // Null for drafts and while the thread is unavailable.
  readonly threadRef: ScopedThreadRef | null;
  readonly enabled: boolean;
  /** The thread is in its own window, which shows no side chat or subagent tabs. */
  readonly poppedOut: boolean;
  readonly settingsHydrated: boolean;
  readonly threadDetailLoading: boolean;
  readonly runningTurnId: RunId | null;
  readonly subagentsKey: string | null;
  readonly activeSubagentsKey: string | null;
}) {
  const {
    threadRef,
    enabled: proactivePanelsEnabled,
    poppedOut,
    settingsHydrated: clientSettingsHydrated,
    threadDetailLoading,
    runningTurnId: activeRunningTurnId,
    subagentsKey: proactiveSubagentsKey,
    activeSubagentsKey: proactiveActiveSubagentsKey,
  } = input;
  const proactivePanelObservationRef = useRef<ReturnType<
    typeof observeProactivePanelUserChoice
  > | null>(null);
  const threadKey = threadRef ? scopedThreadKey(threadRef) : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens proactive surfaces in the right panel store as runs and subagents change
  useEffect(() => {
    if (threadKey === null || threadRef === null) {
      proactivePanelObservationRef.current = null;
      return;
    }
    const panels = useRightPanelStore.getState();
    const observation = observeProactivePanelUserChoice(proactivePanelObservationRef.current, {
      threadKey: threadKey,
      runningTurnId: activeRunningTurnId,
      userActionRevision: panels.getUserActionRevision(threadRef),
    });
    proactivePanelObservationRef.current = observation;
    if (!clientSettingsHydrated) return;
    const { subagentsKey: previousSubagentsKey, userActionRevision } = observation;
    // Transient shell keys must not preempt the thread's own ids while its detail loads.
    if (proactivePanelsEnabled && threadDetailLoading) return;
    proactivePanelObservationRef.current = {
      ...observation,
      subagentsKey: proactiveSubagentsKey,
    };
    if (
      proactivePanelsEnabled &&
      proactiveSubagentsKey !== null &&
      shouldOpenProactiveSubagents(previousSubagentsKey, proactiveSubagentsKey)
    ) {
      const openSurface = selectActiveRightPanelSurface(panels.byThreadKey, threadRef);
      // A newly spawned active subagent reopens a closed panel mid-turn without stealing focus from an open tab.
      const subagentsOfferRevision = resolveProactiveSubagentsOfferRevision({
        previousSubagentsKey,
        nextSubagentsKey: proactiveSubagentsKey,
        activeSubagentsKey: proactiveActiveSubagentsKey,
        panelIsOpen: openSurface !== null,
        observedUserActionRevision: userActionRevision,
        currentUserActionRevision: panels.getUserActionRevision(threadRef),
      });
      const activeChildRef =
        openSurface?.kind === "thread"
          ? scopeThreadRef(threadRef.environmentId, openSurface.threadId)
          : null;
      const activeThreadKind =
        activeChildRef === null
          ? null
          : sideThreadKindOf(readThreadShell(activeChildRef)?.source ?? null);
      panels.openProactive(
        threadRef,
        {
          kind: "subagents",
          key: proactiveSubagentsKey,
          // A pop-out shows no conversation tabs, and a child in its own window leaves a placeholder here.
          activeThreadYields:
            poppedOut ||
            (activeChildRef !== null && isThreadPoppedOut(activeChildRef)) ||
            (activeThreadKind !== null && sideThreadComposer(activeThreadKind) === "read-only"),
        },
        subagentsOfferRevision,
      );
    }
  }, [
    activeRunningTurnId,
    clientSettingsHydrated,
    poppedOut,
    proactiveActiveSubagentsKey,
    proactivePanelsEnabled,
    proactiveSubagentsKey,
    threadDetailLoading,
    threadKey,
    threadRef,
  ]);
}
