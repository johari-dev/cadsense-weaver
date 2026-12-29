import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  CadAssembly,
  CadAssemblyStatus,
  CadBatch,
  CadBoughtPart,
  CadLocalCopyStatus,
  CadLocalRebuild,
  CadDraft,
  CadDraftPreview,
  CadPartStudioRef,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { combined, pieceId } from "@t3tools/shared/cadAssembly";
import { holdTargetOf } from "@t3tools/shared/cadHoldTarget";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { ChevronLeftIcon, CloudIcon, RefreshCwIcon, XIcon } from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Button } from "../../components/ui/button";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { useStableCallback } from "../../hooks/useStableCallback";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { CadModelArea, CadToolRail, HeaderButton, InModelHeader } from "../CadToolRail";
import { IconButton } from "../edit/CadFeatureCard";
import { stopLink } from "../chatLinks";
import { usePanelKeys } from "../panelKeys";
import {
  CAMERA_MOVED_BY_USER,
  type CadShownModel,
  type CadViewer,
  type Vec3,
} from "../viewer/cadViewerTypes";
import { cadEnvironment } from "./cadEnvironment";
import { cadFailureText, modelFailureText, needsOnshapeOpened } from "./cadErrorText";
import {
  ActionFailure,
  Centered,
  RetryButton,
  useOnshapeSession,
  useTooltipWithAccount,
} from "./CadNotes";
import { BoughtPartCard } from "./CadBoughtPart";
import {
  MovedTooLate,
  NewPartCard,
  NewPartsHistory,
  PartsCount,
  RobotVisibility,
} from "./CadNewParts";
import { HoldRow, type NotChosen } from "./CadHoldPart";
import { MatesMark } from "./CadMates";
import { MoveArrows, MoveRow } from "./CadMovePart";
import { CadOpenAnother } from "./CadOpenAnother";
import { CadPartsList, type ClickedPart } from "./CadPartsList";
import { boughtId, useBoughtParts } from "./boughtParts";
import {
  exactMerge,
  finishedLocalResult,
  hasBranches,
  isFromSameBase,
  isOfOtherPart,
  isSamePart,
  mayHaveLanded,
  showsRebasedSizes,
  sizesOf,
} from "./cadStage";
import { useMovePart } from "./movePart";
import { isOpenHere, linkOf, PartSizes, useLoadPicked } from "./CadPartInRobot";
import { PickedPartCard, ShowPartButton, useOpenPart } from "./CadRobotPart";
import { canSendWith, isOfRobot, needsLinkFor, RobotSend } from "./CadRobotSend";
import type { InUse } from "./followAgent";
import type { LinkQuestion } from "./linkQuestion";
import type { OpenEdits } from "./openEdits";
import { DriveTool, useDrivePanel } from "./CadDrivePanel";
import { CadSection } from "./CadSection";
import { CadMeasure, CadViewTools } from "./CadViewTools";
import { asPieces, drawnParts, placesOf, useNewParts, useShowsRobot } from "./newParts";
import { noteRobotView, robotViewOf } from "./robotOrPart";
import { countParts, noteOf, pickedPart, shapelessParts, studioOf } from "./robotRows";
import { OpenOnshapeButton } from "./OpenOnshapeButton";
import { OtherAccount } from "./OtherAccount";
import { SignInButton } from "./SignInButton";
import { type CadModelFailure, type CadModelPhase, cadPanelSlots } from "./slots";
import { CAD_NOTE_CLASS, CAD_STATUS_CLASS, CAD_SURFACE_CLASS } from "./surface";
import { type CadActions, useCadActions, useIsMerging } from "./useCadActions";

const SHOWN = { _tag: "assembly" } as const;
const NO_ROBOT = "none";

/** Whether a view of the whole box from before leaves out a good part of the one now. */
const outgrows = (now: CadShownModel, before: CadShownModel) => {
  const across = Math.hypot(...before.max.map((end, axis) => end - before.min[axis]!));
  const beyond = now.max.flatMap((end, axis) => [
    end - before.max[axis]!,
    before.min[axis]! - now.min[axis]!,
  ]);
  return Math.max(...beyond) > across / 4;
};

/** Being read for the first time, so that there is nothing to show yet. */
const isBeingOpened = ({ robot, isLoading }: CadAssemblyStatus) => robot === null && isLoading;

type RobotPicture = {
  ref: CadAssemblyStatus["ref"];
  part: CadPartStudioRef;
  base: NonNullable<CadAssemblyStatus["robot"]>;
  sizes?: CadDraft["variableChanges"];
  restored?: CadBatch;
  retired?: boolean;
  confirmed?: boolean;
  needsLevel: boolean;
  earlyId?: string;
  rebased?: Pick<RobotPicture, "part" | "ref" | "base" | "draftRevision"> & {
    assemblyRevision: number;
  };
  draftRevision: number;
  batchId: CadBatch["batchId"] | null;
  drawing: NonNullable<CadLocalRebuild["drawing"]> | null;
};

/** Keep only the frame already on screen. The sent file remains the fallback
 * if this viewer closes or the next draft no longer describes these sizes. */
function stillShowsSizes(
  last: RobotPicture,
  batch: CadBatch,
  copy: NonNullable<CadLocalCopyStatus["copy"]>,
  draft: CadDraft | null,
  status: CadAssemblyStatus,
) {
  const { plan, state } = batch;
  const before = last.sizes;
  const part = copy.onshape?.source;
  const { ref, robot } = status;
  if (
    !before ||
    (!last.drawing && !last.restored) ||
    last.retired ||
    (last.rebased && last.rebased.draftRevision !== copy.draftRevision) ||
    !part ||
    !robot ||
    !draft ||
    last.base.placed.length ||
    robot.placed.length ||
    copy.workingFilesProblem ||
    !isSamePart(last.ref, ref) ||
    !isSamePart(last.part, part) ||
    !isFromSameBase(batch, last.part) ||
    last.ref.microversionId !== batch.checkedAgainst ||
    last.draftRevision <= plan.draftRevision ||
    plan.operations.length ||
    plan.partLooks?.length ||
    plan.otherParts?.length ||
    plan.placed ||
    !plan.variableChanges?.length
  )
    return false;

  const merged = exactMerge(batch);
  // The unconfirmed robot can be published before the receipt. Until then
  // neither the part nor the assembly may have moved to a new version.
  if (
    !merged &&
    state._tag !== "merging" &&
    !(
      state._tag === "merged-unverified" &&
      !state.unchecked &&
      state.mergedInto === batch.checkedAgainst
    )
  )
    return false;
  if (ref.microversionId !== last.ref.microversionId && ref.microversionId !== merged) return false;
  if (part.microversionId === last.part.microversionId)
    return copy.draftRevision === last.draftRevision;
  if (part.microversionId !== merged || copy.draftRevision <= last.draftRevision) return false;
  return showsRebasedSizes(before, last.draftRevision, plan, copy, draft);
}

/** The assembly can report loading before the batch reports the merge. A
 * drawing of the sent part or the marked base is provisional until the
 * matching whole robot arrives. A failed refresh still needs that picture. */
function waitingForMain(
  last: RobotPicture,
  batch: CadBatch,
  part: CadPartStudioRef,
  status: CadAssemblyStatus,
) {
  const { ref, robot } = status;
  const { plan, state } = batch;
  if (last.confirmed || !isSamePart(last.ref, ref) || !isSamePart(last.part, part)) return false;
  const failed = status.isDrawingBroken || status.shapes.includes("failed") || !!status.stoppedBy;
  // A refresh may not have its first file yet. Only a finished empty assembly replaces the preview.
  if (!robot && !status.isLoading && !failed) return false;
  if (
    plan.placed ||
    plan.otherParts?.length ||
    (last.draftRevision !== plan.draftRevision &&
      !(
        last.drawing?.exact &&
        last.draftRevision < plan.draftRevision &&
        plan.variableChanges?.length &&
        !plan.operations.length &&
        !plan.partLooks?.length
      )) ||
    !isFromSameBase(batch, last.part) ||
    last.ref.microversionId !==
      (state._tag === "checking"
        ? (batch.checkedAgainst ?? plan.source.microversionId)
        : batch.checkedAgainst)
  )
    return false;
  if (last.drawing?.exact) {
    // Send can take the preview before the panel reopens, or tessellate it
    // again after restart. Only compare files within the same batch.
    if (last.batchId !== batch.batchId) {
      if (last.draftRevision !== plan.draftRevision) return false;
    } else if (batch.checkedModelId && last.drawing.partModelId !== batch.checkedModelId) {
      return false;
    }
  }

  if (state._tag === "checking" || (state._tag === "ready-to-merge" && batch.agreed)) {
    return (
      ref.microversionId === last.ref.microversionId &&
      part.microversionId === last.part.microversionId &&
      robot?.modelId === last.base.modelId
    );
  }
  const mergedAt = exactMerge(batch);
  const unfinished =
    failed || !robot || robot.revision !== status.revision || !robot.isWhole || robot.isUnconfirmed;
  if (mergedAt) {
    if (part.microversionId !== last.part.microversionId && part.microversionId !== mergedAt)
      return false;
    return ref.microversionId === mergedAt
      ? unfinished
      : ref.microversionId === last.ref.microversionId &&
          (robot?.modelId === last.base.modelId ||
            (!!robot?.isUnconfirmed && robot.modelId === (last.drawing?.modelId ?? last.earlyId)));
  }
  if (state._tag === "merged-unverified") {
    if (
      state.unchecked ||
      (ref.microversionId !== last.ref.microversionId &&
        ref.microversionId !== state.microversionId)
    )
      return false;
  } else if (state._tag !== "merging") return false;
  return unfinished || robot?.modelId === last.base.modelId;
}

/** The thread's assembly, to look at. Controls sit above the model, and the list and cards float over it. */
export function CadRobot(props: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
  readonly status: CadAssemblyStatus;
  readonly restored: CadDraft["variableChanges"] | null;
  readonly draft: CadDraft | null;
  readonly rebuild: CadLocalRebuild | null;
  readonly waitingForRebuild: boolean;
  readonly repeatingRevision: number | undefined;
  readonly batch: CadBatch | null;
  /** The part that is open beside it, null when there is none. */
  readonly copy: CadLocalCopyStatus["copy"];
  /** Whether that part is being read from Onshape. */
  readonly syncing: boolean;
  readonly link: LinkQuestion;
  readonly openEdits: OpenEdits;
  /** Keeps the assembly on screen, also once a part is open beside it. */
  readonly onStay: () => void;
  readonly onShowPart: () => void;
}) {
  const { threadRef, status, copy, batch, onShowPart } = props;
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const messages = useMessages();
  const pieces = useEnvironmentQuery(
    cadEnvironment.assemblyPieces({ environmentId, input: { threadId } }),
  );
  /** A small new assembly can finish loading before its list arrives. */
  const [opening, setOpening] = useState<"new" | "reopened" | null>(null);
  if (isBeingOpened(status) && opening !== "new" && !status.shapes.includes("failed"))
    setOpening("new");
  const [lastPicture, setPrevious] = useState<RobotPicture | null>(null);
  if (pieces.data === null) {
    return pieces.error === null ? (
      <Centered title={gt`Loading`} />
    ) : (
      <Centered
        title={gt`The CAD panel could not open`}
        text={cadFailureText(pieces.failure, messages)}
      >
        <RetryButton onClick={pieces.refresh} />
        {copy === null ? null : <ShowPartButton copy={copy} onClick={onShowPart} />}
      </Centered>
    );
  }
  const { assembly, revision } = pieces.data;
  const { drawing, preview, result, afterSend } = props.rebuild ?? {};
  // A gap during sign-in can keep the picture. A withdrawn size preview
  // cannot stay visible while waiting for Onshape or a merge.
  const rebased = lastPicture?.rebased;
  const sendingAgain =
    rebased &&
    batch &&
    batch.plan.draftRevision === rebased.draftRevision &&
    isFromSameBase(batch, rebased.part) &&
    !batch.plan.operations.length &&
    !batch.plan.partLooks?.length &&
    !batch.plan.placed &&
    !batch.plan.otherParts?.length &&
    lastPicture.sizes &&
    batch.plan.variableChanges?.length === lastPicture.sizes.length &&
    batch.plan.variableChanges.every((row, i) => {
      const before = lastPicture.sizes![i]!;
      return (
        row.name === before.name &&
        row.elementId === before.elementId &&
        row.expression === before.expression
      );
    });
  const previous =
    lastPicture?.needsLevel &&
    result?.draftRevision === lastPicture.draftRevision &&
    result.stop &&
    !result.partly?.level
      ? null
      : sendingAgain && lastPicture.draftRevision !== rebased.draftRevision
        ? { ...lastPicture, ...rebased }
        : lastPicture;
  const changed =
    copy && copy.operationCount > 0 && copy.onshape?.source.documentId === assembly.ref.documentId;
  const showingDraft = copy && (changed || props.restored);
  const current =
    changed &&
    !status.isLoading &&
    drawing &&
    drawing.baseModelId === status.robot?.modelId &&
    drawing.draftRevision === copy.draftRevision
      ? drawing
      : null;
  const part = copy?.onshape?.source;
  const { robot, ref } = status;
  if (opening === null && robot && !status.isLoading) {
    // The list can beat the first subscription answer. A saved preview
    // then names the part before the server validates its assembly file.
    if (
      changed &&
      (props.waitingForRebuild ||
        (preview?._tag === "ready" &&
          preview.draftRevision === copy.draftRevision &&
          preview.microversionId &&
          !preview.assemblyUnavailable &&
          !props.rebuild?.placingDraft &&
          !drawing &&
          !afterSend))
    )
      return <Centered title={gt`Loading`} />;
    setOpening("reopened");
  }
  const early =
    changed &&
    !current &&
    afterSend &&
    part &&
    afterSend.draftRevision === copy.draftRevision &&
    afterSend.robot === ref.elementId &&
    isSamePart(afterSend.source, part) &&
    part.microversionId === afterSend.source.microversionId &&
    ref.documentId === part.documentId &&
    ref.workspaceId === part.workspaceId &&
    ref.microversionId === part.microversionId &&
    !robot?.placed.length &&
    !status.isDrawingBroken &&
    preview?._tag !== "failed"
      ? afterSend
      : null;
  // Loading can advance the assembly ref before replacing its whole file.
  // Undo may still use that exact file with its original ref.
  const restoringBase =
    props.restored &&
    batch &&
    status.isLoading &&
    previous &&
    robot &&
    robot.revision === previous.base.revision &&
    robot.isWhole &&
    !robot.isUnconfirmed &&
    previous.ref.microversionId === batch.checkedAgainst &&
    exactMerge(batch) === ref.microversionId;
  const sameBase =
    previous &&
    part &&
    robot &&
    previous.base.modelId === robot.modelId &&
    isSamePart(previous.ref, ref) &&
    (previous.ref.microversionId === ref.microversionId || restoringBase) &&
    isSamePart(previous.part, part) &&
    previous.part.microversionId === part.microversionId;
  const carryingSize =
    !current &&
    showingDraft &&
    previous &&
    !early &&
    batch &&
    // A missing reference prevents comparison. A withdrawn preview has the
    // same stop but no pending reference and must give up the frame.
    !(
      result?.draftRevision === copy.draftRevision &&
      result.stop &&
      !result.partly?.level &&
      !result.referencePending
    ) &&
    !(preview?.draftRevision === copy.draftRevision && preview._tag === "failed") &&
    stillShowsSizes(previous, previous.restored ?? batch, copy, props.draft, status);
  const keeping = carryingSize
    ? previous
    : previous &&
        !early &&
        // A missing subscription can keep the frame. An update for the
        // same revision without its temporary picture withdraws it.
        !(
          previous.earlyId &&
          (preview?._tag === "failed" ||
            (props.rebuild?.rebuilding ?? result?.draftRevision) === previous.draftRevision)
        ) &&
        !(
          sendingAgain &&
          (preview?._tag === "failed" ||
            (result?.draftRevision === previous.draftRevision &&
              result.stop &&
              !result.partly?.level &&
              !result.referencePending))
        ) &&
        batch &&
        part &&
        (!current ||
          (current.draftRevision === previous.draftRevision &&
            ((previous.drawing?.exact &&
              (!current.exact || current.modelId === previous.drawing.modelId)) ||
              (!current.exact && previous.drawing?.modelId === current.modelId)))) &&
        !props.restored &&
        waitingForMain(previous, batch, part, status)
      ? previous
      : null;
  const older =
    !current &&
    changed &&
    !status.isLoading &&
    sameBase &&
    // Signing in restarts the subscription before its drawing arrives.
    previous.draftRevision <= copy.draftRevision
      ? previous.drawing
      : null;
  const onMain =
    !props.restored &&
    batch &&
    exactMerge(batch) === ref.microversionId &&
    part &&
    isSamePart(part, batch.plan.source) &&
    (!changed || copy.draftRevision <= batch.plan.draftRevision) &&
    robot?.revision === status.revision &&
    robot.isWhole &&
    !robot.isUnconfirmed;
  // Publishing Main may precede its first frame. Keep the original timer on an identical picture.
  const confirmed =
    onMain &&
    previous &&
    batch &&
    isSamePart(previous.ref, ref) &&
    isSamePart(previous.part, batch.plan.source) &&
    previous.ref.microversionId === batch.checkedAgainst &&
    (previous.batchId
      ? previous.batchId === batch.batchId
      : previous.draftRevision === batch.plan.draftRevision)
      ? previous
      : null;
  const marking = keeping ?? (confirmed?.drawing?.modelId === robot?.modelId ? confirmed : null);
  // Undo can reveal the sent file again while its exact replacement loads.
  // Quiet only that particular read, and only while that file is on screen.
  const undone =
    rebased?.base.isUnconfirmed &&
    !changed &&
    part &&
    batch &&
    exactMerge(batch) === ref.microversionId &&
    ref.microversionId === rebased.ref.microversionId &&
    part.microversionId === ref.microversionId &&
    isSamePart(rebased.part, part) &&
    isSamePart(rebased.ref, ref) &&
    rebased.assemblyRevision === status.revision
      ? rebased.base.modelId
      : null;
  // Losing the retained file changes what we can show, not what we can measure.
  const shown = keeping ? (keeping.retired ? null : keeping.drawing) : (current ?? older);
  if (
    carryingSize &&
    !previous.restored &&
    robot &&
    part &&
    batch &&
    props.draft?.revision === copy.draftRevision &&
    part.microversionId === exactMerge(batch) &&
    ref.microversionId === part.microversionId &&
    previous.rebased?.draftRevision !== copy.draftRevision
  ) {
    setPrevious({
      ...previous,
      rebased: {
        part,
        ref,
        base: robot,
        assemblyRevision: status.revision,
        draftRevision: copy.draftRevision,
      },
    });
  } else if (early && part && robot) {
    if (
      !sameBase ||
      previous.earlyId !== early.modelId ||
      previous.draftRevision !== early.draftRevision
    )
      setPrevious({
        ref,
        part,
        base: robot,
        draftRevision: early.draftRevision,
        drawing: null,
        earlyId: early.modelId,
        needsLevel: false,
        batchId: null,
      });
  } else if (confirmed && !confirmed.confirmed) setPrevious({ ...confirmed, confirmed: true });
  else if (
    !keeping &&
    !onMain &&
    showingDraft &&
    part &&
    robot &&
    ((restoringBase && sameBase) ||
      (!status.isLoading &&
        robot.revision === status.revision &&
        ref.microversionId === part.microversionId)) &&
    robot.isWhole &&
    !robot.isUnconfirmed &&
    (!sameBase || current !== previous.drawing || copy.draftRevision !== previous.draftRevision) &&
    !older
  ) {
    const batchId =
      current?.exact &&
      preview?._tag === "ready" &&
      preview.draftRevision === current.draftRevision &&
      preview.modelId === current.partModelId
        ? preview.batchId
        : null;
    setPrevious({
      ref: restoringBase ? previous.ref : ref,
      part,
      base: robot,
      draftRevision: copy.draftRevision,
      drawing: current,
      needsLevel:
        !!current &&
        !current.exact &&
        (result?.draftRevision !== current.draftRevision || !!result.partly?.level),
      batchId,
    });
  } else if (
    previous &&
    !keeping &&
    !confirmed &&
    !undone &&
    (!showingDraft || (status.isLoading && !restoringBase) || !sameBase)
  )
    setPrevious(null);
  const retained = keeping && !keeping.retired ? keeping.base : null;
  const baseId = retained?.modelId;
  const earlyId = early?.modelId ?? (keeping?.retired ? undefined : keeping?.earlyId);
  const visibleId = earlyId ?? shown?.modelId ?? baseId ?? robot?.modelId;
  // A sync can change both the copy and revision before the drawing changes.
  const edit = marking?.draftRevision ?? (changed && !onMain ? copy.draftRevision : undefined);
  const revised = edit === result?.draftRevision ? result?.partly : undefined;
  // A size preview reports bodies before their placements. Painting the old robot
  // orange first can block the viewer from loading the new one.
  const made = props.rebuild?.placingDraft ? undefined : revised?.made;
  const heldId = earlyId ?? shown?.modelId ?? (robot?.modelId !== baseId ? baseId : null);
  const comparison = current?.exact ? current.comparison : undefined;
  const picture: CadDraftPreview | undefined =
    preview?._tag === "ready" && preview.assemblyUnavailable
      ? { _tag: "unavailable", reason: "unknown", draftRevision: preview.draftRevision }
      : preview;
  const pendingEdit =
    changed &&
    !onMain &&
    (!keeping || copy.draftRevision > (batch?.plan.draftRevision ?? keeping.draftRevision));
  // An unsent size may never draw. Its confirmed base is still measurable.
  // A Send can replace the receipt before the restored size draws, so keep
  // the previous file provisional through both the refresh and that click.
  const syncedBase =
    sameBase &&
    !heldId &&
    !batch?.finishing &&
    batch?.queuedRevision === undefined &&
    batch?.plan.draftRevision !== copy.draftRevision;
  const sizeFallback = props.restored
    ? !sameBase
    : !!pendingEdit &&
      !syncedBase &&
      !current &&
      (props.draft?.revision !== copy.draftRevision || !!props.draft.variableChanges.length);
  const restored = sizeFallback ? null : props.restored;
  const pending = pendingEdit
    ? {
        revision: copy.draftRevision,
        preview: picture?.draftRevision === copy.draftRevision ? picture : undefined,
      }
    : (keeping || confirmed) &&
        !(keeping ?? confirmed)?.drawing &&
        !(keeping ?? confirmed)?.earlyId &&
        batch &&
        exactMerge(batch) &&
        !status.shapes.includes("failed")
      ? { revision: batch.plan.draftRevision, preview: undefined }
      : null;
  const pendingShape = (phase: CadModelPhase) => {
    if (!pending) return null;
    // Local placement comes before progress starts. Placing a ready Onshape
    // preview is part of the wait for the exact robot's first frame.
    if (
      pendingEdit &&
      props.repeatingRevision !== pending.revision &&
      (!finishedLocalResult(props.rebuild, pending.revision) ||
        (props.rebuild?.placingDraft && pending.preview?._tag !== "ready"))
    )
      return null;
    if (pending.preview?._tag === "failed") return pending;
    if (phase !== "live")
      return (current && !current.exact) || comparison || early ? null : pending;
    if (
      carryingSize &&
      !pending.preview &&
      result?.referencePending &&
      result.draftRevision === pending.revision &&
      !props.syncing &&
      !copy?.shapeModelId &&
      copy?.shapeStoredAt === null
    ) {
      const unavailable: CadDraftPreview = {
        _tag: "unavailable",
        reason: "unknown",
        draftRevision: pending.revision,
      };
      return { ...pending, preview: unavailable };
    }
    if (comparison?.same === false) return { ...pending, note: "corrected" as const };
    if (current || early || carryingSize || onMain) return null;
    return pending;
  };
  return (
    <CadModelArea
      reserveSource
      another={<CadOpenAnother threadRef={threadRef} />}
      back={copy === null ? null : <ShowPartButton compact copy={copy} onClick={onShowPart} />}
    >
      <cadPanelSlots.Robot
        threadRef={threadRef}
        visible={props.visible}
        source={heldId ? { ...SHOWN, draftModelId: heldId } : SHOWN}
        modelId={visibleId}
        matches={comparison?.same ? comparison.localModelId : undefined}
        comparing={comparison?.same === null ? comparison.localModelId : undefined}
        revision={visibleId ?? NO_ROBOT}
        facts={visibleId ?? null}
      >
        {(phase, viewer, onScreen, failure, selectWhileLoading) => (
          <OpenedRobot
            threadRef={threadRef}
            status={status}
            carryingMarks={!!marking}
            markSource={marking?.part ?? part}
            edit={edit}
            made={made}
            editedDrawing={marking?.drawing ?? (!older ? shown : null) ?? undefined}
            hasNewShape={!!current || !!marking?.drawing}
            selectWhileLoading={selectWhileLoading}
            framingRobot={retained ?? robot}
            confirming={!!keeping || !!early || sizeFallback}
            liveSizes={
              restored?.length &&
              sameBase &&
              !previous.sizes &&
              !previous.earlyId &&
              !previous.drawing &&
              !current
                ? restored
                : current &&
                    !current.exact &&
                    props.draft?.revision === current.draftRevision &&
                    !previous?.sizes
                  ? sizesOf(props.draft)
                  : undefined
            }
            onSizesShown={(sizes) => {
              if (previous && current === previous.drawing)
                setPrevious({
                  ...previous,
                  sizes,
                  ...(!current && restored && batch && { restored: batch }),
                });
            }}
            onRetired={() => {
              if (keeping && heldId) setPrevious({ ...keeping, retired: true });
            }}
            pendingShape={pendingShape(phase)}
            isDraft={!!restored || !!shown || !!early}
            assembly={assembly}
            // The list comes a moment after the status, whose states are for the pieces of its own revision.
            isListCurrent={revision === status.revision}
            phase={phase}
            onScreen={onScreen}
            showingSentPreview={
              (undone !== null && (phase === "live" ? visibleId : onScreen) === undone) ||
              (phase === "loading" &&
                !!(confirmed?.drawing?.exact || confirmed?.earlyId) &&
                onScreen !== null &&
                !status.shapes.includes("waiting") &&
                onScreen === (confirmed.drawing?.modelId ?? confirmed.earlyId))
            }
            failure={failure}
            viewer={viewer}
            isFirstRead={opening === "new"}
            copy={copy}
            syncing={props.syncing}
            link={props.link}
            openEdits={props.openEdits}
            onStay={props.onStay}
            onShowPart={onShowPart}
          />
        )}
      </cadPanelSlots.Robot>
    </CadModelArea>
  );
}

/** Only a changed solid with one known predecessor can identify its occurrences.
 * The rest of its studio, including solids still in doubt, keeps its own color. */
function useChangedPieces({
  assembly,
  markSource: source,
  edit,
  made,
  editedDrawing,
  isListCurrent,
  phase,
  hasNewShape,
  carryingMarks,
}: {
  assembly: CadAssembly;
  markSource: CadPartStudioRef | undefined;
  edit: number | undefined;
  made: readonly { readonly syncedPartId?: string }[] | undefined;
  editedDrawing: CadLocalRebuild["drawing"];
  isListCurrent: boolean;
  phase: CadModelPhase;
  hasNewShape: boolean;
  carryingMarks: boolean;
}) {
  const { ref } = assembly;
  const key =
    source && edit !== undefined
      ? JSON.stringify([ref.documentId, ref.workspaceId, ref.elementId, source, edit])
      : null;
  const [finished, setFinished] = useState<string | null>(null);
  const [known, setKnown] = useState<{ key: string; ids: string[] } | null>(null);
  if (known && known.key !== key) setKnown(null);
  if (
    key &&
    !known &&
    made &&
    source &&
    isListCurrent &&
    ref.documentId === source.documentId &&
    ref.workspaceId === source.workspaceId &&
    ref.microversionId === source.microversionId
  ) {
    const bodies = new Set(made.map(({ syncedPartId }) => syncedPartId));
    const ids = assembly.pieces.flatMap(({ path, state, isHidden, shape }) => {
      if (!shape || state !== "shown" || isHidden || !bodies.has(shape.partId)) return [];
      const tab = assembly.sources[shape.source];
      return tab &&
        tab.documentId === source.documentId &&
        tab.elementId === source.elementId &&
        tab.microversionId === source.microversionId &&
        tab.configuration === "default" &&
        tab.versionId === null
        ? [pieceId(path)]
        : [];
    });
    setKnown({ key, ids });
  }
  // The two solvers can name the same movement by a group or by its children.
  // Repainting the marks on confirmation would restart their three seconds.
  const [local, setLocal] = useState<CadLocalRebuild["drawing"]>();
  if (local && local.draftRevision !== edit) setLocal(undefined);
  if (
    editedDrawing &&
    editedDrawing.draftRevision === edit &&
    !editedDrawing.exact &&
    phase === "live" &&
    local !== editedDrawing
  )
    setLocal(editedDrawing);
  const marks =
    local &&
    editedDrawing?.comparison &&
    editedDrawing.comparison.same !== false &&
    editedDrawing.comparison.localModelId === local.modelId
      ? local
      : editedDrawing;
  const ids = [
    ...(known?.ids ?? []),
    ...(marks?.replacements.flatMap(({ id, changed }) => (changed ? [id] : [])) ?? []),
    ...(marks?.moved?.map(({ id }) => id) ?? []),
  ];
  const active =
    key && key !== finished && (isListCurrent || carryingMarks) && ids.length ? key : null;
  return {
    ids: active ? ids : [],
    displayed: phase === "live" && hasNewShape ? active : null,
    setFinished,
  };
}

/** Everything that floats over the robot. */
function OpenedRobot(props: {
  readonly pendingShape: {
    readonly note?: "corrected";
    readonly revision: number;
    readonly preview: CadDraftPreview | undefined;
  } | null;
  readonly isDraft: boolean;
  readonly carryingMarks: boolean;
  readonly markSource: CadPartStudioRef | undefined;
  readonly edit: number | undefined;
  readonly made: readonly { readonly syncedPartId?: string }[] | undefined;
  readonly editedDrawing: CadLocalRebuild["drawing"];
  readonly hasNewShape: boolean;
  readonly selectWhileLoading: ((ids: readonly string[]) => void) | undefined;
  readonly framingRobot: CadAssemblyStatus["robot"];
  readonly confirming: boolean;
  readonly liveSizes: CadDraft["variableChanges"] | undefined;
  readonly onSizesShown: (sizes: CadDraft["variableChanges"]) => void;
  readonly onRetired: () => void;
  readonly threadRef: ScopedThreadRef;
  readonly status: CadAssemblyStatus;
  readonly assembly: CadAssembly;
  readonly isListCurrent: boolean;
  readonly phase: CadModelPhase;
  readonly onScreen: string | null;
  readonly showingSentPreview: boolean;
  readonly failure: CadModelFailure | null;
  readonly viewer: CadViewer | null;
  /** Whether nobody had seen this robot when the panel showed it first. */
  readonly isFirstRead: boolean;
  readonly copy: CadLocalCopyStatus["copy"];
  /** Whether that part is being read from Onshape. */
  readonly syncing: boolean;
  readonly link: LinkQuestion;
  readonly openEdits: OpenEdits;
  /** Keeps the assembly on screen, also once a part is open beside it. */
  readonly onStay: () => void;
  readonly onShowPart: () => void;
}) {
  const { status, assembly, phase, viewer, isListCurrent, copy, onShowPart } = props;
  const gt = useGT();
  const messages = useMessages();
  const session = useOnshapeSession(props.threadRef).data;
  const actions = useCadActions(
    props.threadRef,
    // Not whether it is loading: that ends while a part is being opened, whose failure has to stay.
    `${session?._tag}:${status.syncedAt}`,
  );
  const opening = useOpenPart({ copy, actions, onShowPart });
  const [isListOpen, setListOpen] = useState(false);
  // Keep typed links, search and expanded groups when going from the list to a part and back.
  const [hasList, setHasList] = useState(false);
  if (isListOpen && !hasList) setHasList(true);
  /** Lit up for as long as the user points at something about them. Nothing is picked by it. */
  const [pointed, setPointed] = useState<ReadonlyArray<string>>([]);
  /** The ids of the parts that are lit up. */
  const [selected, setSelected] = useState<ReadonlyArray<string>>([]);
  const [clicked, setClicked] = useState<ClickedPart | null>(null);
  const [clicks, setClicks] = useState(0);
  const isMerging = useIsMerging(props.threadRef);
  const sizesShown = useEffectEvent(props.onSizesShown);
  const { liveSizes } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the viewer knows when the draft file actually reached the screen
  useLayoutEffect(() => {
    if (phase === "live" && liveSizes) sizesShown(liveSizes);
  }, [phase, liveSizes]);
  const retire = useEffectEvent(props.onRetired);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a recovering viewer can find the draft file already retired by the server
  useEffect(() => {
    if (props.confirming && (phase === "empty" || phase === "failed")) retire();
  }, [props.confirming, phase]);
  /** Else parts on screen can turn out to have another size, so nothing may go by them. */
  const isConfirmed = !props.confirming && status.robot?.isUnconfirmed !== true;
  // A replacement can be downloading while the previous drawing is still interactive.
  // Only the view tools can use it. Picks and placements need the requested revision.
  const [lastView, setLastView] = useState({ viewer, id: props.onScreen, isConfirmed });
  const retaining =
    (phase === "loading" || phase === "switching") &&
    props.onScreen !== null &&
    props.onScreen === lastView.id;
  if (
    !retaining &&
    (lastView.viewer !== viewer ||
      lastView.id !== props.onScreen ||
      lastView.isConfirmed !== isConfirmed)
  )
    setLastView({ viewer, id: props.onScreen, isConfirmed });
  const toolViewer = retaining ? lastView.viewer : viewer;
  const canMeasure = isConfirmed && (!retaining || lastView.isConfirmed);
  const showTools = phase !== "empty" && phase !== "failed";
  const [wantsToMeasure, setMeasuring] = useState(false);
  const measuring = wantsToMeasure && canMeasure;
  const [wantsToCut, setCutting] = useState(false);
  const cutting = wantsToCut && canMeasure;
  const [sectionBar, setSectionBar] = useState<HTMLElement | null>(null);

  /** A robot that nobody has seen yet is being read, and then loaded by the browser. */
  const isReading = !props.confirming && isBeingOpened(status);
  const [isOpening, setOpening] = useState(isReading || props.isFirstRead);
  // Not whenever it loads: one that is here already must not make room for this when the thread opens.
  const waitingForFrame = phase === "loading" && props.onScreen === null;
  if (isReading ? !isOpening : isOpening && !waitingForFrame && phase !== "live")
    setOpening(isReading);

  const newParts = useNewParts(props.threadRef, assembly);
  const bought = useBoughtParts(props.threadRef, assembly);
  const [pickedBoughtId, setPickedBoughtId] = useState<string | null>(null);
  const letGo = () => {
    setSelected([]);
    setClicked(null);
    setPickedBoughtId(null);
  };
  const pickedBought = bought?.parts.find((part) => boughtId(part) === pickedBoughtId) ?? null;
  const [isPlacing, setPlacing] = useState(false);
  /** Something that is still there. The ids of what was taken back stay in `selected`. */
  const hasPicked = selected.some(
    (id) =>
      newParts.parts.some(({ placedId }) => placedId === id) ||
      assembly.pieces.some(({ path }) => pieceId(path) === id),
  );
  /** Not while the user has something else by the time of an answer, such as an arrow in their hand. */
  const pickLoaded = useStableCallback((id: string, before: string | null) => {
    if (hasPicked || pickedBoughtId !== before) return;
    // What was taken back would be picked again with an undo.
    setSelected([]);
    setPickedBoughtId(id);
  });
  const root = useRef<HTMLDivElement>(null);
  // Crossfade the opening picture with the viewer's first frame, including after a GPU restart.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer owns the canvas animation outside React
  useLayoutEffect(() => {
    const overlay = root.current;
    if (!overlay || !isOpening || isReading || phase !== "live") return;
    const view = overlay.ownerDocument.defaultView;
    if (!view || view.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setOpening(false);
      return;
    }
    // The compositor can finish before React gets time to remove the picture.
    const fade = overlay.animate(
      { opacity: [1, 0] },
      { duration: 240, easing: "ease-out", fill: "forwards" },
    );
    fade.onfinish = () => setOpening(false);
    return () => fade.cancel();
  }, [isOpening, isReading, phase]);
  const inspector = useRef<HTMLDivElement>(null);
  const [statusLine, setStatusLine] = useState<HTMLDivElement | null>(null);
  const pickPlaced = useStableCallback((id: string, of: string) => {
    if (hasPicked || pickedBoughtId !== of) return;
    setPickedBoughtId(null);
    setSelected([id]);
    // Keep an unfinished link or search available.
    if (
      !inspector.current?.querySelector(
        "[data-parts-list][data-cad-in-use], [data-parts-list] [data-cad-in-use]",
      )
    )
      setListOpen(false);
  });
  // Without one, there is nothing to place it over, or the next file is still on its way to the screen.
  const hasNoPicture = phase === "failed" || (status.robot === null && !status.isLoading);
  const canPlaceBought =
    newParts.isKnown && !isPlacing && isConfirmed && (viewer !== null || hasNoPicture);
  const placeBought = async (part: CadBoughtPart) => {
    const box = viewer?.model() ?? null;
    if (viewer !== null && box === null) return;
    // Over the middle of the robot, where the user can see it and take it from there.
    const { min, max } = box ?? { min: [0, 0, 0], max: [0, 0, 0] };
    const at: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, max[2]];
    setPlacing(true);
    const id = await newParts.place(part, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ...at, 1]);
    setPlacing(false);
    if (id !== null) pickPlaced(id, boughtId(part));
  };
  const drawn = drawnParts(status);
  const newPieces = asPieces(newParts.parts);
  const drawnNew = newParts.parts.flatMap(({ placedId }) => (drawn.has(placedId) ? placedId : []));
  const { showsRobot, show, forget } = useShowsRobot(props.threadRef, assembly);
  const forgetShown = useEffectEvent(forget);
  const hasNew = newParts.parts.length > 0;
  // A draft that makes nothing now can make them again, so only the list counts.
  const hasNoneLeft = newParts.isKnown && !hasNew;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- kept outside React, and the last new part can go by a merge or by an agent
  useEffect(() => {
    if (hasNoneLeft) forgetShown();
  }, [hasNoneLeft]);
  // Without any on screen, a pale robot would have no reason.
  const { environmentId, threadId } = props.threadRef;
  const batchQuery = useEnvironmentQuery(
    cadEnvironment.batch({ environmentId, input: { threadId } }),
  );
  const batch = batchQuery.data;
  const isInRobotDocument = canSendWith(copy, assembly);
  const needsLink = needsLinkFor(copy, assembly);
  // What others changed, for as long as the user has that before them on the card.
  const changed =
    batch?.state._tag === "ready-to-merge" &&
    isOfRobot(batch, assembly) &&
    copy !== null &&
    isInRobotDocument &&
    !isOfOtherPart(batch, copy)
      ? (batch.state.placed?.changedSinceSync ?? []).flatMap(({ pieceId, change }) =>
          change === "gone" ? [] : pieceId,
        )
      : [];
  // Only where the robot on screen is the one that was checked, or they would be orange in their old places.
  const isDrawnAsListed =
    !props.confirming &&
    viewer !== null &&
    isListCurrent &&
    status.robot?.revision === status.revision;
  const isChecked =
    isDrawnAsListed && !status.isLoading && assembly.ref.microversionId === batch?.checkedAgainst;
  const inSight = new Set(
    isChecked
      ? assembly.pieces.flatMap((piece) =>
          noteOf(piece, status) === null ? pieceId(piece.path) : [],
        )
      : [],
  );
  const marked = changed.filter((id) => inSight.has(id));
  const mayBeSent = batch !== null && isOfRobot(batch, assembly) && mayHaveLanded(batch);
  /** Weaver brings it up to a merge by itself, if what was merged can be on it. */
  const isFollowing =
    !!batch?.finishing &&
    batch.plan.source.documentId === assembly.ref.documentId &&
    batch.plan.source.workspaceId === assembly.ref.workspaceId;
  // Merged parts leave the list before the robot is read again, and that can fail.
  const isBeforeMerge =
    batch !== null &&
    isOfRobot(batch, assembly) &&
    "mergedInto" in batch.state &&
    assembly.ref.microversionId === batch.checkedAgainst;
  const boughtOnRobot =
    !newParts.isKnown || !batchQuery.isSuccess || mayBeSent || isBeforeMerge
      ? null
      : new Set([
          ...newParts.parts.flatMap(({ part }) => (part._tag === "known" ? boughtId(part) : [])),
          ...assembly.pieces.flatMap(({ shape }) =>
            shape === null
              ? []
              : boughtId({ source: assembly.sources[shape.source]!, partId: shape.partId }),
          ),
        ]);
  const isFaded = !showsRobot && drawnNew.length > 0;
  const clear = isFaded
    ? drawnNew
    : [...drawnNew, ...assembly.pieces.map(({ path }) => pieceId(path))];
  const { ids: affected, displayed, setFinished } = useChangedPieces(props);
  const orange = [...new Set([...marked, ...affected])];
  const focus =
    isFaded || orange.length > 0 ? { clear, ...(orange.length > 0 && { marked: orange }) } : null;
  const focusViewer = useEffectEvent((painted?: () => void) => viewer?.setFocus(focus, painted));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer draws outside React
  useEffect(() => {
    if (!displayed) return focusViewer();
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    focusViewer(() => {
      if (current) timer = setTimeout(() => setFinished(displayed), 3000);
    });
    return () => {
      current = false;
      clearTimeout(timer);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the ids are a new list in every render
  }, [viewer, JSON.stringify(focus), displayed, setFinished]);
  const [onlyOne, ...others] = newParts.parts.filter(({ placedId }) => selected.includes(placedId));
  const own = onlyOne && others.length === 0 ? drawn.get(onlyOne.placedId) : undefined;
  const move = useMovePart(newParts, onlyOne && own ? { part: onlyOne, own } : null);
  const places = placesOf(newParts.parts, drawn);
  // Apart from the others, which stay as they are for as long as one is dragged.
  const held = own && move !== null ? combined(move.place, own) : null;
  const placeParts = useEffectEvent(() =>
    viewer?.setPlaces(
      places.size === 0
        ? null
        : move === null || held === null
          ? places
          : new Map(places).set(move.id, held),
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer draws outside React
  useEffect(() => {
    placeParts();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- as above, and only their content moves anything
  }, [viewer, JSON.stringify([...places]), move?.id, held?.join()]);

  // A sync can take a piece away, and its place may go to nobody.
  const known = new Set([...assembly.pieces, ...newPieces].map(({ path }) => pieceId(path)));
  const lit = measuring ? [] : selected.filter((id) => known.has(id));
  const highlighted = measuring || !pointed.length ? lit : [...new Set([...lit, ...pointed])];
  const [driveLayer, setDriveLayer] = useState<HTMLDivElement | null>(null);
  const [choice, setChoice] = useState<{ assembly: string; output: string; check: string } | null>(
    null,
  );
  const [driveOpen, setDriveOpen] = useState(false);
  const moving = move !== null && move.place !== onlyOne?.place;
  const { drive, paused } = useDrivePanel(
    props.threadRef,
    status,
    isListCurrent && phase === "live" && newParts.broken === null ? newParts.placing : null,
    copy,
    moving,
  );
  const hasPick = lit.length > 0 || pickedBought !== null;
  const litIds = new Set(lit);
  const pickedNew = newParts.parts.filter(({ placedId }) => litIds.has(placedId));
  /** The new parts for which the next click says what holds them, by their ids. Letting go of them ends it. */
  const [holding, setHolding] = useState<{
    readonly of: string;
    /** What the user chooses from: the version of the assembly, and whether the model shows it yet. */
    readonly from: string;
    readonly notChosen: NotChosen | null;
  } | null>(null);
  const holdingOf = pickedNew.map(({ placedId }) => placedId).join(" ");
  const isHolding = newParts.canHold && holdingOf !== "" && holding?.of === holdingOf;
  // Or it would go on by itself once they are picked again.
  if (holding !== null && !isHolding) setHolding(null);
  const isDrawnNow = isDrawnAsListed && isConfirmed;
  const choosesFrom = `${assembly.ref.microversionId} ${isDrawnNow}`;
  const choose = (notChosen: NotChosen | null) =>
    setHolding({ of: holdingOf, from: choosesFrom, notChosen });
  const holderOf = ([id, ...others]: ReadonlyArray<string>, from: "model" | "list") => {
    // The row of the picked part itself gives none, because it lets go of it at any other time.
    if (id === undefined || newParts.parts.some(({ placedId }) => placedId === id))
      return "a-new-part";
    if (others.length > 0) return "a-group";
    // The one that is drawn can be another than the one that has this id by now.
    if (from === "model" && !isDrawnNow) return "not-as-drawn";
    // A sync, or the model it brings, can come between the look and the click.
    if (holding?.from !== choosesFrom) return "changed-meanwhile";
    return holdTargetOf(assembly, id);
  };
  /** Whether a click on these parts was the answer to that, so that it picks nothing. */
  const takeHold = useStableCallback((ids: ReadonlyArray<string>, from: "model" | "list") => {
    if (!isHolding) return false;
    // Beside everything.
    if (ids.length === 0 && from === "model") return true;
    const holder = holderOf(ids, from);
    if (typeof holder === "string") choose(holder);
    else {
      setHolding(null);
      void newParts.hold(pickedNew, holder.to);
    }
    return true;
  });
  const picked = isListOpen ? null : pickedPart(assembly, lit);
  const single = picked?.ids.length === 1 ? picked.ids[0] : undefined;
  // Slide only the drawing and its projected marks. Neither the camera nor its fitting area changes.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the floating card against the viewer's drawing
  useEffect(() => {
    const card = inspector.current;
    const frame = root.current?.parentElement;
    if (!card || !frame || !viewer || !single) return;
    let active = true;
    let stop: (() => void) | undefined;
    void viewer.cornersOfPart(single).then(
      (corners) => {
        if (!active || !corners.length) return;
        const uncover = () => {
          const points = corners.flatMap((corner) => viewer.project(corner, single) ?? []);
          const xs = points.map(({ x }) => x);
          const ys = points.map(({ y }) => y);
          const edge = card.offsetLeft;
          const right = Math.max(...xs);
          const left = Math.min(...xs);
          const covered =
            right > edge &&
            left < edge + card.offsetWidth &&
            Math.min(...ys) < card.offsetTop + card.offsetHeight &&
            Math.max(...ys) > card.offsetTop;
          // Never push the whole pick off the other side in a narrow window.
          const shift = covered
            ? Math.min(right - edge + 8, Math.max(0, (left + right - edge) / 2))
            : 0;
          frame.style.setProperty("--cad-slide", `${-Math.ceil(shift)}px`);
        };
        const unobserve = observeResize([card, frame], uncover);
        const unsubscribe = viewer.onViewChange(uncover);
        stop = () => {
          unobserve();
          unsubscribe();
        };
        uncover();
      },
      () => {
        /* A viewer that was closed has nothing to uncover. */
      },
    );
    return () => {
      active = false;
      stop?.();
      frame.style.removeProperty("--cad-slide");
    };
  }, [viewer, single]);
  const studio = picked && studioOf(assembly, picked.piece);
  const isPickedOpen = isOpenHere(copy, studio);
  /** Something of the open part would be lost or left behind if another one took its place. */
  const holdsOpenPart =
    copy !== null &&
    (copy.onshape === null ||
      (!isInRobotDocument && copy.operationCount > 0) ||
      copy.workingFilesProblem !== null);
  /** Something of the last send is still to be done, or to be decided, with the part it is of. */
  const isSending =
    batch !== null &&
    batch.state._tag !== "discarded" &&
    (isMerging ||
      Boolean(batch.finishing) ||
      !(
        batch.state._tag === "merged" ||
        (["merged-broken", "merged-unverified"].includes(batch.state._tag) && !hasBranches(batch))
      ) ||
      (copy?.onshape != null && isFromSameBase(batch, copy.onshape.source)));
  const canLoad =
    session?._tag === "signed-in" &&
    !holdsOpenPart &&
    batchQuery.isSuccess &&
    !isSending &&
    newParts.isKnown &&
    // Copies of the open part, which are drawn from its draft.
    !newParts.parts.some(({ part }) => part._tag === "draft");
  /** The click that brought this part here. Without another one it is not brought back, or two windows would go on for ever. */
  const click = studio && `${clicks} ${linkOf(studio)}`;
  const [servedClick, setServedClick] = useState<string | null>(null);
  if (isPickedOpen && servedClick !== click) setServedClick(click);
  const isReplaced = click !== null && !isPickedOpen && servedClick === click;
  /**
   * The click whose part the user then asked to open. A read for it could still start when that is done and not
   * yet known here, and would keep them at the assembly.
   */
  const [openedClick, setOpenedClick] = useState<string | null>(null);
  const wantsSizes = !isPickedOpen && !isReplaced && openedClick !== click;
  const loading = useLoadPicked(props.threadRef, {
    url: studio !== null && wantsSizes && canLoad ? linkOf(studio) : null,
    openUrl: copy?.onshape ? linkOf(copy.onshape.source) : null,
    draft: copy?.draftRevision ?? null,
    placing: newParts.placing,
    onStart: props.onStay,
  });
  const [sizesHost, setSizesHost] = useState<HTMLElement | null>(null);
  const [wordsPlace, setWordsPlace] = useState<HTMLElement | null>(null);
  const closePanel = () => {
    setListOpen(false);
    letGo();
  };
  // Folding the list away exposes the drag arrows without ending a placement.
  const closeList = () => {
    if (pickedNew.length === 0) return closePanel();
    setClicked(null);
    setListOpen(false);
  };
  const backToParts = () => {
    setListOpen(true);
    setClicked({ ids: lit });
  };
  usePanelKeys({
    // With a part's sizes open, they are of that part.
    undo: () => {
      if (!isPickedOpen) void newParts.step("undo");
    },
    redo: () => {
      if (!isPickedOpen) void newParts.step("redo");
    },
    escape: () => {
      // An open row of the sizes closes first, and then the part is let go of.
      if (sizesHost?.querySelector('[data-feature][aria-expanded="true"]')) return false;
      if (isHolding) setHolding(null);
      else if (isListOpen || hasPick) closePanel();
      // Without a robot it only waits to go on.
      else if (measuring && toolViewer !== null) setMeasuring(false);
      else if (cutting) setCutting(false);
      else if (drive && driveOpen) setDriveOpen(false);
      else return false;
      return true;
    },
  });
  const isPlaced = useEffectEvent((id: string) =>
    newParts.parts.some(({ placedId }) => placedId === id),
  );
  const showLit = useEffectEvent(() => {
    if (viewer) viewer.select(highlighted);
    else props.selectWhileLoading?.(highlighted);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer draws outside React, and forgets what is lit up with every new file of the robot
  useEffect(() => {
    showLit();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- another viewer or file has nothing lit up yet, and the list is a new one in every render
  }, [viewer, highlighted.join("\n")]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to clicks on the model, which the viewer draws outside React
  useEffect(() => {
    if (viewer === null) return;
    const stop = viewer.onSelect((pick) => {
      // The viewer has lit up what was clicked already.
      if (takeHold(pick === null ? [] : [pick.partId], "model")) return showLit();
      setClicks((count) => count + 1);
      setPickedBoughtId(null);
      // A placed part has its controls in the list. Keep the open purchase form with it.
      setListOpen(
        !!pick &&
          isPlaced(pick.partId) &&
          !!inspector.current?.querySelector("[data-parts-list] form:not(.hidden)"),
      );
      setSelected(pick === null ? [] : [pick.partId]);
      setClicked(pick && { ids: [pick.partId] });
    });
    return stop;
  }, [viewer, takeHold]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a setting of the viewer, which a Part Studio after this one needs back as it was
  useEffect(() => {
    // A face's id says nothing here, because every copy of a part has the same ones.
    toolViewer?.setPickMode(measuring ? "geometry" : "part");
    return () => toolViewer?.setPickMode("geometry");
  }, [toolViewer, measuring]);

  const { documentId, elementId } = assembly.ref;
  const viewed = `${scopedThreadKey(props.threadRef)} ${documentId} ${elementId}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the canvas is no React element, and can be turned while its next file loads, when there is no viewer to ask
  useEffect(() => {
    const panel = root.current?.closest("section");
    const take = () => noteRobotView(viewed, { isTheirs: true });
    panel?.addEventListener(CAMERA_MOVED_BY_USER, take);
    return () => panel?.removeEventListener(CAMERA_MOVED_BY_USER, take);
  }, [viewed]);
  const { robot } = status;
  // The draft can grow while the base file stays the same. Main should be compared
  // with the size already on screen when it replaces that drawing.
  const box = viewer?.model() ?? null;
  /** Frames a robot that has grown, until the user has turned or moved it. */
  const frameAnew = useEffectEvent(() => {
    // While the preview stays on screen, Main may report a partial file we never draw.
    const robot = props.framingRobot;
    if (viewer === null && robot !== null) return;
    const { isTheirs, isFraming, last } = robotViewOf(viewed);
    const isSame = last !== null && last.robot?.modelId === robot?.modelId;
    if (!isSame || last.box !== box) noteRobotView(viewed, { last: { robot, box } });
    if (viewer === null || last === null || isTheirs || props.isDraft || props.confirming) return;
    const isGrowing = last.robot?.isWhole === false && last.robot.revision === robot?.revision;
    // As when a sync brings the shapes that Onshape did not give before.
    const isLarger = box !== null && (last.box === null || outgrows(box, last.box));
    if (!isFraming && (isSame || !(isGrowing || isLarger))) return;
    noteRobotView(viewed, { isFraming: true });
    viewer.setView("fit");
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer keeps its view for every new file, and draws outside React
  useEffect(() => {
    // Whoever leaves before the camera is there finds it framed when they come back.
    const stop = viewer?.onCameraSettled(() => noteRobotView(viewed, { isFraming: false }));
    frameAnew();
    return stop;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once for each file that is on screen
  }, [viewer, viewed, props.framingRobot?.modelId, box]);

  // After an uncertain merge a sync may already include the same placements.
  const count = mayBeSent && hasNew ? null : countParts(assembly) + newPieces.length;
  // A branch can already have some of the parts while the user keeps editing here.
  const localOnly =
    batchQuery.isSuccess &&
    !mayBeSent &&
    !(batch && isOfRobot(batch, assembly) && hasBranches(batch));
  const newLabel = localOnly ? gt`New, not in Onshape.` : gt`New, maybe in Onshape.`;
  const counts = { total: count, added: newPieces.length, localOnly };
  /** Parts that were taken back, or sent, and are in the robot's file until it is made anew. */
  const isGoneDrawn = drawnNew.length < drawn.size;
  // The robot from before stays for as long as the next one loads, with the new parts it had then. One that is
  // not in it may also just have no shape, unless the whole robot is of an older sync.
  const isOlder = robot !== null && robot.revision !== status.revision;
  const isBehind =
    newParts.isKnown && (isGoneDrawn || (isOlder && drawnNew.length < newParts.parts.length));
  const isDone = !status.isLoading && !status.shapes.includes("waiting");
  const showParts = (ids: ReadonlyArray<string>) => {
    setPickedBoughtId(null);
    // Nothing is lit up while measuring.
    setMeasuring(false);
    setSelected(ids);
    setListOpen(true);
    setClicked({ ids });
  };
  if (isOpening)
    return (
      <div ref={root} className="absolute inset-0 [container-type:size]">
        <FirstLoad status={status} actions={actions} />
      </div>
    );
  const showSource = !status.isLoading && !props.isDraft && isConfirmed && !copy?.operationCount;
  // The confirmed model is published before the assembly reader finishes its cleanup.
  // Only suppress progress for this live merge, never an incomplete load or GPU restart.
  const mainDrawn =
    batch?.state._tag === "merged" &&
    batch.state.microversionId === status.ref.microversionId &&
    batch.plan.source.documentId === status.ref.documentId &&
    phase === "live" &&
    isConfirmed &&
    !props.isDraft &&
    robot?.revision === status.revision &&
    robot.isWhole &&
    !status.shapes.includes("waiting");
  // Main can be a new file even when the exact preview is still on the canvas.
  const modelLoading = props.showingSentPreview ? null : (
    <>
      {!props.confirming &&
      !isFollowing &&
      !mainDrawn &&
      (status.isLoading || phase === "still" || waitingForFrame) ? (
        <LoadingTag status={status} />
      ) : null}
      {showSource && (phase === "loading" || phase === "still") ? (
        <p role="status" className={CAD_NOTE_CLASS}>
          {phase === "still" ? (
            <T>Loading the model. This is your last view of it.</T>
          ) : (
            <T>Loading the newest model</T>
          )}
        </p>
      ) : null}
    </>
  );
  const notes = (
    <>
      <Notices
        status={status}
        withoutShape={isListCurrent ? shapelessParts(assembly, status) : []}
        onShowParts={showParts}
        isDone={isDone}
        failure={props.failure}
        actions={actions}
      >
        {session?._tag === "signed-out" ? <SignInButton /> : null}
      </Notices>
      {measuring && toolViewer !== null ? (
        <p role="status" className={CAD_NOTE_CLASS}>
          <T>Click one or two faces or edges. Curves are approximate.</T>
        </p>
      ) : null}
      <div ref={setWordsPlace} className="contents" />
      <MovedTooLate
        parts={newParts.movedTooLate}
        on={assembly.ref}
        onRead={() => void newParts.takeBack(newParts.movedTooLate)}
      />
      {newParts.broken === null ? null : (
        <div className={cn(CAD_SURFACE_CLASS, "flex max-w-full items-center gap-3 px-3 py-2")}>
          <p role="alert">{cadFailureText(newParts.broken.failure, messages)}</p>
          <RetryButton onClick={newParts.broken.retry} />
        </div>
      )}
      {isBehind ? (
        <p role="status" className={CAD_NOTE_CLASS}>
          <T>The last changes to the new parts are drawn once the assembly has loaded.</T>
        </p>
      ) : null}
      {newParts.failure === null ? null : (
        <p role="alert" className={CAD_NOTE_CLASS}>
          {cadFailureText(newParts.failure, messages)}
        </p>
      )}
      {hasNew && mayBeSent ? (
        <p role="alert" className={cn(CAD_NOTE_CLASS, "text-warning-foreground")}>
          {gt`The new parts may already be in Onshape.`}
        </p>
      ) : null}
      {status.isOlderThanPart && !status.isLoading && !isFollowing ? (
        <div
          className={cn(
            CAD_SURFACE_CLASS,
            "flex max-w-full flex-wrap items-center gap-3 px-3 py-2",
          )}
        >
          <p role="alert">
            <T>The assembly is older than the open part.</T>
          </p>
          {session?._tag === "signed-out" ? (
            <SignInButton />
          ) : (
            <Button
              size="xs"
              variant="outline"
              className="shrink-0"
              disabled={actions.pending !== null}
              onClick={() => void actions.syncAssembly()}
            >
              <T>Sync the assembly</T>
            </Button>
          )}
        </div>
      ) : null}
      {!showSource || phase !== "live" ? null : hasNew || isGoneDrawn ? (
        isOlder ? (
          <p role="status" className={cn(CAD_NOTE_CLASS, "text-warning-foreground")}>
            <T>From before the last sync</T>
          </p>
        ) : null
      ) : (
        <RobotLabel status={status} />
      )}
      {cutting ? (
        <div ref={setSectionBar} className="flex max-w-full flex-col items-center gap-1.5" />
      ) : null}
    </>
  );
  return (
    <div
      ref={root}
      data-cad-in-use={
        (cutting || measuring
          ? "tool"
          : lit.length > 0 || pickedBought !== null
            ? "picked"
            : undefined) satisfies InUse
      }
      className={cn(
        "pointer-events-none absolute inset-0 [--cad-notes:min(10rem,35%)]",
        cutting && "[--cad-compass:84px]",
      )}
    >
      {opening.question}
      <div className="absolute inset-0 [translate:var(--cad-slide,0px)] motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out">
        {drive && driveOpen && !paused && !cutting && !measuring ? (
          <div ref={setDriveLayer} className="absolute inset-0 overflow-hidden" aria-hidden />
        ) : null}
        {cutting ? (
          <CadSection
            viewer={toolViewer}
            unit="mm"
            bar={sectionBar}
            onClose={() => setCutting(false)}
          />
        ) : null}
        {measuring && toolViewer !== null ? (
          <CadMeasure key={props.onScreen} viewer={toolViewer} unit="mm" />
        ) : null}
        {move !== null && viewer !== null && !measuring ? (
          <MoveArrows key={move.id} viewer={viewer} move={move} />
        ) : null}
      </div>
      {isPickedOpen && copy !== null && studio !== null ? (
        <PartSizes
          threadRef={props.threadRef}
          copy={copy}
          studio={studio}
          robot={assembly}
          batch={batch}
          openEdits={props.openEdits}
          card={{ isOpen: true, onOpen: closePanel, host: sizesHost }}
          partId={picked?.piece.shape?.partId}
          wordsPlace={wordsPlace}
        />
      ) : null}
      <div
        ref={inspector}
        data-assembly-panel
        className="pointer-events-auto absolute right-2.5 top-2.5 z-20 flex max-h-[calc(100%-1.25rem-var(--cad-notes)-var(--cad-compass,0px))] w-64 max-w-[calc(100%-var(--cad-rail)-1.25rem)] flex-col overflow-y-auto overscroll-contain rounded-xl border bg-card/95 shadow-xl has-[>[data-robot-send]:only-child:empty]:hidden"
      >
        {isListOpen || (hasList && picked) ? (
          <CadPartsList
            visible={isListOpen}
            assembly={assembly}
            status={isListCurrent ? status : null}
            count={count}
            newPieces={newPieces}
            newLabel={newLabel}
            unbuilt={
              new Set(
                newParts.parts.flatMap(({ placedId }) => (drawn.has(placedId) ? [] : placedId)),
              )
            }
            selected={lit}
            clicked={isListOpen ? clicked : null}
            bought={bought}
            boughtOnRobot={boughtOnRobot}
            pickedBought={pickedBoughtId}
            onLoadBought={pickLoaded}
            onPickBought={(id) => {
              if (isHolding) return choose("a-bought-part");
              setPickedBoughtId(id);
              setSelected([]);
              setClicked(null);
            }}
            onSelect={(ids) => {
              if (takeHold(ids, "list")) return;
              setClicks((count) => count + 1);
              setPickedBoughtId(null);
              setSelected(ids);
              if (pickedPart(assembly, ids)) setListOpen(false);
              setClicked(null);
            }}
            onClose={closeList}
            onEscape={closePanel}
          />
        ) : null}
        <InModelHeader at="end">
          {/* Keep Sync against the edge when Send appears. */}
          <div className="order-last">
            <SyncRobot status={status} actions={actions} isUpdating={isFollowing} />
          </div>
        </InModelHeader>
        <InModelHeader at="start">
          {/* Parts comes before Back. Leave room for Mates even during a model change. */}
          <div aria-live="polite" className="order-first flex min-w-28 items-center">
            <PartsCount
              {...counts}
              list={{
                open: isListOpen,
                toggle: isListOpen ? closeList : backToParts,
                showNew: () => {
                  setListOpen(true);
                  setClicked({ newParts: true });
                },
              }}
            />
            {isListCurrent ? <MatesMark assembly={assembly} onShow={showParts} /> : null}
          </div>
        </InModelHeader>
        {picked === null ? null : (
          <>
            <div className="flex items-center justify-between border-b px-2 py-1">
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Back to Parts`}
                onClick={backToParts}
              >
                <ChevronLeftIcon aria-hidden />
                <T>Parts</T>
              </Button>
              <IconButton label={gt`Close`} icon={XIcon} onClick={closePanel} />
            </div>
            <PickedPartCard
              threadRef={props.threadRef}
              picked={picked}
              assembly={assembly}
              status={isListCurrent ? status : null}
              copy={copy}
              actions={actions}
              isSignedIn={session?._tag !== "signed-out"}
              loading={loading}
              isReplaced={isReplaced}
              // Of another part, which has to go first.
              waitsFor={!isPickedOpen && holdsOpenPart ? copy : null}
              onOpen={(url, name) => {
                setOpenedClick(click);
                // An explicit open can beat the delayed pick. Both must keep the same drafts.
                if (canLoad && isInRobotDocument && copy && newParts.placing) {
                  const { on, revision } = newParts.placing;
                  void actions
                    .openPart(url, false, undefined, {
                      draft: copy.draftRevision,
                      placing: { on, revision },
                    })
                    .then((result) => {
                      if (result._tag === "Success") onShowPart();
                    });
                } else void opening.open(url, name);
              }}
              onShowPart={onShowPart}
              onPoint={setPointed}
            />
            <div ref={setSizesHost} data-part-sizes className="contents" />
          </>
        )}
        {pickedNew.length === 0 ? null : (
          <NewPartCard
            threadRef={props.threadRef}
            assembly={assembly}
            pieces={newPieces}
            picked={pickedNew}
            newLabel={newLabel}
            drawn={drawn}
            onTakeBack={() => void newParts.takeBack(pickedNew)}
          >
            {move === null ? null : (
              <MoveRow key={move.id} move={move} onDone={() => setSelected([])} />
            )}
            {newParts.canHold ? (
              <HoldRow
                assembly={assembly}
                picked={pickedNew}
                isChoosing={isHolding}
                notChosen={isHolding ? holding.notChosen : null}
                onChoose={(isOn) => (isOn ? choose(null) : setHolding(null))}
                onLetGo={() => void newParts.hold(pickedNew, null)}
                onPoint={setPointed}
              />
            ) : null}
          </NewPartCard>
        )}
        {bought === null || pickedBought === null ? null : (
          <BoughtPartCard
            threadRef={props.threadRef}
            part={pickedBought}
            canPlace={canPlaceBought}
            failure={bought.forgetFailureOf(pickedBought)}
            label={bought.labelOf(pickedBought)}
            onPlace={() => void placeBought(pickedBought)}
            onForget={() => void bought.forget(pickedBought)}
          />
        )}
        <div
          data-robot-send
          className="@container flex min-h-24 flex-col overflow-y-auto border-t first:border-t-0 empty:hidden [&>section]:min-h-0 [&>*]:rounded-none [&>*]:border-0 [&>*]:shadow-none"
        >
          <RobotSend
            threadRef={props.threadRef}
            assembly={assembly}
            copy={copy}
            onShowPart={onShowPart}
            syncing={props.syncing}
            batchQuery={batchQuery}
            statusLine={statusLine}
            loading={modelLoading}
            pendingShape={
              (session?._tag !== "signed-in" && phase !== "live") ||
              props.failure ||
              status.stoppedBy ||
              status.isDrawingBroken ||
              newParts.failure ||
              newParts.broken ||
              (status.isOlderThanPart && !status.isLoading && !isFollowing)
                ? null
                : props.pendingShape
            }
            newParts={newParts}
            robotNow={status}
            needsLink={needsLink}
            link={props.link}
            openEdits={props.openEdits}
            showsSizes={isPickedOpen}
            showsChanges={marked.length > 0 && marked.length === changed.length}
          />
        </div>
      </div>
      <div className="absolute inset-x-2.5 ml-(--cad-rail) bottom-2.5 scrollbar-gutter-both flex max-h-(--cad-notes) flex-col-reverse items-center gap-2 overflow-y-auto overscroll-contain *:pointer-events-auto *:shrink-0">
        <div ref={setStatusLine} data-cad-status className={CAD_STATUS_CLASS} />
        {notes}
      </div>
      {!showTools && !newParts.canUndo && !newParts.canRedo ? null : (
        <CadToolRail>
          {!showTools ? null : (
            <CadViewTools
              viewer={toolViewer}
              measuring={measuring}
              isConfirmed={canMeasure}
              onMeasure={setMeasuring}
              cutting={cutting}
              onCut={setCutting}
            />
          )}
          {viewer && drive ? (
            <DriveTool
              key={viewed}
              panel={drive}
              paused={paused}
              selected={lit.length === 1 ? lit[0]! : null}
              names={
                new Map([
                  ...assembly.pieces
                    .filter(
                      (piece) =>
                        piece.kind === "part" &&
                        piece.state === "shown" &&
                        noteOf(piece, status) === null,
                    )
                    .map((piece) => [pieceId(piece.path), piece.name] as const),
                  ...newParts.parts
                    .filter((piece) => drawn.has(piece.placedId))
                    .map((piece) => [piece.placedId, piece.name] as const),
                ])
              }
              chosen={
                choice?.assembly === viewed &&
                (!drive.check || choice.check === JSON.stringify(drive.check))
                  ? choice.output
                  : undefined
              }
              onChoose={(output) =>
                setChoice({ assembly: viewed, output, check: JSON.stringify(drive.check) })
              }
              layer={driveLayer}
              viewer={viewer}
              open={driveOpen}
              onOpen={setDriveOpen}
              onPoint={setPointed}
              threadRef={props.threadRef}
            />
          ) : null}
          {drawnNew.length === 0 || viewer === null ? null : (
            <RobotVisibility shown={showsRobot} onShow={show} />
          )}
          <NewPartsHistory newParts={newParts} />
        </CadToolRail>
      )}
    </div>
  );
}

/** Reads the assembly from Onshape again. The new parts are kept apart, so there is nothing to lose. */
function SyncRobot(props: {
  readonly status: CadAssemblyStatus;
  readonly actions: CadActions;
  /** Weaver reads it again by itself after a merge. A click would only start that anew. */
  readonly isUpdating: boolean;
}) {
  const { status, actions } = props;
  const gt = useGT();
  const synced = useRelativeTimeState(status.syncedAt);
  const time = synced.status === "relative" ? synced.label : null;
  const isBusy = actions.pending !== null;
  const label = time === null ? gt`Sync` : gt`Synced ${{ time }}. Sync`;
  const tooltip = useTooltipWithAccount(
    actions.threadRef,
    time === null ? label : gt`Synced ${{ time }}. Click to sync again`,
  );
  return (
    <HeaderButton
      icon={RefreshCwIcon}
      disabled={isBusy || props.isUpdating}
      label={label}
      tooltip={tooltip}
      onClick={() => void actions.syncAssembly()}
    >
      {isBusy ? (
        <T>Syncing</T>
      ) : time === null ? null : (
        <span className="hidden min-w-28 text-start @3xl:inline">
          <T>
            Synced <Var>{time}</Var>
          </T>
        </span>
      )}
    </HeaderButton>
  );
}

const progressOf = ({ shapes }: CadAssemblyStatus) => ({
  done: shapes.filter((state) => state !== "waiting").length,
  all: shapes.length,
});

/** In place of a robot that has nothing to show yet. */
function FirstLoad(props: { readonly status: CadAssemblyStatus; readonly actions: CadActions }) {
  const { status, actions } = props;
  const gt = useGT();
  const { name, revision } = status;
  const { environmentId, threadId } = actions.threadRef;
  const { data } = useEnvironmentQuery(
    cadEnvironment.assemblyThumbnail({ environmentId, input: { threadId, revision } }),
  );
  // Leave the progress and Cancel where they are if the response cannot be displayed.
  const [shown, setShown] = useState<string | null>(null);
  const picture = data && (
    <img
      src={data}
      alt={name}
      draggable={false}
      hidden={shown !== data}
      className="size-full object-contain"
      onLoad={({ currentTarget }) => {
        if (currentTarget.naturalWidth === 300 && currentTarget.naturalHeight === 300)
          setShown(data);
      }}
    />
  );
  // All of it is here, and only the browser still loads it. There is nothing left to cancel.
  const inBrowser = status.robot !== null;
  return (
    <Centered
      title={gt`Opening ${{ name }}`}
      text={gt`It appears as a whole once every part is here.`}
    >
      <div className="size-[min(300px,max(0px,100cqh-15rem))] max-w-full">{picture}</div>
      <LoadingTag status={status} />
      {/* Reserve its space so the picture stays still until the first frame. */}
      <Button
        size="xs"
        variant="outline"
        className={inBrowser ? "invisible" : undefined}
        disabled={inBrowser || actions.pending !== null}
        onClick={() => {
          // Also when it has just come: no message that waits for it may go after this.
          stopLink(actions.threadRef);
          void actions.cancelAssembly(status);
        }}
      >
        <T>Cancel</T>
      </Button>
      <ActionFailure actions={actions} />
    </Centered>
  );
}

function LoadingTag({ status }: { readonly status: CadAssemblyStatus }) {
  const gt = useGT();
  const { done, all } = progressOf(status);
  return (
    <div
      className={cn(CAD_SURFACE_CLASS, "flex max-w-full items-center gap-2 px-2.5 py-1.5")}
      role="progressbar"
      aria-label={gt`Loading parts`}
      aria-valuemin={0}
      aria-valuemax={all}
      aria-valuenow={done}
    >
      <span className="font-medium">
        <T>Loading parts</T>
      </span>
      <span className="text-muted-foreground tabular-nums">
        {gt`${plural(
          { all },
          {
            one: part`${{ done }} of ${{ all }} kind`,
            other: part`${{ done }} of ${{ all }} kinds`,
          },
        )}`}
      </span>
      <span aria-hidden className="h-0.75 w-30 overflow-hidden rounded-full bg-accent">
        <span
          className="block h-full bg-info"
          style={{ width: `${all === 0 ? 100 : (100 * done) / all}%` }}
        />
      </span>
    </div>
  );
}

/** Where it comes from, and what Weaver has not looked at. */
function RobotLabel({ status }: { readonly status: CadAssemblyStatus }) {
  const gt = useGT();
  const source = gt`Onshape Main`;
  const label = `${source}. ${gt`Mates are not checked`}`;
  const isBefore = status.robot !== null && status.robot.revision !== status.revision;
  return (
    <InModelHeader at="source">
      <p
        role="status"
        className="flex min-w-0 flex-wrap items-center justify-center gap-x-1.5 text-center leading-4"
      >
        <SharedTooltipTrigger
          label={label}
          render={
            <span
              role="img"
              tabIndex={0}
              aria-label={label}
              className="flex items-center gap-1.5 font-medium text-foreground"
            >
              <CloudIcon aria-hidden className="size-3.5 shrink-0" />
              {source}
            </span>
          }
        />
        {isBefore ? (
          <span className="text-warning-foreground">
            <T>From before the last sync</T>
          </span>
        ) : null}
      </p>
    </InModelHeader>
  );
}

/** Whatever keeps the robot from being whole, and the way on. */
function Notices(props: {
  readonly status: CadAssemblyStatus;
  /** The parts that belong on screen, and Onshape gave no shape for. */
  readonly withoutShape: ReadonlyArray<string>;
  readonly onShowParts: (ids: ReadonlyArray<string>) => void;
  readonly isDone: boolean;
  readonly failure: CadModelFailure | null;
  readonly actions: CadActions;
  readonly children: ReactNode;
}) {
  const { status, actions, isDone, failure, withoutShape } = props;
  const gt = useGT();
  const messages = useMessages();
  const { all } = progressOf(status);
  const loaded = status.shapes.filter((state) => state === "ready" || state === "empty").length;
  const failed = status.shapes.filter((state) => state === "failed").length;
  /** Reading from Onshape again may help, which also puts the parts together again. */
  const canGoOn =
    !status.isLoading &&
    (!isDone || failed > 0 || status.isDrawingBroken || status.shapes.includes("empty"));
  const lines = [
    status.isLoading || isDone
      ? null
      : gt`${plural(
          { all },
          {
            one: part`${{ done: loaded }} of ${{ all }} kind of part is loaded.`,
            other: part`${{ done: loaded }} of ${{ all }} kinds of parts are loaded.`,
          },
        )}`,
    status.stoppedBy === null ? null : messages(cadFailureText(status.stoppedBy, messages)),
    status.isLoading || failed === 0
      ? null
      : gt`${plural(
          { count: failed },
          {
            one: part`${{ count: failed }} kind of part could not be loaded.`,
            other: part`${{ count: failed }} kinds of parts could not be loaded.`,
          },
        )}`,
    status.isLoading || withoutShape.length === 0
      ? null
      : gt`${plural(
          { count: withoutShape.length },
          {
            one: part`${{ count: withoutShape.length }} part is not shown: Onshape gave no shape for it.`,
            other: part`${{ count: withoutShape.length }} parts are not shown: Onshape gave no shape for them.`,
          },
        )}`,
    status.isDrawingBroken ? gt`The parts could not be put together on this computer.` : null,
    failure === null ? null : gt`The model could not be shown.`,
    failure === null ? null : modelFailureText(failure.error, messages),
    isDone &&
    status.robot === null &&
    !status.isDrawingBroken &&
    failed === 0 &&
    withoutShape.length === 0
      ? gt`Nothing in this assembly has a shape to show.`
      : null,
  ].filter((line) => line !== null);
  if (lines.length === 0 && actions.failed === null) return null;
  return (
    <div
      className={cn(
        CAD_SURFACE_CLASS,
        "flex max-w-full flex-col items-center gap-2 px-3 py-2 text-center",
      )}
    >
      {lines.length === 0 ? null : <p role="alert">{lines.join(" ")}</p>}
      {/* The last click can have failed for the same reason, and brings its own button. */}
      <OpenOnshapeButton
        error={needsOnshapeOpened(actions.failed?.error) ? null : status.stoppedBy}
      />
      {actions.failed === null ? <OtherAccount actions={actions} error={status.stoppedBy} /> : null}
      <ActionFailure actions={actions} />
      {props.children}
      <div className="flex flex-wrap justify-center gap-1.5 empty:hidden">
        {status.isLoading || withoutShape.length === 0 ? null : (
          <Button size="xs" variant="outline" onClick={() => props.onShowParts(withoutShape)}>
            <T>Show in the list</T>
          </Button>
        )}
        {!canGoOn && failure === null ? null : (
          <Button
            size="xs"
            variant="outline"
            disabled={canGoOn && actions.pending !== null}
            onClick={() => {
              // Without anything to read, showing it again asks Onshape for nothing.
              failure?.retry();
              if (canGoOn) void actions.syncAssembly();
            }}
          >
            {isDone || !canGoOn ? <T>Try again</T> : <T>Load the rest</T>}
          </Button>
        )}
      </div>
    </div>
  );
}
