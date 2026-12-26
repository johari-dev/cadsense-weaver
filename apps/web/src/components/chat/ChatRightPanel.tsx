import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { CadAssemblyStatus, CadLocalCopyStatus, ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";

import { previewRuntimeTabId } from "../../browser/previewRuntimeTabId";
import { cadEnvironment } from "../../cad/panel/cadEnvironment";
import { useRobotOrPart } from "../../cad/panel/robotOrPart";
import { useComposerDraftStore } from "../../composerDraftStore";
import { usePreviewPanelInlineSize } from "../../hooks/usePreviewPanelInlineSize";
import { useThreadPreviewState } from "../../previewStateStore";
import { RightPanelSheet } from "../RightPanelSheet";
import { RightPanelTabs, type RightPanelTabsProps } from "../RightPanelTabs";

type ChatRightPanelProps = Omit<
  RightPanelTabsProps,
  | "mode"
  | "inlineSize"
  | "maximized"
  | "previewSessions"
  | "partStudioName"
  | "desktopByTabId"
  | "previewRuntimeTabId"
  | "widthStorageKey"
> & {
  readonly threadRef: ScopedThreadRef;
  readonly sheet: boolean;
  readonly maximized: boolean;
  readonly workspaceLayoutElement: HTMLElement | null;
  readonly widthStorageKey: string | undefined;
  readonly sheetAnimationDurationMs: number;
  readonly onCloseSheet: () => void;
};

const NO_LOCAL_COPY = Atom.make(AsyncResult.initial<CadLocalCopyStatus>());
const NO_ASSEMBLY = Atom.make(AsyncResult.initial<CadAssemblyStatus | null>());
const copyOf = (localCopy: AsyncResult.AsyncResult<CadLocalCopyStatus, unknown>) =>
  AsyncResult.getOrElse(localCopy, () => null)?.copy ?? null;
const assemblyOf = (assembly: AsyncResult.AsyncResult<CadAssemblyStatus | null, unknown>) =>
  AsyncResult.getOrElse(assembly, () => null);

/**
 * The right panel, inline beside the chat column or as a sheet on narrow
 * layouts. Resize drag width and browser preview session state live here rather
 * than in ChatView so frequent updates stay localized to the panel.
 */
export function ChatRightPanel(props: ChatRightPanelProps) {
  const {
    threadRef,
    sheet,
    workspaceLayoutElement,
    widthStorageKey,
    sheetAnimationDurationMs,
    onCloseSheet,
    maximized,
    layoutControls,
    ...tabs
  } = props;
  const inlineSize = usePreviewPanelInlineSize({
    container: workspaceLayoutElement,
    widthStorageKey,
  });
  const previewState = useThreadPreviewState(threadRef);
  const { environmentId, threadId } = threadRef;
  const hasCad = tabs.surfaces.some(({ kind }) => kind === "cad");
  const target = { environmentId, input: { threadId } };
  const copy = useAtomValue(hasCad ? cadEnvironment.localCopy(target) : NO_LOCAL_COPY, copyOf);
  const assembly = useAtomValue(hasCad ? cadEnvironment.assembly(target) : NO_ASSEMBLY, assemblyOf);
  const robot = useRobotOrPart(threadRef).robotOnScreen(assembly, copy);
  const partStudioName = robot?.name ?? copy?.onshape?.name ?? null;
  const hasWork = assembly !== null || copy?.onshape != null || (copy?.operationCount ?? 0) > 0;
  const cadName = assembly?.name ?? copy?.onshape?.name ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the part is on the server, and a chat without a message is only here: without this it would count as empty and be dropped
  useEffect(() => {
    if (!hasWork) return;
    useComposerDraftStore
      .getState()
      .setDraftCad(scopeThreadRef(environmentId, threadId), { name: cadName });
  }, [hasWork, cadName, environmentId, threadId]);
  const resolvePreviewRuntimeTabId = (tabId: string) =>
    previewRuntimeTabId(threadRef, previewState.serverEpoch, tabId);
  if (!sheet) {
    return (
      <RightPanelTabs
        {...tabs}
        mode="inline"
        maximized={maximized}
        inlineSize={inlineSize}
        previewSessions={previewState.sessions}
        partStudioName={partStudioName}
        desktopByTabId={previewState.desktopByTabId}
        previewRuntimeTabId={resolvePreviewRuntimeTabId}
      />
    );
  }
  return (
    <RightPanelSheet
      animationDurationMs={sheetAnimationDurationMs}
      open={tabs.open === true}
      onClose={onCloseSheet}
    >
      <RightPanelTabs
        {...tabs}
        mode="sheet"
        inlineSize={inlineSize}
        layoutControls={layoutControls}
        previewSessions={previewState.sessions}
        partStudioName={partStudioName}
        desktopByTabId={previewState.desktopByTabId}
        previewRuntimeTabId={resolvePreviewRuntimeTabId}
      />
    </RightPanelSheet>
  );
}
