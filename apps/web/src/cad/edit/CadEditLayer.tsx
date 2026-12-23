import type {
  CadBatch,
  CadDraft,
  CadDraftVersionSummary,
  OnshapeFeature,
  OnshapeFeatureId,
  ScopedThreadRef,
} from "@t3tools/contracts";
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
  Redo2Icon,
  TriangleAlertIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { type ReactNode, Suspense, useEffect, useEffectEvent, useRef, useState } from "react";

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
import { Kbd } from "~/components/ui/kbd";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useComposerHandleContext } from "~/composerHandleContext";
import { useRightPanelSheetLayout } from "~/hooks/useRightPanelSheetLayout";
import { useRightPanelStore } from "~/rightPanelStore";
import { cn, isMacPlatform } from "~/lib/utils";

import {
  type CadEditPick,
  type CadEditViewer,
  DraftWriter,
  type ReadVersion,
  saveProblem,
  type UpdateDraft,
  VersionCache,
} from "./cadEditing";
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
  sizesOf,
  undefinedVariable,
  unknownVariable,
} from "./cadFeatures";
import { type CadSelected, cadContextRecord } from "./cadSelection";
import { CadSizeField, doubtAbout } from "./CadSizeField";
import { featuresOnModel, inDraftIds, problemsByFeature, rememberHole } from "./batchFindings";
import { CadToolForm, TOOL_NAMES, TOOL_PROBLEMS, TOOL_PROMPTS } from "./CadToolForm";
import {
  doubtfulSizes,
  type FeatureTool,
  type FeatureToolKind,
  finishTool,
  pickWithTool,
  startTool,
} from "./featureTools";
import { CadStepName } from "./CadStepName";
import { ModelAnchor } from "./ModelAnchor";

export interface CadEditLayerProps {
  readonly threadRef: ScopedThreadRef;
  readonly draft: CadDraft;
  /** The draft's saved versions, newest first. */
  readonly history: ReadonlyArray<CadDraftVersionSummary>;
  readonly readVersion: ReadVersion;
  /** Null while the model loads. */
  readonly viewer: CadEditViewer | null;
  /** A batch is being applied, checked or merged. */
  readonly readOnly: boolean;
  /** The thread's latest batch. */
  readonly batch: CadBatch | null;
  /** The model on screen is the one that batch rebuilt, not the synced one. */
  readonly showsBatch: boolean;
  /** False while a card covers the bottom of the model. */
  readonly toolbar: boolean;
  /** Measure, section, explode and views, placed in the toolbar. */
  readonly viewTools: ReactNode;
  /** What the panel says about the model, placed above the toolbar. */
  readonly notes: ReactNode;
  /** The measure tool is on, so clicks on the model are not for editing. */
  readonly measuring: boolean;
  /** The user picked one of the tools here. */
  readonly onStopMeasuring: () => void;
  readonly updateDraft: UpdateDraft;
}

type Selection =
  | { readonly from: "list"; readonly featureId: string }
  /** `featureId` is the maker being shown, null when nobody knows who made the face. */
  | {
      readonly from: "model";
      readonly pick: CadEditPick;
      readonly featureId: string | null;
      /** A sync replaces the model, and with it the face. */
      readonly modelVersion: string;
    };

const TOOL_ICONS = [
  ["hole", CylinderIcon],
  ["extrude", ArrowUpFromLineIcon],
  ["fillet", SquareRoundCornerIcon],
  ["chamfer", DiamondIcon],
] as const satisfies ReadonlyArray<readonly [FeatureToolKind, LucideIcon]>;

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
  readonly saving: boolean;
  readonly modelVersion: string;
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
  const { draft, history, readVersion, viewer, readOnly, updateDraft } = props;
  const gt = useGT();
  const m = useMessages();
  const root = useRef<HTMLDivElement>(null);
  const [writer] = useState(() => new DraftWriter({ draft, history }));
  const [versions] = useState(() => new VersionCache());
  const [cardOpen, setCardOpen] = useState(false);
  const [lastSelection, setSelection] = useState<Selection | null>(null);
  const [deleting, setDeleting] = useState<Deleting | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [open, setOpen] = useState<OpenTool | null>(null);
  const [addedId, setAddedId] = useState<OnshapeFeatureId | null>(null);
  /** The model version being circled, null while the circle tool is off. */
  const [circling, setCircling] = useState<string | null>(null);
  const composerRef = useComposerHandleContext();
  /** In a narrow window the panel lies over the chat. */
  const coversChat = useRightPanelSheetLayout();
  if (readOnly && deleting !== null) setDeleting(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands each saved draft to the queue of edits waiting for it
  useEffect(() => writer.show({ draft, history }), [writer, draft, history]);

  // Measuring takes the model over, and the old pick must not become the next tool's first one.
  if (props.measuring && lastSelection?.from === "model") setSelection(null);
  const modelVersion = draft.manifest?.source.microversionId ?? "not in Onshape";
  const selection =
    lastSelection?.from === "model" && lastSelection.modelVersion !== modelVersion
      ? null
      : lastSelection;
  // Closed for good, not hidden, or a form would come back later and catch what is typed elsewhere.
  if (open !== null && (props.measuring || readOnly || open.modelVersion !== modelVersion))
    setOpen(null);
  const canCircle = props.toolbar && !props.showsBatch && !props.measuring;
  if (circling !== null && (!canCircle || circling !== modelVersion)) setCircling(null);
  const tool = open?.tool ?? null;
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
    setOpen((last) => last && { ...last, problem: null, ...next });
  const closeTool = () => setOpen(null);
  const problems = problemsByFeature(props.batch, draft);
  const modelFeatures = featuresOnModel(draft, props.showsBatch ? props.batch : null);
  /** The draft's id and, for a feature that an Apply added, Onshape's. The model knows one of them. */
  const lightUp = (featureId: string) => {
    const built = Object.entries(props.batch?.featureIds ?? {}).find(([id]) => id === featureId);
    viewer?.select(built === undefined ? [featureId] : [featureId, built[1]]);
  };
  const pickFor = (picking: FeatureTool, pick: CadEditPick) => {
    const used = pickWithTool(picking, pick);
    if ("problem" in used) return changeTool({ problem: m(TOOL_PROBLEMS[used.problem]) });
    changeTool({ tool: used, click: pick });
    viewer?.select(pickedIds(used));
  };
  const chooseTool = (kind: FeatureToolKind | null) => {
    props.onStopMeasuring();
    const picked = selection?.from === "model" ? selection.pick : null;
    select(null);
    setCircling(null);
    if (kind === null || kind === tool?.kind) return closeTool();
    const empty = startTool(kind, draft.workingFeatures);
    // What was already picked is the first pick, when the tool can use it.
    const seeded = picked && pickWithTool(empty, picked);
    const isSeeded = seeded !== null && !("problem" in seeded);
    const started = isSeeded ? seeded : empty;
    setOpen({
      id: Symbol(kind),
      tool: started,
      click: isSeeded ? picked : null,
      problem: null,
      saving: false,
      modelVersion,
    });
    viewer?.select(pickedIds(started));
  };
  const toggleCircle = () => {
    props.onStopMeasuring();
    select(null);
    closeTool();
    setCircling(circling === null ? modelVersion : null);
  };
  /** Puts a chip for what the user points at in the chat box, where they send it themselves. */
  const askInChat = (selected: CadSelected, request = "") => {
    const isAdded =
      composerRef?.current?.addContextAtEnd(cadContextRecord(selected, draft), request) ?? false;
    if (!isAdded) {
      toastManager.add({
        type: "error",
        title: gt`Unable to add to chat`,
        description: gt`If the chat box asks you a question, answer that first. Otherwise try again.`,
      });
      return false;
    }
    // Otherwise the panel hides the chat box, and the request would seem to be sent.
    const { close, setMaximized } = useRightPanelStore.getState();
    setMaximized(props.threadRef, false);
    if (coversChat) close(props.threadRef);
    return true;
  };
  const askButton = (selected: CadSelected) =>
    composerRef === null || (selected.found.length > 0 && props.showsBatch) ? null : (
      <IconButton
        icon={MessageSquareIcon}
        label={gt`Ask about this`}
        onClick={() => askInChat(selected)}
      />
    );
  const select = (next: Selection | null) => {
    setSelection(next);
    if (next !== null) setCircling(null);
    setNotice(null);
    if (next === null) viewer?.select([]);
    else if (next.from === "model") viewer?.select([next.pick.id]);
    else lightUp(next.featureId);
  };
  const onPick = useEffectEvent((clicked: CadEditPick | null) => {
    if (props.measuring) return;
    const pick = clicked === null ? null : inDraftIds(clicked, props.batch, draft);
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
        : { from: "model", pick, featureId: pick.featureIds?.[0] ?? null, modelVersion },
    );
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
      setOpen(null);
      setCircling(null);
      // An unmounted layer never renders that, and a save finishing later must not see the tool open.
      latestOpen.current = null;
    };
  }, [viewer]);

  const edit = (
    build: Parameters<DraftWriter["run"]>[1],
    options?: { readonly historyProblem: string },
  ) =>
    writer.run(
      {
        threadId: props.threadRef.threadId,
        updateDraft,
        explain: (failure) => saveProblem(gt, failure),
        ...options,
      },
      build,
    );
  // A toast, because the field is gone and maybe this whole layer with it.
  const reportLost = (problem: string) =>
    void toastManager.add(stackedThreadToast({ type: "warning", title: problem }));
  if (!props.toolbar && notice !== null) setNotice(null);
  const hasToolbar = useRef(props.toolbar);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lets an edit that took a while see whether the toolbar is still there
  useEffect(() => {
    hasToolbar.current = props.toolbar;
  }, [props.toolbar]);
  /** Above the toolbar. Without one, the panel has something else in that place. */
  const notify = (problem: string) =>
    hasToolbar.current ? setNotice(problem) : reportLost(problem);
  const editOrNotify = async (...input: Parameters<typeof edit>) => {
    setNotice(null);
    const problem = await edit(...input);
    // An earlier edit can finish after a later one was refused.
    if (problem !== null) notify(problem);
  };

  const gone = () => ({
    problem: gt`This feature is no longer in the draft.`,
  });
  const findIn = (features: ReadonlyArray<OnshapeFeature>, featureId: string | null) =>
    features.find((feature) => feature.featureId === featureId);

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
      if (now.expression !== expected) {
        return {
          problem: gt`This changed to ${{ value: now.expression }} while you were typing. Press Enter to replace it.`,
        };
      }
      return [{ _tag: "update-feature", feature: setSize(current, size.key, expression) }];
    });

  const suppress = (feature: OnshapeFeature) =>
    void editOrNotify(({ draft: latest }) => {
      const current = findIn(latest.workingFeatures, feature.featureId);
      if (current === undefined) return gone();
      return [
        {
          _tag: "update-feature",
          feature: { ...current, suppressed: feature.suppressed !== true },
        },
      ];
    });

  /** Deletes the feature, or asks first when that would affect others that the user has not accepted. */
  const deleteFeature = (feature: OnshapeFeature, accepted: Deleting | null) =>
    void editOrNotify(async ({ draft: latest }) => {
      const { featureId } = feature;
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
        return [
          { _tag: "delete-feature", featureId },
          ...(pointId === null ? [] : [{ _tag: "delete-feature", featureId: pointId } as const]),
        ];
      }
      setDeleting({ feature, dependents: found.dependents, unreadable });
      return [];
    });

  const addFeature = async (adding: OpenTool, by: "enter" | "click") => {
    // Enter can repeat before the button is disabled.
    if (adding.saving || latestOpen.current?.saving) return;
    const doubt = doubtAbout(gt, doubtfulSizes(adding.tool));
    // Typing clears the question, so an Enter while it is still there is the answer. A second click
    // is not, because a double-click comes before anyone could read the question.
    const isAnswered = by === "enter" && adding.problem === doubt;
    if (doubt !== null && !isAnswered) return changeTool({ problem: doubt });
    latestOpen.current = { ...adding, saving: true };
    changeTool({ saving: true });
    let added: OnshapeFeatureId | null = null;
    const problem = await edit(({ draft: latest }) => {
      const finished = finishTool(adding.tool, latest);
      if ("problem" in finished) return { problem: m(TOOL_PROBLEMS[finished.problem]) };
      const last = finished.operations.at(-1);
      if (last?._tag === "add-feature") {
        added = last.feature.featureId;
        if (adding.tool.kind === "hole" && adding.tool.pick !== null) {
          rememberHole(added, adding.tool.pick);
        }
      }
      return finished.operations;
    });
    const isOpen = latestOpen.current?.id === adding.id;
    if (problem !== null) {
      if (isOpen) return changeTool({ problem, saving: false });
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

  const goTo = (choose: (shown: ReadonlyArray<CadDraftVersionSummary>) => number | null) =>
    void editOrNotify(
      async (shown) => {
        const revision = choose(shown.history);
        if (revision === null) return [];
        // A sync starts the history over, and the version chosen before it would undo that sync.
        const isKept = shown.history.some((version) => version.revision === revision);
        if (!isKept) return { problem: gt`That version is from before the last sync.` };
        const features = await versions.load(revision, readVersion);
        if (features === null) return { problem: gt`That version could not be loaded. Try again.` };
        return draftOperations(shown.draft.workingFeatures, features);
      },
      { historyProblem: gt`The version list did not load. Try again.` },
    );
  const current = history[0];
  const undoTo = current?.undoTo ?? null;
  const redoTo = current?.redoTo ?? null;
  const undo = () => goTo(([latest]) => latest?.undoTo ?? null);
  const redo = () => goTo(([latest]) => latest?.redoTo ?? null);

  const onKeyDown = useEffectEvent((event: KeyboardEvent, inside: boolean) => {
    if (inside && event.key === "Escape" && (tool !== null || circling !== null)) {
      event.preventDefault();
      closeTool();
      setCircling(null);
      return;
    }
    const mac = isMacPlatform(navigator.platform);
    const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    const key = event.key.toLowerCase();
    const isRedo = (key === "z" && event.shiftKey) || (key === "y" && !mac && !event.shiftKey);
    if (!inside || readOnly || !mod || event.altKey || (key !== "z" && !isRedo)) return;
    event.preventDefault();
    if (isRedo) redo();
    else undo();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the undo keys, which land outside this layer after a click on the model
  useEffect(() => {
    const element = root.current;
    const page = element?.ownerDocument;
    if (!element || !page) return;
    // The whole panel, because the model is drawn beside this layer and not inside it.
    const holds = (target: EventTarget | null) =>
      element.closest("section")?.contains(target as Node | null) ?? false;
    let clickedInside = false;
    const press = (event: PointerEvent) => {
      clickedInside = holds(event.target);
    };
    const keyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      // A size field whose text is already saved has nothing of its own to undo.
      const types = target.closest(
        "input:not([data-saved]), textarea, [contenteditable]:not([contenteditable=false])",
      );
      if (event.defaultPrevented || types !== null) return;
      // A click on the model leaves the focus on whatever holds the panel, or on nothing.
      onKeyDown(event, holds(target) || (clickedInside && target.contains(element)));
    };
    page.addEventListener("pointerdown", press, true);
    page.addEventListener("keydown", keyDown);
    return () => {
      page.removeEventListener("pointerdown", press, true);
      page.removeEventListener("keydown", keyDown);
    };
  }, []);

  const renderSize = (feature: OnshapeFeature, size: FeatureSize) => {
    const before = findIn(draft.baseFeatures, feature.featureId);
    return (
      <CadSizeField
        key={`${feature.featureId} ${size.key}`}
        featureName={feature.name}
        onLost={reportLost}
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

  const renderSizes = (feature: OnshapeFeature) => {
    const { sizes, typeKnown } = sizesOf(feature);
    const onModel = findIn(modelFeatures, feature.featureId);
    const repeated = repeatedFeatureIds(feature).flatMap(
      (id) => findIn(draft.workingFeatures, id) ?? [],
    );
    const reason = problems.get(feature.featureId);
    return (
      <>
        {reason === undefined ? null : (
          <Problem>{reason ?? <T>This feature did not rebuild in Onshape.</T>}</Problem>
        )}
        {sizes.map((size) => renderSize(feature, size))}
        {sizes.length === 0 ? (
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
            {gt`Repeats ${{ name: source.name }}`}
          </Button>
        ))}
        {onModel === undefined ? (
          <Note>
            <T>Not on the model yet. It appears after Apply.</T>
          </Note>
        ) : draftOperations([onModel], [feature]).length === 0 ? null : (
          <Note>
            <T>The model still shows the old shape. It updates after Apply.</T>
          </Note>
        )}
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
      onDelete={(target) => deleteFeature(target, null)}
      onSuppress={suppress}
      readOnly={readOnly}
    />
  );

  const selected = findIn(draft.workingFeatures, selection?.featureId ?? null);
  const featureCount = draft.workingFeatures.length;

  return (
    <div
      ref={root}
      className="pointer-events-none absolute inset-0 overflow-hidden text-foreground text-xs"
    >
      {viewer !== null && circling !== null ? (
        <CadCircle
          onAsk={(found, request) =>
            askInChat(
              {
                label: gt`Circled area`,
                found,
                featureIds: found.flatMap(({ featureIds }) => featureIds),
              },
              request,
            )
          }
          onClose={() => setCircling(null)}
          viewer={viewer}
        />
      ) : null}
      {viewer !== null &&
      composerRef !== null &&
      !props.showsBatch &&
      selection?.from === "model" &&
      selection.pick.kind === "edge" ? (
        <ModelAnchor click={selection.pick} pick={selection.pick} viewer={viewer}>
          <div className="flex items-center gap-0.5 rounded-xl border bg-card/92 p-1 shadow-xl">
            <span className="px-1.5">
              <T>Edge</T>
            </span>
            {askButton({
              label: gt`Edge`,
              found: [{ kind: "edge", id: selection.pick.id }],
              featureIds: [],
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
              label: selected === undefined ? gt`Face` : gt`Face of ${{ name: selected.name }}`,
              found: [{ kind: "face", id: selection.pick.id }],
              featureIds: selection.pick.featureIds ?? [],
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
        <CadFeatureCard
          draft={draft}
          expanded={selection?.from === "list"}
          history={history}
          modelFeatures={modelFeatures}
          onClose={() => setCardOpen(false)}
          onRestore={(revision) => goTo(() => revision)}
          onSelect={(featureId: OnshapeFeatureId | null) =>
            select(featureId === null ? null : { from: "list", featureId })
          }
          problemIds={new Set(problems.keys())}
          readOnly={readOnly}
          readVersion={readVersion}
          renderDetails={(feature) => (
            <>
              {/* First, because a size saved by pressing one of these adds notes below. */}
              <div className="flex gap-0.5">
                {actions(feature)}
                {askButton({ label: feature.name, found: [], featureIds: [feature.featureId] })}
              </div>
              {renderSizes(feature)}
            </>
          )}
          renderSize={renderSize}
          selectedId={selected?.featureId ?? null}
          versions={versions}
        />
      ) : (
        <Button
          className="pointer-events-auto absolute top-2.5 left-2.5"
          onClick={() => setCardOpen(true)}
          size="compact"
          variant="ghost-muted"
        >
          <ListTreeIcon />
          {gt`${plural(
            { count: featureCount },
            {
              one: part`${{ count: featureCount }} feature`,
              other: part`${{ count: featureCount }} features`,
            },
          )}`}
        </Button>
      )}

      <div className="absolute inset-x-2.5 bottom-2.5 flex flex-col items-center gap-1.5">
        {props.notes}
        {notice === null ? null : (
          <div
            className="pointer-events-auto flex max-w-full items-center gap-1.5 rounded-md border bg-card py-1 pr-1 pl-2"
            role="alert"
          >
            <TriangleAlertIcon className="size-3.5 shrink-0 text-warning-foreground" />
            <span>{notice}</span>
            <IconButton icon={XIcon} label={gt`Dismiss`} onClick={() => setNotice(null)} />
          </div>
        )}
        {tool === null || lastPick(tool) !== null ? null : (
          <p className="rounded-md border bg-card px-2 py-1" role="status">
            {open?.problem ?? m(TOOL_PROMPTS[tool.kind])}
          </p>
        )}
        {props.toolbar ? (
          <div
            aria-label={gt`Model tools`}
            className="pointer-events-auto flex items-center gap-0.5 rounded-xl border bg-card/92 p-1 shadow-xl"
            onKeyDown={moveAlongToolbar}
            role="toolbar"
          >
            <ToolButton
              active={tool === null && circling === null && !props.measuring}
              icon={MousePointer2Icon}
              label={gt`Select`}
              onClick={() => chooseTool(null)}
            />
            {composerRef === null ? null : (
              <ToolButton
                active={circling !== null}
                disabled={viewer === null || props.showsBatch}
                icon={LassoIcon}
                label={gt`Circle an area to ask about`}
                onClick={toggleCircle}
              />
            )}
            {props.viewTools}
            <Divider />
            {TOOL_ICONS.map(([kind, icon]) => (
              <ToolButton
                key={kind}
                active={tool?.kind === kind}
                disabled={readOnly || viewer === null}
                icon={icon}
                label={m(TOOL_NAMES[kind])}
                onClick={() => chooseTool(kind)}
              />
            ))}
            <Divider />
            <StepButton
              disabled={readOnly || undoTo === null}
              kind="undo"
              onClick={undo}
              step={
                current === undefined || undoTo === null
                  ? null
                  : versions.step(undoTo, current.revision, readVersion)
              }
            />
            <StepButton
              disabled={readOnly || redoTo === null}
              kind="redo"
              onClick={redo}
              step={
                current === undefined || redoTo === null
                  ? null
                  : versions.step(current.revision, redoTo, readVersion)
              }
            />
          </div>
        ) : null}
      </div>

      <DeleteDialog
        deleting={deleting}
        onClose={() => setDeleting(null)}
        onConfirm={(accepted) => deleteFeature(accepted.feature, accepted)}
      />
    </div>
  );
}

const Divider = () => <span className="mx-0.75 h-4 w-px bg-border" />;

/** Left and right move between the tools, whoever drew them. */
const moveAlongToolbar = (event: React.KeyboardEvent<HTMLDivElement>) => {
  const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
  if (step === 0) return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled)")];
  const at = buttons.indexOf(event.target as HTMLElement);
  if (at === -1) return;
  event.preventDefault();
  buttons[(at + step + buttons.length) % buttons.length]?.focus();
};

function ToolButton(props: {
  readonly active: boolean;
  readonly disabled?: boolean;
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
      <TooltipPopup>{props.label}</TooltipPopup>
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
  const nameOf = (id: string) =>
    [...props.workingFeatures, ...props.modelFeatures].find(({ featureId }) => featureId === id)
      ?.name ?? id;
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
        <span className={cn("px-1.5", feature?.suppressed === true && "line-through")}>
          {feature?.name ?? gt`Made by ${{ name: nameOf(makers[0]!) }}, which the draft deletes`}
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

type StepKind = "undo" | "redo";

/** Stays in place and focusable while its step loads and when there is none, so Enter can be repeated. */
function StepButton(props: {
  readonly kind: StepKind;
  /** Null when there is nothing to go to. */
  readonly step: Promise<DraftStep | null> | null;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  const { kind, step, disabled } = props;
  const mac = isMacPlatform(navigator.platform);
  const action = kind === "undo" ? <T>Undo</T> : <T>Redo</T>;
  const label = (
    <>
      {action}
      {step === null ? null : (
        <Suspense>
          <CadStepName fallback={null} prefix=": " step={step} />
        </Suspense>
      )}
    </>
  );
  const Icon = kind === "undo" ? Undo2Icon : Redo2Icon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            aria-disabled={disabled}
            onClick={() => {
              if (!disabled) props.onClick();
            }}
            size="icon-xs"
            variant="ghost"
          />
        }
      >
        <Icon />
        <span className="sr-only">{label}</span>
      </TooltipTrigger>
      <TooltipPopup>
        <span className="flex items-center gap-1.5">
          {label}
          <Kbd>{kind === "undo" ? (mac ? "⌘Z" : "Ctrl Z") : mac ? "⇧⌘Z" : "Ctrl Shift Z"}</Kbd>
        </span>
      </TooltipPopup>
    </Tooltip>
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
    const names = features.slice(0, NAMED_DEPENDENTS).map(({ name }) => name);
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
              <AlertDialogTitle>{gt`Delete ${{ name: deleting.feature.name }}?`}</AlertDialogTitle>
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
