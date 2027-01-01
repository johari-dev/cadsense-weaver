import type {
  CadBatch,
  CadDraft,
  CadLocalCopyStatus,
  CadLocalRebuild,
  CadLocalResult,
  CadMilestone,
  CadMilestoneId,
  CadModelSource,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { deadlineAfter } from "@t3tools/client-runtime/clock";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  CloudIcon,
  FlagIcon,
  GitBranchIcon,
  InfoIcon,
  LaptopIcon,
  type LucideIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { TooltipScrollDismissArea } from "../../components/ui/tooltip";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { IconButton } from "../edit/CadFeatureCard";
import { isSendProgress, isSendResult } from "./CadBatchCard";
import { CAD_NOTE_CLASS } from "./surface";
import type { InUse } from "./followAgent";
import { useLookBack } from "./lookBack";
import { cadChanges } from "./cadChanges";
import {
  doubtfulParts,
  drawingNoticeGroups,
  type PartGroup,
  uncheckedThickness,
} from "./drawingNoticeGroups";
import { CadPreviewNote } from "./CadPreviewNote";
import { differs } from "./CadShapeCheck";
import { stopText } from "./cadErrorText";
import {
  type CadShape,
  type studioCheck,
  drawingCoverage,
  hasCoverage,
  undrawnEdits,
  problemName,
  finishedLocalResult,
  isFromSameBase,
  missingFeatures,
  modelRevision,
} from "./cadStage";
import { moveAlong } from "../moveAlong";
import {
  CompareMilestone,
  type LookedAtMilestone,
  SaveMilestone,
  useMilestoneName,
} from "./CadMilestones";
import { cadPanelSlots, type CadPictureSlotProps } from "./slots";

type LocalCopy = NonNullable<CadLocalCopyStatus["copy"]>;

/**
 * Why the draft is on screen as it was last seen, after the app or the panel was opened again: its rebuild
 * goes on, or cannot be heard of, or has ended without a drawing.
 */
export type LastView = "rebuilding" | "disconnected" | "ended";

/** What is on screen, and whether that is what was chosen last, or still loads. Null for nothing. */
type Seen = {
  readonly repainted: boolean;
  readonly source: CadModelSource;
  readonly isCurrent: boolean;
  readonly localResult: CadLocalResult | null;
  readonly retained: CadLocalRebuild["retained"];
} | null;

/** Whether the user has folded the row of shapes away, in every chat. */
export const useShapesFolded = () =>
  useLocalStorage("t3code:cad-shapes-folded", false, Schema.Boolean);
const NAMES_SHOWN = 3;
const MilestoneIds = Schema.Array(Schema.String);
const NO_IDS: ReadonlyArray<string> = [];

/** One timeline for main, saved milestones, the local draft and the temporary branch. */
export function CadShapeRow(props: {
  readonly threadRef: ScopedThreadRef;
  readonly statusLine: HTMLDivElement | null;
  readonly closedWarning: string | null;
  readonly onCloseWarning: (key: string) => void;
  readonly copy: LocalCopy;
  readonly batch: CadBatch | null;
  readonly rebuild: CadLocalRebuild;
  readonly check: ReturnType<typeof studioCheck>;
  readonly retained: CadLocalRebuild["retained"];
  readonly shownEstimate: CadLocalRebuild["estimate"];
  readonly draft: CadDraft | null;
  readonly onShowComparison: (() => void) | null;
  readonly repeatedResult: CadLocalResult | null;
  readonly estimate: "shown" | "available" | null;
  readonly savedSizePending: boolean;
  /** Of this Part Studio, oldest first. */
  readonly milestones: ReadonlyArray<CadMilestone>;
  readonly lookingAt: LookedAtMilestone | null;
  readonly onLookAt: (milestone: CadMilestoneId | null) => void;
  /** Said when the list of milestones could not be read, so that none of them seems lost. */
  readonly milestonesProblem: ReactNode;
  /** The user has pressed Merge, and the batch does not say so yet. */
  readonly isMerging: boolean;
  /** All changes went to Onshape, or are on the way, and are not merged and read into the part yet. */
  readonly isSent: boolean;
  /** The synced file is the restored draft while its replacement is pending. */
  readonly restoredRevision: string | null;
  readonly shapes: ReadonlyArray<CadModelSource>;
  readonly shown: CadShape;
  readonly pickedVersion: boolean;
  readonly seen: Seen;
  /** Until its rebuild ends, nobody knows which edits the last view of the draft leaves out. */
  readonly lastView: LastView | null;
  readonly onShow: (shape: CadShape) => void;
  readonly retryPreview: (() => void) | null;
}) {
  const { copy, batch, rebuild, milestones, lookingAt, onLookAt, shapes } = props;
  const estimated = props.estimate === "shown";
  const shown =
    estimated || (props.restoredRevision && props.shown === "synced") ? "local" : props.shown;
  const tile = (shape: CadShape) =>
    props.restoredRevision && shape === "synced" ? "local" : shape;
  const gt = useGT();
  const result =
    props.repeatedResult?.draftRevision === copy.draftRevision
      ? props.repeatedResult
      : finishedLocalResult(rebuild, copy.draftRevision);
  const preview =
    rebuild.preview?.draftRevision === copy.draftRevision ? rebuild.preview : undefined;
  const legacy = useLocalNews(copy, batch, result, preview, shapes, shown, props.seen);
  const { model, file } = props.check;
  // The viewer can paint the selected file before show() acknowledges it.
  // Follow that frame for the notice only. The tools still wait for the reply.
  const local = shapes.find((shape) => shape._tag === "local");
  const repainted =
    props.seen?.repainted && props.shown === "local" && !rebuild.estimate ? local : undefined;
  const seen = repainted ?? props.seen?.source;
  const estimateVisible = estimated && !repainted;
  const onDraft =
    seen?._tag === "local" && seen.draftRevision === copy.draftRevision && !estimateVisible;
  const checkedOnScreen =
    onDraft &&
    seen.preview &&
    seen.preview.batchId === file?.batchId &&
    seen.modelId === file.modelId;
  const localOnScreen = onDraft && !seen.preview && seen.modelId === model;
  // A repaint can retire an omission, but it may be an estimate. Wait
  // for the viewer to identify the file before announcing its warnings.
  const warnings =
    localOnScreen &&
    !props.seen?.repainted &&
    shown === "local" &&
    rebuild.warnings?.draftRevision === seen.draftRevision &&
    rebuild.warnings.modelId === seen.modelId &&
    (!rebuild.result?.coverage || drawingCoverage(copy, rebuild.result))
      ? rebuild.warnings
      : undefined;
  const confirmed = warnings
    ? [
        ...warnings.overlaps.map(
          ([first, second]) => gt`${{ first }} now overlaps the ${{ second }}.`,
        ),
        ...warnings.splits.map(({ name, solids }) =>
          solids === 2
            ? gt`${{ name }} would split into two solids.`
            : gt`${{ name }} would split into ${{ count: solids }} solids.`,
        ),
      ]
    : [];
  const cause =
    localOnScreen || props.check.cause?._tag === "failed" ? props.check.cause : undefined;
  const current = props.draft?.revision === copy.draftRevision ? props.draft : null;
  // An estimate can cover a different revision from the file underneath.
  const painted = estimated ? props.shownEstimate : seen?._tag === "local" ? seen : undefined;
  /** The edit that what is on screen is of, or that the server last tried to draw. */
  const pictured =
    props.retained?.draftRevision ??
    painted?.draftRevision ??
    props.seen?.localResult?.draftRevision;
  const saved = useSavedEdits(copy.draftRevision, current, pictured);
  const coverage =
    props.retained?.coverage ??
    (estimateVisible ? drawingCoverage(copy, props.shownEstimate) : props.check.coverage);
  const omissions =
    estimateVisible || props.retained ? undrawnEdits(coverage) : props.check.missing;
  const noticeDraft = current ?? saved.draft;
  // Coverage is in model order. Lead with what misleads most, and among those with the latest save,
  // but only ever name rows in its actual coverage. Something deleted that is still on screen is worst.
  const rank = (edit: Omissions[number]) => saved.changed.get(editKey(edit))?.revision ?? -1;
  // Then what is known to be missing, what is applied as far as anybody can tell, and what may be off.
  const weightOf = (action: NoticeAction, edit?: Omissions[number]) => {
    if (action === "deleted") return 3;
    if (action === "unchecked") return 1;
    return edit && isDoubtful(edit) ? 0 : 2;
  };
  const weight = (edit: Omissions[number]) => weightOf(omissionAction(edit, noticeDraft), edit);
  const byWeight = (a: Omissions[number], b: Omissions[number]) =>
    weight(b) - weight(a) || rank(b) - rank(a);
  const unchecked = uncheckedEdits(coverage);
  const latest = [...omissions, ...unchecked].sort(byWeight);
  // A later save can start rebuilding before the copy advances. Its
  // progress does not make the previous drawing's omissions pending.
  const noticeResult =
    rebuild.rebuilding !== null &&
    rebuild.rebuilding > copy.draftRevision &&
    rebuild.result?.draftRevision === copy.draftRevision
      ? rebuild.result
      : result;
  const interim =
    !noticeResult ||
    !!noticeResult.referencePending ||
    (!props.retained &&
      (estimateVisible
        ? !props.shownEstimate ||
          (props.shownEstimate.modelId !== rebuild.estimate?.modelId && !(file && coverage))
        : !!model && !localOnScreen && !props.seen?.isCurrent));
  const pending =
    interim &&
    !localOnScreen &&
    !(estimated && coverage) &&
    (!props.pickedVersion || shown === "local");
  // Never say that a reverted edit is still visible if that picture never showed it.
  const hidden = new Set(
    undrawnEdits(
      estimated
        ? props.shownEstimate?.coverage
        : seen?._tag === "local" && !seen.preview
          ? props.seen?.localResult?.coverage
          : undefined,
    ).map(editKey),
  );
  const before = saved.drafts.findLast((one) => pictured !== undefined && one.revision <= pictured);
  const openRows =
    pending && noticeDraft
      ? openEdits(before ?? null, noticeDraft).filter(
          (row) =>
            !row.isReverted ||
            (painted?.draftRevision === before?.revision && !hidden.has(row.key)),
        )
      : [];
  const newRemoval = omissions.some(
    (edit) => rank(edit) === copy.draftRevision && omissionAction(edit, current) !== null,
  );
  const delayed = interim || newRemoval;
  const elapsed = useDeadlinePassed(delayed ? saved.deadline : null);
  // A save can arrive before its rows, and their notice may itself be
  // delayed. Keep naming omissions of the visible drawing in the meantime.
  const waiting =
    (delayed && !elapsed) ||
    (pending && !openRows.length) ||
    (!current && (!!saved.draft || !!props.retained));
  // A partial result can already be on screen while rebuilding continues.
  // Keep the rows this drawing still omits, excluding the new save's rows.
  const visible = !interim || localOnScreen || (estimateVisible && !!coverage) || !!props.retained;
  const ahead =
    !current && rebuild.result?.draftRevision === copy.draftRevision ? rebuild.result : undefined;
  // Recreating additions can change all their IDs. An intervening edit
  // still counts as an addition, but Undo withdraws the old warning.
  const replacing = pending && noticeDraft?.operations.some((op) => op._tag === "add-feature");
  // A new save gets its second. What was named before it stays named meanwhile.
  const [announced, setAnnounced] = useState(-1);
  const visibleRows = openRows.filter(
    (row) => !waiting || (saved.changed.get(row.key)?.revision ?? -1) <= announced,
  );
  const showRows = pending && !waiting;
  if (showRows && announced !== copy.draftRevision) setAnnounced(copy.draftRevision);
  // While a save is worked out, the drawing before it stays on screen, and with it what is wrong there.
  const onScreen =
    !waiting && !showRows
      ? latest
      : visible
        ? latest.filter(
            (edit) =>
              (showRows || rank(edit) < copy.draftRevision) && appliesTo(edit, noticeDraft, ahead),
          )
        : previousOmissions(props.seen, copy, estimateVisible ? props.shownEstimate : undefined)
            .filter(
              (edit) =>
                appliesTo(edit, noticeDraft) ||
                // Until the new save's rows name what replaces it.
                (replacing && !showRows && saved.changed.get(editKey(edit))?.added),
            )
            .sort(byWeight);
  /** A deletion that is still on screen or that nobody could check. */
  const needsLook = (action: NoticeAction, edit?: Omissions[number]) =>
    action === "deleted" ||
    action === "unchecked" ||
    (!!edit && "unchecked" in edit && !!edit.unchecked);
  // One that the new save changes once more is said once: as the row, unless it needs a look.
  const rowKeys = new Set(visibleRows.map((row) => row.key));
  const missing = onScreen.filter(
    (edit) => !rowKeys.has(editKey(edit)) || needsLook(omissionAction(edit, noticeDraft), edit),
  );
  const warned = new Set(missing.map(editKey));
  /** Onshape's answer stands for the new save's rows, but not for what the drawing shows wrong. */
  const newRows = !cause ? visibleRows.filter((row) => !warned.has(row.key)) : [];
  const entries = [
    ...newRows.map((row): NoticeEntry => ({
      key: row.key,
      name: row.name,
      action: row.action,
      edit: undefined,
    })),
    ...missing.map((edit): NoticeEntry => ({
      key: editKey(edit),
      name: omittedName(edit, noticeDraft),
      action: omissionAction(edit, noticeDraft),
      edit,
    })),
  ];
  // A row that only takes its time comes after every deletion that needs a look.
  const urgency = ({ action, edit }: NoticeEntry) =>
    action !== "deleted" && needsLook(action, edit) ? 2.5 : weightOf(action, edit);
  if (newRows.length) entries.sort((a, b) => urgency(b) - urgency(a));
  /**
   * Two features can have one name. Their order in the feature list then tells which is meant, counting
   * those in the notice by the name it shows, also when they are gone from the list.
   */
  const shownNames = new Map(entries.map(({ key, name }) => [key, name.trim()]));
  const listed = new Set(noticeDraft?.workingFeatures.map((one) => one.featureId));
  const sameNames = Map.groupBy(
    saved.order.filter((one) => shownNames.has(one.featureId) || listed.has(one.featureId)),
    (one) => shownNames.get(one.featureId) ?? one.name.trim(),
  );
  const names = entries.map(({ key, name }) => {
    const same = sameNames.get(name.trim()) ?? [];
    const index = same.findIndex((one) => one.featureId === key);
    return same.length < 2 || index === -1
      ? name
      : gt`${{ name }} (${{ index: index + 1 }} of ${{ count: same.length }})`;
  });
  const quick =
    estimateVisible &&
    rebuild.rebuilding === null &&
    result &&
    props.shownEstimate?.modelId === rebuild.estimate?.modelId
      ? coverage?.sizes.find(
          (size) =>
            size.drawn &&
            props.check.coverage?.sizes.some(
              (s) => !s.drawn && s.elementId === size.elementId && s.name === size.name,
            ),
        )?.name
      : undefined;
  const actions = entries.map((entry) => entry.action);
  const edits = entries.map((entry) => entry.edit);
  // A size can move the plate without reproducing its feature edits.
  // Only explain that thickness while it belongs to the leading save.
  const lead = missing[0];
  const plate =
    lead &&
    !showRows &&
    !quick &&
    missing.find(
      (edit) => "elementId" in edit && rank(edit) === rank(lead) && hasUncheckedThickness(edit),
    );
  // Onshape's answer leads, and what the drawing itself cannot vouch for stays within reach under it.
  const headline =
    cause?._tag === "failed"
      ? gt`Onshape couldn’t build “${{ name: problemName(cause.problem) }}”.`
      : cause
        ? gt`Onshape built “${{ name: cause.name }}” differently.`
        : null;
  const drawingNotice =
    !checkedOnScreen &&
    !(props.pickedVersion && shown === "synced") &&
    (confirmed.length > 0 || names.length > 0 || !!quick);
  // After nearly every new size nobody can prove that all parts followed. That alone is only a mark.
  const isOnlyDoubt =
    drawingNotice &&
    !headline &&
    !confirmed.length &&
    !newRows.length &&
    !quick &&
    missing.every((edit) => isDoubtful(edit) && !hasUncheckedThickness(edit));
  // Until a new save is worked out, only its doubts may be left for a moment. The box, which may be
  // open, does not turn into the mark and back for that.
  const [hadBox, setHadBox] = useState(false);
  const hasBox = drawingNotice && !isOnlyDoubt;
  if (!waiting && hadBox !== hasBox) setHadBox(hasBox);
  const isDoubt = isOnlyDoubt && !(waiting && hadBox);
  const issue = drawingNotice ? (
    <DrawingNotice
      confirmed={headline ? [headline, ...confirmed] : confirmed}
      actions={actions}
      names={names}
      edits={edits}
      thickness={plate && "reason" in plate ? plate.reason : undefined}
      quick={quick}
      pending={(!!delayed && !waiting) || (entries.length > 0 && !entries[0]!.edit)}
    />
  ) : headline ? (
    headline
  ) : !estimated && props.check.missesParts && preview && !checkedOnScreen ? (
    gt`Some of your changes are not shown`
  ) : null;
  const news: LocalNews | null =
    !copy.operationCount ||
    copy.workingFilesProblem ||
    (props.lastView !== null && props.lastView !== "ended") ||
    ((pending || props.retained) && props.seen?.repainted)
      ? null
      : props.lastView
        ? // What is known of any drawing is of another one than this picture. Only the reason counts.
          cause?._tag === "failed" && headline
          ? { title: headline, text: null, isProblem: true }
          : (legacy ?? {
              title: (
                <CadPreviewNote
                  preview={{
                    _tag: "unavailable",
                    reason: "unknown",
                    draftRevision: copy.draftRevision,
                  }}
                />
              ),
              text: null,
              isProblem: false,
            })
        : issue
          ? { title: issue, text: null, isProblem: !!cause }
          : coverage || (model && preview)
            ? null
            : legacy;
  const milestoneName = useMilestoneName();
  const [folded, setFolded] = useShapesFolded();
  /** Milestones whose saved previews leave features out. */
  const [incompleteIds, setIncompleteIds] = useLocalStorage(
    `t3code:cad-incomplete-milestones:${scopedThreadKey(props.threadRef)}`,
    NO_IDS,
    MilestoneIds,
  );
  /** The chat asked for it, so it is there although the timeline is folded away. */
  const latestId = useLookBack(props.threadRef, (now) => now.latestId);
  const isAsked = lookingAt !== null && lookingAt.milestone.milestoneId === latestId;
  /** The form that saves one is open under the timeline. */
  const [isSaving, setSaving] = useState(false);
  const canSave =
    copy.operationCount > 0 &&
    !milestones.some((one) => one.name !== null && one.draftRevision === copy.draftRevision);
  // Closed for good, not hidden, or it would come back later and take what is typed elsewhere.
  // Nor over what the chat asks for: the name would be of the draft, which is not what is compared.
  if (isSaving && (!canSave || isAsked)) setSaving(false);
  const isOpen = isSaving || lookingAt !== null;
  const openedId = lookingAt?.milestone.milestoneId;
  const latestOpened = useRef(openedId);
  const root = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const holdsFocus = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lets a late answer see what is open by then
  useEffect(() => {
    latestOpened.current = openedId;
  }, [openedId]);
  const answered = lookingAt?.result?.modelId ? lookingAt.result : null;
  const remember = useEffectEvent((id: string, isPartial: boolean) => {
    if (incompleteIds.includes(id) === isPartial) return;
    setIncompleteIds((ids) => (isPartial ? [...ids, id] : ids.filter((one) => one !== id)));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- its picture is stored from now on, and has to say for as long that something is missing
  useEffect(() => {
    if (openedId !== undefined && answered !== null) remember(openedId, answered.stop !== null);
  }, [openedId, answered]);
  // The requested milestone can take minutes. The pressed button still names the shape on screen.
  const requestedId =
    lookingAt?.isWanted && milestones.some((one) => one.milestoneId === openedId)
      ? openedId
      : undefined;
  const target = requestedId === undefined ? shown : "milestone";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the selection in view as the strip changes size, unless the user has scrolled away
  useLayoutEffect(() => {
    const viewport = strip.current;
    const track = viewport?.firstElementChild;
    if (!viewport || !track) return;
    const selected =
      (requestedId && track.querySelector<HTMLElement>("[aria-pressed][aria-expanded=true]")) ||
      // With the mark beside it, which is about what is on screen.
      track.querySelector<HTMLElement>("[data-with-mark]:has([aria-pressed=true])") ||
      track.querySelector<HTMLElement>("[aria-pressed=true]");
    if (!selected) return;
    // Remember the previous range of scroll positions where this button fit. That distinguishes
    // scrolling away from the button being pushed out of view by a resize, even on consecutive frames.
    let min = -Infinity;
    let max = Infinity;
    const reveal = () => {
      const left = viewport.scrollLeft;
      const wasVisible = left >= min && left <= max;
      const bounds = viewport.getBoundingClientRect();
      const item = selected.getBoundingClientRect();
      min = left + item.right - bounds.right;
      max = left + item.left - bounds.left;
      // Keep the strip's two pixels of padding. Scroll positions can snap to fractional CSS pixels.
      if (wasVisible) viewport.scrollLeft = Math.max(min + 2, Math.min(left, max - 2));
    };
    reveal();
    return observeResize([viewport, track], reveal);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- unfolding or changing the selection may not change the size
  }, [folded, target, requestedId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a form or comparison goes away with the button that closed it, which drops the browser's focus to the page
  useEffect(() => {
    if (holdsFocus.current && root.current?.ownerDocument.activeElement?.tagName === "BODY") {
      const next = strip.current?.querySelector<HTMLElement>("[aria-pressed][tabindex='0']");
      // Its keyboard tooltip opens synchronously, after React has committed the new row.
      if (next)
        queueMicrotask(() => {
          const focused = next.ownerDocument.activeElement;
          if (focused?.contains(next)) next.focus();
        });
    }
  });

  const now = props.estimate ? undefined : local;
  const fromOnshape = !!now?.preview;
  const partialPreview = now?.preview?._tag === "partial";
  const waitingForPreview =
    !props.retained &&
    fromOnshape &&
    shown === "local" &&
    (props.seen?.source._tag !== "local" ||
      props.seen.source.preview?.batchId !== now.preview?.batchId);
  /** The newest finished rebuild is of an older draft. */
  const isBehind = !props.retained && now !== undefined && now.draftRevision !== copy.draftRevision;

  // While a tool holds this computer's shape, the newest rebuild may have none, and Now is off.
  // The draft from before a message has no tile at all.
  const isOffered =
    shown === "milestone"
      ? milestones.some(({ milestoneId }) => milestoneId === openedId)
      : estimated || shapes.some(({ _tag }) => tile(_tag) === shown);
  const tabStop = isOffered ? shown : shapes[0] && tile(shapes[0]._tag);

  const version = (
    shape: "synced" | "local" | "batch",
    name: string,
    label: string,
    badge?: ReactNode,
  ) => {
    const temporary = shape === "local" && !!props.estimate;
    const source = temporary ? undefined : shapes.find(({ _tag }) => tile(_tag) === shape);
    const retry = shape === "local" ? props.retryPreview : null;
    return (
      <Version
        name={retry ? gt`Try again` : name}
        shape={shape}
        icon={
          shape === "local"
            ? fromOnshape
              ? CloudIcon
              : LaptopIcon
            : shape === "synced"
              ? CloudIcon
              : GitBranchIcon
        }
        aria-label={retry ? gt`Try again` : label}
        aria-pressed={!retry && shape === shown && !(shape === "local" && waitingForPreview)}
        // One stop for the Tab key, because there can be a hundred milestones. Arrows do the rest.
        tabIndex={shape === tabStop ? 0 : -1}
        disabled={!retry && !temporary && source === undefined}
        onClick={retry ?? (() => props.onShow(shape))}
        picture={
          source && {
            threadRef: props.threadRef,
            source,
            revision:
              shape === "local" && props.restoredRevision
                ? props.restoredRevision
                : modelRevision(source, copy, batch),
          }
        }
        behind={shape === "local" && isBehind}
        detail={shape === "batch" && isReady && !isAnother ? gt`Ready to merge` : undefined}
      >
        {badge}
      </Version>
    );
  };
  const hasBranch = shapes.some(({ _tag }) => _tag === "batch");
  // A merge that is under way says nothing about whether the two agree.
  const isReady = batch?.state._tag === "ready-to-merge";
  const isAnother = isReady && differs(batch.state.shape);
  const partly = result?.partly;
  const isAllShown = partly && partly.leftOut.length === 0 && !partly.missesParts;
  const isWithoutPreview = result?.originalStop !== undefined && partly === undefined;
  const isIncomplete =
    partialPreview ||
    (!coverage &&
      !preview &&
      result !== null &&
      result.stop !== null &&
      !isWithoutPreview &&
      !isAllShown);
  // What this computer cannot show is no news about the shape Onshape built.
  const isDraftShown = shown === "synced" || shown === "local";
  // Send owns progress, but a partial picture still needs its warning until Main arrives.
  const showingSend = batch && (isSendProgress(batch) || isSendResult(batch));
  const showingPartial = shown === "local" && isIncomplete;
  const isOnshapesTurn =
    props.isSent &&
    // Nobody but the user can tell whether a deletion is right that is still on screen or was not checked.
    !(drawingNotice && entries.some(({ action, edit }) => needsLook(action, edit))) &&
    (isWithoutPreview || !!preview || (showingSend && !showingPartial));
  // Only a warning with a way back to it on Now can be closed.
  const warningKey =
    now && isIncomplete && news?.text
      ? JSON.stringify([scopedThreadKey(props.threadRef), now.draftRevision, news.text])
      : null;
  const shownNews =
    !isDraftShown ||
    (estimated && !issue) ||
    (!issue && props.savedSizePending && !!partly && !preview) ||
    // Nothing else says that the picture is an old one.
    (isOnshapesTurn && props.lastView === null) ||
    (isOpen && !folded) ||
    (warningKey && warningKey === props.closedWarning)
      ? null
      : !coverage &&
          !cause &&
          waitingForPreview &&
          result &&
          !result.modelId &&
          !partly &&
          !partialPreview &&
          !props.seen?.isCurrent &&
          !props.pickedVersion &&
          !showsLocalDraft(props.seen, copy)
        ? { title: <CadPreviewNote />, isProblem: false, text: null }
        : news;
  const showsDoubt = isDoubt && shownNews !== null && shownNews === news;
  const statusNews = showsDoubt ? null : shownNews;
  const doubt = useDoubtText()(missing);
  const mark = showsDoubt ? (
    <DoubtMark names={names} actions={actions} edits={missing} pending={false} />
  ) : null;
  // Only an open form or comparison takes space below the model.
  const floats = !isOpen;
  /** The buttons beside the shapes stand level with their words, which are the first line of the card. */
  const level = floats ? "self-center" : "mt-0.5 sm:mt-1 pointer-coarse:mt-0.5";

  return (
    <div
      ref={root}
      data-cad-in-use={(lookingAt === null ? undefined : "picked") satisfies InUse}
      data-cad-shapes
      data-floating-shapes={floats || undefined}
      className={cn(
        "flex shrink-0 gap-1",
        floats
          ? "relative z-20 -mt-(--cad-row) mb-2 h-[calc(var(--cad-row)-0.5rem)] w-fit max-w-[calc(100%-1rem)] self-center rounded-xl border bg-card/95 p-1 shadow-lg"
          : "max-h-3/5 border-t p-2",
      )}
      onFocus={() => (holdsFocus.current = true)}
      onBlur={() => (holdsFocus.current = false)}
    >
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col gap-2",
          // The compact strip scrolls sideways only. Its scrollbar can use the vertical padding.
          floats ? "h-8 self-center pointer-coarse:h-12" : "overflow-y-auto",
        )}
      >
        {folded ? null : (
          <TooltipScrollDismissArea
            ref={strip}
            role="group"
            aria-label={gt`Shapes`}
            onKeyDown={moveAlong}
            className="shrink-0 overflow-x-auto overscroll-x-contain [scrollbar-width:thin]"
          >
            <div className="flex w-max items-center gap-3 p-0.5">
              {copy.onshape === null ? null : version("synced", gt`Main`, gt`Main, from Onshape`)}
              {milestones.map((milestone, index) => {
                const { milestoneId } = milestone;
                const name = milestoneName(milestone);
                const source = { _tag: "milestone", milestoneId } as const;
                const isOpened = milestoneId === openedId;
                const isOnScreen = isOpened && lookingAt?.isShown === true;
                // Pressed again, it closes, unless the user went to another shape and comes back.
                const isBuilding = lookingAt?.result === null && lookingAt.failure === null;
                const canCome =
                  Boolean(lookingAt?.result?.modelId) ||
                  (isBuilding && lookingAt?.isWanted === false);
                const closes = isOnScreen || (isOpened && !canCome);
                const isPartial = incompleteIds.includes(milestoneId);
                return (
                  <Version
                    key={milestoneId}
                    icon={FlagIcon}
                    name={name}
                    detail={gt`This computer`}
                    picture={{ threadRef: props.threadRef, source, revision: milestoneId }}
                    aria-label={
                      isPartial
                        ? gt`${{ name }}, a milestone, incomplete`
                        : gt`${{ name }}, a milestone`
                    }
                    // Opened is not yet on screen: its shape may take minutes, or never come.
                    aria-pressed={isOnScreen}
                    aria-expanded={isOpened}
                    tabIndex={isOnScreen || (tabStop === undefined && index === 0) ? 0 : -1}
                    onClick={() => {
                      setSaving(false);
                      onLookAt(closes ? null : milestoneId);
                    }}
                  >
                    {isPartial ? (
                      <TileMark icon={TriangleAlertIcon} className="bg-warning text-black" />
                    ) : null}
                  </Version>
                );
              })}
              <div
                data-with-mark
                className="relative flex items-center before:absolute before:top-1/2 before:-left-3 before:h-px before:w-3 before:bg-border first:before:hidden"
              >
                {version(
                  "local",
                  gt`Now`,
                  [
                    fromOnshape ? gt`Now, from Onshape` : gt`Now, from this computer`,
                    isBehind ? gt`Without your latest changes` : null,
                    isIncomplete ? gt`Incomplete` : null,
                  ]
                    .filter((each) => each !== null)
                    .join(". "),
                  isIncomplete ? (
                    <TileMark icon={TriangleAlertIcon} className="bg-warning text-black" />
                  ) : null,
                )}
                {/* Its place is always there, so that nothing moves when it comes. */}
                <div className="flex w-12 shrink-0 items-center">
                  {mark ?? <span aria-hidden className="h-px flex-1 bg-border" />}
                </div>
              </div>
              {hasBranch ? (
                version(
                  "batch",
                  gt`Branch`,
                  isAnother
                    ? gt`Branch, from Onshape. It differs from the preview`
                    : gt`Branch, from Onshape`,
                  isAnother ? (
                    <TileMark icon={TriangleAlertIcon} className="bg-warning text-black" />
                  ) : isReady ? (
                    <TileMark icon={CheckIcon} className="bg-success text-black" />
                  ) : null,
                )
              ) : (
                <NoBranch
                  batch={
                    batch !== null &&
                    copy.onshape !== null &&
                    isFromSameBase(batch, copy.onshape.source)
                      ? batch
                      : null
                  }
                />
              )}
            </div>
          </TooltipScrollDismissArea>
        )}
        {/* Keep the live region mounted even when there is nothing to announce. */}
        {props.statusLine &&
          createPortal(
            <>
              <div
                role="status"
                className={cn(
                  statusNews && CAD_NOTE_CLASS,
                  showsDoubt && "sr-only",
                  "relative flex flex-col gap-0.5 wrap-anywhere empty:sr-only",
                )}
              >
                {/* The mark says it in plain sight. */}
                {showsDoubt ? doubt.text : null}
                {drawingNotice
                  ? statusNews?.title
                  : statusNews && (
                      <p
                        className={cn(
                          "font-medium",
                          warningKey && "px-4",
                          statusNews.isProblem && "text-warning-foreground",
                        )}
                      >
                        {statusNews.title}
                      </p>
                    )}
                {shownNews && cause && props.onShowComparison && !checkedOnScreen && (
                  <Button size="xs" variant="outline" onClick={props.onShowComparison}>
                    <T>Show Onshape’s shape</T>
                  </Button>
                )}
                {shownNews === news && warningKey && (
                  <div className="absolute top-1 right-1">
                    <IconButton
                      label={gt`Close`}
                      icon={XIcon}
                      onClick={() => props.onCloseWarning(warningKey)}
                    />
                  </div>
                )}
                {folded || !shownNews?.text ? null : (
                  <p className="text-muted-foreground">{shownNews.text}</p>
                )}
              </div>
              {folded || !props.milestonesProblem ? null : (
                <div className={CAD_NOTE_CLASS}>{props.milestonesProblem}</div>
              )}
            </>,
            props.statusLine,
          )}
        {folded && !isAsked ? null : isSaving && canSave ? (
          <SaveMilestone
            threadRef={props.threadRef}
            revision={copy.draftRevision}
            onClose={() => setSaving(false)}
          />
        ) : lookingAt === null ? null : (
          <CompareMilestone
            key={openedId}
            threadRef={props.threadRef}
            lookingAt={lookingAt}
            batch={batch}
            isMerging={props.isMerging}
            onClose={() => onLookAt(null)}
            // An answer can come after the user has opened something else.
            onWentBack={() => {
              if (latestOpened.current === openedId) onLookAt(null);
            }}
          />
        )}
      </div>
      {folded ? null : !canSave ? (
        <span className="size-7 shrink-0 sm:size-6 pointer-coarse:size-11" />
      ) : (
        <SharedTooltipTrigger
          label={gt`Save milestone`}
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              className={cn(level, "shrink-0 pointer-coarse:size-11")}
              aria-label={gt`Save milestone`}
              aria-expanded={isSaving}
              onClick={() => {
                setSaving(!isSaving);
                onLookAt(null);
              }}
            >
              <FlagIcon aria-hidden />
            </Button>
          }
        />
      )}
      {/* Beside the folded row and not in it, where it would have to keep an empty place. */}
      {folded && mark ? (
        <div
          className={cn(
            "flex w-12 items-center",
            floats && "absolute inset-y-0 right-full mr-1 rounded-xl border bg-card/95 shadow-lg",
          )}
        >
          {mark}
        </div>
      ) : null}
      {/* One button for both, so it keeps the focus. */}
      <SharedTooltipTrigger
        label={folded ? gt`Show shapes` : gt`Hide shapes`}
        render={
          <Button
            size={folded ? "xs" : "icon-xs"}
            className={cn(level, "pointer-coarse:min-h-11 pointer-coarse:min-w-11")}
            variant="ghost-muted"
            aria-label={folded ? gt`Show shapes` : gt`Hide shapes`}
            aria-expanded={!folded}
            onClick={() => setFolded(!folded)}
          >
            {folded ? <T>Shapes</T> : null}
            <ChevronDownIcon aria-hidden className={folded ? "rotate-180" : undefined} />
          </Button>
        }
      />
    </div>
  );
}

/** Only opening a tooltip subscribes to the last picture saved by the model viewer. */
function Version({
  icon: Icon,
  shape,
  name,
  picture,
  behind,
  detail,
  children,
  ...button
}: {
  readonly icon: LucideIcon;
  readonly shape?: "synced" | "local" | "batch";
  readonly name: string;
  readonly picture: CadPictureSlotProps | undefined;
  readonly behind?: boolean;
  readonly detail?: string | undefined;
  readonly children?: ReactNode;
} & Pick<
  ComponentProps<"button">,
  "aria-label" | "aria-pressed" | "aria-expanded" | "tabIndex" | "disabled" | "onClick"
>) {
  return (
    <SharedTooltipTrigger
      label={
        <span className="flex flex-col items-center gap-1 text-center">
          {picture && (
            <span
              className={cn(
                "hidden h-22 w-30 overflow-hidden rounded-md bg-background has-[canvas:not([hidden])]:block",
                behind && "*:opacity-35",
              )}
            >
              <cadPanelSlots.Picture
                key={JSON.stringify([
                  scopedThreadKey(picture.threadRef),
                  picture.source._tag === "local" ? "local" : picture.source,
                ])}
                {...picture}
              />
            </span>
          )}
          <span className="wrap-anywhere">{button["aria-label"]}</span>
          {detail}
        </span>
      }
      disabled={false}
      render={
        <button
          type="button"
          {...button}
          aria-description={detail}
          className={cn(
            shape === "batch" && "w-35 justify-center",
            shape === "local" && "w-21 justify-center",
            "relative flex h-7 max-w-36 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-muted-foreground outline-none before:absolute before:top-1/2 before:-left-3 before:h-px before:w-3 before:bg-border first:before:hidden hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-default disabled:opacity-60 aria-expanded:bg-accent aria-expanded:text-foreground aria-pressed:bg-info/15 font-medium aria-pressed:text-info-foreground pointer-coarse:h-11",
          )}
        >
          <Icon aria-hidden className={cn("size-3.5 shrink-0", behind && "opacity-40")} />
          <span className="truncate">{name}</span>
          {children}
        </button>
      }
    />
  );
}

function TileMark(props: { readonly icon: LucideIcon; readonly className: string }) {
  const Icon = props.icon;
  return (
    <span
      className={cn(
        "flex size-3.5 shrink-0 items-center justify-center rounded-full",
        props.className,
      )}
    >
      <Icon aria-hidden className="size-2.5" strokeWidth={3} />
    </span>
  );
}

/** The branch's place while there is no shape of it to look at. Null once a sync settled the batch. */
function NoBranch({ batch }: { readonly batch: CadBatch | null }) {
  const gt = useGT();
  const isFailed = batch?.state._tag === "failed" || batch?.state._tag === "conflicted";
  const name = () => {
    switch (batch?.state._tag) {
      case "draft":
      case "applying":
      case "merging":
        return gt`Sending`;
      case "checking":
        return gt`Checking`;
      case "conflicted":
      case "failed":
        return gt`Failed`;
      case "interrupted":
        return gt`Stopped`;
      case "merged-unverified":
      case "merged":
      case "merged-broken":
        return gt`Merged`;
      case "discarded":
        // Onshape never said what became of the merge.
        return batch.state.mayBeInMain ? gt`Not known` : gt`Not sent`;
      default:
        return gt`Not sent`;
    }
  };
  const destination = gt`Onshape`;
  // The active one-click send has its own timer and Stop button above the strip.
  const progress = batch && isSendProgress(batch);
  const status = !progress
    ? name()
    : batch.state._tag === "draft" || batch.state._tag === "applying"
      ? destination
      : gt`Sending`;
  const showDestination =
    batch !== null && !progress && (batch.state._tag !== "discarded" || batch.state.mayBeInMain);
  return (
    <SharedTooltipTrigger
      label={destination}
      render={
        <div
          role="group"
          aria-label={destination}
          className="relative flex w-35 shrink-0 items-center justify-center gap-1.5 px-2 text-muted-foreground before:absolute before:top-1/2 before:-left-3 before:h-px before:w-3 before:bg-border"
        >
          {showDestination ? (
            <span>{destination} ·</span>
          ) : (
            <GitBranchIcon aria-hidden className="size-3.5" />
          )}
          <span className="truncate">{status}</span>
          {isFailed ? <TileMark icon={XIcon} className="bg-destructive text-white" /> : null}
        </div>
      }
    />
  );
}

type Omissions = ReturnType<typeof studioCheck>["missing"];

const editKey = (
  edit:
    | { featureId: string }
    | { elementId: string; name: string }
    | { madeBy: string; nth: number },
) =>
  "featureId" in edit
    ? edit.featureId
    : "madeBy" in edit
      ? JSON.stringify(["look", edit.madeBy, edit.nth])
      : JSON.stringify([edit.elementId, edit.name]);

type NamedFeature = Pick<CadDraft["workingFeatures"][number], "featureId" | "name">;

/** The features of all lists, a new one right after the one it follows in its own list. */
function inOneOrder(...lists: ReadonlyArray<ReadonlyArray<NamedFeature>>) {
  const order: NamedFeature[] = [];
  for (const list of lists) {
    let last = -1;
    for (const { featureId, name } of list) {
      const at = order.findIndex((one) => one.featureId === featureId);
      if (at === -1) order.splice(++last, 0, { featureId, name });
      else order[(last = at)] = { featureId, name };
    }
  }
  return order;
}

// Copy and draft can arrive in either order. Start the clock with the saved
// revision, and note what it changed once the matching draft arrives.
function useSavedEdits(revision: number, draft: CadDraft | null, pictured: number | undefined) {
  const [saved, setSaved] = useState(() => ({
    revision,
    draft: null as CadDraft | null,
    /** Since the one in the picture on screen, to tell what that is behind. */
    drafts: [] as readonly CadDraft[],
    /** Every feature since the last sync, also those that are gone again. */
    order: [] as readonly NamedFeature[],
    changed: new Map<string, { revision: number; added: boolean }>(),
    deadline: deadlineAfter(1000),
  }));
  if (revision !== saved.revision) {
    setSaved({ ...saved, revision, deadline: deadlineAfter(1000) });
  } else if (draft && saved.draft?.revision !== revision) {
    const before = Equal.equals(saved.draft?.manifest?.source, draft.manifest?.source)
      ? saved.draft
      : null;
    const changed = new Map(before ? saved.changed : undefined);
    const edits = openEdits(before, draft);
    // Undo alone takes an addition back. Beside another edit it may only have a new id.
    const isUndo = edits.every((edit) => edit.isReverted);
    for (const { key, isAdded, isReverted } of edits) {
      const wasAdded = isReverted && !isUndo && changed.get(key)?.added === true;
      changed.set(key, { revision, added: isAdded || wasAdded });
    }
    const drafts = before ? saved.drafts : [];
    const oldest = drafts.findLastIndex(
      (one) => pictured !== undefined && one.revision <= pictured,
    );
    setSaved({
      ...saved,
      draft,
      drafts: [...drafts.slice(Math.max(oldest, 0)), draft],
      order: inOneOrder(before ? saved.order : [], draft.baseFeatures, draft.workingFeatures),
      changed,
    });
  }
  return saved;
}

interface OpenEdit {
  readonly key: string;
  readonly name: string;
  readonly action: NoticeAction;
  readonly isAdded: boolean;
  /** `to` no longer has it, so a picture of `from` still shows it. */
  readonly isReverted: boolean;
}

/** All that a picture of `from` lacks or still shows of `to`. Null for the part without a draft. */
function openEdits(from: CadDraft | null, to: CadDraft): ReadonlyArray<OpenEdit> {
  const { features, sizes } = changedRows(to, from);
  const changes = [...features, ...sizes].map((edit) => {
    const kind = "kind" in edit ? edit.kind : null;
    const action = kind === "deleted" ? kind : null;
    return {
      key: editKey(edit),
      name: edit.name,
      action,
      isAdded: kind === "added",
      isReverted: false,
    };
  });
  if (!from || from.historySince !== to.historySince) return changes;
  const kept = new Set([
    ...cadChanges(to.operations, to.baseFeatures).map(editKey),
    ...to.variableChanges.map(editKey),
  ]);
  const reverted = [...from.variableChanges, ...cadChanges(from.operations, from.baseFeatures)]
    .filter((edit) => !kept.has(editKey(edit)))
    .map((edit) => ({
      key: editKey(edit),
      name: edit.name,
      // Without its addition a feature is gone. Any other edit is only taken back.
      action: "kind" in edit && edit.kind === "added" ? ("deleted" as const) : ("undone" as const),
      isAdded: false,
      isReverted: true,
    }));
  return [...changes, ...reverted];
}

function changedRows(draft: CadDraft, before: CadDraft | null) {
  const edits = draft.operations.filter(
    // Inserting a feature changes its successor's predecessor, not the successor itself.
    (op) =>
      !before?.operations.some((old) =>
        old._tag === "add-feature" && op._tag === "add-feature"
          ? Equal.equals(old.feature, op.feature)
          : Equal.equals(old, op),
      ),
  );
  const sizes = draft.variableChanges.filter(
    (size) => !before?.variableChanges.some((old) => Equal.equals(old, size)),
  );
  return { features: cadChanges(edits, draft.baseFeatures), sizes };
}

/** Applied as far as anybody can tell. */
const uncheckedEdits = (coverage: CadLocalResult["coverage"]) =>
  (coverage?.features ?? []).filter((edit) => edit.drawn && edit.unchecked);

function previousOmissions(
  seen: Seen,
  copy: LocalCopy,
  estimate: CadLocalRebuild["estimate"],
): Omissions {
  if (!seen) return [];
  const { source, localResult, retained } = seen;
  const model = localResult?.modelId ?? localResult?.partly?.modelId;
  // An automatic fallback to Main can have a fileless result. A preview
  // or estimate has its own coverage, independent of the file underneath.
  const matches =
    source._tag === "local"
      ? !source.preview &&
        source.modelId === model &&
        source.draftRevision === localResult?.draftRevision
      : source._tag === "synced" && !model;
  const picture = retained ?? estimate ?? (matches ? localResult : null);
  if (!picture || picture.draftRevision >= copy.draftRevision) return [];
  const { coverage } = picture;
  if (coverage)
    return Equal.equals(coverage.source, copy.onshape?.source)
      ? [...undrawnEdits(coverage), ...uncheckedEdits(coverage)]
      : [];
  // Older partial files name the missing edits directly.
  return picture === localResult ? (localResult.partly?.leftOut ?? []) : [];
}

function appliesTo(edit: Omissions[number], draft: CadDraft | null, ahead?: CadLocalResult) {
  if (!draft) return false;
  const removed = "removed" in edit && edit.removed;
  if ("madeBy" in edit) {
    const present = draft.partLooks?.some((look) => editKey(look) === editKey(edit)) ?? false;
    return removed ? !present : present;
  }
  if (!("featureId" in edit)) {
    const present = draft.variableChanges.some((size) => editKey(size) === editKey(edit));
    return removed ? !present : present;
  }
  const op = draft.operations.find(
    (op) => ("feature" in op ? op.feature.featureId : op.featureId) === edit.featureId,
  );
  if (removed) return !op;
  if (!op) return false;
  // An update and a deletion share an ID. Until the new rows arrive,
  // only carry the old operation if the result still agrees on existence.
  if (!ahead) return true;
  const features = ahead.features.length ? ahead.features : (ahead.partly?.features ?? []);
  const exists = features.some((f) => f.featureId === edit.featureId);
  return op._tag === "delete-feature" ? !exists : exists;
}

const isSize = (edit: UndrawnChanges["edits"][number]) => edit !== undefined && "elementId" in edit;

/** No part is known to lack it, and some may. */
const isDoubtful = (edit: Omissions[number]) =>
  "uncertainParts" in edit && !!edit.uncertainParts?.length && !edit.missingParts?.length;

const hasUncheckedThickness = (edit: Omissions[number]) =>
  "uncertainParts" in edit &&
  !!edit.uncertainParts?.some((part) => part.endsWith(uncheckedThickness));

function omissionAction(edit: Omissions[number], draft: CadDraft | null): NoticeAction {
  if ("drawn" in edit && edit.drawn) return "unchecked";
  if ("removed" in edit && edit.removed) {
    // Reverting an addition deletes it. Reverting an existing feature
    // or a size undoes the edit, not the feature itself.
    return "featureId" in edit &&
      draft &&
      !draft.baseFeatures.some((f) => f.featureId === edit.featureId)
      ? "deleted"
      : "undone";
  }
  return "featureId" in edit &&
    draft?.operations.some((op) => op._tag === "delete-feature" && op.featureId === edit.featureId)
    ? "deleted"
    : null;
}

type NoticeAction = "deleted" | "undone" | "unchecked" | null;

interface NoticeEntry {
  readonly key: string;
  readonly name: string;
  readonly action: NoticeAction;
  /** Undefined for a row of a save that is still being worked out. */
  readonly edit: Omissions[number] | undefined;
}

interface UndrawnChanges {
  readonly actions: readonly NoticeAction[];
  readonly names: readonly string[];
  readonly edits: readonly NoticeEntry["edit"][];
  readonly pending: boolean;
}

function partNames(names: readonly string[]) {
  const copies = new Map<string, number>();
  return names.map((name) => {
    const copy = (copies.get(name) ?? 0) + 1;
    copies.set(name, copy);
    return <li key={copy + ":" + name}>{name}</li>;
  });
}

function PartList({ groups }: { readonly groups: readonly PartGroup[] }) {
  return (
    <ul>
      {groups.map(({ label, names }) => (
        <li key={label}>
          {names.length === 1 ? (
            label
          ) : (
            <details>
              <summary className="cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                {label} ({names.length})
              </summary>
              <ul className="list-disc pl-5">{partNames(names)}</ul>
            </details>
          )}
        </li>
      ))}
    </ul>
  );
}

function NoticeDetails({ names, actions, edits, pending }: UndrawnChanges) {
  const gt = useGT();
  const { individual, together } = drawingNoticeGroups(edits.filter(isSize));
  const uncertain = gt`May not show the change`;
  return (
    <>
      {names.map((name, index) => {
        const edit = edits[index];
        const size = edit && "elementId" in edit ? edit : undefined;
        const parts = size && individual.get(size);
        const status =
          actions[index] === "deleted"
            ? gt`Deleted but still shown here`
            : actions[index] === "undone"
              ? gt`Undone but still shown here`
              : actions[index] === "unchecked"
                ? gt`Applied but unchecked`
                : edit && "unchecked" in edit && edit.unchecked
                  ? gt`Not drawn and unchecked`
                  : size?.missingParts?.length || size?.uncertainParts?.length
                    ? null
                    : pending
                      ? gt`Not drawn yet`
                      : gt`Can’t be drawn here yet`;
        if (
          !status &&
          !parts?.missing.length &&
          !parts?.unchecked.length &&
          !parts?.uncertain.length
        )
          return null;
        return (
          <section key={edit ? editKey(edit) : name + index}>
            <h3 className="font-semibold">{name}</h3>
            {status && <div>{status}</div>}
            {parts && parts.missing.length > 0 && (
              <>
                <div>{gt`Doesn’t show the change`}</div>
                <PartList groups={parts.missing} />
              </>
            )}
            {parts && parts.unchecked.length > 0 && (
              <>
                <div>{gt`Thickness shown but unchecked`}</div>
                <ul>{partNames(parts.unchecked)}</ul>
              </>
            )}
            {parts && parts.uncertain.length > 0 && (
              <>
                <div>{uncertain}</div>
                <PartList groups={parts.uncertain} />
              </>
            )}
          </section>
        );
      })}
      {together.map(({ sizes, groups }) => (
        <section key={JSON.stringify(sizes.map(editKey))}>
          <h3 className="font-semibold">{sizes.map((size) => size.name).join(", ")}</h3>
          <div>{uncertain}</div>
          <PartList groups={groups} />
        </section>
      ))}
    </>
  );
}

function useDoubtText() {
  const gt = useGT();
  return (edits: UndrawnChanges["edits"]) => {
    const count = doubtfulParts(edits.filter(isSize));
    const text = gt`${plural(
      { count },
      {
        one: part`${{ count }} part may not show the change`,
        other: part`${{ count }} parts may not show the change`,
      },
    )}`;
    return { count, text };
  };
}

/** Says how many parts may not show the change, and opens the same list as the notice. */
function DoubtMark(props: UndrawnChanges) {
  const trigger = useRef<HTMLButtonElement>(null);
  const { count, text } = useDoubtText()(props.edits);
  return (
    <Popover>
      <PopoverTrigger
        ref={trigger}
        openOnHover
        aria-label={text}
        render={<Button size="xs" variant="ghost-muted" className="w-full pointer-coarse:h-11" />}
      >
        <InfoIcon aria-hidden />
        <span className="tabular-nums">{count}</span>
      </PopoverTrigger>
      <NoticePopup trigger={trigger} anchor="[data-cad-shapes]">
        <NoticeDetails {...props} />
      </NoticePopup>
    </Popover>
  );
}

/** The list behind the notice or its mark, above the element that `anchor` finds around the trigger. */
function NoticePopup(props: {
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly anchor: string;
  readonly children: ReactNode;
}) {
  const { trigger } = props;
  const gt = useGT();
  return (
    <PopoverPopup
      side="top"
      anchor={() => trigger.current?.closest(props.anchor) ?? null}
      sideOffset={5}
      tooltipStyle
      variant="solid"
      aria-label={gt`Notice details`}
      className="max-w-80 wrap-anywhere"
    >
      <div
        ref={(list) => {
          // The popup is portalled outside the CAD frame, including in a split window.
          const frame = trigger.current?.closest("[data-cad-frame]");
          if (!list || !frame) return;
          const fit = () => list.style.setProperty("--half-frame", frame.clientHeight / 2 + "px");
          fit();
          return observeResize(frame, fit);
        }}
        className="max-h-[min(var(--half-frame,45dvh),calc(var(--available-height)-0.75rem))] space-y-2 overflow-y-auto overscroll-contain leading-snug"
      >
        {props.children}
      </div>
    </PopoverPopup>
  );
}

function DrawingNotice({
  confirmed,
  actions,
  names,
  edits,
  thickness,
  quick,
  pending,
}: UndrawnChanges & {
  readonly confirmed: readonly string[];
  readonly thickness: string | undefined;
  readonly quick: string | undefined;
}) {
  const gt = useGT();
  const trigger = useRef<HTMLButtonElement>(null);
  const more = confirmed.length + names.length - 1;
  const name = names[0];
  const warning = quick
    ? gt`Quick picture: “${{ name: quick }}” couldn’t be checked on this computer.`
    : null;
  const first = edits[0];
  const known = first && "missingParts" in first ? first.missingParts : undefined;
  const uncertain = first && "uncertainParts" in first && first.uncertainParts?.length;
  const missing = known?.[0];
  const count = (missing ? known.length : names.length) - 1;
  // One sentence for all of them has to be true of each.
  const isNew = edits.map((edit) => edit === undefined);
  const mixed =
    actions.some((action) => action !== actions[0]) || isNew.some((one) => one !== isNew[0]);
  const text = !name
    ? null
    : actions[0] === "undone"
      ? count && !mixed
        ? gt`“${{ name }}” and ${{ count }} more are undone but still shown here.`
        : gt`“${{ name }}” is undone but still shown here.`
      : actions[0] === "deleted"
        ? count && !mixed
          ? gt`“${{ name }}” and ${{ count }} more are deleted but still shown here.`
          : gt`“${{ name }}” is deleted but still shown here.`
        : actions[0] === "unchecked"
          ? gt`The deletion “${{ name }}” couldn’t be checked. The wrong part may be gone.`
          : first && "unchecked" in first && first.unchecked
            ? gt`The deletion “${{ name }}” couldn’t be checked. Its parts may still be shown.`
            : missing
              ? count
                ? gt`“${{ missing }}” and ${{ count }} more don’t show “${{ name }}” yet.`
                : gt`“${{ missing }}” doesn’t show “${{ name }}” yet.`
              : (thickness ??
                (uncertain
                  ? gt`Some parts may not show “${{ name }}” yet.`
                  : pending && !quick
                    ? count && !mixed
                      ? gt`“${{ name }}” and ${{ count }} more aren’t drawn yet.`
                      : gt`“${{ name }}” isn’t drawn yet.`
                    : count && !mixed
                      ? gt`“${{ name }}” and ${{ count }} more can’t be drawn here yet.`
                      : gt`“${{ name }}” can’t be drawn here yet.`));
  return (
    // Between the lines of a send there is room for one whole line in a low panel. The rest is in the list.
    <p className="flex h-14 items-center justify-center font-medium group-has-[[data-send-news]:not(:empty)]/status:[@container(max-height:33rem)]:h-4.5">
      <Popover>
        <PopoverTrigger ref={trigger} openOnHover className="min-w-0 cursor-pointer">
          {confirmed.length ? (
            <span className="block text-center leading-3.5">
              <span className="inline-block max-w-full align-middle text-warning-foreground">
                <span className="line-clamp-3 group-has-[[data-send-news]:not(:empty)]/status:[@container(max-height:33rem)]:line-clamp-1">
                  {confirmed[0]}
                </span>
              </span>
              {more > 0 && (
                <span className="align-middle whitespace-nowrap text-muted-foreground">
                  {" "}
                  {gt`+${{ count: more }} more`}
                </span>
              )}
            </span>
          ) : (
            <span className="line-clamp-3 text-center leading-4 group-has-[[data-send-news]:not(:empty)]/status:[@container(max-height:33rem)]:line-clamp-1">
              {warning}
              {warning && text ? " " : null}
              {text}
              {(missing ||
                uncertain ||
                mixed ||
                thickness ||
                (first && "unchecked" in first && first.unchecked)) &&
              names.length > 1
                ? ` +${names.length - 1}`
                : null}
            </span>
          )}
        </PopoverTrigger>
        <NoticePopup trigger={trigger} anchor="[role=status]">
          {confirmed.length > 0 && (
            <ul className="space-y-1 text-warning-foreground">{partNames(confirmed)}</ul>
          )}
          {names.length ? (
            <NoticeDetails
              names={names}
              actions={actions}
              edits={edits}
              pending={pending && !quick}
            />
          ) : (
            warning
          )}
        </NoticePopup>
      </Popover>
    </p>
  );
}

function omittedName(edit: Omissions[number], draft: CadDraft | null) {
  if ("madeBy" in edit) return edit.name;
  if (edit.name?.trim()) return edit.name;
  if (!("featureId" in edit)) return edit.elementId;
  const feature =
    draft?.workingFeatures.find((f) => f.featureId === edit.featureId) ??
    draft?.baseFeatures.find((f) => f.featureId === edit.featureId);
  return feature?.name.trim() || edit.featureId;
}

const showsLocalDraft = (seen: Seen, copy: LocalCopy) =>
  seen?.source._tag === "local" &&
  !seen.source.preview &&
  seen.source.draftRevision === copy.draftRevision;

interface LocalNews {
  readonly title: ReactNode;
  readonly text: string | null;
  readonly isProblem: boolean;
}

/** What the user must know about the draft on this computer that no picture says. */
function useLocalNews(
  copy: LocalCopy,
  batch: CadBatch | null,
  result: CadLocalResult | null,
  preview: CadLocalRebuild["preview"],
  shapes: ReadonlyArray<CadModelSource>,
  shown: CadShape,
  seen: Seen,
): LocalNews | null {
  const gt = useGT();
  const messages = useMessages();
  if (copy.operationCount === 0 || !result) return null;
  if (preview) {
    // Keep the fallback for drafts without a local drawing. A local file
    // gets its news only from confirmed comparisons and drawing coverage.
    if (
      preview._tag === "ready" ||
      (preview._tag === "building" &&
        (result.modelId || result.partly || showsLocalDraft(seen, copy)))
    )
      return null;
    return {
      title: <CadPreviewNote key={preview.draftRevision} preview={preview} />,
      text: null,
      isProblem: preview._tag === "failed",
    };
  }
  const { originalStop, stop } = result;
  if (originalStop !== undefined && result.partly === undefined) {
    // One that was not compared was built to its end, so only the original has a stop.
    const isDraftsOwn =
      stop !== null &&
      stop.reason !== "not-compared" &&
      (stop.featureId !== originalStop.featureId || stop.reason !== originalStop.reason);
    return {
      title: gt`No preview of changes for this part`,
      text: [
        isDraftsOwn
          ? stopText(stop, messages)
          : originalStop.unbuildable === undefined
            ? originalStop.message
            : gt`Weaver cannot build “${{ name: originalStop.unbuildable }}” on this computer yet.`,
        shown === "synced" && seen?.source._tag === "synced" && seen.isCurrent
          ? gt`So you see the part without your changes.`
          : null,
        // What becomes of them beside a batch is for its card to say.
        batch === null ? gt`Your changes are kept. Sending them checks them in Onshape.` : null,
      ]
        .filter((each) => each !== null)
        .join(" "),
      isProblem: false,
    };
  }
  const hasModel = result.modelId !== null;
  if (stop === null) {
    if (hasModel) return null;
    return {
      title: gt`Nothing solid to show`,
      text: gt`Your draft has no solid part, so there is no shape with your changes.`,
      isProblem: false,
    };
  }
  const names = (result.partly ?? result).leftOut.map(({ name }) => name);
  const listed = names.slice(0, NAMES_SHOWN).join(", ");
  const more = names.length - NAMES_SHOWN;
  const missing =
    names.length === 0
      ? null
      : more > 0
        ? gt`Your changes that are not shown: ${{ names: listed }} and ${{ count: more }} more.`
        : gt`Your changes that are not shown: ${{ names: listed }}.`;
  if (result.partly !== undefined) {
    // A part that might depend on an edit is not evidence of an omission.
    if (!missing && !result.partly.missesParts) return null;
    return {
      title: gt`Some of your changes are not shown`,
      text: missing,
      isProblem: false,
    };
  }
  // By the shape on screen, which can be an older one of this computer's while a tool holds it.
  const instead =
    hasModel || shown === "local"
      ? null
      : copy.onshape === null || shapes.length === 0
        ? seen === null
          ? gt`So there is no shape to show.`
          : null
        : shown === "synced" && seen?.source._tag === "synced" && seen.isCurrent
          ? gt`So you see the part as it is in Onshape, without your changes.`
          : null;
  const hint = stop.reason === "failed" ? null : gt`Onshape may still build what is missing here.`;
  const count = missingFeatures(result).length;
  return {
    title: hasModel
      ? gt`${plural(
          { count },
          {
            one: part`${{ count }} feature cannot be shown here`,
            other: part`${{ count }} features cannot be shown here`,
          },
        )}`
      : gt`This computer cannot show your changes`,
    text: [stopText(stop, messages), instead, hasModel ? missing : null, hint]
      .filter((each) => each !== null)
      .join(" "),
    isProblem: true,
  };
}

/** Says above the model where the shape on screen comes from and what it leaves out. */
export function CadShapeLabel(props: {
  readonly onRevealWarning: (() => void) | null;
  readonly shown: CadModelSource;
  readonly merged: boolean;
  readonly isBehind: boolean;
  readonly isPreviewing: boolean;
  readonly updating: boolean;
  /** The rebuild that made this computer's shape on screen. */
  readonly result: CadLocalResult | null;
  readonly milestone: CadMilestone | null;
  /** The row below has this shape marked. Then only what it leaves out is seen here. */
  readonly isSaidBelow: boolean;
}) {
  const { result, shown, milestone, isSaidBelow } = props;
  const milestoneName = useMilestoneName();
  const gt = useGT();
  const isDraft = shown._tag === "local";
  const isPreview = isDraft && !!shown.preview;
  const isLocal = (isDraft && !isPreview) || shown._tag === "milestone";
  const Icon =
    milestone !== null
      ? FlagIcon
      : isLocal
        ? LaptopIcon
        : shown._tag === "batch" && !props.merged
          ? GitBranchIcon
          : CloudIcon;
  const doubtful = milestone ? (result?.partly?.doubtful.length ?? 0) : 0;
  const count =
    isDraft && !isPreview && hasCoverage(result?.coverage)
      ? 0
      : isDraft && shown.preview?._tag === "partial"
        ? shown.preview.omitted
        : isLocal && result !== null
          ? (result.partly?.leftOut ?? missingFeatures(result)).length
          : 0;
  // A previous frame stays visible while Now changes. Its age and uncertain
  // bodies say nothing about the result still being built or sent.
  const updating = props.updating && !milestone;
  const leavesOut =
    props.isPreviewing && !milestone && !props.isBehind
      ? []
      : [
          props.isBehind && !updating ? gt`Without your latest changes` : null,
          doubtful === 0 || updating
            ? null
            : gt`${plural(
                { count: doubtful },
                {
                  one: part`${{ count: doubtful }} part may be out of date`,
                  other: part`${{ count: doubtful }} parts may be out of date`,
                },
              )}`,
          count === 0
            ? null
            : gt`${plural(
                { count },
                {
                  one: part`${{ count }} feature not shown`,
                  other: part`${{ count }} features not shown`,
                },
              )}`,
        ].filter((each) => each !== null);
  // The shape of a message can be Onshape's own of that time, so an old one is said to be no more than old.
  const isOld = milestone?.canRestore === false;
  const source =
    milestone !== null
      ? isOld
        ? milestoneName(milestone)
        : gt`${{ name: milestoneName(milestone) }} · Local only`
      : isPreview
        ? gt`Onshape preview`
        : isLocal
          ? gt`Local only`
          : shown._tag === "batch" && !props.merged
            ? gt`Onshape · Temporary branch`
            : gt`Onshape Main`;
  const detail = isOld
    ? gt`From before the last sync, to look at only`
    : milestone
      ? gt`Not checked by Onshape`
      : shown._tag === "synced"
        ? gt`As last synced`
        : null;
  const label = detail === null ? source : `${source}. ${detail}`;
  return (
    <p
      role="status"
      data-silent={isSaidBelow && leavesOut.length === 0 ? "" : undefined}
      className="flex min-w-0 flex-wrap items-center justify-center gap-x-1.5 text-center leading-4"
    >
      <SharedTooltipTrigger
        label={label}
        render={
          <span
            role="img"
            // Then the keyboard finds the same on the button below.
            tabIndex={isSaidBelow ? undefined : 0}
            aria-label={label}
            className={
              isSaidBelow && leavesOut.length > 0
                ? "sr-only"
                : "flex min-w-0 items-center justify-center gap-1.5 font-medium text-foreground"
            }
          >
            <Icon aria-hidden className="size-3.5 shrink-0" />
            {milestone === null ? (
              <span className="wrap-anywhere">{source}</span>
            ) : (
              <span className="flex min-w-0">
                <span className="truncate">{milestoneName(milestone)}</span>
                {isOld ? null : <span className="whitespace-pre"> · {gt`Local only`}</span>}
              </span>
            )}
          </span>
        }
      />
      {leavesOut.map((each) =>
        props.onRevealWarning && !milestone ? (
          <button
            key={each}
            type="button"
            className="cursor-pointer text-warning-foreground hover:underline"
            onClick={props.onRevealWarning}
          >
            {each}
          </button>
        ) : (
          <span key={each} className="text-warning-foreground">
            {each}
          </span>
        ),
      )}
    </p>
  );
}
