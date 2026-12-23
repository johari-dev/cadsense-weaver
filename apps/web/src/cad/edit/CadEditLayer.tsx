import type {
  CadDraft,
  CadDraftVersionSummary,
  OnshapeFeature,
  OnshapeFeatureId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { ListTreeIcon, Redo2Icon, TriangleAlertIcon, Undo2Icon, XIcon } from "lucide-react";
import { part, plural, T, useGT } from "gt-react";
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
import { CadFeatureCard, FeatureActions, IconButton } from "./CadFeatureCard";
import {
  dependentsOf,
  type DraftStep,
  draftOperations,
  type FeatureSize,
  repeatedFeatureIds,
  setSize,
  sizesOf,
  unknownVariable,
} from "./cadFeatures";
import { CadSizeField } from "./CadSizeField";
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
  /** False while a card covers the bottom of the model. */
  readonly toolbar: boolean;
  /** Measure, section and explode, placed in the toolbar. */
  readonly viewTools: ReactNode;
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
      readonly syncedAt: string;
    };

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
  const root = useRef<HTMLDivElement>(null);
  const [writer] = useState(() => new DraftWriter({ draft, history }));
  const [versions] = useState(() => new VersionCache());
  const [cardOpen, setCardOpen] = useState(false);
  const [lastSelection, setSelection] = useState<Selection | null>(null);
  const [deleting, setDeleting] = useState<Deleting | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  if (readOnly && deleting !== null) setDeleting(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands each saved draft to the queue of edits waiting for it
  useEffect(() => writer.show({ draft, history }), [writer, draft, history]);

  const { syncedAt } = draft.manifest;
  const selection =
    lastSelection?.from === "model" && lastSelection.syncedAt !== syncedAt ? null : lastSelection;
  const select = (next: Selection | null) => {
    setSelection(next);
    setNotice(null);
    if (next === null) viewer?.select([]);
    else viewer?.select([next.from === "model" ? next.pick.id : next.featureId]);
  };
  const onPick = useEffectEvent((pick: CadEditPick | null) => {
    select(
      pick === null
        ? null
        : { from: "model", pick, featureId: pick.featureIds?.[0] ?? null, syncedAt },
    );
  });
  const showSelection = useEffectEvent(() => {
    if (selection?.from === "list") viewer?.select([selection.featureId]);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to clicks on the model, which the viewer draws outside React
  useEffect(() => {
    const stop = viewer?.onSelect((pick) => onPick(pick));
    showSelection();
    return () => {
      stop?.();
      // Threads share one viewer, so whatever is lit up here would stay lit in the next one.
      viewer?.select([]);
      // The pick belongs to the model that is going away.
      setSelection((last) => (last?.from === "model" ? null : last));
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
  const editOrNotify = async (...input: Parameters<typeof edit>) => {
    setNotice(null);
    const problem = await edit(...input);
    // An earlier edit can finish after a later one was refused.
    if (problem !== null) setNotice(problem);
  };
  // A toast, because the field is gone and maybe this whole layer with it.
  const reportLost = (problem: string) =>
    void toastManager.add(stackedThreadToast({ type: "warning", title: problem }));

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
      const affected = [...found.dependents, ...found.unreadable];
      const known = new Set(
        accepted && [...accepted.dependents, ...accepted.unreadable].map((each) => each.featureId),
      );
      if (affected.every((each) => known.has(each.featureId))) {
        return [{ _tag: "delete-feature", featureId }];
      }
      setDeleting({ feature, ...found });
      return [];
    });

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
    const mac = isMacPlatform(navigator.platform);
    const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    const key = event.key.toLowerCase();
    const isRedo = (key === "z" && event.shiftKey) || (key === "y" && !mac && !event.shiftKey);
    if (!inside || readOnly || !mod || event.altKey || (key !== "z" && !isRedo)) return;
    event.preventDefault();
    if (isRedo) redo();
    else undo();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the undo keys, which land on the page's body after a click on the model
  useEffect(() => {
    const element = root.current;
    const page = element?.ownerDocument;
    if (!element || !page) return;
    const holds = (target: EventTarget | null) =>
      element.parentElement?.contains(target as Node | null) ?? false;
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
      onKeyDown(event, target === page.body ? clickedInside : holds(target));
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
    const before = findIn(draft.baseFeatures, feature.featureId);
    const repeated = repeatedFeatureIds(feature).flatMap(
      (id) => findIn(draft.workingFeatures, id) ?? [],
    );
    return (
      <>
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
        {before === undefined || draftOperations([before], [feature]).length === 0 ? null : (
          <Note>
            <T>The model still shows the old shape. It updates after Apply.</T>
          </Note>
        )}
      </>
    );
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
      {viewer !== null && selection?.from === "model" && selection.pick.kind === "face" ? (
        <ModelAnchor pick={selection.pick} viewer={viewer}>
          <PickedFace
            baseFeatures={draft.baseFeatures}
            feature={selected}
            makers={selection.pick.featureIds ?? []}
            onChoose={(featureId) => setSelection({ ...selection, featureId })}
            onShowFeatures={() => setCardOpen(true)}
            workingFeatures={draft.workingFeatures}
          >
            {selected === undefined ? null : actions(selected)}
          </PickedFace>
          {selected === undefined ? null : renderSizes(selected)}
        </ModelAnchor>
      ) : null}

      {cardOpen ? (
        <CadFeatureCard
          draft={draft}
          expanded={selection?.from === "list"}
          history={history}
          onClose={() => setCardOpen(false)}
          onRestore={(revision) => goTo(() => revision)}
          onSelect={(featureId: OnshapeFeatureId | null) =>
            select(featureId === null ? null : { from: "list", featureId })
          }
          readOnly={readOnly}
          readVersion={readVersion}
          renderDetails={(feature) => (
            <>
              {renderSizes(feature)}
              <div className="flex gap-0.5">{actions(feature)}</div>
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
        {props.toolbar ? (
          <div
            aria-label={gt`Model tools`}
            className="pointer-events-auto flex items-center gap-0.5 rounded-xl border bg-card/92 p-1 shadow-xl"
            role="toolbar"
          >
            {props.viewTools === null ? null : (
              <>
                {props.viewTools}
                <span className="mx-0.75 h-4 w-px bg-border" />
              </>
            )}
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

function Note(props: { readonly children: ReactNode }) {
  return (
    <p className="max-w-56 rounded-md bg-card/92 px-1.75 py-1 text-muted-foreground leading-snug">
      {props.children}
    </p>
  );
}

/** Names the feature that made the clicked face, or says that nobody knows. */
function PickedFace(props: {
  readonly baseFeatures: ReadonlyArray<OnshapeFeature>;
  readonly workingFeatures: ReadonlyArray<OnshapeFeature>;
  readonly makers: ReadonlyArray<string>;
  readonly feature: OnshapeFeature | undefined;
  readonly onChoose: (featureId: string) => void;
  readonly onShowFeatures: () => void;
  /** Actions for the feature. */
  readonly children: ReactNode;
}) {
  const { feature, makers } = props;
  const gt = useGT();
  const nameOf = (id: string) =>
    [...props.workingFeatures, ...props.baseFeatures].find(({ featureId }) => featureId === id)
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
      {props.children === null ? null : (
        <>
          <span className="mx-0.75 h-4 w-px bg-border" />
          {props.children}
        </>
      )}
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
