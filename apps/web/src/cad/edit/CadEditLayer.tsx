import { useStableCallback } from "../../hooks/useStableCallback";
import type {
  CadAssembly,
  CadBatch,
  CadDraft,
  CadDraftVersionSummary,
  CadLocalResult,
  CadPreviewModel,
  OnshapeFeature,
  OnshapeFeatureId,
  ScopedThreadRef,
  CadVariableStudio,
} from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import {
  CylinderIcon,
  DiamondIcon,
  LassoIcon,
  ListTreeIcon,
  MessageSquareIcon,
  MousePointer2Icon,
  SquareRoundCornerIcon,
  ArrowUpFromLineIcon,
  type LucideIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { type ReactNode, Suspense, useEffect, useEffectEvent, useRef, useState } from "react";
import { createPortal } from "react-dom";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";

import {
  type CadEditPick,
  type CadEditViewer,
  DraftWriter,
  type ReadVersion,
  changedElsewhere,
  saveProblem,
  type RunEdit,
  type UpdateDraft,
  VersionCache,
} from "./cadEditing";
import { CadStepButton } from "../CadStepButton";
import { CadToolRail, HeaderButton, InModelHeader, ToolDivider } from "../CadToolRail";
import { type PanelStep, usePanelKeys } from "../panelKeys";
import { CadCircle } from "./CadCircle";
import { CadFeatureCard, FeatureActions, IconButton } from "./CadFeatureCard";
import {
  dependentsOf,
  type DraftStep,
  draftOperations,
  type FeatureSize,
  pointOfNewHole,
  repeatedFeatureIds,
  setSize,
  isConfigured,
  sizesOf,
  undefinedVariable,
  unknownInTable,
  unknownVariable,
} from "./cadFeatures";
import { sharedSizes, sharedValue, withValue } from "./sharedSizes";
import { type CadSelected, cadContextRecord } from "./cadSelection";
import { CadSizeField, doubtAbout } from "./CadSizeField";
import { failedFeatures, featuresOnModel, inDraftIds, rememberHole } from "./batchFindings";
import {
  CadToolForm,
  PREVIEW_DOUBTS,
  TOOL_NAMES,
  TOOL_PROBLEMS,
  TOOL_PROMPTS,
} from "./CadToolForm";
import {
  doubtfulSizes,
  type FeatureTool,
  type FeatureToolKind,
  finishTool,
  pickWithTool,
  startTool,
  withSyncedName,
} from "./featureTools";
import { CadStepName } from "./CadStepName";
import { ModelAnchor } from "./ModelAnchor";
import type { CadEditCard } from "../panel/slots";
import type { SizeHint } from "./sizeHints";
import { useAskInChat } from "./useAskInChat";
import { type TypedSize, useSizeHint } from "./useSizeHint";

export interface CadEditLayerProps {
  /** The part view also queues renames here. */
  readonly writer?: DraftWriter | undefined;
  readonly threadRef: ScopedThreadRef;
  readonly draft: CadDraft;
  /** The draft's saved versions, newest first. */
  readonly history: ReadonlyArray<CadDraftVersionSummary>;
  readonly readVersion: ReadVersion;
  /** Null while the model loads. */
  readonly viewer: CadEditViewer | null;
  /** Whether edits to the local draft are disabled. */
  readonly readOnly: boolean;
  /** The thread's latest batch. */
  readonly batch: CadBatch | null;
  /** The model on screen: as last synced, or as that batch rebuilt it, or as this computer did. */
  readonly shows: "synced" | "batch" | CadPreviewModel | CadLocalResult;
  /** False while there is no model to use it on. */
  readonly toolbar: boolean;
  /** For the assembly, which has its own toolbar. Undo and redo are in the card then. */
  readonly card?: CadEditCard;
  /** A part with nothing in it yet, not even a variable to list. */
  readonly isBlank: boolean;
  /** Where this says things, at the bottom of the model. Null until the panel is there. */
  readonly wordsPlace: HTMLElement | null;
  /** Measure, section, explode and views, placed in the toolbar. */
  readonly viewTools: ReactNode;
  /** The measure tool is on, so clicks on the model are not for editing. */
  readonly measuring: boolean;
  /** The user picked one of the tools here. */
  readonly onStopMeasuring: () => void;
  /** For Escape when no tool is on. Returns whether there was something to close. */
  readonly onEscape?: () => boolean;
  /** Whether something is in use that would be lost if the panel showed another model now. */
  readonly onHoldModel: (hold: boolean | "typing") => void;
  /** A field has text that is not saved, until what this returns is called. */
  readonly onTyping: (isSaving: () => boolean) => () => void;
  readonly updateDraft: UpdateDraft;
  /** For whoever has to know of an edit from its beginning. Without it, edits save with `updateDraft`. */
  readonly runEdit?: RunEdit;
  /** The robot the part is open beside, null without one or while it is not known. */
  readonly robot: CadAssembly | null;
  /** What this computer last made of the draft, whichever shape is on screen. */
  readonly built: CadLocalResult | null;
  /** Whether this computer builds drafts at all. Then `built` follows the draft. */
  readonly canBuild: boolean;
  /** The newest draft there is, which can be known a moment before `draft` is here. */
  readonly newestRevision: number;
  /** Puts this computer's shape of the draft on screen. Null if it is there already, or there is none. */
  readonly onShowNow: (() => void) | null;
}

type Selection =
  | { readonly from: "list"; readonly featureId: string }
  /** `featureId` is the maker being shown, null when nobody knows who made the face. */
  | {
      readonly from: "model";
      readonly preview: boolean;
      readonly pick: CadEditPick;
      readonly featureId: string | null;
      /** A sync or a rebuild replaces the model, and with it the face. */
      readonly modelVersion: string;
    };

const TOOL_ICONS = [
  ["hole", CylinderIcon],
  ["extrude", ArrowUpFromLineIcon],
  ["fillet", SquareRoundCornerIcon],
  ["chamfer", DiamondIcon],
] as const satisfies ReadonlyArray<readonly [FeatureToolKind, LucideIcon]>;

/** How far around a click on an edge, in CSS pixels, to look for the faces beside it. */
const BESIDE_PX = 6;

/** The last thing clicked for the tool, where its form goes. */
const lastPick = (tool: FeatureTool): CadEditPick | null =>
  tool.kind === "fillet" || tool.kind === "chamfer" ? (tool.picks.at(-1) ?? null) : tool.pick;
const pickedIds = (tool: FeatureTool) =>
  tool.kind === "fillet" || tool.kind === "chamfer"
    ? tool.picks.map(({ id }) => id)
    : tool.pick === null
      ? []
      : [tool.pick.id];

interface OpenTool {
  /** Tells this use of a tool from the next one, for a save that finishes after it was closed. */
  readonly id: symbol;
  readonly tool: FeatureTool;
  /** The last click on the model, which stays the same while a typed position moves the pick. */
  readonly click: CadEditPick | null;
  readonly problem: string | null;
  /** The problem is a question about this revision of the draft. Enter answers it. */
  readonly askedAt?: number | undefined;
  readonly saving: boolean;
  readonly modelVersion: string;
  /** Where its picks come from. Null while the shape that the tool has gone to is not live yet. */
  readonly viewer: CadEditViewer | null;
}

interface Deleting {
  readonly feature: OnshapeFeature;
  readonly dependents: ReadonlyArray<OnshapeFeature>;
  readonly unreadable: ReadonlyArray<OnshapeFeature>;
}

/** Everything editing draws over the model. It fills the viewer's box and lets clicks through. */
export function CadEditLayer(props: CadEditLayerProps) {
  const { environmentId, threadId } = props.threadRef;
  // Revisions count per thread, so one thread's loaded versions must never serve another's undo.
  return <ThreadEditLayer key={`${environmentId} ${threadId}`} {...props} />;
}

function ThreadEditLayer(props: CadEditLayerProps) {
  const { draft, history, readVersion, viewer, readOnly, updateDraft, shows } = props;
  /** Onshape does not know this shape's faces and edges, so none may reach a feature or an agent. */
  const local = typeof shows === "string" || "_tag" in shows ? null : shows;
  const preview = typeof shows === "object" && "_tag" in shows ? shows : null;
  const ids = preview ?? props.batch;
  const gt = useGT();
  const m = useMessages();
  const root = useRef<HTMLDivElement>(null);
  const [writer] = useState(() => props.writer ?? new DraftWriter({ draft, history }));
  // A save can outlast the field (switching tabs) and finish before its rows arrive.
  const [accepted, setAccepted] = useState<
    Record<string, { revision: number; expression: string }>
  >({});
  const [versions] = useState(() => new VersionCache());
  const [isOwnCardOpen, setOwnCardOpen] = useState(false);
  const cardOpen = props.card?.isOpen ?? isOwnCardOpen;
  const setCardOpen = props.card?.onOpen ?? setOwnCardOpen;
  const [lastSelection, setSelection] = useState<Selection | null>(null);
  const [deleting, setDeleting] = useState<Deleting | null>(null);
  const [notice, setNotice] = useState<string | { tool: FeatureToolKind; refusal: string } | null>(
    null,
  );
  const [open, setOpen] = useState<OpenTool | null>(null);
  /** This computer's shape that a tool went to in vain. The next one does not go there again. */
  const [missed, setMissed] = useState<string | null>(null);
  const [typed, setTyped] = useState<TypedSize | null>(null);
  const [addedId, setAddedId] = useState<OnshapeFeatureId | null>(null);
  /** The model version being circled, null while the circle tool is off. */
  const [circling, setCircling] = useState<string | null>(null);
  const [circlePrompt, setCirclePrompt] = useState<HTMLElement | null>(null);
  const ask = useAskInChat(props.threadRef);
  if (readOnly && deleting !== null) setDeleting(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands each saved draft to the queue of edits waiting for it
  useEffect(() => writer.show({ draft, history }), [writer, draft, history]);

  // Measuring takes the model over, and the old pick must not become the next tool's first one.
  if (props.measuring && lastSelection?.from === "model") setSelection(null);
  const versionOf = (shape: CadLocalResult | null) =>
    shape === null
      ? (draft.manifest?.source.microversionId ?? "none")
      : `this computer, ${shape.draftRevision}`;
  const isBranch = shows === "batch" || preview !== null;
  const modelVersion = preview ? `preview ${preview.batchId}` : versionOf(local);
  // The pick can be something else on another model, and the feature can be gone from the list.
  const isThere =
    lastSelection?.from === "model"
      ? lastSelection.modelVersion === modelVersion
      : draft.workingFeatures.some(({ featureId }) => featureId === lastSelection?.featureId);
  // Face ids change with the model. Keep the selected feature without carrying over its old face.
  const selection: Selection | null = isThere
    ? lastSelection
    : (preview !== null ||
          (local !== null && lastSelection?.from === "model" && lastSelection.preview)) &&
        lastSelection?.featureId &&
        draft.workingFeatures.some((f) => f.featureId === lastSelection.featureId)
      ? { from: "list", featureId: lastSelection.featureId }
      : null;
  if (selection?.from === "list" && lastSelection?.from === "model" && !props.measuring) {
    setSelection(selection);
    // Its sizes used to be on the picked face. Keep them open in the feature list.
    setOwnCardOpen(true);
  }
  const closeTool = () => {
    setOpen(null);
    if (open?.viewer === null) setMissed(open.modelVersion);
  };
  // Closed for good, not hidden, or a form would come back later and catch what is typed elsewhere.
  if (open !== null) {
    const isWaiting = open.viewer === null;
    const isGone =
      open.modelVersion !== modelVersion ||
      // Nothing can be added to an older one any more.
      (isWaiting ? local?.draftRevision !== props.newestRevision : open.viewer !== viewer);
    if (props.measuring || readOnly || isGone) closeTool();
    else if (isWaiting && viewer !== null) setOpen({ ...open, viewer });
  }
  const canCircle = props.toolbar && !isBranch && !props.measuring;
  if (circling !== null && (!canCircle || circling !== modelVersion)) setCircling(null);
  /** Keep a shared row in the short list until its text is saved or cancelled. */
  const [typing, setTyping] = useState<readonly { shared?: string | undefined }[]>([]);
  const startTyping = (isSaving: () => boolean, shared?: string) => {
    const field = { shared };
    setTyping((fields) => [...fields, field]);
    const stopTyping = props.onTyping(isSaving);
    return () => {
      setTyping((fields) => fields.filter((one) => one !== field));
      stopTyping();
    };
  };
  // Another draft's shape keeps this layer, but a milestone's takes it away with all that is open.
  const isHeld =
    // Not before it is there, or one that never comes would keep the next one away.
    (open !== null && open.viewer !== null) ||
    circling !== null ||
    (props.measuring && viewer !== null) ||
    deleting !== null ||
    (typing.length > 0 && "typing");
  /** Main and the branch are of one version, and a new check gives the branch another shape. */
  const onScreen = shows === "batch" ? `branch ${props.batch?.checkedBranch}` : "";
  const holdModel = useEffectEvent(props.onHoldModel);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the panel, which chooses the model, must know while it has to stay, also when this layer goes away or the user chose another model
  useEffect(() => {
    if (!isHeld) return;
    holdModel(isHeld);
    return () => holdModel(false);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- what is held is the model on screen
  }, [isHeld, modelVersion, onScreen]);
  const tool = open?.tool ?? null;
  const hint = useSizeHint({
    // Without the toolbar the panel has something else where the hint is explained.
    viewer: shows === "synced" && props.toolbar ? viewer : null,
    draft,
    tool,
    featureId: selection?.featureId ?? null,
    typed,
  });
  const latestOpen = useRef(open);
  const wasCircling = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lets a finished save see which tool is open by then
  useEffect(() => {
    // The tool is closed, and its picks are still lit up unless the list has lit up a feature.
    const wasClosed =
      (open === null && latestOpen.current !== null) || (circling === null && wasCircling.current);
    if (wasClosed && selection === null) viewer?.select([]);
    latestOpen.current = open;
    wasCircling.current = circling !== null;
  }, [open, circling, selection, viewer]);
  const changeTool = (next: Partial<OpenTool>) =>
    setOpen((last) => last && { ...last, problem: null, askedAt: undefined, ...next });
  const failed = failedFeatures(props.batch, draft);
  /** What is wrong with a feature in Onshape, null when nothing is known. */
  const problemOf = (featureId: string) => {
    const found = failed.get(featureId);
    if (found === undefined) return null;
    return found.at === "sync"
      ? gt`At the last sync, this feature failed in Onshape and was not in the shape.`
      : (found.reason ?? gt`This feature did not rebuild in Onshape.`);
  };
  const modelFeatures =
    local === null && preview === null
      ? featuresOnModel(draft, shows === "batch" ? props.batch : null)
      : draft.workingFeatures;
  /** The draft's id and, for a feature that an Apply added, Onshape's. The model knows one of them. */
  const lightUp = (featureId: string) => {
    const built = Object.entries(ids?.featureIds ?? {}).find(([id]) => id === featureId);
    viewer?.select(built === undefined ? [featureId] : [featureId, built[1]]);
  };
  /** With a name for its face, which is all that a feature can use of this computer's shape. */
  const pickOnShape = (
    picking: FeatureTool,
    pick: CadEditPick,
  ): ReturnType<typeof pickWithTool> => {
    const used = pickWithTool(picking, pick);
    if (local === null || "problem" in used) return used;
    const named = local.namedFaces?.find(({ faceId }) => faceId === pick.id);
    return named === undefined
      ? { problem: draft.baseFeatures.length === 0 ? "unnamed-face" : "unnamed-face-but-main" }
      : pickWithTool(picking, { ...pick, named });
  };
  const pickFor = (picking: FeatureTool, pick: CadEditPick) => {
    const used = pickOnShape(picking, pick);
    if ("problem" in used) return changeTool({ problem: m(TOOL_PROBLEMS[used.problem]) });
    changeTool({ tool: used, click: pick });
    viewer?.select(pickedIds(used));
  };
  /** Why a tool cannot be used on the shape on screen, null when it can. */
  const refusalOf = (kind: FeatureToolKind) => {
    if (readOnly) return gt`Nothing can be added until this send is over.`;
    if (viewer === null) return gt`There is no shape to use this on yet.`;
    // Its ids are not the draft's, and what they name can be made by a feature further down.
    if (isBranch)
      return gt`This shape is on a temporary branch, so nothing can be added to it. Choose another shape first.`;
    if (local === null) return null;
    if (kind === "hole" || kind === "extrude") {
      if (local.draftRevision !== draft.revision)
        return gt`The draft has changed since this shape was built. Try again when the new one is here.`;
      if (local.stop !== null)
        return gt`This computer could not build all of the draft, so nothing can be added to its shape.`;
      if (!local.namedFaces?.length)
        return gt`This shape has no face that this tool can use yet. Only the start or end of the extrude that a part began with works here.`;
      return null;
    }
    return draft.manifest === null
      ? gt`This tool needs a shape from Onshape. You can use it once this part has been merged there.`
      : gt`This tool needs a shape from Onshape. Choose Main in the row of shapes to use it.`;
  };
  /**
   * Whether the tool would work on this computer's shape too, which is not on screen. Added there, the
   * feature is in the preview. With Onshape's id for its face, the preview stops at it.
   */
  const worksOnNow = (kind: FeatureToolKind, pick: CadEditPick | null, revision: number) => {
    const { built, onShowNow } = props;
    if (onShowNow === null || (kind !== "hole" && kind !== "extrude")) return false;
    if (built?.stop !== null || built.draftRevision !== revision) return false;
    const { namedFaces = [], syncedFaces = [] } = built;
    if (pick === null) return namedFaces.length > 0;
    // A side of the part has no name, and what the draft has pushed or cut is not there any more.
    const picked = syncedFaces.find(({ faceId }) => faceId === pick.id);
    return namedFaces.some(({ face, part }) => face === picked?.face && part === picked.part);
  };
  const chooseTool = (kind: FeatureToolKind | null) => {
    const refusal = kind === null ? null : refusalOf(kind);
    if (kind !== null && refusal !== null) return setNotice({ tool: kind, refusal });
    props.onStopMeasuring();
    const picked = selection?.from === "model" ? selection.pick : null;
    select(null);
    setCircling(null);
    if (kind === null || kind === tool?.kind) return closeTool();
    const empty = startTool(kind, draft.workingFeatures);
    const next = { id: Symbol(kind), saving: false };
    const canUse = picked !== null && !("problem" in pickWithTool(empty, picked));
    const modelOfNow = versionOf(props.built);
    if (modelOfNow !== missed && worksOnNow(kind, canUse ? picked : null, props.newestRevision)) {
      props.onShowNow?.();
      return setOpen({
        ...next,
        tool: empty,
        click: null,
        problem: null,
        modelVersion: modelOfNow,
        viewer: null,
      });
    }
    // What was already picked is the first pick, when the tool can use it.
    const seeded = picked && pickOnShape(empty, picked);
    const isSeeded = seeded !== null && !("problem" in seeded);
    const started = isSeeded ? seeded : empty;
    setOpen({
      ...next,
      tool: started,
      click: isSeeded ? picked : null,
      // It was picked before the tool, and the user should not have to find out by picking it again.
      problem:
        seeded !== null && "problem" in seeded && seeded.problem.startsWith("unnamed-face")
          ? m(TOOL_PROBLEMS[seeded.problem])
          : null,
      modelVersion,
      viewer,
    });
    viewer?.select(pickedIds(started));
  };
  const toggleCircle = () => {
    props.onStopMeasuring();
    select(null);
    closeTool();
    setCircling(circling === null ? modelVersion : null);
  };
  const askInChat = (selected: CadSelected, request?: string) =>
    ask?.(cadContextRecord(selected, draft, local, props.robot), request) ?? false;
  const askButton = (selected: CadSelected) => {
    // The agent does not have the faces and edges of a batch's shape.
    if (ask === null || (selected.found.length > 0 && isBranch)) return null;
    return (
      <IconButton
        icon={MessageSquareIcon}
        label={gt`Ask about this`}
        onClick={() => askInChat(selected)}
      />
    );
  };
  const select = (next: Selection | null) => {
    setSelection(next);
    if (next !== null) setCircling(null);
    setNotice(null);
    if (next === null) viewer?.select([]);
    else if (next.from === "model") viewer?.select([next.pick.id]);
    else lightUp(next.featureId);
  };
  /** Without an id, the features on both sides are all there is to say about an edge. */
  const findBeside = async (pick: CadEditPick) => {
    const at = viewer?.project(pick.point) ?? null;
    if (viewer === null || at === null) return;
    const [left, right] = [at.x - BESIDE_PX, at.x + BESIDE_PX];
    const [top, bottom] = [at.y - BESIDE_PX, at.y + BESIDE_PX];
    const around = [
      { x: left, y: top },
      { x: right, y: top },
      { x: right, y: bottom },
      { x: left, y: bottom },
    ];
    const found = await viewer.pickInside(around).catch(() => []);
    // The view turned on, so this is what is there now, not what was beside the edge.
    const now = viewer.project(pick.point);
    if (now === null || Math.hypot(now.x - at.x, now.y - at.y) > 1) return;
    const featureIds = found.flatMap((one) => (one.partId === pick.partId ? one.featureIds : []));
    // Something else can be picked by now.
    setSelection((last) =>
      last?.from === "model" && last.pick === pick
        ? { ...last, pick: { ...pick, featureIds } }
        : last,
    );
  };
  const onPick = useEffectEvent((clicked: CadEditPick | null) => {
    if (props.measuring) return;
    const named = clicked === null ? null : inDraftIds(clicked, ids, draft);
    // This computer's shape can be older than the draft, and name a feature that is gone.
    const pick =
      named === null || local === null
        ? named
        : {
            ...named,
            featureIds: (named.featureIds ?? []).filter((id) =>
              draft.workingFeatures.some(({ featureId }) => featureId === id),
            ),
          };
    if (tool !== null) {
      // The viewer has already lit up whatever was clicked. What the tool will change may be else.
      viewer?.select(pickedIds(tool));
      setSelection(null);
      // What is being saved can no longer change.
      if (pick !== null && open?.saving !== true) pickFor(tool, pick);
      return;
    }
    select(
      pick === null
        ? null
        : {
            from: "model",
            preview: !!preview,
            pick,
            featureId: pick.featureIds?.[0] ?? null,
            modelVersion,
          },
    );
    if (local !== null && pick?.kind === "edge") void findBeside(pick);
  });
  const showSelection = useEffectEvent(() => {
    if (selection?.from === "list") lightUp(selection.featureId);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to clicks on the model, which the viewer draws outside React
  useEffect(() => {
    const stop = viewer?.onSelect((pick) => onPick(pick));
    showSelection();
    return () => {
      stop?.();
      // Threads share one viewer, so whatever is lit up here would stay lit in the next one.
      viewer?.select([]);
      // The picks belong to the model that is going away.
      setSelection((last) => (last?.from === "model" ? null : last));
      setCircling(null);
      // An unmounted layer never renders that, and a save finishing later must not see the tool open.
      latestOpen.current = null;
    };
  }, [viewer]);

  const edit = (
    build: Parameters<DraftWriter["run"]>[1],
    options?: Pick<Parameters<DraftWriter["run"]>[0], "historyProblem" | "onCommitted">,
  ) => {
    const run = (updateDraft: UpdateDraft) =>
      writer.run(
        {
          threadId: props.threadRef.threadId,
          updateDraft,
          explain: (failure) => saveProblem(gt, failure),
          ...options,
        },
        build,
      );
    // From the start on: an undo has to read the version before, and a Send right after it must not go without it.
    return props.runEdit?.(run) ?? run(updateDraft);
  };
  // A toast, because the field is gone and maybe this whole layer with it.
  const reportLost = (problem: string) =>
    void toastManager.add(stackedThreadToast({ type: "warning", title: problem }));
  // A refusal belongs to the shape on which the tool was tried. Save failures survive a switch.
  if (
    notice !== null &&
    (!props.toolbar || (typeof notice !== "string" && refusalOf(notice.tool) !== notice.refusal))
  )
    setNotice(null);
  const hasToolbar = useRef(props.toolbar);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lets an edit that took a while see whether the toolbar is still there
  useEffect(() => {
    hasToolbar.current = props.toolbar;
  }, [props.toolbar]);
  /** At the bottom of the model. Without the toolbar, the panel has something else in that place, or is gone itself. */
  const notify = (problem: string) =>
    hasToolbar.current && root.current !== null ? setNotice(problem) : reportLost(problem);
  /** Returns whether it was saved. */
  const editOrNotify = async (...input: Parameters<typeof edit>) => {
    setNotice(null);
    const problem = await edit(...input);
    // An earlier edit can finish after a later one was refused.
    if (problem !== null) notify(problem);
    return problem === null;
  };

  const gone = () => ({
    problem: gt`This feature is no longer in the draft.`,
  });
  const findIn = (features: ReadonlyArray<OnshapeFeature>, featureId: string | null) =>
    features.find((feature) => feature.featureId === featureId);

  const changedMeanwhile = (value: string) =>
    gt`This changed to ${{ value }} while you were typing. Press Enter to replace it.`;

  const saveSize = (
    feature: OnshapeFeature,
    size: FeatureSize,
    expression: string,
    expected: string,
  ) =>
    edit(({ draft: latest }) => {
      const current = findIn(latest.workingFeatures, feature.featureId);
      const now = current && sizesOf(current).sizes.find(({ key }) => key === size.key);
      if (current === undefined || now === undefined) return gone();
      if (now.expression !== expected) return { problem: changedMeanwhile(now.expression) };
      return {
        operations: [{ _tag: "update-feature", feature: setSize(current, size.key, expression) }],
      };
    });

  const saveShared = (
    { elementId }: CadVariableStudio,
    name: string,
    expression: string,
    expected: string,
    onCommitted: (revision: number) => void,
  ) =>
    edit(
      ({ draft: latest }) => {
        const now = sharedValue(latest, elementId, name);
        if (now === null) return { problem: gt`This size is no longer in the Variable Studio.` };
        if (now !== expected) return { problem: changedMeanwhile(now) };
        const change = { elementId, name, expression };
        return { operations: [], variableChanges: withValue(latest.variableChanges, change) };
      },
      { onCommitted },
    );

  const suppress = (feature: OnshapeFeature) =>
    void editOrNotify(({ draft: latest }) => {
      const current = findIn(latest.workingFeatures, feature.featureId);
      if (current === undefined) return gone();
      return {
        operations: [
          {
            _tag: "update-feature",
            feature: { ...current, suppressed: feature.suppressed !== true },
          },
        ],
      };
    });

  /** Its faces are still on the model, and would stay lit for a row that is gone. */
  const letGoOf = useStableCallback((featureId: string) => {
    // Another thread can have the viewer by now, and the user something else.
    if (root.current === null) return;
    if (lastSelection?.from !== "list" || lastSelection.featureId !== featureId) return;
    setSelection(null);
    // What is measured is lit too, and only the measuring knows it.
    if (!props.measuring) viewer?.select(tool === null ? [] : pickedIds(tool));
  });
  /** Deletes the feature, or asks first when that would affect others that the user has not accepted. */
  const deleteFeature = async (feature: OnshapeFeature, accepted: Deleting | null) => {
    const { featureId } = feature;
    let isAsking = false;
    const isSaved = await editOrNotify(async ({ draft: latest }) => {
      if (findIn(latest.workingFeatures, featureId) === undefined) return gone();
      const found = await dependentsOf(latest.workingFeatures, featureId);
      // Picks hold ids from the last sync, so none can come from features that are all newer.
      const synced = new Set(latest.baseFeatures.map((each) => each.featureId));
      const isSynced = [feature, ...found.dependents].some((each) => synced.has(each.featureId));
      const unreadable = isSynced ? found.unreadable : [];
      const affected = [...found.dependents, ...unreadable];
      const known = new Set(
        accepted && [...accepted.dependents, ...accepted.unreadable].map((each) => each.featureId),
      );
      if (affected.every((each) => known.has(each.featureId))) {
        const pointId = pointOfNewHole(latest, feature);
        return {
          operations: [
            { _tag: "delete-feature", featureId },
            ...(pointId === null ? [] : [{ _tag: "delete-feature", featureId: pointId } as const]),
          ],
        };
      }
      isAsking = true;
      setDeleting({ feature, dependents: found.dependents, unreadable });
      return { operations: [] };
    });
    if (isSaved && !isAsking) letGoOf(featureId);
  };

  /** Why a feature added on Onshape's shape would be missing in a preview that could have it. */
  const doubtAboutPreview = (using: FeatureTool, latest: CadDraft) => {
    if (local !== null || (using.kind !== "hole" && using.kind !== "extrude")) return null;
    const { built } = props;
    // It will be in there by the name of its face.
    if (withSyncedName(using, latest, built) !== using) return null;
    const id = using.pick?.id;
    // Until the first build is done, every face may still turn out to have a name.
    const canHaveName = built === null || built.syncedFaces?.some(({ faceId }) => faceId === id);
    const isLate = props.canBuild && built?.draftRevision !== latest.revision;
    const { operations, variableChanges, partLooks = [] } = latest;
    const hasChanges = operations.length + variableChanges.length + partLooks.length > 0;
    // On an unchanged draft only a hole is saved with that name.
    if (isLate && canHaveName && (using.kind === "hole" || hasChanges))
      return m(PREVIEW_DOUBTS["not-built"]);
    return worksOnNow(using.kind, using.pick, latest.revision)
      ? m(PREVIEW_DOUBTS["on-main"])
      : null;
  };
  if (open?.askedAt !== undefined && draft.revision >= open.askedAt) {
    // Such as when the part is built by now. The draft on screen can still be the one before.
    const isMoot =
      open.problem !== doubtAboutPreview(open.tool, draft) ||
      "problem" in finishTool(open.tool, draft);
    if (isMoot) changeTool({});
  }
  const addFeature = async (adding: OpenTool, by: "enter" | "click") => {
    // Enter can repeat before the form shows that it is being saved.
    if (adding.saving || latestOpen.current?.saving) return;
    const doubt = doubtAbout(gt, doubtfulSizes(adding.tool));
    // Typing clears a question, so an Enter while it is still there is the answer. A second click
    // is not, because a double-click comes before anyone could read the question.
    const isAnswer = by === "enter" && adding.problem !== null;
    // The question about the preview only comes once this one is answered.
    const isSure = isAnswer && (adding.problem === doubt || adding.askedAt !== undefined);
    if (doubt !== null && !isSure) return changeTool({ problem: doubt });
    latestOpen.current = { ...adding, saving: true };
    changeTool({ saving: true });
    let added: OnshapeFeatureId | null = null;
    let askedAt: number | undefined;
    const problem = await edit(({ draft: latest }) => {
      // What it was picked on is no longer all there is, and its name can mean another face by now.
      if (local !== null && latest.revision !== local.draftRevision)
        return { problem: m(TOOL_PROBLEMS["draft-moved"]) };
      const using = local === null ? withSyncedName(adding.tool, latest, props.built) : adding.tool;
      const finished = finishTool(using, latest);
      if ("problem" in finished) return { problem: m(TOOL_PROBLEMS[finished.problem]) };
      const question = doubtAboutPreview(adding.tool, latest);
      const isAnswered = isAnswer && adding.problem === question;
      // Nobody could answer once the form is gone.
      if (question !== null && !isAnswered && latestOpen.current?.id === adding.id) {
        askedAt = latest.revision;
        return { problem: question };
      }
      const last = finished.operations.at(-1);
      if (last?._tag === "add-feature") {
        added = last.feature.featureId;
        if (adding.tool.kind === "hole" && adding.tool.pick !== null) {
          const name = "pick" in using ? using.pick?.named?.face : undefined;
          rememberHole(added, adding.tool.pick, latest, name);
        }
      }
      return { operations: finished.operations };
    });
    const isOpen = latestOpen.current?.id === adding.id;
    if (problem !== null) {
      if (isOpen) return changeTool({ problem, saving: false, askedAt });
      // The user has moved on, so the message goes where it stays visible, also in another thread.
      return root.current === null
        ? reportLost(gt`The new feature was not saved. ${{ reason: problem }}`)
        : notify(problem);
    }
    if (!isOpen) return;
    // The model cannot show it yet, so the list does.
    closeTool();
    setCardOpen(true);
    if (added !== null) select({ from: "list", featureId: added });
    setAddedId(added);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the form that had focus is gone, so its new row takes it, unless the user is elsewhere by now
  useEffect(() => {
    const page = root.current?.ownerDocument;
    if (addedId === null || page?.activeElement !== page?.body) return;
    root.current?.querySelector<HTMLElement>(`[data-feature="${addedId}"]`)?.focus();
  }, [addedId]);

  const goTo = (choose: (shown: ReadonlyArray<CadDraftVersionSummary>) => number | null) => {
    // The draft and its versions arrive on their own, so only what both show has been seen.
    const onScreen = Math.min(draft.revision, history[0]?.revision ?? draft.revision);
    void editOrNotify(
      async (shown) => {
        const revision = choose(shown.history);
        if (revision === null) return { operations: [] };
        // A sync starts the history over, and the version chosen before it would undo that sync.
        const isKept = shown.history.some((version) => version.revision === revision);
        if (!isKept) return { problem: gt`That version is no longer in the history.` };
        // Going to a version replaces the whole draft, and nobody has seen what is newer than the screen.
        const isUnseen = shown.history.some(
          ({ revision }) => revision > onScreen && !shown.isOwn(revision),
        );
        if (isUnseen) return { problem: changedElsewhere(gt) };
        const version = await versions.load(revision, readVersion);
        if (version === null) return { problem: gt`That version could not be loaded. Try again.` };
        return {
          operations: draftOperations(shown.draft.workingFeatures, version.workingFeatures),
          variableChanges: version.variableChanges,
          partLooks: version.partLooks ?? [],
        };
      },
      { historyProblem: gt`The version list did not load. Try again.` },
    );
  };
  const current = history[0];
  const undoTo = current?.undoTo ?? null;
  const redoTo = current?.redoTo ?? null;
  const documentStep = (step: "undo" | "redo" | "undo-part") =>
    void editOrNotify(
      ({ draft: latest, isOwn }) => {
        if (latest.revision !== draft.revision && !isOwn(latest.revision))
          return { problem: changedElsewhere(gt) };
        return { operations: [], step };
      },
      { historyProblem: gt`The version list did not load. Try again.` },
    );
  const stepsOfDocument = draft.documentHistory;
  const undo = () =>
    stepsOfDocument ? documentStep("undo") : goTo(([latest]) => latest?.undoTo ?? null);
  const redo = () =>
    stepsOfDocument ? documentStep("redo") : goTo(([latest]) => latest?.redoTo ?? null);

  /** With its card closed, the assembly has the keys. */
  const hasKeys = props.card?.isOpen !== false;
  usePanelKeys({
    undo: () => {
      if (hasKeys && !readOnly) undo();
    },
    redo: () => {
      if (hasKeys && !readOnly) redo();
    },
    escape: () => {
      if (!hasKeys) return false;
      if (tool !== null || circling !== null) {
        closeTool();
        setCircling(null);
      } else if (selection !== null) select(null);
      else return props.onEscape?.() ?? false;
      return true;
    },
  });

  const renderSize = (feature: OnshapeFeature, size: FeatureSize) => {
    const before = findIn(draft.baseFeatures, feature.featureId);
    return (
      <CadSizeField
        key={`${feature.featureId} ${size.key}`}
        featureName={shownName(feature)}
        onLost={reportLost}
        onTyping={startTyping}
        onSizeChange={(expression) =>
          setTyped((last) => {
            if (expression !== null) {
              return { featureId: feature.featureId, key: size.key, expression };
            }
            // Another field can have reported since.
            const isOwn = last?.featureId === feature.featureId && last.key === size.key;
            return isOwn ? null : last;
          })
        }
        onSave={(expression, expected) => saveSize(feature, size, expression, expected)}
        readOnly={readOnly}
        size={size}
        unknownVariable={(expression) => unknownVariable(draft, feature.featureId, expression)}
        was={
          (before && sizesOf(before).sizes.find(({ key }) => key === size.key)?.expression) ?? null
        }
      />
    );
  };

  const renderShared = (
    studio: CadVariableStudio,
    { name, was, size }: ReturnType<typeof sharedSizes>[number],
  ) => {
    const key = `${studio.elementId} ${name}`;
    const saved = accepted[key];
    return (
      <CadSizeField
        key={key}
        featureName={`#${name}`}
        isShared
        onLost={reportLost}
        onTyping={(isSaving) => startTyping(isSaving, key)}
        // Only a feature's own size can be drawn on the model while it is typed.
        onSizeChange={() => {}}
        newestRevision={props.card === undefined ? props.newestRevision : undefined}
        onSave={(expression, expected, onCommitted) =>
          saveShared(studio, name, expression, expected, (revision) => {
            setAccepted((last) => ({ ...last, [key]: { revision, expression } }));
            onCommitted(revision);
          })
        }
        readOnly={readOnly}
        size={
          saved && saved.revision > draft.revision
            ? { ...size, expression: saved.expression }
            : size
        }
        unknownVariable={(expression) => unknownInTable(studio, name, expression)}
        was={was}
      />
    );
  };

  const renderSizes = (feature: OnshapeFeature) => {
    const { sizes, typeKnown } = sizesOf(feature);
    const repeated = repeatedFeatureIds(feature).flatMap(
      (id) => findIn(draft.workingFeatures, id) ?? [],
    );
    const problem = problemOf(feature.featureId);
    return (
      <>
        {problem === null ? null : <Problem>{problem}</Problem>}
        {sizes.map((size) => renderSize(feature, size))}
        {isConfigured(feature) ? (
          <Note>
            <T>The configuration sets part of this feature. Change that in Onshape.</T>
          </Note>
        ) : sizes.length === 0 ? (
          <Note>
            <T>This feature has no sizes to type.</T>
          </Note>
        ) : null}
        {typeKnown || sizes.length === 0 ? null : (
          <Note>
            <T>Weaver does not know this feature type, so some of these may not be in use.</T>
          </Note>
        )}
        {repeated.map((source) => (
          <Button
            key={source.featureId}
            onClick={() => select({ from: "list", featureId: source.featureId })}
            size="xs"
            variant="outline"
          >
            {gt`Repeats ${{ name: shownName(source) }}`}
          </Button>
        ))}
        {local !== null ? (
          <LocalNote
            feature={feature}
            result={local}
            isOlder={local.draftRevision !== draft.revision}
          />
        ) : null}
      </>
    );
  };

  const undefinedIn = (using: FeatureTool) => {
    const text = `${using.size} ${using.kind === "hole" ? using.depth : ""}`;
    const name = undefinedVariable(draft, draft.workingFeatures, text);
    return name === null ? null : gt`#${{ name }} is not defined above this feature.`;
  };
  const actions = (feature: OnshapeFeature) => (
    <FeatureActions
      feature={feature}
      onDelete={(target) => void deleteFeature(target, null)}
      onSuppress={suppress}
      readOnly={readOnly}
    />
  );

  const steps = (
    <>
      <StepButton
        disabled={readOnly || (stepsOfDocument ? !stepsOfDocument.undo : undoTo === null)}
        kind="undo"
        onClick={undo}
        onAlternate={
          !stepsOfDocument
            ? undefined
            : stepsOfDocument.undoPart
              ? () => documentStep("undo-part")
              : null
        }
        partName={draft.manifest?.name}
        step={
          stepsOfDocument || current === undefined || undoTo === null
            ? null
            : versions.step(undoTo, current.revision, readVersion, draft.variableStudios)
        }
      />
      <StepButton
        disabled={readOnly || (stepsOfDocument ? !stepsOfDocument.redo : redoTo === null)}
        kind="redo"
        onClick={redo}
        step={
          stepsOfDocument || current === undefined || redoTo === null
            ? null
            : versions.step(current.revision, redoTo, readVersion, draft.variableStudios)
        }
      />
    </>
  );
  const selected = findIn(draft.workingFeatures, selection?.featureId ?? null);
  const featureCount = draft.workingFeatures.length;

  const card = (
    <CadFeatureCard
      draft={draft}
      expanded={selection?.from === "list"}
      history={history}
      onClose={() => setCardOpen(false)}
      onRestore={(revision) => goTo(() => revision)}
      onSelect={(featureId: OnshapeFeatureId | null) =>
        select(featureId === null ? null : { from: "list", featureId })
      }
      problemOf={problemOf}
      readOnly={readOnly}
      readVersion={readVersion}
      renderDetails={(feature) => (
        <>
          {/* First, because a size saved by pressing one of these adds notes below. */}
          <div className="flex gap-0.5">
            {actions(feature)}
            {askButton({
              label: shownName(feature),
              found: [],
              featureIds: [feature.featureId],
            })}
          </div>
          {renderSizes(feature)}
        </>
      )}
      isTyping={(key) => typing.some((field) => field.shared === key)}
      renderShared={renderShared}
      renderSize={renderSize}
      selectedId={selected?.featureId ?? null}
      steps={props.card === undefined ? null : steps}
      isInColumn={props.card !== undefined}
      used={props.card?.used}
      versions={versions}
    />
  );

  const words =
    props.wordsPlace &&
    createPortal(
      <>
        {/* A size that is only selected says nothing, or every other change would. */}
        {hint === null || ("none" in hint && tool === null && typed === null) ? null : (
          <p className="rounded-md border bg-card px-2 py-1" role="status">
            <HintText hint={hint} />
          </p>
        )}
        {circling === null ? null : <div ref={setCirclePrompt} className="empty:hidden" />}
        {notice === null ? null : (
          <div
            className="pointer-events-auto flex max-w-full items-center gap-1.5 rounded-md border bg-card py-1 pr-1 pl-2"
            role="alert"
          >
            <TriangleAlertIcon className="size-3.5 shrink-0 text-warning-foreground" />
            <span>{typeof notice === "string" ? notice : notice.refusal}</span>
            <IconButton icon={XIcon} label={gt`Dismiss`} onClick={() => setNotice(null)} />
          </div>
        )}
        {tool === null || viewer === null || lastPick(tool) !== null ? null : (
          <p className="rounded-md border bg-card px-2 py-1" role="status">
            {open?.problem ?? m(TOOL_PROMPTS[tool.kind])}
          </p>
        )}
      </>,
      props.wordsPlace,
    );
  return (
    <div
      ref={root}
      // Then the panel does not go along with the agent to the robot. See `followAgent.ts`.
      data-cad-in-use={isHeld ? "tool" : selection ? "picked" : undefined}
      className="pointer-events-none absolute inset-0 text-foreground text-xs"
    >
      {viewer !== null && circling !== null ? (
        <CadCircle
          onAsk={({ found, spots }, request) =>
            askInChat(
              {
                label: gt`Circled area`,
                found,
                featureIds: found.flatMap(({ featureIds }) => featureIds),
                spots,
              },
              request,
            )
          }
          onClose={() => setCircling(null)}
          prompt={circlePrompt}
          viewer={viewer}
        />
      ) : null}
      {viewer !== null &&
      ask !== null &&
      !isBranch &&
      selection?.from === "model" &&
      selection.pick.kind === "edge" ? (
        <ModelAnchor click={selection.pick} pick={selection.pick} viewer={viewer}>
          <div className="flex items-center gap-0.5 rounded-xl border bg-card/92 p-1 shadow-xl">
            <span className="px-1.5">
              {selection.pick.id === "" ? (
                <T>Onshape did not name this edge. Pick a face beside it.</T>
              ) : (
                <T>Edge</T>
              )}
            </span>
            {selection.pick.id === ""
              ? null
              : askButton({
                  label: gt`Edge`,
                  found: [{ kind: "edge", id: selection.pick.id, featureIds: [] }],
                  featureIds: selection.pick.featureIds ?? [],
                  clickedAt: selection.pick.point,
                })}
          </div>
        </ModelAnchor>
      ) : null}
      {viewer !== null && selection?.from === "model" && selection.pick.kind === "face" ? (
        <ModelAnchor click={selection.pick} pick={selection.pick} viewer={viewer}>
          <PickedFace
            modelFeatures={modelFeatures}
            feature={selected}
            makers={selection.pick.featureIds ?? []}
            onChoose={(featureId) => setSelection({ ...selection, featureId })}
            onShowFeatures={() => setCardOpen(true)}
            workingFeatures={draft.workingFeatures}
          >
            {selected === undefined ? null : actions(selected)}
            {askButton({
              label:
                selected === undefined ? gt`Face` : gt`Face of ${{ name: shownName(selected) }}`,
              found: [{ kind: "face", id: selection.pick.id, featureIds: [] }],
              featureIds: selection.pick.featureIds ?? [],
              clickedAt: selection.pick.point,
            })}
          </PickedFace>
          {selected === undefined ? null : renderSizes(selected)}
        </ModelAnchor>
      ) : null}

      {viewer !== null && open !== null && open.click !== null && lastPick(open.tool) !== null ? (
        <ModelAnchor click={open.click} pick={lastPick(open.tool)!} viewer={viewer}>
          <CadToolForm
            onAdd={(by) => void addFeature(open, by)}
            onCancel={closeTool}
            onChange={(next) => {
              if (!open.saving) changeTool({ tool: next });
            }}
            problem={open.problem}
            saving={open.saving}
            tool={open.tool}
            warning={undefinedIn(open.tool)}
          />
        </ModelAnchor>
      ) : null}

      {cardOpen ? (
        props.card === undefined ? (
          card
        ) : props.card.host === null ? null : (
          createPortal(card, props.card.host)
        )
      ) : (
        <InModelHeader at="start">
          {props.isBlank ? null : (
            <HeaderButton
              icon={ListTreeIcon}
              label={gt`${plural(
                { count: featureCount },
                {
                  one: part`${{ count: featureCount }} feature`,
                  other: part`${{ count: featureCount }} features`,
                },
              )}`}
              onClick={() => setCardOpen(true)}
            >
              <span>{featureCount}</span>
            </HeaderButton>
          )}
        </InModelHeader>
      )}

      {words}
      {props.toolbar ? (
        <CadToolRail>
          <ToolButton
            active={tool === null && circling === null && !props.measuring}
            icon={MousePointer2Icon}
            label={gt`Select`}
            onClick={() => chooseTool(null)}
          />
          {ask === null ? null : (
            <ToolButton
              active={circling !== null}
              disabled={viewer === null || isBranch}
              icon={LassoIcon}
              label={gt`Circle an area to ask about`}
              onClick={toggleCircle}
            />
          )}
          {props.viewTools}
          <ToolDivider />
          {TOOL_ICONS.map(([kind, icon]) => (
            <ToolButton
              key={kind}
              active={tool?.kind === kind}
              whyOff={refusalOf(kind)}
              icon={icon}
              label={m(TOOL_NAMES[kind])}
              onClick={() => chooseTool(kind)}
            />
          ))}
          <ToolDivider />
          {steps}
        </CadToolRail>
      ) : null}

      <DeleteDialog
        deleting={deleting}
        onClose={() => setDeleting(null)}
        onConfirm={(accepted) => void deleteFeature(accepted.feature, accepted)}
      />
    </div>
  );
}

/** Says what the colors mean, because some people see red and green as one. */
function HintText({ hint }: { readonly hint: SizeHint }) {
  if ("volumes" in hint) {
    if (hint.effect === "add") return <T>Green is added</T>;
    return hint.isThrough ? <T>Red is cut away, right through</T> : <T>Red is cut away</T>;
  }
  switch (hint.none) {
    case "fillet":
      return <T>No hint for a fillet. You see it once it is rebuilt.</T>;
    case "chamfer":
      return <T>No hint for a chamfer. You see it once it is rebuilt.</T>;
    case "unsure":
      return <T>No hint for this change. You see it once it is rebuilt.</T>;
  }
}

function ToolButton(props: {
  readonly active: boolean;
  readonly disabled?: boolean;
  /** Does not work now, but can be pressed to learn why. */
  readonly whyOff?: string | null;
  readonly icon: LucideIcon;
  readonly label: string;
  readonly onClick: () => void;
}) {
  const Icon = props.icon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            aria-disabled={props.whyOff ? true : undefined}
            aria-label={props.label}
            aria-pressed={props.active}
            data-pressed={props.active ? "" : undefined}
            disabled={props.disabled ?? false}
            onClick={props.onClick}
            size="icon-xs"
            variant="ghost-muted"
          />
        }
      >
        <Icon />
      </TooltipTrigger>
      <TooltipPopup side="right">
        {props.label}
        {props.whyOff ? (
          <span className="block max-w-56 text-pretty text-muted-foreground">{props.whyOff}</span>
        ) : null}
      </TooltipPopup>
    </Tooltip>
  );
}

function Problem(props: { readonly children: ReactNode }) {
  return (
    <p className="max-w-56 rounded-md bg-card/92 px-1.75 py-1 text-destructive-foreground leading-snug">
      {props.children}
    </p>
  );
}

/** What this computer made of a feature, when its shape is not all there is to see. */
function LocalNote(props: {
  readonly feature: OnshapeFeature;
  readonly result: CadLocalResult;
  /** The draft has changed since. */
  readonly isOlder: boolean;
}) {
  const { features, leftOut } = props.result.partly ?? props.result;
  const { featureId } = props.feature;
  const built = features.find((each) => each.featureId === featureId);
  if (built === undefined || props.isOlder) {
    return (
      <Note>
        <T>The shape on screen may be from before your latest changes.</T>
      </Note>
    );
  }
  if (built.status === "NOT_BUILT") {
    return (
      <Note>
        {leftOut.some((each) => each.featureId === featureId) ? (
          <T>This computer cannot show this change. Onshape has not checked it yet.</T>
        ) : (
          <T>This computer cannot show this feature.</T>
        )}
      </Note>
    );
  }
  if (built.status === "ERROR") {
    return (
      <Problem>{built.message ?? <T>This feature did not build on this computer.</T>}</Problem>
    );
  }
  return built.message === null ? null : <Note>{built.message}</Note>;
}

function Note(props: { readonly children: ReactNode }) {
  return (
    <p className="max-w-56 rounded-md bg-card/92 px-1.75 py-1 text-muted-foreground leading-snug">
      {props.children}
    </p>
  );
}

/** Names the feature that made the clicked face, or says that nobody knows. */
function PickedFace(props: {
  readonly modelFeatures: ReadonlyArray<OnshapeFeature>;
  readonly workingFeatures: ReadonlyArray<OnshapeFeature>;
  readonly makers: ReadonlyArray<string>;
  readonly feature: OnshapeFeature | undefined;
  readonly onChoose: (featureId: string) => void;
  readonly onShowFeatures: () => void;
  /** Actions for the feature and the face. */
  readonly children: ReactNode;
}) {
  const { feature, makers } = props;
  const gt = useGT();
  const nameOf = (id: string) => {
    const known = [...props.workingFeatures, ...props.modelFeatures];
    const maker = known.find(({ featureId }) => featureId === id);
    return maker === undefined ? id : shownName(maker);
  };
  return (
    <div className="flex max-w-full flex-wrap items-center gap-0.5 rounded-xl border bg-card/92 p-1 shadow-xl">
      {makers.length === 0 ? (
        <>
          <span className="px-1.5">
            <T>Not known which feature made this face</T>
          </span>
          <Button onClick={props.onShowFeatures} size="xs" variant="outline">
            <T>Show features</T>
          </Button>
        </>
      ) : makers.length === 1 ? (
        <span
          className={cn("px-1.5 wrap-anywhere", feature?.suppressed === true && "line-through")}
        >
          {feature === undefined
            ? gt`Made by ${{ name: nameOf(makers[0]!) }}, which the draft deletes`
            : shownName(feature)}
        </span>
      ) : (
        <fieldset className="flex flex-wrap items-center gap-0.5">
          <legend className="sr-only">
            <T>Features that made this face</T>
          </legend>
          {makers.map((id) => (
            <Button
              key={id}
              aria-pressed={id === feature?.featureId}
              data-pressed={id === feature?.featureId ? "" : undefined}
              disabled={!props.workingFeatures.some(({ featureId }) => featureId === id)}
              onClick={() => props.onChoose(id)}
              size="xs"
              variant="ghost-muted"
            >
              {nameOf(id)}
            </Button>
          ))}
        </fieldset>
      )}
      <span className="mx-0.75 h-4 w-px bg-border last:hidden" />
      {props.children}
    </div>
  );
}

function StepButton(props: {
  readonly kind: PanelStep;
  readonly onAlternate?: (() => void) | null | undefined;
  readonly partName?: string | undefined;
  /** Null when there is nothing to go to. */
  readonly step: Promise<DraftStep | null> | null;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  const { kind, step } = props;
  const label = (
    <>
      {kind === "undo" ? <T>Undo</T> : <T>Redo</T>}
      {step === null ? null : (
        <Suspense>
          <CadStepName fallback={null} prefix=": " step={step} />
        </Suspense>
      )}
    </>
  );
  return (
    <CadStepButton
      disabled={props.disabled}
      label={label}
      onClick={props.onClick}
      step={kind}
      alternate={props.onAlternate && { onClick: props.onAlternate, label: props.partName }}
    />
  );
}

const NAMED_DEPENDENTS = 5;

function DeleteDialog(props: {
  readonly deleting: Deleting | null;
  readonly onClose: () => void;
  readonly onConfirm: (deleting: Deleting) => void;
}) {
  const { deleting } = props;
  const gt = useGT();
  const list = (features: ReadonlyArray<OnshapeFeature>) => {
    const names = features.slice(0, NAMED_DEPENDENTS).map(shownName);
    const more = features.length - names.length;
    return more > 0
      ? gt`${{ names: names.join(", ") }} and ${{ count: more }} more`
      : names.join(", ");
  };
  return (
    <AlertDialog
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      open={deleting !== null}
    >
      <AlertDialogPopup>
        {deleting === null ? null : (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>{gt`Delete ${{ name: shownName(deleting.feature) }}?`}</AlertDialogTitle>
              <AlertDialogDescription>
                {deleting.dependents.length === 0
                  ? null
                  : gt`These features depend on it and may fail to rebuild: ${{ features: list(deleting.dependents) }}.`}{" "}
                {deleting.unreadable.length === 0
                  ? null
                  : gt`Weaver could not check these, so they may depend on it too: ${{ features: list(deleting.unreadable) }}.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>
                <T>Cancel</T>
              </AlertDialogClose>
              <Button
                onClick={() => {
                  props.onConfirm(deleting);
                  props.onClose();
                }}
                variant="destructive"
              >
                <T>Delete anyway</T>
              </Button>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogPopup>
    </AlertDialog>
  );
}
