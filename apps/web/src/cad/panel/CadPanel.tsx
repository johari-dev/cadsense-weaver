import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type CadAssembly,
  type CadBatch,
  type CadBatchId,
  type CadDraft,
  type CadLocalCopyStatus,
  type CadLocalResult,
  type CadLocalRebuild,
  type CadMilestone,
  type CadMilestoneId,
  type CadModelSource,
  type CadPlacing,
  type CadRequestState,
  type CadSizeEstimate,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, FileDiffIcon, PlusIcon } from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Button } from "../../components/ui/button";
import { CadSendButton } from "./CadSendButton";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import {
  type EnvironmentQueryView,
  useEnvironmentQuery,
  useEnvironmentQueryData,
} from "../../state/query";
import { useQuietThreadShellSelector } from "../../state/entities";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useEnvironmentConnection } from "../../state/presentation";
import { cn, randomUUID } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { endLink, type OpeningLink, stopLink, takeLink, useOpeningLink } from "../chatLinks";
import { valueChanges } from "../edit/sharedSizes";
import { NO_MODEL } from "../edit/useBatchChecks";
import { CadModelArea, CadToolRail, HeaderButton, InModelHeader } from "../CadToolRail";
import { PanelKeysContext, usePanelKeys, usePanelKeysIn } from "../panelKeys";
import type { CadViewer } from "../viewer/cadViewerTypes";
import {
  BatchAnnouncement,
  CadBatchCard,
  isSendProgress,
  isSendResult,
  UnreadableEdits,
} from "./CadBatchCard";
import { CadChangeList, type RenamePart } from "./CadChangeList";
import { cadEnvironment } from "./cadEnvironment";
import { cadFailureText, modelFailureText } from "./cadErrorText";
import { type MilestoneChoice, useMilestoneShape } from "./useMilestoneShape";
import {
  dismissalOf,
  exactMerge,
  hasBranches,
  isCopyBehind,
  isFromSameBase,
  isOfOtherPart,
  waitsForDraft,
  isOfPart,
  isOver,
  isSamePart,
  modelRevision,
  openingSource,
  restoredSizes,
  shapesOf,
  shownBatch,
  sizesOf,
  studioDrawing,
  studioCheck,
  drawingCoverage,
  hasCoverage,
  showsRebasedSizes,
  type CadShape,
} from "./cadStage";
import { CadFirstSend } from "./CadFirstSend";
import { asOnshapeLink } from "../start/startLink";
import { CadLinkField } from "./CadLinkField";
import { ActionFailure, Centered, RetryButton, useOnshapeSession } from "./CadNotes";
import { CadRobot } from "./CadRobot";
import { CadOpenAnother } from "./CadOpenAnother";
import { CadRobotBar } from "./CadRobotPart";
import { type LastView, CadShapeLabel, CadShapeRow, useShapesFolded } from "./CadShapeRow";
import { canSendWith, needsLinkFor } from "./CadRobotSend";
import { CadSyncButton, CadSyncQuestion, type SyncQuestion } from "./CadSyncButton";
import { useMarkedPlaces } from "./CadShapeCheck";
import { CadSection } from "./CadSection";
import { CadMeasure, CadViewTools } from "./CadViewTools";
import { changeCount, lengthUnit, type OwnParts, renamed } from "./cadChanges";
import { changedElsewhere, DraftWriter, saveProblem } from "../edit/cadEditing";
import { type InUse, useFollowAgent } from "./followAgent";
import { tellShown, tookOver, useLookBack } from "./lookBack";
import { discardWith, type LinkQuestion } from "./linkQuestion";
import { isOn } from "./newParts";
import { useRobotOrPart } from "./robotOrPart";
import { SignInButton } from "./SignInButton";
import {
  type CadModelFailure,
  type CadModelPhase,
  cadPanelSlots,
  type CadShapeFacts,
} from "./slots";
import { CAD_NOTE_CLASS, CAD_STATUS_CLASS, CAD_SURFACE_CLASS } from "./surface";
import { type OpenEdits, OpenEditNote, useOpenEdits } from "./openEdits";
import {
  type CadActions,
  type SendWay,
  useCadActions,
  useEndsMerge,
  useIsMerging,
} from "./useCadActions";

interface CadPanelProps {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
}

const NO_REQUESTS: ReadonlyArray<CadRequestState> = [];

/** How long an idle server may take to begin rebuilding a draft before the panel says that nothing comes. */
const REBUILD_START_MS = 2000;

const waitsForMergedModel = (batch: CadBatch) =>
  !!(batch.plan.operations.length || batch.plan.partLooks?.length) && !!exactMerge(batch);

/** One thread's Part Studio: the model fills the panel and everything else floats over it. */
export default function CadPanel({ threadRef, visible }: CadPanelProps) {
  const { environmentId, threadId } = threadRef;
  const target = { environmentId, input: { threadId } };
  const gt = useGT();
  const messages = useMessages();
  const localCopy = useEnvironmentQuery(cadEnvironment.localCopy(target));
  const batchQuery = useEnvironmentQuery(cadEnvironment.batch(target));
  const panelRebuild = useEnvironmentQuery(
    visible ? cadEnvironment.preview({ environmentId, input: { threadId, preview: true } }) : null,
  );
  // Read-only sessions can still build and inspect the local model.
  const needsLocal = visible && panelRebuild.error !== null;
  const localRebuild = useEnvironmentQuery(needsLocal ? cadEnvironment.localRebuild(target) : null);
  const active = needsLocal ? localRebuild : panelRebuild;
  // The panel slides away with the drawing it had when it was closed.
  const finished = active.data?.rebuilding === null ? active.data.result : null;
  const [last, setLast] = useState({ threadId, environmentId, data: active.data, finished });
  const sameThread = last.threadId === threadId && last.environmentId === environmentId;
  // The original mesh can restart the worker during an Onshape preview. Keep
  // the last verdict for notices only, never as a source of geometry or picks.
  const repeat =
    sameThread && last.finished?.draftRevision === active.data?.rebuilding ? last.finished : null;
  if (!sameThread || (visible && active.data !== last.data))
    setLast({ threadId, environmentId, data: active.data, finished: repeat ?? finished });
  const rebuildQuery = !visible && sameThread ? { ...active, data: last.data } : active;
  // They are only in the row of shapes, and each edit makes the server read them again.
  const assembly = useEnvironmentQuery(cadEnvironment.assembly(target)).data;
  const draftQuery = useEnvironmentQuery(
    localCopy.data?.copy ? cadEnvironment.draft(target) : null,
  );
  const draft = draftQuery.data ?? null;
  const historySince = draft?.historySince ?? null;
  const pieces = useEnvironmentQuery(
    assembly === null ? null : cadEnvironment.assemblyPieces(target),
  ).data;
  const placing = useEnvironmentQuery(
    assembly === null ? null : cadEnvironment.placing(target),
  ).data;
  const onRobot =
    placing !== null && assembly !== null && isOn(placing.on, assembly) ? placing.parts : [];
  const newOnRobot = onRobot.length;
  const milestonesQuery = useEnvironmentQuery(
    rebuildQuery.data === null ? null : cadEnvironment.milestones(target),
  );
  useEndsMerge(threadRef, batchQuery.isSuccess ? batchQuery.data : undefined);
  const isMerging = useIsMerging(threadRef);
  /** The shape the user picked, and the branch there was then. */
  const [picked, setPicked] = useState<{
    readonly threadKey: string;
    readonly shape: CadShape;
    readonly estimateId: string | undefined;
    readonly comparison: string | undefined;
    readonly revision: string | null;
    readonly branch: string | null;
  }>();
  /** What the user is working on, which no edit or rebuild may replace until they are done. */
  const [held, setHeld] = useState<{
    readonly threadKey: string;
    readonly branch: string | null;
    readonly source: CadModelSource;
    readonly rowsRevision: number | null;
    readonly estimate: CadSizeEstimate | undefined;
    readonly byTool: boolean;
    readonly result: CadLocalResult | null;
    readonly provisional: boolean;
  } | null>(null);
  /** The user wants to say where the part goes, as soon as the batch in the old place is discarded. */
  const [asking, setAsking] = useState<{
    readonly threadKey: string;
    readonly after: CadBatchId | null;
    /** The last batch at that moment. Any other one says that the part has gone somewhere since. */
    readonly known: CadBatchId | null;
  } | null>(null);
  const root = useRef<HTMLElement>(null);
  const [closedWarning, setClosedWarning] = useState<string | null>(null);
  const [statusLine, setStatusLine] = useState<HTMLDivElement | null>(null);
  const holdsFocus = useRef(false);
  const { keys, noteFocus, notePress } = usePanelKeysIn(root);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the form for the link goes away with what it did, which drops the browser's focus to the page
  useEffect(() => {
    if (holdsFocus.current && root.current?.ownerDocument.activeElement?.tagName === "BODY") {
      root.current.focus({ preventScroll: true });
    }
  });
  const threadKey = scopedThreadKey(threadRef);
  const saveDraft = useAtomCommand(cadEnvironment.updateDraft, { reportFailure: false });
  const openEdits = useOpenEdits(threadKey, (input) => saveDraft({ environmentId, input }));
  const robotOrPart = useRobotOrPart(threadRef);
  const { robotOnScreen } = robotOrPart;
  const partNow = localCopy.data?.copy ?? null;
  const partSource = partNow?.onshape?.source;
  const { choose, onTouch, onPress } = useFollowAgent(threadRef, robotOrPart, {
    panel: root,
    isVisible: visible,
    // An edit in a studio used by the assembly will be drawn in place. Its
    // own shape and even the list of sources can arrive after the edit.
    partInAssembly:
      assembly === null || !canSendWith(partNow, assembly)
        ? false
        : pieces?.revision !== assembly.revision
          ? null
          : pieces.assembly.sources.some(
              (tab) =>
                tab.versionId === null &&
                tab.documentId === partSource?.documentId &&
                tab.elementId === partSource.elementId,
            ),
    view:
      assembly === null || partNow === null
        ? null
        : robotOnScreen(assembly, partNow) === null
          ? "part"
          : "robot",
    agentAt: {
      part: partNow?.agentEditedAt,
      robot:
        placing !== null && assembly !== null && isOn(placing.on, assembly)
          ? placing.agentEditedAt
          : undefined,
    },
  });
  /** With a batch, only if the question waits for that one. */
  const stopAsking = (after?: CadBatchId) =>
    setAsking((now) =>
      now?.threadKey === threadKey && (after === undefined || now.after === after) ? null : now,
    );
  /** The milestone the user looks at, and whether they want its shape and not another one's. */
  const [lookingAt, setLookingAt] = useState<{
    readonly threadKey: string;
    readonly choice: MilestoneChoice;
    readonly branch: string | null;
    readonly isWanted: boolean;
  } | null>(null);
  /** For as long as the user holds the button for it, the panel shows the other one of the two. */
  const [flippedTo, setFlippedTo] = useState<"version" | "now" | null>(null);
  const isFlipped = flippedTo !== null;
  const [missingPreview, setMissingPreview] = useState<{ id: CadBatchId; retry: boolean } | null>(
    null,
  );
  /** Which of Onshape's shapes turned out to have nothing to see when it was held. */
  const [emptyNow, setEmptyNow] = useState<string | null>(null);
  const requests = useEnvironmentQueryData(cadEnvironment.requests(target)) ?? NO_REQUESTS;
  const asked = useLookBack(threadRef, (now) => now.asked);
  /** The last wish from the chat that the panel has taken over. */
  const [takenId, setTakenId] = useState<symbol | null>(null);
  // Asking counts as a click in the panel, so that the agent's next edit elsewhere does not take it away.
  const noteWish = useEffectEvent(onTouch);
  const goToPart = useEffectEvent(() => choose("part"));
  const askedId = asked?.id;
  const isRobotShown = robotOnScreen(assembly, partNow) !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the chat is outside this tree, and what it asks for is of the part, wherever the agent works
  useEffect(() => {
    if (askedId === undefined) return;
    noteWish();
    if (isRobotShown) goToPart();
    // Again if the agent changes the robot before the part is there to take the wish over.
  }, [askedId, isRobotShown]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- or the chat would ask again when the panel comes back
  useEffect(() => {
    if (takenId !== null) tookOver({ environmentId, threadId }, takenId);
  }, [takenId, environmentId, threadId]);
  /** Milestones, and the drafts from before each message, which are not among them. */
  const known = [...(milestonesQuery.data ?? []), ...requests.map((one) => one.before)];
  // One that has left the list has nobody to be built for.
  const isListed = known.some((one) => one.milestoneId === lookingAt?.choice.milestoneId);
  const choice = isListed && lookingAt?.threadKey === threadKey ? lookingAt.choice : null;
  const milestoneShape = useMilestoneShape(
    threadRef,
    choice,
    // Not the version: at the same one, another tab can be opened, and ids can come that were missing.
    localCopy.data?.copy?.onshape?.syncedAt ?? null,
    lookingAt?.isWanted === true,
  );
  /** What can be seen, as the model says. While a shape loads, that is still the one before it. */
  const base = JSON.stringify([partNow?.onshape?.source, historySince]);
  const [seen, setSeen] = useState<(SeenShape & { readonly threadKey: string }) | null>(null);
  const onScreen = seen?.threadKey === threadKey ? seen : null;
  const [lastKept, setLastKept] = useState<{
    revision: number;
    picture: NonNullable<CadLocalRebuild["retained"]>;
  }>();
  /** The thread whose draft is on screen as it was last seen, because its rebuild has just begun. */
  const [earlierIn, setEarlierIn] = useState<string | null>(null);
  // The server says that it is idle for a moment before it starts on a draft it has forgotten.
  const [overdueIn, setOverdueIn] = useState<string | null>(null);
  const { connection } = useEnvironmentConnection(environmentId);
  const isRebuildKnown = rebuildQuery.data !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer that begins with the server's first answer about this thread
  useEffect(() => {
    if (!isRebuildKnown) return;
    const timer = setTimeout(() => setOverdueIn(threadKey), REBUILD_START_MS);
    return () => {
      clearTimeout(timer);
      setOverdueIn(null);
    };
  }, [isRebuildKnown, threadKey]);
  // A second Send can replace the receipt before the first model arrives.
  // Remember only the merge that led from this canvas to the next base.
  const [lastMerge, setLastMerge] = useState<{ threadKey: string; batch: CadBatch } | null>(null);
  const receipt = batchQuery.data;
  const merged = receipt && waitsForMergedModel(receipt) ? receipt : null;
  const previous = lastMerge?.threadKey === threadKey ? lastMerge.batch : null;
  const queued =
    previous &&
    receipt &&
    receipt.batchId !== previous.batchId &&
    (receipt.state._tag === "checking" || isSendProgress(receipt)) &&
    isSamePart(receipt.plan.source, previous.plan.source) &&
    receipt.plan.source.microversionId === exactMerge(previous)
      ? previous
      : null;
  const refresh = merged ?? queued;
  if (previous !== refresh) setLastMerge(refresh && { threadKey, batch: refresh });
  const shownId = (visible && onScreen?.facts.milestone?.milestoneId) || null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the chat says beside the message which one is on screen
  useEffect(() => {
    tellShown({ environmentId, threadId }, shownId);
    return () => tellShown({ environmentId, threadId }, null);
  }, [shownId, environmentId, threadId]);

  const content = () => {
    if (localCopy.data === null) {
      return localCopy.error === null ? (
        <Centered title={gt`Loading`} />
      ) : (
        <Centered
          title={gt`The CAD panel could not open`}
          text={cadFailureText(localCopy.failure, messages)}
        >
          <RetryButton onClick={localCopy.refresh} />
        </Centered>
      );
    }
    const { copy, syncing } = localCopy.data;
    const latest = batchQuery.data;
    const batch = latest === null || (copy !== null && isOfOtherPart(latest, copy)) ? null : latest;
    const isSent = batch !== null && batch.state._tag !== "discarded";
    // The answer to a send can be lost, and another window can send too. Only the batch tells.
    if (asking?.threadKey === threadKey && isSent && batch.batchId !== asking.known) {
      setAsking(null);
    }
    // Another part was opened meanwhile, which has its place for good.
    const hasItsPlace = copy?.onshape?.canMove === false;
    if (asking?.threadKey === threadKey && hasItsPlace) setAsking(null);
    /** Copies of the part are on a robot in another document than the one it would be merged into. */
    const leavesCopies =
      assembly !== null &&
      needsLinkFor(copy, assembly) &&
      onRobot.some(({ part }) => part._tag === "draft");
    const link: LinkQuestion = {
      isAsking:
        asking?.threadKey === threadKey &&
        !hasItsPlace &&
        // One that has landed is no reason not to ask. The server then says why there is no other place.
        (!isSent || (batch.batchId === asking.known && "mergedInto" in batch.state)) &&
        (asking.after === null ||
          // Of another part as soon as this one is linked elsewhere, so not only among its own.
          (latest?.batchId === asking.after &&
            latest.state._tag === "discarded" &&
            !hasBranches(latest))),
      ask: (after) =>
        setAsking({ threadKey, after: after ?? null, known: latest?.batchId ?? null }),
      stop: stopAsking,
    };
    const restored = restoredSizes(batch, copy, draft);
    const robot = robotOnScreen(assembly, copy);
    const waitingForRebuild = rebuildQuery.data === null && rebuildQuery.error === null;
    if (robot !== null) {
      return (
        <CadRobot
          key={threadKey}
          threadRef={threadRef}
          visible={visible}
          status={robot}
          restored={restored}
          draft={draft}
          batch={batch}
          rebuild={rebuildQuery.data}
          waitingForRebuild={waitingForRebuild}
          repeatingRevision={repeat?.draftRevision}
          copy={copy}
          syncing={syncing}
          link={link}
          openEdits={openEdits}
          onStay={() => robotOrPart.keep({ view: "robot" })}
          onShowPart={() => choose("part")}
        />
      );
    }
    if (copy === null) {
      return <OpenPartStudio key={threadKey} threadRef={threadRef} syncing={syncing} />;
    }
    // The copy can move before the draft history and rebuild subscriptions.
    // A result from before this receipt still belongs to the previous Main.
    const landed =
      batch &&
      partSource &&
      onScreen?.facts.part &&
      !copy.workingFilesProblem &&
      isFromSameBase(batch, onScreen.facts.part) &&
      isSamePart(partSource, onScreen.facts.part) &&
      exactMerge(batch) === partSource.microversionId &&
      copy.draftRevision > batch.plan.draftRevision;
    // As soon as the rebased history arrives it identifies every valid
    // revision, including the previous edit while a new one is building.
    const firstRevision =
      landed && draft?.manifest?.source.microversionId !== partSource.microversionId
        ? copy.draftRevision
        : historySince;
    const isOfDraft = (made: Pick<CadLocalResult, "draftRevision"> | null | undefined) =>
      made != null && (firstRevision === null || made.draftRevision >= firstRevision);
    const answer = rebuildQuery.data;
    const drawing = studioDrawing(copy, answer?.partPicture);
    const verdict = answer?.preview;
    const previewDrawing = verdict?._tag === "failed" ? verdict.partial : verdict;
    const expired =
      (previewDrawing?._tag === "ready" || previewDrawing?._tag === "partial") &&
      previewDrawing.batchId === missingPreview?.id;
    const checked = answer && {
      ...answer,
      result: drawing ?? (isOfDraft(answer.result) ? answer.result : null),
    };
    // A failed download makes the file unavailable, not the comparison.
    const rebuild: CadLocalRebuild | null = checked && {
      ...checked,
      ...((expired || (needsLocal && answer.result?.stop)) && {
        preview:
          verdict?._tag === "failed"
            ? Struct.omit(verdict, ["partial"])
            : {
                _tag: "unavailable",
                reason: "unknown",
                draftRevision: answer.result?.draftRevision ?? copy.draftRevision,
              },
      }),
    };
    const hasChanges = copy.operationCount > 0;
    // Null also means no batch, so only a first answer says which model to open on.
    const isBatchKnown = batchQuery.isSuccess || batchQuery.error !== null;
    if (!isBatchKnown || (hasChanges && waitingForRebuild)) return <Centered title={gt`Loading`} />;
    const before = onScreen?.facts.base === base ? onScreen.facts.source : undefined;
    const check = studioCheck(copy, checked);
    const comparison =
      check.cause && check.file && check.hold
        ? JSON.stringify([
            threadKey,
            copy.draftRevision,
            check.model,
            check.file.batchId,
            check.file.modelId,
          ])
        : undefined;
    const choseComparison = comparison !== undefined && picked?.comparison === comparison;
    // The server can vouch for a previous picture, but cannot reload it.
    // Keep its identity separate from the new edit's coverage. A checked
    // file withdraws the offer before it replaces the picture on screen.
    const painted =
      before &&
      (onScreen?.paintedEstimate ??
        (before._tag === "local" && !before.preview ? before : undefined));
    // Rebuilding a later save doesn't vouch for an older estimate when
    // another chat has withdrawn the worker drawing it depended on.
    const canCarry = (estimate: CadSizeEstimate | undefined) => {
      const source = estimate?.sourceDrawing;
      if (!source) return true;
      return (
        (rebuild?.result?.draftRevision === source.draftRevision &&
          rebuild.result.partly?.modelId === source.modelId) ||
        [rebuild?.estimate, rebuild?.retained].some(
          (offer) =>
            offer?.modelId === estimate.modelId && offer.draftRevision === estimate.draftRevision,
        )
      );
    };
    // A second save can arrive before or after its rebuild, even after
    // completion. Only the matching revision may supply new coverage.
    const betweenSaves =
      lastKept &&
      canCarry(onScreen?.paintedEstimate) &&
      rebuild &&
      !check.file &&
      !check.model &&
      !rebuild.estimate &&
      rebuild.preview?._tag !== "failed" &&
      ((rebuild.rebuilding !== null && rebuild.rebuilding > lastKept.revision) ||
        (copy.draftRevision > lastKept.revision &&
          rebuild.result?.draftRevision === lastKept.revision) ||
        (rebuild.result &&
          rebuild.result.draftRevision > copy.draftRevision &&
          rebuild.retained?.modelId === lastKept.picture.modelId &&
          rebuild.retained.draftRevision === lastKept.picture.draftRevision));
    const currentOffer =
      rebuild?.result?.draftRevision === copy.draftRevision ? rebuild.retained : undefined;
    // A new file ends retention, but the old drawing's coverage still
    // describes the canvas until that file paints. Don't offer it again.
    const downloading =
      !currentOffer && check.model && lastKept && lastKept.revision < copy.draftRevision;
    const offer =
      currentOffer ??
      (betweenSaves || downloading || (check.file && lastKept?.revision === copy.draftRevision)
        ? lastKept?.picture
        : undefined);
    const visibleOffer =
      offer &&
      painted &&
      hasChanges &&
      !copy.workingFilesProblem &&
      offer.draftRevision < copy.draftRevision &&
      offer.modelId === painted.modelId &&
      offer.draftRevision === painted.draftRevision &&
      hasCoverage(
        drawingCoverage(copy, { draftRevision: copy.draftRevision, coverage: offer.coverage }),
      )
        ? offer
        : undefined;
    const kept = downloading ? undefined : visibleOffer;
    const keptRevision = currentOffer ? copy.draftRevision : lastKept?.revision;
    if (
      lastKept?.picture !== visibleOffer ||
      (visibleOffer && lastKept?.revision !== keptRevision)
    ) {
      setLastKept(
        visibleOffer && keptRevision !== undefined
          ? { revision: keptRevision, picture: visibleOffer }
          : undefined,
      );
    }
    const keepLocal = !!kept && !check.file && !onScreen?.paintedEstimate;
    const shapes = shapesOf(
      copy,
      batch,
      rebuild,
      before?._tag === "local" && (keepLocal || before.preview?.batchId !== missingPreview?.id)
        ? before
        : undefined,
      check.hold && !choseComparison,
      keepLocal,
    );
    const hasBranch = shapes.some(({ _tag }) => _tag === "batch");
    const branch = hasBranch ? `${batch?.batchId} ${batch?.checkedBranch}` : null;
    const find = (shape: CadShape) => shapes.find(({ _tag }) => _tag === shape);
    // A new check rebuilds the model again, and the user has not turned that one off.
    const isWanted =
      picked?.threadKey === threadKey && (branch === null || picked.branch === branch);
    // Cleanup and rebuild invalidation can both beat the copy status. Keep a
    // live shape of this send until we have the new Main to request.
    const sending =
      batch &&
      copy.onshape &&
      isFromSameBase(batch, copy.onshape.source) &&
      copy.operationCount > 0 &&
      copy.draftRevision >= batch.plan.draftRevision &&
      (exactMerge(batch) ||
        batch.state._tag === "checking" ||
        (batch.state._tag === "ready-to-merge" && batch.agreed) ||
        batch.state._tag === "merging" ||
        (batch.state._tag === "merged-unverified" && !batch.state.unchecked));
    // A receipt changes the copy before the exact file can be read. Follow
    // only the picture of this click, or a size edit that survived its rebase.
    const liveSource = onScreen?.facts.source;
    const missingMain = !copy.shapeModelId && copy.shapeStoredAt === null;
    const failed =
      rebuild?.preview?._tag === "failed" && rebuild.preview.draftRevision === copy.draftRevision;
    const withdrawn =
      rebuild?.result?.draftRevision === copy.draftRevision &&
      rebuild.result.stop &&
      !rebuild.result.partly?.level &&
      !rebuild.result.referencePending;
    const newest = find("local");
    const pendingEdit =
      hasChanges && !newest && !failed && rebuild?.result?.draftRevision !== copy.draftRevision;
    // A queued Send can replace the receipt before the first local draw.
    // Only the original file of those same sizes can bridge that gap.
    const prior = onScreen?.facts.restored;
    const original =
      prior &&
      pendingEdit &&
      onScreen.isCurrent &&
      partSource &&
      !copy.workingFilesProblem &&
      isSamePart(prior.receipt.plan.source, partSource) &&
      exactMerge(prior.receipt) === partSource.microversionId &&
      copy.draftRevision > prior.draftRevision &&
      onScreen.facts.sizes &&
      draft &&
      showsRebasedSizes(onScreen.facts.sizes, prior.draftRevision, prior.receipt.plan, copy, draft)
        ? prior
        : null;
    const carrying =
      landed &&
      liveSource?._tag === "local" &&
      onScreen.facts.sizes &&
      liveSource.draftRevision > batch.plan.draftRevision &&
      copy.draftRevision > liveSource.draftRevision &&
      batch.plan.variableChanges?.length &&
      !batch.plan.operations.length &&
      !batch.plan.partLooks?.length &&
      (missingMain ||
        (!failed &&
          !withdrawn &&
          draft &&
          (showsRebasedSizes(
            onScreen.facts.sizes,
            liveSource.draftRevision,
            batch.plan,
            copy,
            draft,
          ) ||
            (pendingEdit && !!sizesOf(draft)))));
    const waitingForFile = landed && missingMain;
    // Between consecutive size edits the worker has no result. Keep only
    // this viewer's previous file, never a withdrawn result for the same edit.
    const older =
      onScreen?.facts.base === base &&
      onScreen.facts.studioPicture &&
      before?._tag === "local" &&
      before.draftRevision < copy.draftRevision &&
      !copy.workingFilesProblem &&
      !newest &&
      (missingMain || pendingEdit);
    const visibleSend = older
      ? before
      : original || waitingForFile || carrying
        ? liveSource
        : sending && onScreen?.isCurrent
          ? before
          : null;
    // Undo can restore a shared size at a later revision. Send only adopts the
    // preview's batch after matching the edits, including every shared value.
    const samePreview =
      batch &&
      visibleSend?._tag === "local" &&
      visibleSend.draftRevision <= batch.plan.draftRevision &&
      visibleSend.preview?._tag === "ready" &&
      visibleSend.preview.batchId === batch.batchId &&
      (!batch.checkedModelId || visibleSend.modelId === batch.checkedModelId);
    const newer =
      newest?._tag === "local" && batch && newest.draftRevision > batch.plan.draftRevision;
    // The rebuild can clear before the copy moves to the merged base.
    // Keep only the last drawing already on this screen, including a later
    // save made during Send. Never use its faces on the new base.
    const lastDuringSync =
      refresh &&
      partSource &&
      onScreen?.facts.part &&
      isFromSameBase(refresh, onScreen.facts.part) &&
      isSamePart(partSource, onScreen.facts.part) &&
      (syncing || batch?.finishing || queued) &&
      !copy.workingFilesProblem &&
      !failed &&
      !withdrawn &&
      !check.cause &&
      !newest &&
      liveSource?._tag === "local" &&
      !liveSource.preview &&
      !onScreen.paintedEstimate &&
      liveSource.draftRevision >= refresh.plan.draftRevision &&
      (isFromSameBase(refresh, partSource)
        ? sending && liveSource.draftRevision <= copy.draftRevision
        : exactMerge(refresh) === partSource.microversionId &&
          missingMain &&
          liveSource.draftRevision < copy.draftRevision);
    const retained = lastDuringSync
      ? liveSource
      : !newer &&
          (original ||
            older ||
            carrying ||
            (visibleSend?._tag === "batch" && visibleSend.batchId === batch?.batchId) ||
            samePreview ||
            (visibleSend?._tag === "local" &&
              !visibleSend.preview &&
              !newest &&
              visibleSend.draftRevision === batch?.plan.draftRevision))
        ? visibleSend
        : undefined;
    // A background send must not switch the tool under the cursor to a read-only branch.
    const opening =
      samePreview && !newer && exactMerge(batch) && hasBranch
        ? openingSource(shapes)
        : (retained ??
          (batch?.agreed && hasBranch
            ? (find("local") ?? find("synced") ?? openingSource(shapes))
            : openingSource(shapes)));
    // Choosing Now on an exact picture should follow that picture through Send.
    const wanted =
      isWanted && !original && !(picked.shape === "local" && samePreview && !newer)
        ? (find(picked.shape) ?? opening)
        : opening;
    // Only what is needed to go on showing it, so also when the newest rebuild has no shape at all.
    const canStay = {
      synced: true,
      // Also once the last change was taken back, or while the next rebuild has nothing yet after a sync.
      local: isOfDraft(held?.source._tag === "local" ? (held.source.preview ?? held.result) : null),
      batch: hasBranch,
      // Nothing on it is in use for longer than a click, because there is nothing to edit.
      milestone: false,
    };
    const isInUse = held?.threadKey === threadKey;
    // Forget the rejected file for good, but keep the editing hold so
    // a waiting milestone cannot close the field under the user's cursor.
    if (
      isInUse &&
      held.source._tag === "local" &&
      !held.source.preview &&
      held.result?.partly?.modelId === held.source.modelId &&
      rebuild?.result?.draftRevision === held.source.draftRevision &&
      !rebuild.result.partly &&
      !rebuild.result.modelId
    )
      setHeld({ ...held, result: null });
    const isHeld =
      isInUse &&
      !(lastDuringSync && held.byTool) &&
      canCarry(held.estimate) &&
      (branch === null ||
        held.branch === branch ||
        (batch?.agreed && held.source._tag !== "batch")) &&
      // Typing holds the picture, not the fallback behind it. Its real drawing
      // can take over without committing or discarding the next value.
      !(
        held.estimate !== undefined &&
        newest?._tag === "local" &&
        newest.draftRevision >= held.estimate.draftRevision &&
        newest.draftRevision === copy.draftRevision
      ) &&
      canStay[held.source._tag];
    const milestones = (milestonesQuery.data ?? []).filter((one) => isOfPart(one, copy));
    const found = known.find((one) => one.milestoneId === choice?.milestoneId);
    const milestone = found !== undefined && isOfPart(found, copy) ? found : null;
    // It gives way for good, or it would be back on screen once the branch is gone.
    if (choice !== null && lookingAt?.isWanted && branch !== null && lookingAt.branch !== branch) {
      setLookingAt({ ...lookingAt, isWanted: false });
    }
    // Not only while the held shape can stay: any other shape of the draft keeps what is in use.
    const milestoneModelId = milestoneShape.result?.modelId ?? null;
    const milestoneSource: CadModelSource | null =
      !isInUse && milestone !== null && milestoneModelId !== null
        ? { _tag: "milestone", milestoneId: milestone.milestoneId, modelId: milestoneModelId }
        : null;
    const isMilestoneChosen =
      milestoneSource !== null &&
      lookingAt?.isWanted === true &&
      (branch === null || lookingAt.branch === branch);
    // The draft as it is now, and nothing else that the row offers.
    const main = find("synced");
    const mainRevision = main && `${threadKey} ${modelRevision(main, copy, batch)}`;
    const now = hasChanges
      ? find("local")
      : // Of a part that is still empty in Onshape there is nothing to see.
        copy.onshape?.canMove === true || emptyNow === mainRevision
        ? undefined
        : main;
    const canFlip = milestoneSource !== null && milestoneShape.isLatest && now !== undefined;
    // Whatever it was held for is gone, and must not come back with the next one.
    if (isFlipped && !canFlip) setFlippedTo(null);
    const isMilestoneShown = isFlipped && canFlip ? flippedTo === "version" : isMilestoneChosen;
    const draftSource = isFlipped && canFlip ? now : wanted;
    const source = isHeld ? held.source : isMilestoneShown ? milestoneSource! : draftSource;
    // Hold the drawing and its required rows together. A new keystroke
    // cannot make a restored Main safe to pick before those rows arrive.
    const rowsRevision = isHeld
      ? held.rowsRevision
      : source._tag === "local"
        ? source.draftRevision
        : source._tag === "synced"
          ? copy.draftRevision
          : null;
    const savedSizePending =
      !!draft &&
      ((rowsRevision !== null && rowsRevision > draft.revision) ||
        (liveSource?._tag === "local" && liveSource.draftRevision > draft.revision));
    // The copy and rebuild subscriptions can arrive in either order. A
    // newer size may keep the picture already displayed, but a withdrawal
    // for that same size must return to the real file.
    const priorEstimate = onScreen?.estimate;
    const building = rebuild?.rebuilding;
    const published = rebuild?.estimate;
    // The worker explicitly keeps the quick picture when the final local
    // file lost an edit. Never infer that choice from a previous estimate.
    const keptEstimate =
      building === null &&
      rebuild?.result?.draftRevision === copy.draftRevision &&
      !check.file &&
      hasCoverage(drawingCoverage(copy, published));
    const earlierEstimate = kept && !check.file ? onScreen?.paintedEstimate : undefined;
    // The next save may lead the worker. Until the worker advances, the
    // old estimate must still be offered. Its absence means withdrawal.
    const continuing =
      priorEstimate &&
      canCarry(priorEstimate) &&
      priorEstimate.draftRevision <= copy.draftRevision &&
      ((building != null && building > priorEstimate.draftRevision) ||
        (copy.draftRevision > priorEstimate.draftRevision &&
          published?.modelId === priorEstimate.modelId));
    const candidate =
      earlierEstimate ??
      ((building === copy.draftRevision || keptEstimate) &&
      published?.draftRevision === copy.draftRevision
        ? published
        : continuing
          ? priorEstimate
          : undefined);
    const estimatingSize =
      hasChanges &&
      partSource &&
      copy.shapeModelId &&
      !copy.workingFilesProblem &&
      !failed &&
      (!withdrawn || keptEstimate || continuing || !!earlierEstimate) &&
      !syncing &&
      (!isHeld || onScreen?.estimating) &&
      !isFlipped &&
      !!draft &&
      (draft.revision < copy.draftRevision ||
        (draft.variableChanges.length > 0 &&
          !draft.otherParts?.length &&
          !draft.workingFilesProblem &&
          (draft.revision === copy.draftRevision ||
            (priorEstimate && candidate?.modelId === priorEstimate.modelId))));
    const estimate =
      estimatingSize &&
      candidate &&
      candidate.baseModelId === copy.shapeModelId &&
      isSamePart(candidate.source, partSource) &&
      candidate.source.microversionId === partSource.microversionId &&
      (source._tag === "synced" ||
        (source._tag === "local" &&
          (earlierEstimate ||
            source.draftRevision < candidate.draftRevision ||
            ((keptEstimate || continuing) &&
              !source.preview &&
              source.draftRevision === candidate.draftRevision))))
        ? candidate
        : undefined;
    const choseMain = isWanted && picked.shape === "synced";
    const offered = choseMain ? undefined : estimate;
    // After a restart, Main is neither what the user saw last nor what they work on, so it never comes
    // by itself while the draft is rebuilt or after that failed. Only where no rebuild can come, or
    // where there is no Main to choose instead, the last view would be a dead end.
    const part = JSON.stringify(partSource);
    // The copy and the draft come one by one, and the history of one says nothing about the other.
    const isHistoryKnown =
      draft?.revision === copy.draftRevision && Equal.equals(draft.manifest?.source, partSource);
    const earlier =
      hasChanges &&
      rebuild !== null &&
      partSource !== undefined &&
      source._tag === "synced" &&
      !choseMain &&
      !isHeld &&
      !onScreen &&
      draftQuery.error === null &&
      !copy.workingFilesProblem
        ? {
            part,
            draft: isHistoryKnown ? base : null,
            to: copy.draftRevision,
            isAnew: draft !== null && draft.manifest?.syncedAt !== copy.onshape?.syncedAt,
          }
        : undefined;
    const hasEnded =
      rebuild?.rebuilding === null &&
      (overdueIn === threadKey ||
        (rebuild.result?.draftRevision === copy.draftRevision && !rebuild.result.referencePending));
    const lastView: LastView | null =
      earlierIn !== threadKey || choseMain
        ? null
        : connection !== null && connection.phase !== "connected"
          ? "disconnected"
          : hasEnded && source._tag === "synced"
            ? "ended"
            : "rebuilding";
    const replacement =
      estimatingSize && source._tag === "local" && source.draftRevision === copy.draftRevision
        ? { source: partSource, draftRevision: copy.draftRevision, baseModelId: copy.shapeModelId }
        : undefined;
    const result = isHeld
      ? held.result
      : isMilestoneShown
        ? milestoneShape.result
        : (source === retained || (keepLocal && source === before)) && onScreen
          ? onScreen.facts.localResult
          : (rebuild?.result ?? null);
    const studioPicture =
      source._tag === "local" &&
      !source.preview &&
      ((drawing?.draftRevision === source.draftRevision &&
        drawing.partly?.modelId === source.modelId) ||
        (source === retained && !!older));
    const showingLast = !!lastDuringSync && source === retained;
    const provisional =
      showingLast ||
      (source === retained && !!original) ||
      studioPicture ||
      (isHeld && held.provisional) ||
      (source._tag === "local" &&
        !source.preview &&
        !!landed &&
        liveSource?._tag === "local" &&
        source.modelId === liveSource.modelId &&
        source.draftRevision === liveSource.draftRevision);
    const lookAt = (next: CadMilestoneId | null) => {
      if (next === null) return setLookingAt(null);
      const isSame = choice?.milestoneId === next;
      // The same id keeps the answer. If the shape is gone by now, it may be built again once more. An
      // answer without a shape is none to keep: whoever asks again wants another try.
      const isInVain =
        milestoneShape.failure !== null ||
        (milestoneShape.result !== null && milestoneModelId === null);
      const id = isSame && !isInVain ? choice.id : Symbol();
      const wantedChoice = { id, milestoneId: next, isRepeat: false };
      setLookingAt({ threadKey, choice: wantedChoice, branch, isWanted: true });
      // Only for a shape that can be seen now. One that comes minutes later must not close a tool.
      if (isSame && milestoneModelId !== null && milestoneShape.isLatest) setHeld(null);
    };
    if (asked !== null && asked.id !== takenId) {
      setTakenId(asked.id);
      // As for a click in the row, whatever is in use stays, and the card says what to press then.
      lookAt(asked.milestoneId);
    }
    const revision =
      source === retained && original ? original.revision : modelRevision(source, copy, batch);
    const pickedVersion = isWanted && picked.shape === source._tag && picked.revision === revision;
    const showShape = (shape: CadShape, comparisonKey?: string) => {
      if (shape === "local") setClosedWarning(null);
      const next = find(shape);
      const chosen = next ? modelRevision(next, copy, batch) : null;
      // Main can return to a temporary file only if it actually reached the
      // viewer. A failed download can remain published until the rebuild ends.
      const estimateId =
        shape === "synced"
          ? (priorEstimate?.modelId ?? (isWanted ? picked.estimateId : undefined))
          : undefined;
      setPicked({
        threadKey,
        shape,
        branch,
        revision: comparisonKey && check.file ? check.file.modelId : chosen,
        estimateId,
        comparison: comparisonKey,
      });

      setLookingAt((now) => now && { ...now, isWanted: false });
      // The user chose another model, and whatever was in use on this one closes with it.
      if (comparisonKey || next?._tag !== source._tag || chosen !== revision) setHeld(null);
    };
    // A server that cannot rebuild a draft itself has nothing to put in the row.
    const row =
      rebuild !== null &&
      (restored ||
        hasChanges ||
        hasBranch ||
        milestone !== null ||
        milestones.length > 0 ||
        milestonesQuery.error !== null) ? (
        <CadShapeRow
          // Not the same as that of its sibling, or React leaves copies of both behind.
          key={`shapes ${threadKey}`}
          statusLine={statusLine}
          check={check}
          retained={keptRevision === copy.draftRevision ? kept : undefined}
          shownEstimate={onScreen?.paintedEstimate}
          draft={draft}
          onShowComparison={
            comparison && !choseComparison && !expired ? () => showShape("local", comparison) : null
          }
          restoredRevision={original?.revision ?? (restored ? revision : null)}
          closedWarning={closedWarning}
          estimate={
            onScreen?.estimating
              ? "shown"
              : estimate && !offered && picked?.estimateId === estimate.modelId
                ? "available"
                : null
          }
          savedSizePending={savedSizePending}
          repeatedResult={repeat}
          onCloseWarning={setClosedWarning}
          threadRef={threadRef}
          copy={copy}
          batch={batch}
          rebuild={
            source === retained && source._tag === "local" && !source.preview
              ? { ...rebuild, result }
              : rebuild
          }
          milestones={milestones}
          lookingAt={
            milestone === null
              ? null
              : {
                  milestone,
                  ...milestoneShape,
                  isShown: isMilestoneChosen,
                  hold: canFlip
                    ? {
                        shows: flippedTo ?? (isMilestoneChosen ? "now" : "version"),
                        isHeld: isFlipped,
                        onHold: (isHeld) => {
                          // Also for the key, or the agent could take the panel elsewhere meanwhile.
                          if (isHeld) onTouch();
                          // Asked for by the user, so it may be built once more if it is gone by now.
                          if (isHeld)
                            setLookingAt(
                              (last) =>
                                last && { ...last, choice: { ...last.choice, isRepeat: false } },
                            );
                          // What it shows stays the same until it is let go, also if a branch comes up.
                          const other = isMilestoneChosen ? "now" : "version";
                          setFlippedTo((last) => (isHeld ? (last ?? other) : null));
                        },
                      }
                    : null,
                  isOnScreen: onScreen?.facts.milestone?.milestoneId === milestone.milestoneId,
                  isWanted: lookingAt?.isWanted === true,
                }
          }
          onLookAt={lookAt}
          isMerging={isMerging}
          // Also one that was put away: that takes nothing back from Onshape.
          // Until the draft is there, nobody knows whether a merged one was read into it.
          isSent={
            batch !== null &&
            batch.plan.draftRevision >= copy.draftRevision &&
            (draft === null || shownBatch(batch, draft, null) !== null)
          }
          milestonesProblem={
            milestonesQuery.error === null ? null : (
              <div className="flex flex-wrap items-center gap-2 px-1">
                <p role="alert" className="text-destructive-foreground">
                  <T>Your milestones could not be loaded.</T>{" "}
                  {cadFailureText(milestonesQuery.failure, messages)}
                </p>
                <RetryButton onClick={milestonesQuery.refresh} />
              </div>
            )
          }
          shapes={original && liveSource ? [liveSource] : shapes}
          pickedVersion={pickedVersion}
          // What the user has chosen. The label over the model says what they see while they hold a button.
          shown={
            lastView
              ? "local"
              : !isFlipped
                ? source._tag
                : isMilestoneChosen
                  ? "milestone"
                  : wanted._tag
          }
          lastView={lastView}
          seen={
            onScreen && {
              source: onScreen.facts.source,
              isCurrent: onScreen.isCurrent,
              repainted: onScreen.repainted,
              localResult: before || showingLast ? onScreen.facts.localResult : null,
              retained: visibleOffer,
            }
          }
          onShow={showShape}
          retryPreview={
            expired && missingPreview?.retry
              ? () => {
                  setMissingPreview(null);
                  showShape("local", comparison);
                }
              : null
          }
        />
      ) : null;
    // A saved size can reach the panel before its worker starts. A stopped
    // rebuild waiting for the original file has not assessed the bodies yet.
    const sizePending =
      hasChanges &&
      !!rebuild &&
      !failed &&
      !copy.workingFilesProblem &&
      (rebuild.result?.draftRevision !== copy.draftRevision || !!rebuild.result.referencePending);
    const facts: CadShapeFacts =
      (source === retained || (keepLocal && source === before)) && onScreen
        ? onScreen.facts
        : {
            source,
            base,
            part: partSource,
            sizes:
              source._tag === "local" && source.draftRevision === draft?.revision
                ? sizesOf(draft)
                : source._tag === "synced"
                  ? (restored ?? undefined)
                  : undefined,
            ...(source._tag === "synced" &&
              batch &&
              restored?.length && {
                restored: {
                  receipt: batch,
                  draftRevision: copy.draftRevision,
                  revision,
                  modelId: copy.shapeModelId,
                },
              }),
            studioPicture,
            ...(source._tag === "batch" && batch && { checkedBranch: batch.checkedBranch }),
            localResult: result,
            milestone: isMilestoneShown ? milestone : null,
          };
    const model = (
      <cadPanelSlots.Model
        threadRef={threadRef}
        visible={visible}
        source={source}
        revision={revision}
        estimate={offered}
        replacesEstimate={replacement}
        keepView={isMilestoneChosen || pickedVersion}
        earlier={earlier}
        drawnFrom={
          source._tag === "local" && isHistoryKnown && facts.base === base
            ? { key: base, part }
            : undefined
        }
        modelId={
          source._tag === "synced"
            ? source === retained && original
              ? original.modelId
              : copy.shapeModelId
            : source._tag === "batch"
              ? batch?.checkedModelId
              : source.modelId
        }
        facts={facts}
        isHeld={isFlipped}
      >
        {(phase, viewer, visibleShape, failure, _select, estimating = false, paintedEstimate) => (
          <OpenedPartStudio
            key={threadKey}
            threadRef={threadRef}
            syncing={syncing}
            syncedAt={copy.onshape?.syncedAt ?? null}
            workingFilesProblem={copy.workingFilesProblem}
            localCopy={localCopy}
            batchQuery={batchQuery}
            phase={phase}
            failure={failure}
            viewer={viewer}
            holdingMerge={showingLast}
            refresh={refresh}
            source={source}
            isComparing={canFlip}
            isFlipped={isFlipped}
            isMilestoneChosen={isMilestoneChosen}
            pickedVersion={pickedVersion}
            heldByTool={!!isHeld && held.byTool}
            hasRow={row !== null}
            lastView={lastView}
            restored={!!restored}
            setStatusLine={setStatusLine}
            onRevealWarning={closedWarning && row ? () => setClosedWarning(null) : null}
            nowPreviewId={now?._tag === "local" ? now.preview?.batchId : undefined}
            localResult={result}
            updating={
              !!kept ||
              (!repeat &&
                rebuild?.rebuilding != null &&
                rebuild.rebuilding >= copy.draftRevision) ||
              (batch !== null && isSendProgress(batch)) ||
              // Keep the previous size quiet through the receipt and file swap.
              (visibleShape?.source._tag === "local" &&
                !visibleShape.source.preview &&
                (!!(visibleShape.sizes || sizesOf(draft)) || (!isHeld && hasChanges)) &&
                (syncing ||
                  !!batch?.finishing ||
                  sizePending ||
                  (source._tag === "local" &&
                    source.draftRevision === copy.draftRevision &&
                    (phase === "loading" || phase === "switching"))))
            }
            previewing={
              rebuild?.preview?._tag === "building" &&
              rebuild.preview.draftRevision === copy.draftRevision
            }
            lastRebuild={isOfDraft(answer?.result) ? (answer?.result ?? null) : null}
            canBuild={rebuild !== null}
            onShowNow={
              source._tag === "synced" && find("local") !== undefined
                ? () => showShape("local")
                : null
            }
            milestone={isMilestoneShown ? milestone : null}
            onScreen={visibleShape}
            estimating={estimating}
            paintedEstimate={paintedEstimate}
            estimate={
              estimating
                ? (offered ??
                  (source._tag === "local" && source.draftRevision === priorEstimate?.draftRevision
                    ? priorEstimate
                    : undefined))
                : undefined
            }
            savedSizePending={savedSizePending}
            provisional={provisional}
            onSee={(next) => setSeen(next && { ...next, threadKey })}
            onEarlier={(isShown) => setEarlierIn(isShown ? threadKey : null)}
            onCompare={hasBranch && row === null ? showShape : null}
            newOnRobot={
              assembly !== null && newOnRobot > 0 && canSendWith(copy, assembly) ? placing : null
            }
            robot={pieces?.assembly ?? null}
            robotNow={assembly}
            link={link}
            leavesCopies={leavesCopies}
            onGone={() => {
              if (source._tag === "synced") setEmptyNow(mainRevision ?? null);
              if (source._tag === "local" && source.preview) {
                setMissingPreview({ id: source.preview.batchId, retry: phase === "failed" });
                setHeld(null);
              }
              // A newer rebuild of the draft has taken the place of this one, and comes by itself.
              if (source._tag !== "milestone") return;
              // It can take minutes, so the hold ends here and does not bring it up in the middle of something.
              if (choice === null || choice.isRepeat) return;
              const again = { ...choice, id: Symbol(), isRepeat: true };
              setLookingAt((now) => now && { ...now, choice: again });
            }}
            onHoldModel={(isOn) =>
              setHeld(
                isOn
                  ? {
                      threadKey,
                      branch,
                      source,
                      rowsRevision,
                      estimate: onScreen?.estimate,
                      byTool: isOn === true,
                      result,
                      provisional,
                    }
                  : null,
              )
            }
            openEdits={openEdits}
          />
        )}
      </cadPanelSlots.Model>
    );
    return (
      <div
        // The user has chosen another shape than the one it opens with, to compare.
        data-cad-in-use={(wanted._tag === opening._tag ? undefined : "picked") satisfies InUse}
        className="flex h-full flex-col [--cad-row-height:3.5rem] pointer-coarse:[--cad-row-height:4.5rem] [--cad-row:0px] has-[>[data-floating-shapes]]:[--cad-row:var(--cad-row-height)]"
      >
        <CadModelArea
          comparing={canFlip}
          another={<CadOpenAnother threadRef={threadRef} />}
          back={
            assembly === null ? null : (
              <CadRobotBar
                threadRef={threadRef}
                name={assembly.name}
                copy={copy}
                onBack={() => choose("robot")}
              />
            )
          }
        >
          {model}
        </CadModelArea>
        {row}
        {copy.onshape !== null && !link.isAsking && !(leavesCopies && !isSent) ? null : (
          <CadFirstSend
            statusLine={statusLine}
            key={`first send ${threadKey}`}
            threadRef={threadRef}
            copy={copy}
            syncing={syncing}
            // Not for as long as the other one is held, or the form would come and go with it.
            isHeld={isFlipped}
            showsMilestone={isMilestoneChosen || (!isFlipped && onScreen?.facts.milestone != null)}
            isAsking={link.isAsking}
            onAsk={() => link.ask()}
            onClose={() => link.stop()}
            places={
              assembly === null
                ? null
                : { count: newOnRobot, asSeen: () => Promise.resolve(placing) }
            }
            openEdits={openEdits}
          />
        )}
      </div>
    );
  };

  const openPart = localCopy.data?.copy;
  const openName = robotOnScreen(assembly, openPart ?? null)?.name ?? openPart?.onshape?.name;
  return (
    <section
      ref={root}
      tabIndex={-1}
      aria-label={openName === undefined ? gt`CAD` : gt`CAD: ${{ name: openName }}`}
      className="@container relative isolate h-full min-h-0 flex-1 overflow-hidden bg-background text-xs outline-none"
      onFocus={(event) => {
        holdsFocus.current = true;
        noteFocus(event);
      }}
      onBlur={() => (holdsFocus.current = false)}
      onPointerDownCapture={(event) => {
        notePress();
        onPress(event);
      }}
      onKeyDownCapture={onTouch}
    >
      <PanelKeysContext value={keys}>{content()}</PanelKeysContext>
    </section>
  );
}

/** The other way to begin, which needs neither a link nor Onshape. */
function NewPart({
  actions,
  syncing,
  onStart,
}: {
  readonly actions: CadActions;
  readonly syncing: boolean;
  readonly onStart: () => void;
}) {
  return (
    <>
      <div className="flex w-full items-center gap-2 text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">
        <T>or</T>
      </div>
      <div className="flex flex-col items-center gap-1.5">
        <Button
          size="sm"
          variant="outline"
          disabled={syncing || actions.pending !== null}
          onClick={() => {
            onStart();
            void actions.startPart();
          }}
        >
          <PlusIcon aria-hidden />
          <T>New part</T>
        </Button>
        <p className="text-muted-foreground">
          <T>Starts empty on this computer. No link needed.</T>
        </p>
      </div>
    </>
  );
}

/** Before there is a part: sign in and paste a link, or start a new one. */
function OpenPartStudio(props: { readonly threadRef: ScopedThreadRef; readonly syncing: boolean }) {
  const session = useOnshapeSession(props.threadRef);
  // Not in the form, which is gone while nobody is signed in.
  const [url, setUrl] = useState("");
  // With the link, because what is said about one is not true of the next.
  const actions = useCadActions(props.threadRef, `${session.data?._tag}:${url}`);
  /** The account switch that still opens its link. Whatever else the user does ends that. */
  const goingOn = useRef<symbol | null>(null);
  const stopGoingOn = () => {
    goingOn.current = null;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a part can be open here by the time somebody has signed in, and the link would replace it
  useEffect(
    () => () => {
      goingOn.current = null;
    },
    [],
  );
  const switchAccount = () => {
    const mine = (goingOn.current = Symbol());
    return () => {
      if (goingOn.current === mine) void actions.open(url.trim());
    };
  };
  const gt = useGT();
  const messages = useMessages();
  const fromChat = useOpeningLink(props.threadRef);
  /** Pasted into the chat, and not begun with yet. */
  const waiting = fromChat?.stop === null ? fromChat : null;
  const isBusy = props.syncing || actions.pending !== null;
  // Into the field, so that whatever is said about it is said of what stands there.
  if (waiting !== null && !isBusy && url !== waiting.url) setUrl(waiting.url);
  const isDue = session.data?._tag === "signed-in" && !isBusy && url === waiting?.url;
  // The agent can use the parts list as soon as it is saved. The shapes load independently.
  const openFromChat = async (link: OpeningLink) => {
    if (!takeLink(props.threadRef, link, actions.stopOpening)) return;
    const result = await actions.open(link.url, randomUUID());
    const isStopped = isAtomCommandInterrupted(result);
    endLink(
      props.threadRef,
      link,
      result._tag === "Success" ? "open" : isStopped ? "stopped" : "failed",
    );
  };
  const onFromChat = useEffectEvent((link: OpeningLink, opens: boolean) => {
    // It is the last thing the user has asked for.
    stopGoingOn();
    if (opens) void openFromChat(link);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the link comes from the message box, outside this tree, and goes on once somebody has signed in
  useEffect(() => {
    if (waiting !== null) onFromChat(waiting, isDue);
  }, [isDue, waiting]);
  const newPart = (
    <NewPart
      actions={actions}
      syncing={props.syncing}
      onStart={() => {
        stopGoingOn();
        stopLink(props.threadRef);
      }}
    />
  );
  if (session.data === null) {
    return session.error === null ? (
      <Centered title={gt`Loading`} />
    ) : (
      <Centered
        title={gt`Weaver cannot reach Onshape here`}
        text={cadFailureText(session.failure, messages)}
      >
        <RetryButton onClick={session.refresh} />
        {newPart}
        <ActionFailure actions={actions} />
      </Centered>
    );
  }
  switch (session.data._tag) {
    case "signed-out":
      return (
        <Centered
          title={
            waiting === null ? gt`Sign in to open a Part Studio` : gt`Sign in to Onshape to open it`
          }
          text={
            waiting === null
              ? gt`You sign in on Onshape's own page, in a separate browser profile that agents cannot open.`
              : gt`On Onshape's own page. Agents cannot get into that window. Then it goes on by itself.`
          }
        >
          <SignInButton />
          {newPart}
          <ActionFailure actions={actions} />
        </Centered>
      );
    case "signed-in":
      return (
        <ImportForm
          threadRef={props.threadRef}
          url={url}
          onChange={(next) => {
            stopGoingOn();
            setUrl(next);
          }}
          onOpen={() => {
            stopGoingOn();
            void actions.open(url.trim());
          }}
          onSwitchAccount={switchAccount}
          syncing={props.syncing}
          actions={actions}
        >
          {newPart}
        </ImportForm>
      );
  }
}

function ImportForm(props: {
  readonly threadRef: ScopedThreadRef;
  readonly url: string;
  readonly onChange: (url: string) => void;
  readonly onOpen: () => void;
  readonly onSwitchAccount: () => () => void;
  readonly syncing: boolean;
  readonly actions: CadActions;
  readonly children: ReactNode;
}) {
  const { actions, url } = props;
  const preload = useAtomCommand(cadEnvironment.preloadAssembly, { reportFailure: false });
  const gt = useGT();
  const errorId = useId();
  const busy = props.syncing || actions.pending !== null;
  if (actions.pending === "start") return <Centered title={gt`Starting a new part`} />;
  return (
    <Centered
      title={busy ? gt`Opening the link` : gt`Open a part or an assembly`}
      text={
        busy
          ? gt`Weaver is reading it from Onshape.`
          : gt`Paste the link of a Part Studio or an assembly. Changes to a part stay here until you send them.`
      }
    >
      <form
        // The answer says more about a wrong link than the browser does.
        noValidate
        className="flex w-full gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && url.trim() !== "") props.onOpen();
        }}
      >
        <CadLinkField
          url={url}
          onChange={props.onChange}
          onPaste={(text) => {
            const url = asOnshapeLink(text);
            if (url) void preload({ environmentId: props.threadRef.environmentId, input: { url } });
          }}
          readOnly={busy}
          errorId={actions.failed === null ? null : errorId}
          label={gt`Onshape link`}
          placeholder={gt`Paste an Onshape link`}
        />
        <Button type="submit" size="sm" disabled={busy || url.trim() === ""}>
          <T>Open</T>
        </Button>
      </form>
      <ActionFailure id={errorId} actions={actions} onSwitchAccount={props.onSwitchAccount} />
      {actions.pending === "import" ? (
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            // Also when it has just come: nothing that waits for it may go on after this.
            stopLink(props.threadRef);
            actions.stopOpening();
          }}
        >
          <T>Cancel</T>
        </Button>
      ) : null}
      {busy ? null : props.children}
    </Centered>
  );
}

const DismissedBatch = Schema.NullOr(Schema.String);

interface SeenShape {
  readonly repainted: boolean;
  readonly estimating: boolean;
  readonly estimate: CadSizeEstimate | undefined;
  readonly paintedEstimate: CadSizeEstimate | undefined;
  readonly facts: CadShapeFacts;
  /** It is the one that was asked for last. */
  readonly isCurrent: boolean;
}

/** Everything that floats over the model. */
function OpenedPartStudio(props: {
  readonly onRevealWarning: (() => void) | null;
  readonly setStatusLine: (host: HTMLDivElement | null) => void;
  readonly threadRef: ScopedThreadRef;
  readonly syncing: boolean;
  /** Null for a part that is not in Onshape. */
  readonly syncedAt: string | null;
  readonly workingFilesProblem: string | null;
  readonly localCopy: EnvironmentQueryView<CadLocalCopyStatus>;
  readonly batchQuery: EnvironmentQueryView<CadBatch | null>;
  readonly phase: CadModelPhase;
  readonly failure: CadModelFailure | null;
  readonly viewer: CadViewer | null;
  readonly source: CadModelSource;
  readonly heldByTool: boolean;
  readonly holdingMerge: boolean;
  readonly refresh: CadBatch | null;
  /** The row of shapes is there, so a label says which one is on screen. */
  readonly hasRow: boolean;
  /** Of the draft, when that is on screen in place of `source`. */
  readonly lastView: LastView | null;
  readonly restored: boolean;
  readonly nowPreviewId: CadBatchId | undefined;
  /** The rebuild that made this computer's shape, for when that is on screen. */
  readonly localResult: CadLocalResult | null;
  readonly provisional: boolean;
  readonly estimating: boolean;
  readonly estimate: CadSizeEstimate | undefined;
  readonly paintedEstimate: CadSizeEstimate | undefined;
  readonly savedSizePending: boolean;
  readonly updating: boolean;
  readonly previewing: boolean;
  /** The draft’s last one, whatever is on screen. */
  readonly lastRebuild: CadLocalResult | null;
  /** False for a server that does not rebuild drafts. */
  readonly canBuild: boolean;
  /** Null unless Onshape's shape is on screen, and this computer's shape of the draft could be. */
  readonly onShowNow: (() => void) | null;
  /** The one on screen, null while that is another shape. */
  readonly milestone: CadMilestone | null;
  /** What can be seen, which is not `source` yet while that loads. */
  readonly onScreen: CadShapeFacts | null;
  /** Null when nothing is on screen. */
  readonly onSee: (shape: SeenShape | null) => void;
  /** Whether the last view of the draft is on screen, in place of `source`. */
  readonly onEarlier: (isShown: boolean) => void;
  /** Null while there is only one model to show, or the row of shapes to choose from. */
  readonly onCompare: ((next: CadShape) => void) | null;
  readonly onHoldModel: (hold: boolean | "typing") => void;
  readonly openEdits: OpenEdits;
  /** The new parts on the robot, to send with this part. Null without any that can go together with it. */
  readonly newOnRobot: CadPlacing | null;
  /** The robot the part is open beside, null without one or while it is not known. */
  readonly robot: CadAssembly | null;
  /** The same robot. Its list of pieces, and so `robot`, comes a moment later. */
  readonly robotNow: Pick<CadAssembly, "ref"> | null;
  /** While the user is choosing a place, nothing may go to the one saved before. */
  readonly link: LinkQuestion;
  /** Copies of the part are on a robot in another document, so it must not be merged into this one. */
  readonly leavesCopies: boolean;
  /** The server has built one again since, as for someone in another window. */
  readonly onGone: () => void;
  /** Another shape is a key away, whichever is on screen. */
  readonly isComparing: boolean;
  /** It shows this model only while a button is held. */
  readonly isFlipped: boolean;
  /** The user has gone to a milestone, whatever a button shows meanwhile. */
  readonly isMilestoneChosen: boolean;
  readonly pickedVersion: boolean;
}) {
  const { threadRef, syncing, localCopy, batchQuery, phase, source, refresh } = props;
  const { environmentId, threadId } = threadRef;
  const target = { environmentId, input: { threadId } };
  const gt = useGT();
  const messages = useMessages();
  const session = useOnshapeSession(threadRef).data;
  const signedOut = session?._tag === "signed-out";
  const user = session?._tag === "signed-in" ? session.accountId : session?._tag;
  const latest = batchQuery.data;
  const actions = useCadActions(
    threadRef,
    `${user}:${latest?.batchId}:${latest?.state._tag}`,
    latest && hasBranches(latest) ? `${user}:${latest.batchId}` : undefined,
  );
  const draftQuery = useEnvironmentQuery(cadEnvironment.draft(target));
  const history = useEnvironmentQueryData(cadEnvironment.history(target));
  const readDraftVersion = useAtomCommand(cadEnvironment.readDraftVersion, {
    reportFailure: false,
  });
  const { openEdits, setStatusLine } = props;
  const [dismissed, setDismissed] = useLocalStorage(
    `t3code:cad-dismissed-batch:${scopedThreadKey(threadRef)}`,
    null,
    DismissedBatch,
  );
  /** Stays while the dialog closes, which still shows it. */
  const [asked, setAsked] = useState<{ question: SyncQuestion; isOpen: boolean } | null>(null);
  /** Which names were not saved. The list can close with their fields in it, also when a batch takes its place. */
  const [lostNames, setLostNames] = useState<ReadonlyArray<string>>([]);
  const askBeforeSync = (question: SyncQuestion) => setAsked({ question, isOpen: true });
  const isPreview = source._tag === "local" && !!source.preview;
  const isGone =
    ((props.milestone !== null || props.isFlipped) && phase === "empty") ||
    (isPreview && (phase === "empty" || phase === "failed"));
  const reportGone = useEffectEvent(props.onGone);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the store learns that the server no longer has the shape, when it asks for the file
  useEffect(() => {
    if (isGone) reportGone();
  }, [isGone]);
  const isCurrent = phase === "live" || phase === "still";
  const { onScreen, estimating } = props;
  // Gate picks on the visible file until the new Main has painted.
  const beforeMerge = refresh && onScreen?.part && isFromSameBase(refresh, onScreen.part);
  const oldMain = beforeMerge && onScreen?.source._tag === "synced";
  const loadingMerge =
    props.holdingMerge ||
    (beforeMerge &&
      source._tag === "synced" &&
      onScreen?.source._tag === "local" &&
      exactMerge(refresh) === localCopy.data?.copy?.onshape?.source.microversionId &&
      (phase === "loading" || phase === "switching"));
  const viewer = oldMain || loadingMerge ? null : props.viewer;

  const shownVersion = JSON.stringify([
    estimating,
    props.estimate?.modelId,
    props.paintedEstimate?.modelId,
    onScreen?.source,
    onScreen?.checkedBranch,
    onScreen?.restored?.draftRevision,
    onScreen?.sizes,
  ]);
  const lastCanvas = useRef<{ viewer: CadViewer; home: Element | null } | null>(null);
  const see = useEffectEvent((repainted = false) =>
    props.onSee(
      onScreen && {
        facts: onScreen,
        repainted,
        isCurrent,
        estimating,
        estimate: props.estimate,
        paintedEstimate: props.paintedEstimate,
      },
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the model knows what is on screen, and the row of shapes beside it has to say the same
  useLayoutEffect(() => {
    see();
    // The worker can paint before show resolves. Only the notice may end
    // early. Keep tools locked and leave the file handoff to the store.
    const last = lastCanvas.current;
    if (phase !== "switching" || !last || last.viewer.canvas.parentElement !== last.home) return;
    const before = last.viewer.model();
    const stop = last.viewer.onViewChange(() => {
      const next = last.viewer.model();
      if (!next || next === before || last.viewer.canvas.parentElement !== last.home) return;
      stop();
      see(true);
    });
    return stop;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the facts are a new object in every render, and only their content says that something else is on screen
  }, [phase, shownVersion, onScreen?.localResult, onScreen?.milestone]);
  const isEarlier = phase === "earlier";
  const tellEarlier = useEffectEvent(props.onEarlier);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the store knows whether it has a last view of the draft, and the row of shapes has to name it
  useLayoutEffect(() => tellEarlier(isEarlier), [isEarlier]);
  const forget = useEffectEvent(() => props.onSee(null));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- nothing of it is on screen when the thread opens again
  useLayoutEffect(() => () => forget(), []);
  // Temporary whole bodies have synthetic face ids. Keep the view controls,
  // but give the editing layer no surface to pick until a real model arrives.
  const partial =
    source._tag === "local" && !source.preview ? props.localResult?.partly : undefined;
  const bodyPreview = partial?.bodyPreview === true;
  const { savedSizePending } = props;
  const provisional =
    !!oldMain ||
    !!loadingMerge ||
    props.provisional ||
    bodyPreview ||
    savedSizePending ||
    estimating;
  const [wantsToMeasure, setMeasuring] = useState(false);
  if (wantsToMeasure && (oldMain || loadingMerge)) setMeasuring(false);
  const measuring = wantsToMeasure && !provisional;
  /** The part that is cut open, so that another one opens whole. */
  const [cutPart, setCutPart] = useState<string | null>(null);
  const [sectionBar, setSectionBar] = useState<HTMLElement | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const holdsFocus = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a pressed button goes away with the state it acted on, which drops the browser's focus to the page
  useEffect(() => {
    const element = root.current;
    if (element && holdsFocus.current && element.ownerDocument.activeElement?.tagName === "BODY") {
      element.focus({ preventScroll: true });
    }
  });

  const draft = draftQuery.data;
  // A rename replaces the whole list of looks. Queue it with sizes so two edits
  // released by the same Send are built on the preceding save, even before it paints.
  const [writer, setWriter] = useState<DraftWriter | null>(null);
  if (draft && !writer) setWriter(new DraftWriter({ draft, history: history ?? [] }));
  const copy = localCopy.data?.copy;
  // A restored shape can still match the draft's sizes after a sync, but
  // its label and its face and edge IDs belong to the previous base.
  const isOlderSync =
    onScreen?.source._tag === "synced" &&
    (onScreen.source.base?.elementId !== copy?.onshape?.source.elementId ||
      onScreen.source.base?.microversionId !== copy?.onshape?.source.microversionId);
  // While a size swap is painting, neither Main nor the previous size's
  // warnings describe the incoming drawing. A tool can keep the old drawing
  // in use after Undo, in which case its stale warning still matters.
  const swappingSize =
    !props.pickedVersion &&
    ((!props.heldByTool &&
      copy?.operationCount === 0 &&
      onScreen?.source._tag === "local" &&
      !onScreen.source.preview &&
      onScreen.source.draftRevision < copy.draftRevision) ||
      (source._tag === "local" &&
        onScreen?.source._tag === "synced" &&
        (savedSizePending || sizesOf(draft))));
  const labelled =
    swappingSize ||
    estimating ||
    isOlderSync ||
    (onScreen?.source._tag === "synced" && (!copy?.onshape || props.restored))
      ? null
      : onScreen;
  const from = copy?.onshape?.source;
  // Identify the visible file even while the viewer is fetching a replacement.
  const mergedAt = latest && exactMerge(latest);
  // The copy clears before the rows catch up, and Main can arrive after
  // the receipt closes. The visible local drawing already shows these sizes.
  const drawn = onScreen?.localResult;
  const showsSentSizes =
    copy?.operationCount === 0 &&
    !copy.workingFilesProblem &&
    from &&
    mergedAt === from.microversionId &&
    latest &&
    isSamePart(from, latest.plan.source) &&
    !latest.plan.operations.length &&
    !latest.plan.partLooks?.length &&
    onScreen?.source._tag === "local" &&
    !onScreen.source.preview &&
    onScreen.source.draftRevision === latest.plan.draftRevision &&
    drawn &&
    (drawn.partly
      ? (onScreen.studioPicture || (drawn.partly.level && drawn.partly.made.length)) &&
        !drawn.partly.missesParts &&
        !drawn.partly.leftOut.length
      : !drawn.stop && !drawn.leftOut.length) &&
    onScreen.part &&
    isFromSameBase(latest, onScreen.part) &&
    onScreen.sizes &&
    Equal.equals(onScreen.sizes, latest.plan.variableChanges);
  // Rebasing can advance the revision without changing any size on screen.
  const sameSizes =
    labelled?.source._tag === "local" &&
    labelled.sizes &&
    labelled.part &&
    latest &&
    isFromSameBase(latest, labelled.part) &&
    mergedAt === from?.microversionId &&
    copy &&
    draft &&
    showsRebasedSizes(labelled.sizes, labelled.source.draftRevision, latest.plan, copy, draft);
  const showsMerge =
    mergedAt &&
    latest &&
    ((labelled?.source._tag === "batch" &&
      labelled.source.batchId === latest.batchId &&
      labelled.checkedBranch === latest.checkedBranch) ||
      (labelled?.source._tag === "synced" &&
        from &&
        isSamePart(from, latest.plan.source) &&
        from.microversionId === mergedAt))
      ? latest
      : null;
  // A copied document keeps its elements' ids.
  const openPart = from ? `${from.documentId}:${from.elementId}` : "local";
  if (cutPart && (oldMain || loadingMerge)) setCutPart(null);
  const cutting = cutPart === openPart && !estimating && !oldMain && !loadingMerge;
  // The same canvas can display a superseded drawing without reporting
  // live, or move to a popout. Only its current panel owns the pick mode.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- switch the shared viewer's pick mode before it can receive input
  useLayoutEffect(() => {
    if (viewer) lastCanvas.current = { viewer, home: viewer.canvas.parentElement };
    const last = lastCanvas.current;
    if (!last || last.viewer.canvas.parentElement !== last.home) return;
    if (last.viewer.canvas.style.visibility === "hidden") {
      lastCanvas.current = null;
      return;
    }
    last.viewer.setPickMode(viewer && !savedSizePending ? "geometry" : "none");
  }, [viewer, savedSizePending]);
  // Without the result there is no editing on this computer's shape, which must never pass for Onshape's.
  // A milestone is not the draft, so there is nothing on it to edit. What is only there while a button is
  // held is not for editing either.
  const shows =
    props.isFlipped || source._tag === "milestone"
      ? null
      : source._tag === "local"
        ? (source.preview ?? props.localResult)
        : source._tag;
  const batch = shownBatch(latest, draft, dismissed);
  const isOther = batch !== null && !!copy && isOfOtherPart(batch, copy);
  const broken = [localCopy, draftQuery, batchQuery].find(({ error }) => error !== null);
  const unreadableEdits = props.workingFilesProblem !== null;
  const isUnbuilt =
    props.milestone === null &&
    draft?.workingFeatures.length === 0 &&
    // Whoever has deleted all of it here still has it in Onshape.
    draft.baseFeatures.length === 0;
  /** Nothing to see, to use a tool on, to list or to undo. */
  const isBlank =
    phase === "empty" &&
    isUnbuilt &&
    draft.variableStudios.length + draft.variableTables.length === 0 &&
    (history ?? []).length <= 1;
  // While the previous drawing is visible its tools stay mounted. Only a live viewer can act on it.
  const toolbar = !isBlank && (!isLoading(phase) || (phase === "loading" && onScreen !== null));
  const [isRowFolded] = useShapesFolded();
  const { EditLayer } = cadPanelSlots;
  // A part that Onshape has never seen needs no sign-in before it is sent, and the form for that asks.
  const needsSignIn = signedOut && (props.syncedAt !== null || batch !== null);
  const notices = (
    <>
      {isOther ? (
        <p className="text-warning-foreground">
          <T>These changes are for another Part Studio, not for the part you have open.</T>
        </p>
      ) : null}
      {needsSignIn ? (
        <p className="flex flex-wrap items-center gap-2">
          <T>You are signed out of Onshape.</T>
          <SignInButton />
        </p>
      ) : null}
      <ActionFailure actions={actions} />
      {broken === undefined ? null : (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-destructive-foreground">
            {cadFailureText(broken.failure, messages)}
          </p>
          <RetryButton
            onClick={() => {
              localCopy.refresh();
              draftQuery.refresh();
              batchQuery.refresh();
            }}
          />
        </div>
      )}
      {props.workingFilesProblem === null ? null : (
        <UnreadableEdits threadRef={actions.threadRef} problem={props.workingFilesProblem} />
      )}
    </>
  );
  // Without a draft there is no editing layer to put them in.
  const hasEditLayer = draft !== null && shows !== null;
  /** For Escape, after what the editing layer has open. */
  const closeTool = () => {
    // Without the toolbar it only waits to go on.
    if (toolbar && measuring) setMeasuring(false);
    else if (cutting) setCutPart(null);
    else return false;
    return true;
  };
  // A milestone has no editing layer to ask it.
  usePanelKeys({ escape: () => !hasEditLayer && closeTool() });
  const [wordsPlace, setWordsPlace] = useState<HTMLDivElement | null>(null);
  const [newsPlace, setNewsPlace] = useState<HTMLDivElement | null>(null);
  const floatingSend = batch && !isOther && (isSendProgress(batch) || isSendResult(batch));
  const deletions = oldMain
    ? refresh.plan.operations.flatMap((op) =>
        op._tag === "add-feature" &&
        op.feature.featureType === "deleteBodies" &&
        !op.feature.suppressed &&
        !op.feature.namespace
          ? [op.feature]
          : [],
      )
    : [];
  const notes = (
    <>
      {loadingMerge && phase !== "failed" && phase !== "empty" ? (
        <LoadingMerge />
      ) : (isPreview && (isGone || (phase === "loading" && !props.pickedVersion))) ||
        (showsSentSizes && source._tag === "synced" && phase === "loading") ||
        (floatingSend && isLoading(phase) && phase !== "earlier") ? null : (
        <ModelNote
          threadRef={threadRef}
          phase={phase}
          failure={props.failure}
          source={source}
          partsWithoutShape={copy?.partsWithoutShape ?? 0}
          isUnbuilt={isUnbuilt}
          isBlank={isBlank}
          isInOnshape={props.syncedAt !== null}
          hasChanges={!!copy?.operationCount}
          lastView={props.lastView}
        />
      )}
      {oldMain ? (
        <p role="alert" className={CAD_NOTE_CLASS}>
          <T>This model is from before the merge.</T>{" "}
          {deletions.map(({ name, featureId }) => (
            <span key={featureId}>{gt`Parts removed by “${{ name }}” are still visible.`} </span>
          ))}
        </p>
      ) : null}
      {copy?.isOlderThanRobot && !syncing && !isSending(batch, draft) ? (
        <p role="alert" className={CAD_NOTE_CLASS}>
          {batch === null || isOther ? (
            <T>This part is older than the assembly. Sync to bring it up to date.</T>
          ) : (
            <T>This part is older than the assembly. Finish this send, then sync.</T>
          )}
        </p>
      ) : null}
      {toolbar && measuring && (viewer !== null || phase === "loading" || phase === "switching") ? (
        <p role="status" className={CAD_NOTE_CLASS}>
          <T>Click one or two faces or edges. Curves are approximate.</T>
        </p>
      ) : props.onCompare === null &&
        !props.hasRow &&
        !(showsSentSizes && draft?.revision === latest.plan.draftRevision) &&
        !savedSizePending &&
        draft !== null &&
        changeCount(draft) > 0 &&
        phase === "live" ? (
        <p className={cn(CAD_NOTE_CLASS, "text-muted-foreground")}>
          <T>The model does not show your changes yet.</T>
        </p>
      ) : null}
      {cutting ? (
        <div ref={setSectionBar} className="flex max-w-full flex-col items-center gap-1.5" />
      ) : null}
    </>
  );
  const viewTools = (
    <CadViewTools
      viewer={viewer}
      measuring={measuring}
      isConfirmed={!provisional}
      onMeasure={setMeasuring}
      cutting={cutting}
      onCut={(isOn) => setCutPart(isOn ? openPart : null)}
    />
  );
  const isUnreadable = phase === "empty" || phase === "failed";
  // Comparing with the synced model does not end the wait for the rebuilt one.
  const rebuiltModel = source._tag !== "batch" ? null : isUnreadable ? NO_MODEL : viewer;
  const shape = batch?.state._tag === "ready-to-merge" && !isOther ? batch.state.shape : undefined;
  useMarkedPlaces(phase === "live" && source._tag === "batch" ? viewer : null, shape);
  const hasNotices =
    needsSignIn || actions.failed !== null || broken !== undefined || unreadableEdits;

  // Keep the check mounted and the camera fixed while B clears the view. Move focus
  // off the hidden action first so Enter cannot merge a shape the user is comparing.
  const review = useRef<HTMLDivElement>(null);
  const reviewFocus = useRef<HTMLElement | null>(null);
  const comparing =
    props.isFlipped &&
    batch?.state._tag === "ready-to-merge" &&
    !isOther &&
    !batch.agreed &&
    !batch.asks;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- return focus only if the user stayed where the temporary comparison put it
  useLayoutEffect(() => {
    const element = review.current;
    const panel = root.current;
    if (!element || !panel) return;
    if (comparing) {
      reviewFocus.current = element.querySelector<HTMLElement>(":focus");
      if (reviewFocus.current) panel.focus({ preventScroll: true });
      element.hidden = true;
    } else {
      element.hidden = false;
      if (element.ownerDocument.activeElement === panel) {
        reviewFocus.current?.focus({ preventScroll: true });
      }
      reviewFocus.current = null;
    }
  }, [comparing]);

  const hideDraftActions = props.isFlipped || !!onScreen?.milestone;
  const card =
    batch === null ? null : (
      <CadBatchCard
        key={batch.batchId}
        batch={batch}
        draft={isOther ? null : draft}
        hideDraftActions={props.isMilestoneChosen || hideDraftActions}
        isOfOtherPart={isOther}
        syncing={syncing}
        actions={actions}
        onDiscard={discardWith(actions, props.link)}
        leavesCopies={props.leavesCopies}
        unreadableEdits={unreadableEdits}
        notices={floatingSend ? null : notices}
        newsPlace={floatingSend ? newsPlace : null}
        rebuiltModel={rebuiltModel}
        isOnOtherRobot={
          batch.plan.placed !== undefined &&
          props.robotNow !== null &&
          !isOn(batch.plan.placed.on, props.robotNow)
        }
        dismissed={dismissed === dismissalOf(batch)}
        onDismiss={() => setDismissed(dismissalOf(batch))}
        onAskBeforeSync={askBeforeSync}
        openEdits={openEdits}
      />
    );

  /** Beside whatever is in the corner, never under it. */
  const lost =
    lostNames.length === 0 ? null : (
      <div
        className={cn(
          CAD_SURFACE_CLASS,
          "z-20 flex w-75 max-w-full shrink-0 items-center gap-3 px-3 py-2",
        )}
      >
        {/* Names can be long, and what is below this has to keep its room. */}
        <div
          role="alert"
          className="max-h-16 min-w-0 flex-1 overflow-y-auto overscroll-contain wrap-anywhere text-warning-foreground"
        >
          {lostNames.map((problem, at) => (
            // oxlint-disable-next-line react/no-array-index-key -- they are only added at the end, and all go at once
            <p key={at}>{problem}</p>
          ))}
        </div>
        <Button size="xs" variant="outline" onClick={() => setLostNames([])}>
          <T>Got it</T>
        </Button>
      </div>
    );
  return (
    <div
      ref={root}
      tabIndex={-1}
      data-cad-in-use={(cutting || measuring ? "tool" : undefined) satisfies InUse}
      className="pointer-events-none absolute inset-0 outline-none [container-type:size] [--cad-notes:min(11rem,max(30cqh,7.5rem))]"
      onFocus={() => (holdsFocus.current = true)}
      onBlur={() => (holdsFocus.current = false)}
    >
      {isBlank ? (
        <p
          role="status"
          className="absolute inset-0 grid place-content-center p-6 text-center text-muted-foreground text-sm *:max-w-72"
        >
          <span>
            <NothingBuilt threadRef={threadRef} isInOnshape={props.syncedAt !== null} />
          </span>
        </p>
      ) : null}
      {/* Before the editing layer, whose controls lie over the arrow. */}
      {cutPart === openPart ? (
        <div hidden={estimating}>
          <CadSection
            key={openPart}
            viewer={provisional ? null : viewer}
            unit={draft === null ? "mm" : lengthUnit(draft.workingFeatures)}
            bar={estimating ? null : sectionBar}
            onClose={() => setCutPart(null)}
          />
        </div>
      ) : null}
      {draft === null || shows === null ? null : (
        <EditLayer
          threadRef={threadRef}
          viewer={bodyPreview || isOlderSync || savedSizePending || estimating ? null : viewer}
          writer={writer ?? undefined}
          draft={draft}
          batch={isOther ? null : latest}
          shows={shows}
          history={history ?? []}
          readVersion={async (revision) => {
            const result = await readDraftVersion({ environmentId, input: { threadId, revision } });
            return result._tag === "Success" ? result.value : null;
          }}
          readOnly={false}
          toolbar={toolbar}
          isBlank={isBlank}
          viewTools={viewTools}
          wordsPlace={wordsPlace}
          measuring={toolbar && measuring}
          onStopMeasuring={() => setMeasuring(false)}
          onEscape={closeTool}
          onHoldModel={props.onHoldModel}
          robot={props.robot}
          built={props.lastRebuild}
          canBuild={props.canBuild}
          newestRevision={copy?.draftRevision ?? draft.revision}
          onShowNow={props.onShowNow}
          updateDraft={openEdits.updateDraft}
          onTyping={openEdits.startTyping}
          runEdit={openEdits.runEdit}
        />
      )}
      {viewer !== null && draft !== null && toolbar && measuring ? (
        <CadMeasure viewer={viewer} unit={lengthUnit(draft.workingFeatures)} />
      ) : null}
      <InModelHeader at="source">
        {copy && labelled !== null ? (
          <CadShapeLabel
            onRevealWarning={props.onRevealWarning}
            shown={labelled.source}
            merged={showsMerge !== null}
            isBehind={
              labelled.source._tag === "local"
                ? labelled.source.draftRevision !== copy.draftRevision && !sameSizes
                : showsMerge !== null &&
                  copy.operationCount > 0 &&
                  copy.draftRevision > showsMerge.plan.draftRevision
            }
            isPreviewing={props.previewing}
            updating={props.updating || savedSizePending}
            result={labelled.localResult}
            milestone={labelled.milestone}
            isSaidBelow={
              props.hasRow &&
              !isRowFolded &&
              // Then it has to say which one is on screen, and to keep its place, or the model would jump.
              !props.isComparing &&
              labelled.milestone === null &&
              labelled.source._tag === source._tag &&
              (source._tag !== "local" ||
                (labelled.source._tag === "local" &&
                  source.preview?.batchId === labelled.source.preview?.batchId &&
                  source.preview?.batchId === props.nowPreviewId &&
                  ((props.updating && !source.preview) ||
                    (source.modelId === labelled.source.modelId &&
                      source.draftRevision === labelled.source.draftRevision))))
            }
          />
        ) : null}
      </InModelHeader>
      <BatchAnnouncement threadRef={threadRef} batch={batch} />
      {asked === null ? null : (
        <CadSyncQuestion
          asked={asked.question}
          open={asked.isOpen}
          onOpenChange={(isOpen) => setAsked({ ...asked, isOpen })}
          actions={actions}
        />
      )}
      <div className="absolute inset-x-2.5 top-2.5 ml-(--cad-rail) flex max-h-[calc(100%-5rem-var(--cad-row))] flex-col items-end gap-1.5 *:pointer-events-auto">
        {/* Sending before the last batch is known could start on top of unfinished work. */}
        {(batch !== null && !(isOver(batch, draft) && props.newOnRobot !== null)) ||
        draft === null ||
        batchQuery.error !== null ||
        props.isMilestoneChosen ? null : (
          // Send acts on the draft, and must not seem to send the milestone on screen. While that is only held,
          // or still there, this keeps what the user has open or types in it.
          <div className={cn("contents", hideDraftActions && "invisible")}>
            <DraftControls
              hidden={hideDraftActions}
              draft={draft}
              syncing={syncing}
              waitingForPart={waitsForDraft(syncing, copy, draft, props.newOnRobot)}
              syncedAt={props.syncedAt}
              signedOut={signedOut}
              canApply={!props.link.isAsking && !props.leavesCopies}
              onAskBeforeSync={askBeforeSync}
              onAskForLink={() => props.link.ask()}
              unreadableEdits={unreadableEdits}
              actions={actions}
              placing={props.newOnRobot}
              ownParts={props.lastRebuild?.ownParts}
              onRename={async (part, name) => {
                if (!writer) return changedElsewhere(gt);
                return openEdits.runEdit((updateDraft) =>
                  writer.run(
                    { threadId, updateDraft, explain: (failure) => saveProblem(gt, failure) },
                    ({ draft: latest, isOwn }) => {
                      for (let next = draft.revision + 1; next <= latest.revision; next++) {
                        if (!isOwn(next) && !openEdits.isLinkRevision(next))
                          return { problem: changedElsewhere(gt) };
                      }
                      const partLooks = renamed(latest, part, name);
                      return partLooks === null
                        ? { problem: changedElsewhere(gt) }
                        : { operations: [], partLooks };
                    },
                  ),
                );
              }}
              onLostName={(problem) => setLostNames((others) => [...others, problem])}
              openEdits={openEdits}
            />
          </div>
        )}
        {card === null || isOther || floatingSend ? lost : null}
        {/* A failed queue request must not push the drawing warning or its Close button offscreen. */}
        {(batch === null || floatingSend) && hasNotices ? (
          <div
            className={cn(
              CAD_SURFACE_CLASS,
              // The answer to a click must be seen, so it lies over the list, below its Close button.
              actions.failed !== null && "z-20 @max-2xl:mt-10",
              "flex min-h-0 w-75 max-w-full flex-col items-start gap-2 overflow-y-auto p-3",
            )}
          >
            {notices}
          </div>
        ) : null}
        {isOther ? <div className="flex min-h-0 w-full @2xl:w-auto">{card}</div> : null}
      </div>
      {toolbar && (props.milestone !== null || props.isFlipped) ? (
        <CadToolRail>{viewTools}</CadToolRail>
      ) : null}
      {/* One column, so that the words and the card never cover each other. With room, the card goes to its top. */}
      <div
        className={cn(
          "absolute inset-x-2.5 bottom-2.5 mb-(--cad-row) ml-(--cad-rail) flex max-h-[calc(100%-4rem-var(--cad-row))] flex-col items-center gap-2 @2xl:top-2.5 @2xl:max-h-none @2xl:flex-col-reverse @2xl:justify-between",
          // The last edit can leave Shapes before its receipt clears.
          floatingSend && "[--cad-row:var(--cad-row-height)]",
        )}
      >
        <div className="z-20 flex w-full shrink-0 flex-col items-center gap-1.5">
          <div data-cad-status className={cn(CAD_STATUS_CLASS, "group/status max-h-(--cad-notes)")}>
            {floatingSend ? card : null}
            <div
              ref={setStatusLine}
              className="peer/drawing flex flex-col gap-1.5 overflow-y-auto has-[>:not(:empty)]:min-h-9 has-[>:not(:empty)]:shrink not-has-[>:not(:empty)]:sr-only"
            />
            {/* The notice about the drawing goes and comes back while a line above it stays. */}
            <div
              aria-hidden
              className="hidden h-18.5 [@container(max-height:33rem)]:h-9 group-has-[[data-send-news]:not(:empty)]/status:block peer-has-[>:not(:empty)]/drawing:hidden!"
            />
            {notes}
            <div
              ref={setNewsPlace}
              data-send-news
              className={cn(
                CAD_SURFACE_CLASS,
                "flex flex-col gap-1.5 px-3 py-1.5 text-muted-foreground empty:hidden",
              )}
            />
          </div>
          <div
            ref={setWordsPlace}
            className="order-first flex max-w-full flex-col items-center gap-1.5 empty:hidden"
          />
          {props.onCompare === null ? null : (
            <VersionSwitch source={source} onChange={props.onCompare} />
          )}
        </div>
        {card === null || isOther || floatingSend ? null : (
          <div className="pointer-events-auto z-20 flex min-h-0 w-full flex-col items-end gap-1.5 @2xl:w-auto @2xl:self-end">
            {lost}
            <div ref={review} className="flex min-h-0 w-full">
              {card}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** The draft's changes and the ways to send them or read Onshape again. */
function DraftControls(props: {
  readonly hidden: boolean;
  readonly draft: Parameters<typeof CadSyncButton>[0]["draft"];
  readonly syncing: boolean;
  readonly waitingForPart: boolean;
  /**
   * From the local copy: a sync that finds nothing new leaves the draft as it was. Null for a part that
   * is not in Onshape, which needs a link before it can be sent.
   */
  readonly syncedAt: string | null;
  readonly signedOut: boolean;
  readonly canApply: boolean;
  readonly onAskBeforeSync: (question: SyncQuestion) => void;
  readonly onAskForLink: () => void;
  readonly unreadableEdits: boolean;
  readonly actions: CadActions;
  /** The new parts on the robot, which go together with the changes. Null without any that can. */
  readonly placing: CadPlacing | null;
  readonly ownParts: OwnParts | undefined;
  readonly onRename: RenamePart;
  readonly onLostName: (problem: string) => void;
  readonly openEdits: OpenEdits;
}) {
  const { draft, syncing, syncedAt, signedOut, unreadableEdits, actions, placing } = props;
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const partsNote = useId();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const focusList = useRef(false);
  const count = changeCount(draft);
  const canSend = !signedOut && syncedAt !== null;
  const sync = !canSend ? null : (
    <CadSyncButton
      draft={draft}
      compact={count === 0}
      syncing={syncing}
      actions={actions}
      syncedAt={syncedAt}
      unreadableEdits={unreadableEdits}
      onAsk={props.onAskBeforeSync}
    />
  );
  const parts = placing?.parts.length ?? 0;
  const [isWaiting, setWaiting] = useState(false);
  const sendBy = async (way: SendWay) => {
    setWaiting(true);
    await props.openEdits
      .settle(draft.revision, (revision) => actions.apply(way, revision, placing ?? undefined))
      .finally(() => setWaiting(false));
  };
  const send =
    !canSend || !props.canApply || count + parts === 0 ? null : (
      <CadSendButton
        threadRef={actions.threadRef}
        aria-describedby={parts === 0 ? undefined : partsNote}
        disabled={props.waitingForPart || unreadableEdits || isWaiting || actions.pending !== null}
        onClick={() => void sendBy("merge")}
        onCheckFirst={() => void sendBy("check")}
      />
    );
  const openEdit = props.openEdits.isStopped ? <OpenEditNote className={CAD_NOTE_CLASS} /> : null;
  const partsToo =
    send === null || parts === 0 ? null : (
      <p id={partsNote} className={CAD_NOTE_CLASS}>
        {gt`${plural(
          { count: parts },
          {
            one: part`Also sends ${{ count: parts }} new part in the assembly.`,
            other: part`Also sends ${{ count: parts }} new parts in the assembly.`,
          },
        )}`}
      </p>
    );
  const controls = (
    <InModelHeader at="end">
      <div className={cn("flex items-center gap-1", props.hidden && "invisible")}>
        {count === 0 ? (
          <>
            {sync}
            {send}
          </>
        ) : (
          <>
            <HeaderButton
              icon={FileDiffIcon}
              label={gt`${plural(
                { count },
                { one: part`${{ count }} change`, other: part`${{ count }} changes` },
              )}`}
              expanded={open}
              controls={open ? listId : undefined}
              onClick={(event) => {
                trigger.current = event.currentTarget;
                focusList.current = event.detail === 0;
                setOpen(!open);
              }}
            >
              <span>{count}</span>
              <ChevronDownIcon aria-hidden className={open ? "rotate-180" : undefined} />
            </HeaderButton>
            {send}
          </>
        )}
      </div>
    </InModelHeader>
  );
  if (count === 0)
    return sync === null ? null : (
      <>
        {controls}
        {partsToo}
        {openEdit}
      </>
    );
  return (
    <>
      {controls}
      {partsToo}
      {openEdit}
      {open ? (
        <div
          id={listId}
          tabIndex={-1}
          ref={(list) => {
            if (list && focusList.current) {
              focusList.current = false;
              list.focus({ preventScroll: true });
            }
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.defaultPrevented) return;
            event.stopPropagation();
            setOpen(false);
            trigger.current?.focus();
          }}
          className={cn(
            CAD_SURFACE_CLASS,
            "z-20 flex min-h-0 w-75 max-w-full flex-col gap-1 py-1.5 @max-2xl:mt-10",
          )}
        >
          <CadChangeList
            otherParts={draft.otherParts}
            operations={draft.operations}
            baseFeatures={draft.baseFeatures}
            values={valueChanges(draft.variableStudios, draft.variableChanges)}
            looks={draft.partLooks}
            ownParts={props.ownParts}
            onRename={props.onRename}
            onTyping={props.openEdits.startTyping}
            onLostName={props.onLostName}
          />
          <div className="flex justify-end gap-1.5 border-t border-border/60 px-1.5 pt-1.5">
            {/* Until its first merge, a part can still go elsewhere. */}
            {syncedAt !== null && draft.baseFeatures.length === 0 && props.canApply ? (
              <Button size="xs" variant="ghost-muted" onClick={props.onAskForLink}>
                <T>Use another link</T>
              </Button>
            ) : null}
            {sync}
          </div>
        </div>
      ) : null}
    </>
  );
}

const isLoading = (phase: CadModelPhase) =>
  phase === "loading" || phase === "still" || phase === "earlier";

/** A send is under way, or was merged and not read into the part yet. Until then main is newer because of it. */
const isSending = (batch: CadBatch | null, draft: CadDraft | null) => {
  if (batch === null) return false;
  if (batch.finishing) return true;
  const { _tag } = batch.state;
  return _tag.startsWith("merged")
    ? isCopyBehind(batch, draft)
    : ["applying", "checking", "merging"].includes(_tag);
};

// Time changes the explanation. Only a result can make a different file safe to use.
function LoadingMerge() {
  const [start] = useState(() => Date.now());
  const slow = useDeadlinePassed(start + 30_000);
  const stalled = useDeadlinePassed(start + 300_000);
  return (
    <p role="status" className={CAD_NOTE_CLASS}>
      {stalled ? (
        <T>The new model could not be loaded. This is your last view of it.</T>
      ) : slow ? (
        <T>Still loading the new model. This is your last view of it.</T>
      ) : (
        <T>Loading the model. This is your last view of it.</T>
      )}
    </p>
  );
}

function LoadingModel() {
  const [deadline] = useState(() => Date.now() + 500);
  return useDeadlinePassed(deadline) ? (
    <p role="status" className={CAD_NOTE_CLASS}>
      <T>Loading the model</T>
    </p>
  ) : null;
}

/** Says so whenever the model on screen is not live. */
function ModelNote(props: {
  readonly threadRef: ScopedThreadRef;
  readonly phase: CadModelPhase;
  readonly failure: CadModelFailure | null;
  readonly source: CadModelSource;
  /** How many Onshape lists and gave no shape for, at the last sync. */
  readonly partsWithoutShape: number;
  /** A part without a single feature. */
  readonly isUnbuilt: boolean;
  /** The panel says it in its middle then. */
  readonly isBlank: boolean;
  readonly isInOnshape: boolean;
  readonly hasChanges: boolean;
  readonly lastView: LastView | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  if (props.phase === "earlier") {
    return (
      <p role="status" className={CAD_NOTE_CLASS}>
        {props.lastView === "disconnected" ? (
          <>
            {gt`Reconnecting...`} <T>This is your last view of the model.</T>
          </>
        ) : props.lastView === "ended" ? (
          // Why nothing newer comes is said by the row of shapes.
          <T>This is your last view of the model.</T>
        ) : (
          <T>Loading the model. This is your last view of it.</T>
        )}
      </p>
    );
  }
  if (props.source._tag === "local" && !props.source.preview && isLoading(props.phase)) return null;
  switch (props.phase) {
    case "loading":
      return <LoadingModel key={JSON.stringify(props.source)} />;
    case "switching":
      return null;
    case "still":
      // The user may have last seen their draft, which Main only stands in for.
      if (props.source._tag === "synced" && props.hasChanges)
        return <LoadingModel key={JSON.stringify(props.source)} />;
      return (
        <p role="status" className={CAD_NOTE_CLASS}>
          <T>Loading the model. This is your last view of it.</T>
        </p>
      );
    case "failed":
      return (
        <div className={cn(CAD_NOTE_CLASS, "flex flex-col items-center gap-2")}>
          <p role="alert">
            <T>The model could not be shown.</T> {modelFailureText(props.failure?.error, messages)}{" "}
            <T>Your draft is safe.</T>
          </p>
          {props.failure ? (
            <div className="pointer-events-auto">
              <RetryButton onClick={props.failure.retry} />
            </div>
          ) : null}
        </div>
      );
    case "empty":
      if (props.source._tag === "synced" && props.partsWithoutShape > 0)
        return (
          <p role="alert" className={CAD_NOTE_CLASS}>
            {gt`${plural(
              { count: props.partsWithoutShape },
              {
                one: part`Onshape gave no shape for the ${{ count: props.partsWithoutShape }} part of this Part Studio. Sync to ask again.`,
                other: part`Onshape gave no shape for the ${{ count: props.partsWithoutShape }} parts of this Part Studio. Sync to ask again.`,
              },
            )}`}
          </p>
        );
      if (props.isBlank) return null;
      return (
        <p role="status" className={CAD_NOTE_CLASS}>
          {props.source._tag === "batch" ? (
            <T>There is no model of your changes to show. The check still counts.</T>
          ) : props.isUnbuilt ? (
            <NothingBuilt threadRef={props.threadRef} isInOnshape={props.isInOnshape} />
          ) : (
            <T>There is no model to show yet.</T>
          )}
        </p>
      );
    case "live":
      return null;
  }
}

/** As the list of threads says it, but not while the agent only waits for its turn. */
function isAtWork(shell: EnvironmentThreadShell | null): boolean {
  if (shell === null || shell.runtime?.status === "queued" || shell.runtime?.status === "waiting")
    return false;
  const status = resolveThreadListStatus(shell);
  return status === "preparing" || status === "working";
}

function NothingBuilt(props: {
  readonly threadRef: ScopedThreadRef;
  readonly isInOnshape: boolean;
}) {
  const isAgentWorking = useQuietThreadShellSelector(props.threadRef, isAtWork);
  return isAgentWorking ? (
    <T>The agent is working. The model appears here once there is something to see.</T>
  ) : props.isInOnshape ? (
    <T>This Part Studio is empty. Tell the agent what to make.</T>
  ) : (
    <T>
      Nothing built yet. Tell the agent what to make. The model appears here once there is something
      to see.
    </T>
  );
}

/** Compares what Onshape rebuilt on the temporary branch with the version last synced. */
function VersionSwitch(props: {
  readonly source: CadModelSource;
  readonly onChange: (next: CadShape) => void;
}) {
  const gt = useGT();
  const shown = props.source._tag;
  return (
    <div
      className={cn(
        CAD_NOTE_CLASS,
        "pointer-events-auto flex flex-wrap items-center justify-center gap-2 py-1.5",
      )}
    >
      <ToggleGroup
        aria-label={gt`Model to show`}
        value={[shown]}
        onValueChange={([next]) => {
          if (next === "synced" || next === "batch") props.onChange(next);
        }}
      >
        <Toggle value="batch">
          <T>With changes</T>
        </Toggle>
        <Toggle value="synced">
          <T>Synced</T>
        </Toggle>
      </ToggleGroup>
    </div>
  );
}
