import type {
  CadAssemblyCheck,
  CadOtherPartsGone,
  CadBatch,
  CadBatchFailure,
  CadConflict,
  CadOtherTabs,
  CadLooksCheck,
  CadPieceMove,
  CadPlacedCheck,
  CadPlacing,
  CadDraft,
  CadFeatureProblem,
  CadShapeCheck,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  CircleDashedIcon,
  CircleIcon,
  CircleXIcon,
  Clock3Icon,
  GitMergeIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useId, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { InModelHeader } from "../CadToolRail";
import { CadSendButton, SendCount } from "./CadSendButton";
import { useWriteInChat } from "../edit/useAskInChat";
import { cn } from "../../lib/utils";
import { tickLiveDuration, tickTextContent } from "../../lib/tickTextContent";
import { textDirection } from "../../textDirection";
import { valueChanges } from "../edit/sharedSizes";
import { NO_MODEL, type RebuiltModel, useBatchChecks } from "../edit/useBatchChecks";
import type { InUse } from "./followAgent";
import { changeCount, conflictValue, fieldLabel, lengthUnit } from "./cadChanges";
import { CadChangeList } from "./CadChangeList";
import { CadConfirm } from "./CadConfirm";
import { cadFailureText, needsOnshapeOpened } from "./cadErrorText";
import {
  hasBranches,
  isCopyBehind,
  isMixedMerge,
  isSavedMeanwhile,
  isNewFailure,
  problemCauses,
  problemName,
} from "./cadStage";
import { type OpenEdits, OpenEditNote } from "./openEdits";
import { differs, ShapeDifference, useLargestPlace } from "./CadShapeCheck";
import { CadSyncButton, type SyncQuestion } from "./CadSyncButton";
import { OpenOnshapeButton, OpenTabInOnshape } from "./OpenOnshapeButton";
import { OtherAccount, useWrongAccount } from "./OtherAccount";
import { CAD_NOTE_CLASS, CAD_SURFACE_CLASS } from "./surface";
import { type CadActions, useIsMergeAsked } from "./useCadActions";

interface BatchCardProps {
  readonly batch: CadBatch;
  /** Null while it is not known, and when the batch is of another part than the draft. */
  readonly draft: CadDraft | null;
  /** A held comparison or milestone must never look like the draft being sent. */
  readonly hideDraftActions?: boolean;
  readonly isOfOtherPart: boolean;
  readonly syncing: boolean;
  readonly actions: CadActions;
  readonly onDismiss: () => void;
  readonly dismissed: boolean;
  readonly onAskBeforeSync: (question: SyncQuestion) => void;
  /** What is typed in the part beside this card. */
  readonly openEdits?: OpenEdits;
  /** Discards the batch as the user confirmed it, and then asks where else the part should go if wanted. */
  readonly onDiscard: (asked: CadBatch, asksForLink: boolean) => Promise<void>;
  /** There are edits to the working files that are not in the draft. */
  readonly unreadableEdits: boolean;
  /** What stands in the way of every action, such as being signed out. */
  readonly notices: ReactNode;
  /**
   * Where the lines go that come and go during a send, instead of into its own box. That is at the free end
   * of the notices, so that none of them pushes away what is there already.
   */
  readonly newsPlace?: HTMLElement | null | undefined;
  readonly rebuiltModel: RebuiltModel;
  /** A merge would leave copies of the part behind, on a robot in another document. */
  readonly leavesCopies?: boolean;
  /** Its new parts are on another robot than the one that is open. */
  readonly isOnOtherRobot?: boolean;
  /** Only beside the robot, which does not show the part as Onshape rebuilt it. */
  readonly onShowPart?: (() => void) | undefined;
  /** Only where the card is beside the robot, with its new parts as they are now. */
  readonly robot?:
    | {
        readonly placing: CadPlacing | null;
        /** All that others changed is marked on the model. */
        readonly showsChanges: boolean;
      }
    | undefined;
}

type StoppedFailure = Extract<CadBatchFailure, { readonly _tag: "stopped" }>;
type StopReason = StoppedFailure["reason"];
type RejectedStep = Extract<CadBatchFailure, { readonly _tag: "rejected" }>["step"];

function useFailureTitle() {
  const gt = useGT();
  const rejectedTitle = (step: RejectedStep): string => {
    switch (step) {
      case "create-branch":
        return gt`Onshape did not create the temporary branch`;
      case "variables":
        return gt`Onshape refused a new value`;
      case "operation":
        return gt`Onshape refused a change`;
      case "place":
        return gt`Onshape did not put the new parts in the assembly`;
      case "hold":
        return gt`Onshape did not hold a new part`;
      case "look":
        return gt`Onshape refused a part's name or color`;
      case "check":
        return gt`Onshape could not check the changes`;
      case "merge":
        return gt`Onshape refused the merge`;
      case "discard":
        return gt`Onshape did not delete the temporary branch`;
    }
  };
  const stoppedTitle = (reason: StopReason): string => {
    switch (reason) {
      case "rolled-back":
        return gt`Onshape's rollback bar is not at the end`;
      case "branch-missing":
        return gt`The temporary branch is gone`;
      case "branch-changed":
        return gt`The temporary branch was edited`;
      case "not-confirmed":
        return gt`Onshape has not confirmed the changes yet`;
      case "unexpected-result":
        return gt`Onshape's result does not match your draft`;
      case "picks-unreadable":
        return gt`Onshape left out part of its answer`;
      case "pick-missing":
        return gt`A pick no longer points to anything`;
      case "other-app":
        return gt`Another version of Weaver began this`;
      case "too-few-bar-moves":
        return gt`Too many new features between others at once`;
      case "assembly-missing":
        return gt`The assembly is gone from Onshape`;
      case "placed-part-gone":
        return gt`A new part is gone from Onshape`;
      case "placed-part-unclear":
        return gt`Weaver cannot tell which part to place`;
      case "already-placed":
        return gt`A new part is in the assembly already`;
      case "maybe-placed":
        return gt`A new part may be in the assembly already`;
      case "placed-twice":
        return gt`Two new parts are in the same place`;
      case "hold-target-gone":
        return gt`What a new part is held to is gone`;
    }
  };
  return (failure: CadBatchFailure): string => {
    switch (failure._tag) {
      case "rebuild-failed": {
        const { names, affected } = problemCauses(failure.problems);
        const [name] = names;
        // Also for changes Onshape refused, which never got as far as a rebuild.
        if (name === undefined) return gt`The changes do not work in Onshape`;
        const isOne = names.length === 1;
        if (affected === 0) {
          return isOne
            ? gt`${{ name }} does not work in Onshape`
            : gt`${{ count: names.length }} features do not work in Onshape`;
        }
        const more = gt`${plural(
          { count: affected },
          {
            one: part`${{ count: affected }} more feature affected`,
            other: part`${{ count: affected }} more features affected`,
          },
        )}`;
        return isOne
          ? gt`${{ name }} does not work in Onshape, ${{ more }}`
          : gt`${{ count: names.length }} problems, ${{ more }}`;
      }
      case "target-not-empty":
        return gt`The Part Studio is no longer empty`;
      case "other-part-studio":
        return failure.problems.length === 0
          ? gt`Weaver could not check ${{ name: failure.name }}`
          : gt`${{ name: failure.name }} would break in Onshape`;
      case "holds-change-others":
        return failure.isUnreadable
          ? gt`Weaver could not check what holds the new parts`
          : gt`Holding the new parts would change more of the assembly`;
      case "rejected":
        return rejectedTitle(failure.step);
      case "onshape":
        switch (failure.during) {
          case "applying":
            return gt`Could not send all changes`;
          case "checking":
            return gt`The changes could not be checked`;
          case "merging":
            return gt`This merge did not go through`;
        }
      // Unreachable: every step returns above.
      case "stopped":
        return stoppedTitle(failure.reason);
    }
  };
}

/** What happened, in one line. Also what a screen reader hears when the state changes. */
const showsSizeFailure = (batch: CadBatch) =>
  (batch.state._tag === "merged" && isAllInMain(batch)) ||
  (batch.state._tag === "discarded" && !batch.state.mayBeInMain);
function useBatchTitle() {
  const gt = useGT();
  const failureTitle = useFailureTitle();
  return (batch: CadBatch): string => {
    const { state } = batch;
    if (batch.brokenSizes && showsSizeFailure(batch)) return gt`Some features broke after Send`;
    switch (state._tag) {
      case "draft":
      case "applying":
      case "checking":
        return gt`Checking in Onshape`;
      case "conflicted":
        return gt`${plural(
          { count: state.conflicts.length },
          {
            one: part`${{ count: state.conflicts.length }} conflict with Onshape`,
            other: part`${{ count: state.conflicts.length }} conflicts with Onshape`,
          },
        )}`;
      case "ready-to-merge":
        // It goes on by itself.
        if (batch.agreed) return gt`Checking in Onshape`;
        return differs(state.shape) ? gt`Onshape's shape is different` : gt`Ready to merge`;
      case "merging":
        return gt`Merging into your main workspace`;
      case "merged-unverified":
        // Until it stops, nobody has to do anything.
        return batch.finishing ? gt`Checking your main workspace` : gt`Merged, not checked yet`;
      case "merged":
        return batch.agreed && isAllInMain(batch) ? gt`In Onshape` : gt`Merged`;
      case "merged-broken": {
        const [first, ...others] = state.problems.filter(isNewFailure);
        return first !== undefined && others.length === 0
          ? gt`Merged, but ${{ name: problemName(first) }} broke`
          : gt`Merged, but some features broke`;
      }
      case "failed":
        return failureTitle(state.failure);
      case "interrupted":
        return state.during === "merging"
          ? gt`Lost contact while merging`
          : gt`Lost contact while sending`;
      case "discarded":
        return state.mayBeInMain ? gt`Discarded, but check Onshape` : gt`Discarded`;
    }
  };
}

const TONES = {
  neutral: { color: "", Icon: null },
  checking: { color: "", Icon: Clock3Icon },
  success: { color: "text-success-foreground", Icon: CheckIcon },
  warning: { color: "text-warning-foreground", Icon: TriangleAlertIcon },
  error: { color: "text-destructive-foreground", Icon: CircleXIcon },
} as const;

/** An earlier merge may have landed. Shown whatever state the batch came back in. */
const MayBeInMain = () => (
  <T>
    Weaver could not confirm what became of an earlier merge. Some of these changes may already be
    in your main workspace.
  </T>
);

/** From the click on, because the server can wait for minutes before it says anything. */
const asMerging = (batch: CadBatch): CadBatch => ({ ...batch, state: { _tag: "merging" } });

/** For screen readers, how a batch stands whenever that changes. */
export function BatchAnnouncement(props: {
  readonly threadRef: ScopedThreadRef;
  readonly batch: CadBatch | null;
}) {
  const title = useBatchTitle();
  const isAsked = useIsMergeAsked(props.threadRef, props.batch);
  const batch = isAsked && props.batch ? asMerging(props.batch) : props.batch;
  return (
    <p role="status" className="sr-only">
      {batch === null ? null : title(batch)}
      {batch?.mayBeInMain && batch.state._tag !== "discarded" ? (
        <>
          . <MayBeInMain />
        </>
      ) : null}
    </p>
  );
}

function Card(props: {
  readonly batch: CadBatch;
  readonly tone?: keyof typeof TONES;
  /** Only the icon has the color of the tone. */
  readonly isTitlePlain?: boolean;
  readonly children: ReactNode;
  readonly buttons?: ReactNode;
}) {
  const { batch, tone = "neutral" } = props;
  const title = useBatchTitle()(batch);
  const { color, Icon } = TONES[tone];
  return (
    <section
      aria-label={title}
      // The user has to decide.
      data-cad-in-use={
        (batch.state._tag === "ready-to-merge" ? "picked" : undefined) satisfies InUse
      }
      className={cn(
        CAD_SURFACE_CLASS,
        "flex max-h-[min(26rem,100%)] w-full flex-col gap-1.5 px-3 py-2 @2xl:w-75",
      )}
    >
      <h3
        className={cn("flex items-start gap-1.5 text-sm font-medium", !props.isTitlePlain && color)}
      >
        {Icon ? <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", color)} /> : null}
        <span className="min-w-0 wrap-anywhere">{title}</span>
      </h3>
      <div className="flex min-h-0 flex-col gap-1.5 overflow-y-auto overscroll-contain text-muted-foreground">
        {/* A discarded batch says so in its own words. */}
        {batch.mayBeInMain && batch.state._tag !== "discarded" ? (
          <p className="text-warning-foreground">
            <MayBeInMain />
          </p>
        ) : null}
        {props.children}
        {"mergedInto" in batch.state && batch.agreed ? <SendNotes {...batch.agreed} /> : null}
      </div>
      {props.buttons ? (
        <div className="flex flex-wrap items-center gap-1.5">{props.buttons}</div>
      ) : null}
    </section>
  );
}

/**
 * Not "is unchanged": after a merge whose answer was lost, a batch can come back in any state while
 * nobody knows whether main has it.
 */
const MainUntouched = () => <T>This does not change your main workspace.</T>;

function Step(props: {
  readonly done: boolean;
  readonly now: boolean;
  readonly children: string;
  /** Under the text, for how far it is. */
  readonly bar?: ReactNode;
}) {
  const gt = useGT();
  const Icon = props.done ? CheckIcon : props.now ? CircleDashedIcon : CircleIcon;
  return (
    <li
      aria-current={props.now ? "step" : undefined}
      className={cn(
        "flex flex-wrap items-center gap-1.5",
        (props.done || props.now) && "text-foreground",
      )}
    >
      <Icon
        aria-hidden
        className={cn(
          "size-3.5 shrink-0",
          props.done ? "text-success" : props.now ? "text-info" : "text-muted-foreground",
        )}
      />
      {props.children}
      {props.done ? <span className="sr-only">{gt`Done`}</span> : null}
      {props.bar}
    </li>
  );
}

/** Fewer changes are sent before a bar could tell anything. */
const BAR_FROM = 20;

/** How many changes are on the branch. Values go first, all before the first operation. */
const sentCount = ({ state, plan }: CadBatch) => {
  const total = changeCount(plan);
  if (state._tag !== "applying") return state._tag === "checking" ? total : 0;
  const { appliedOperations } = state;
  if (plan.otherParts?.length) return appliedOperations + (plan.variableChanges?.length ?? 0);
  return appliedOperations === 0 ? 0 : appliedOperations + (total - plan.operations.length);
};

function ApplySteps({ batch }: { readonly batch: CadBatch }) {
  const gt = useGT();
  const { state, plan } = batch;
  const total = changeCount(plan);
  const branched = batch.branchWorkspaceId !== null;
  const checking = state._tag === "checking";
  const sent = sentCount(batch);
  return (
    <ol className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
      <Step done={branched} now={!branched}>{gt`Create a temporary branch`}</Step>
      <Step
        done={checking}
        now={branched && !checking}
        bar={
          state._tag === "applying" && total >= BAR_FROM ? (
            <div
              role="progressbar"
              aria-label={gt`Changes sent`}
              aria-valuemin={0}
              aria-valuemax={total}
              aria-valuenow={sent}
              className="ml-5.5 h-1 w-full overflow-hidden rounded-full bg-muted"
            >
              <div className="h-full bg-info" style={{ width: `${(sent / total) * 100}%` }} />
            </div>
          ) : null
        }
      >
        {total === 0 ? gt`Send changes` : gt`Send changes, ${{ sent }} of ${{ total }}`}
      </Step>
      <Step done={false} now={checking}>{gt`Rebuild every feature`}</Step>
      {plan.placed === undefined ? null : (
        <Step done={false} now={false}>
          {gt`${plural(
            { count: plan.placed.count },
            {
              one: part`Put ${{ count: plan.placed.count }} new part in the assembly`,
              other: part`Put ${{ count: plan.placed.count }} new parts in the assembly`,
            },
          )}`}
        </Step>
      )}
    </ol>
  );
}

const LIST_CLASS =
  "flex max-h-40 flex-col gap-1.5 overflow-y-auto overscroll-contain rounded-md wrap-anywhere outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function ProblemList({
  problems,
  hasOtherCause = false,
}: {
  readonly problems: ReadonlyArray<CadFeatureProblem>;
  /** The draft's own features need not be to blame: they are in main, or in another Part Studio. */
  readonly hasOtherCause?: boolean;
}) {
  const gt = useGT();
  if (problems.length === 0) return null;
  const { causes, names } = problemCauses(problems);
  return (
    <ul tabIndex={0} aria-label={gt`Features with problems`} className={LIST_CLASS}>
      {causes.map(({ cause, affected }) => (
        // Not by its id alone, because nothing rules out two entries for one feature.
        <li key={`${cause.featureId} ${cause.operationIndex}`}>
          <span className="font-medium text-foreground" dir={textDirection(cause.name)}>
            {problemName(cause)}
          </span>{" "}
          {/* Beside failures it must not look like one of the things to fix. */}
          {names.length > 0 && !cause.brokenBefore && !isNewFailure(cause) ? (
            <T>Only a warning.</T>
          ) : null}{" "}
          <ProblemReason problem={cause} hasOtherCause={hasOtherCause} />
          {affected.length === 0 ? null : (
            <details>
              <summary className="cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                {gt`${plural(
                  { count: affected.length },
                  {
                    one: part`${{ count: affected.length }} more broke because of it`,
                    other: part`${{ count: affected.length }} more broke because of it`,
                  },
                )}`}
                <span className="sr-only">: {problemName(cause)}</span>
              </summary>
              <ul className="flex flex-col gap-0.5 ps-4">
                {affected.map((problem) => (
                  <li key={`${problem.featureId} ${problem.operationIndex}`}>
                    <span className="text-foreground" dir={textDirection(problem.name)}>
                      {problemName(problem)}
                    </span>{" "}
                    {problem.reason}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </li>
      ))}
    </ul>
  );
}

function ProblemReason({
  problem,
  hasOtherCause,
}: {
  readonly problem: CadFeatureProblem;
  readonly hasOtherCause: boolean;
}) {
  if (problem.brokenBefore) return <T>Onshape already had this problem before this check.</T>;
  return (
    <>
      {problem.reason ?? <T>Onshape gave no reason.</T>}{" "}
      {/* On main it may as well be what someone else saved. Weaver's own warnings say what they know. */}
      {problem.operationIndex === null &&
      !hasOtherCause &&
      (problem.status !== "WARNING" || problem.reason === null) ? (
        <T>Another change in the draft caused it.</T>
      ) : null}
    </>
  );
}

const conflictName = ({ _tag, name }: CadConflict) =>
  _tag === "variable-value" ? `#${name}` : name;

function ConflictText({ conflict }: { readonly conflict: CadConflict }) {
  switch (conflict._tag) {
    case "edit-versus-delete":
      return conflict.deletedBy === "local" ? (
        <T>You deleted it, and it was edited in Onshape.</T>
      ) : (
        <T>You edited it, and it was deleted in Onshape.</T>
      );
    case "variable-value": {
      const { table, local, main } = conflict;
      return main === null ? (
        <T>
          You changed it in <Var>{table}</Var>, and it was deleted in Onshape.
        </T>
      ) : (
        <T>
          in <Var>{table}</Var> is <Var>{local}</Var> here and <Var>{main}</Var> in Onshape.
        </T>
      );
    }
    case "same-field": {
      const field = fieldLabel(conflict.field);
      const local = conflictValue(conflict.local);
      const main = conflictValue(conflict.main);
      return local === null || main === null ? (
        <T>
          Both sides changed <Var>{field}</Var>.
        </T>
      ) : (
        <T>
          <Var>{field}</Var> is <Var>{local}</Var> here and <Var>{main}</Var> in Onshape.
        </T>
      );
    }
  }
}

/** Writes the problem into the chat. The user still sends it. */
export function AskAgent(props: {
  readonly threadRef: ScopedThreadRef;
  readonly isOfOtherPart: boolean;
  readonly text: string;
}) {
  const write = useWriteInChat(props.threadRef);
  // The agent of this chat can only change the part that is open.
  if (write === null || props.isOfOtherPart) return null;
  return (
    <Button
      size="xs"
      variant="outline"
      onClick={() =>
        write((composer) => {
          // It would be the answer to what the agent asks just now.
          if (composer.getSendContext().answeringPendingUserInput) return false;
          const isAdded = composer.insertTextAtEnd(props.text, { ensureLeadingBoundary: true });
          if (isAdded) composer.focusAtEnd();
          return isAdded;
        })
      }
    >
      <T>Ask agent</T>
    </Button>
  );
}

/** Nothing can be sent while they are there, and only the agent of this chat works in those files. */
export function UnreadableEdits(props: {
  readonly threadRef: ScopedThreadRef;
  /** In the words of the server, which say what to do in which file. */
  readonly problem: string;
  readonly children?: ReactNode;
}) {
  const { problem } = props;
  const gt = useGT();
  return (
    <div className="flex flex-col items-start gap-2">
      <p>
        <T>
          Some edits to the working files could not be read, so they are not in the draft. Fix them
          before you send.
        </T>
      </p>
      <p className="wrap-anywhere text-muted-foreground">{problem}</p>
      <div className="flex flex-wrap gap-1.5">
        <AskAgent
          threadRef={props.threadRef}
          isOfOtherPart={false}
          text={gt`Weaver could not use some edits to the CAD working files. ${{ problem }}`}
        />
        {props.children}
      </div>
    </div>
  );
}

/** For the agent, which starts with the causes and need not look at the rest one by one. */
function useMoreBroke() {
  const gt = useGT();
  return (affected: number) =>
    affected === 0 ? [] : [gt`Other features that broke because of them: ${{ count: affected }}.`];
}

function DiscardButton(props: {
  readonly batch: CadBatch;
  readonly isOfOtherPart?: boolean;
  readonly actions: CadActions;
  readonly label: string;
  readonly onDiscard: BatchCardProps["onDiscard"];
  /** This is the way to another link, and the button to choose. */
  readonly asksForLink?: boolean;
}) {
  const gt = useGT();
  /** The batch as it was when the question was asked, which is what the user answers for. */
  const [asked, setAsked] = useState(props.batch);
  const [open, setOpen] = useState(false);
  const hasBranch = hasBranches(asked);
  const { state } = asked;
  const landed = "mergedInto" in state;
  const mayHaveLanded = state._tag === "interrupted" && state.during === "merging";
  return (
    <>
      <Button
        size="xs"
        variant={props.asksForLink ? "default" : "ghost-muted"}
        disabled={props.actions.pending !== null}
        onClick={() => {
          setAsked(props.batch);
          setOpen(true);
        }}
      >
        {props.label}
      </Button>
      <CadConfirm
        open={open}
        onOpenChange={setOpen}
        title={
          hasBranch && !mayHaveLanded
            ? gt`Delete the temporary branch?`
            : gt`Go back to your draft?`
        }
        description={[
          mayHaveLanded
            ? props.isOfOtherPart
              ? gt`Weaver first looks whether the merge reached Onshape. If it did, it stays there. If not, or if Weaver cannot tell, the temporary branch is deleted.`
              : gt`Weaver first looks whether the merge reached Onshape. If it did, it stays there. If not, or if Weaver cannot tell, the temporary branch is deleted and your draft keeps its changes.`
            : landed
              ? gt`This does not undo the merge. The branch may still have your version of every change, so compare them first if something looks wrong.`
              : props.isOfOtherPart
                ? gt`This does not change your main workspace.`
                : gt`Your draft keeps its changes, so you can edit them and send again. This does not change your main workspace.`,
          ...(props.isOfOtherPart && hasBranch && !landed
            ? [gt`The branch may have the only copy of these changes.`]
            : []),
          // The server may know that someone edited it. The panel does not, so it always says so.
          ...(hasBranch
            ? [gt`Edits made on the temporary branch in Onshape are deleted with it.`]
            : []),
        ].join(" ")}
        confirmLabel={hasBranch && !mayHaveLanded ? gt`Delete branch` : gt`Go back`}
        variant={hasBranch ? "destructive" : "default"}
        onConfirm={() => void props.onDiscard(asked, props.asksForLink === true)}
      />
    </>
  );
}

const hasNewerChanges = (batch: CadBatch, draft: CadDraft | null) =>
  draft !== null && draft.revision !== batch.plan.draftRevision;

/** The new parts were moved, added or taken back since. Only known beside the robot. */
const hasNewerPlaces = ({ batch, robot }: Pick<BatchCardProps, "batch" | "robot">) =>
  batch.plan.placed !== undefined &&
  robot?.placing != null &&
  robot.placing.revision !== batch.plan.placed.revision;

const NewerChanges = ({ batch, draft }: Pick<BatchCardProps, "batch" | "draft">) =>
  hasNewerChanges(batch, draft) ? (
    <p>
      <T>Your newer changes stay in the draft.</T>
    </p>
  ) : null;

/** A batch is fixed when the user sends it, while an agent or another window can still edit the draft. */
const LaterEdits = ({ batch, draft }: Pick<BatchCardProps, "batch" | "draft">) =>
  hasNewerChanges(batch, draft) ? (
    <NewerChanges batch={batch} draft={draft} />
  ) : (
    <p>
      <T>Edits made to the draft now will not be part of this.</T>
    </p>
  );

const isOnNewerMain = ({ checkedAgainst, plan }: CadBatch) =>
  checkedAgainst !== null && checkedAgainst !== plan.source.microversionId;

/** For failures that can come before any change is sent, so it does not say the changes are on it. */
const OnNewerMain = ({ batch }: Pick<BatchCardProps, "batch">) =>
  isOnNewerMain(batch) ? (
    <p className="text-foreground">
      <T>Onshape has changed since you last synced.</T>
    </p>
  ) : null;

/** A draft from before someone else's edits may not show why the changes fail on top of them. */
const FailedOnNewerMain = ({ batch }: Pick<BatchCardProps, "batch">) =>
  isOnNewerMain(batch) ? (
    <p className="text-foreground">
      <T>
        Onshape has changed since you last synced, and your changes were put on a newer version.
      </T>
    </p>
  ) : null;

/** Also what the user sees when a merge starts the check over, because someone saved to main. */
const BuiltOnNewerMain = ({
  batch,
  className = "text-foreground",
}: Pick<BatchCardProps, "batch"> & { readonly className?: string }) =>
  !isOnNewerMain(batch) ? null : (
    <p className={className}>
      <T>
        Onshape has changed since you last synced, so your changes were put on a newer version. Look
        it over before you merge.
      </T>
    </p>
  );

/** The sync after a merge carries them over, or else leaves the draft as it is. See `afterMerge`. */
const NewerLeftOut = () => <T>Your newer changes stay in the draft.</T>;

/** Merging is held back until the user could have seen the model and what is wrong with it. */
/** Then the first line says already that others were in the document. */
const isAboutOthers = ({ asks }: CadBatch) =>
  asks?.reason === "others-changed" || asks?.reason === "same-look";

/** Then the first line says already that nobody could compare the shape. */
const saysNotCompared = ({ asks }: CadBatch) =>
  asks?.reason === "others-changed" && asks.names.length === 0;

/** After a click that was to merge as well: the one reason why it did not, before anything else. */
function WhyItWaits({
  batch,
  rebuiltModel,
  onShowPart,
}: Pick<BatchCardProps, "batch" | "rebuiltModel" | "onShowPart">) {
  const gt = useGT();
  const listed = useListed();
  if (batch.asks === undefined) return null;
  const { reason, names } = batch.asks;
  const text = () => {
    switch (reason) {
      // The title and what follows say it already.
      case "shape-differs":
      case "parts-gone":
        return null;
      case "others-changed":
        return names.length === 0
          ? gt`Somebody changed this document since your last sync, and nobody could compare the shape. Look if it is right, then send it.`
          : gt`Somebody changed ${{ names: listed(names) }} in this Part Studio since your last sync. Look if both are right together, then send it.`;
      case "same-look":
        return gt`This waits for you because somebody was in this document since your last sync and may have named the same part.`;
      case "assembly":
        return gt`This waits for you because an assembly may lose a part.`;
      case "hole":
        return gt`This waits for you because nobody could compare where the new hole landed.`;
      case "feature":
        return gt`This waits for you because a feature has a problem.`;
      case "robot":
        return gt`This waits for you because something else in the assembly changed.`;
      case "placed-part":
        return gt`This waits for you because a new part may look different in Onshape.`;
      case "look":
        return gt`Weaver could not verify all the names and colors.`;
      case "other-tabs":
        // AlsoChanges names the affected tabs and the problem below.
        return null;
      case "branch":
        return gt`This waits for you because somebody else may have worked on the temporary branch.`;
      case "earlier-merge":
        return gt`This waits for you because nobody knows what became of an earlier merge.`;
      case "main-keeps-moving":
        return gt`This waits for you because others keep changing the document while Weaver checks.`;
      case "places-changed":
        return gt`This waits for you because the new parts were moved after your click.`;
      case "unknown":
        return gt`This waits for you because Weaver could not finish it by itself.`;
    }
  };
  const line = text();
  if (line === null) return null;
  return (
    <>
      <p className="font-medium text-foreground">{line}</p>
      {reason !== "others-changed" || rebuiltModel !== NO_MODEL ? null : onShowPart ? (
        <Button size="xs" variant="outline" className="self-start" onClick={onShowPart}>
          <T>Show the part</T>
        </Button>
      ) : (
        <p>
          <T>The rebuilt model is not here, so look at the temporary branch in Onshape.</T>
        </p>
      )}
    </>
  );
}

const Merging = ({ batch, draft, notices }: BatchCardProps) => (
  <Card batch={batch}>
    <p>
      <T>This cannot be cancelled.</T>
    </p>
    <NewerChanges batch={batch} draft={draft} />
    {notices}
  </Card>
);

/** What needs a look is in plain sight. What only went as it should is one click away. */
function ReadyToMerge(
  props: BatchCardProps & {
    readonly problems: ReadonlyArray<CadFeatureProblem>;
    readonly assemblies: CadAssemblyCheck | undefined;
    readonly otherPartsGone: CadOtherPartsGone | undefined;
    readonly alsoChanges: CadOtherTabs | undefined;
    readonly placed: CadPlacedCheck | undefined;
    readonly shape: CadShapeCheck | undefined;
    readonly looks: CadLooksCheck | undefined;
  },
) {
  const { batch, draft, problems, shape, alsoChanges } = props;
  const gt = useGT();
  const { finished, warning } = useBatchChecks(batch, props.rebuiltModel);
  const largest = useLargestPlace();
  const unit = lengthUnit(draft?.workingFeatures ?? []);
  const another = differs(shape) ? shape : null;
  const listed = useListed();
  const [showsDetails, setShowsDetails] = useState(false);
  // In here, so that the checks of the model and the open list are still there if the merge is refused.
  if (useIsMergeAsked(props.actions.threadRef, batch))
    return <Merging {...props} batch={asMerging(batch)} />;
  return (
    <Card
      isTitlePlain
      tone={
        another ||
        batch.asks ||
        (props.isOnOtherRobot && batch.plan.placed) ||
        hasNewerPlaces(props) ||
        warning !== null ||
        props.leavesCopies ||
        props.looks?.missing.length ||
        props.otherPartsGone ||
        props.assemblies?.lostParts.length ||
        props.assemblies?.isComplete === false ||
        alsoChanges?.notChecked.length ||
        alsoChanges?.warnings?.length ||
        props.placed?.maybeDifferent.length ||
        props.placed?.changedSinceSync.length ||
        props.placed?.held?.moved.length ||
        props.placed?.alsoChanged.length ||
        (props.placed && (props.placed.held?.count ?? 0) < props.placed.count) ||
        shape?._tag === "not-compared" ||
        isOnNewerMain(batch) ||
        problems.length > 0 ||
        batch.mayBeInMain
          ? "warning"
          : "success"
      }
      batch={batch}
      buttons={
        <>
          {another && !props.leavesCopies ? (
            <AskAgent
              threadRef={props.actions.threadRef}
              isOfOtherPart={props.isOfOtherPart}
              text={[
                gt`Onshape built another shape than the preview.`,
                largest(another, unit),
                gt`Look at the differences with cad_check, find out why, and fix the draft.`,
              ]
                .filter((line) => line !== null)
                .join(" ")}
            />
          ) : null}
          {props.leavesCopies ? (
            <DiscardButton
              batch={batch}
              actions={props.actions}
              onDiscard={props.onDiscard}
              label={gt`Use another link`}
              asksForLink
            />
          ) : (
            <MergeButton
              key={batch.checkedBranch}
              {...props}
              canMerge={finished}
              isAnotherShape={another !== null}
            />
          )}
          <DiscardButton
            batch={batch}
            actions={props.actions}
            onDiscard={props.onDiscard}
            label={gt`Discard`}
          />
        </>
      }
    >
      {props.isOnOtherRobot && batch.plan.placed ? (
        <p className="font-medium text-warning-foreground">
          {gt`This is for ${{ name: batch.plan.placed.assembly }}, not for the assembly you have open.`}
        </p>
      ) : null}
      <WhyItWaits {...props} />
      {another ? (
        <>
          <p>
            {gt`Everyone who can open this document will see these changes.`}{" "}
            <T>They will get the shape that Onshape built, which differs from your preview.</T>
          </p>
          <ShapeDifference
            shape={another}
            unit={unit}
            isMarked={props.rebuiltModel !== null && props.rebuiltModel !== NO_MODEL}
          />
        </>
      ) : null}
      {shape?._tag === "not-compared" && !saysNotCompared(batch) ? (
        <p className="text-warning-foreground">
          <T>Weaver could not compare the shape. Look at the model.</T>
        </p>
      ) : null}
      {problems.length === 0 ? null : (
        <p className="text-warning-foreground">
          {problems.some(({ brokenBefore }) => !brokenBefore) ? (
            <T>Some features have warnings. Look at them before you merge.</T>
          ) : (
            <T>Your changes caused no new errors in this Part Studio.</T>
          )}
        </p>
      )}
      <ProblemList problems={problems} />
      {props.leavesCopies ? (
        <p className="text-warning-foreground">
          <T>
            Copies of this part are in an assembly of another document. A merge here would leave
            them behind.
          </T>
        </p>
      ) : null}
      {isAboutOthers(batch) ? null : (
        <BuiltOnNewerMain batch={batch} className="text-warning-foreground" />
      )}
      {finished || props.leavesCopies ? null : (
        <p role="status">
          <T>You can merge once the rebuilt model has loaded and been checked.</T>
        </p>
      )}
      {warning}
      {props.otherPartsGone ? <OtherPartsWarning {...props.otherPartsGone} /> : null}
      {props.assemblies ? <AssemblyWarning {...props.assemblies} /> : null}
      {alsoChanges?.warnings?.length ? (
        <p className="text-warning-foreground">
          {gt`New warnings in ${{ names: listed(alsoChanges.warnings) }}.`}
        </p>
      ) : null}
      {alsoChanges?.notChecked.length ? (
        <p className="text-warning-foreground">
          {gt`Not checked: ${{ names: listed(alsoChanges.notChecked) }}.`}
        </p>
      ) : null}
      {batch.plan.placed === undefined ? null : (
        <p>
          {gt`${plural(
            { count: batch.plan.placed.count },
            {
              one: part`${{ count: batch.plan.placed.count }} new part goes on ${{ robot: batch.plan.placed.assembly }}.`,
              other: part`${{ count: batch.plan.placed.count }} new parts go on ${{ robot: batch.plan.placed.assembly }}.`,
            },
          )}`}
        </p>
      )}
      {props.placed ? (
        <PlacedWarnings {...props.placed} showsChanges={props.robot?.showsChanges === true} />
      ) : null}
      {props.looks === undefined || props.looks.missing.length === 0 ? null : (
        <p className="text-warning-foreground">
          {gt`Onshape's rebuild has no part for this name or color, or Weaver could not tell which: ${{ names: listed(props.looks.missing.map(({ name }) => name)) }}. A merge leaves it out.`}
        </p>
      )}
      {hasNewerPlaces(props) ? (
        <p className="text-warning-foreground">
          <T>
            The new parts changed after this check. Merging sends them as they were, and only while
            those are still in their places. To send them as they are now, discard and send again.
          </T>
        </p>
      ) : null}
      <NewerChanges batch={batch} draft={draft} />
      <CheckDetails {...props} isOpen={showsDetails} onOpenChange={setShowsDetails} />
      {props.notices}
    </Card>
  );
}

/** What a merge does to the robot besides putting the new parts where the user wants them. */
function PlacedWarnings({
  count,
  changedSinceSync,
  alsoChanged,
  maybeDifferent,
  held,
  showsChanges,
}: CadPlacedCheck & { readonly showsChanges: boolean }) {
  const gt = useGT();
  const listed = useListed();
  const namesOf = (changes: typeof alsoChanged) => listed(changes.map(({ name }) => name));
  const moved = held?.moved ?? [];
  const gone = changedSinceSync.filter(({ change }) => change === "gone");
  const changed = changedSinceSync.filter(({ change }) => change !== "gone");
  return (
    <>
      {alsoChanged.length === 0 ? null : (
        <p className="text-warning-foreground">
          {gt`This also changes ${{ names: namesOf(alsoChanged) }} in the assembly.`}
        </p>
      )}
      {moved.length === 0 ? null : (
        <p className="text-warning-foreground">
          {gt`This also moves ${{ names: moved.map((one) => `${one.name} (${wordsOfMove(one)})`).join(", ") }}.`}
        </p>
      )}
      {maybeDifferent.length === 0 ? null : (
        <p className="text-warning-foreground">
          {gt`${{ names: listed(maybeDifferent) }} may look different in Onshape than in the assembly here. Look at the rebuilt part before you merge.`}
        </p>
      )}
      {changedSinceSync.length === 0 ? null : (
        <p className="text-warning-foreground">
          {[
            changed.length === 0
              ? null
              : gt`Somebody changed ${{ names: namesOf(changed) }} in the assembly since your last sync.`,
            changed.length === 0 || !showsChanges ? null : gt`What changed is orange now.`,
            gone.length === 0
              ? null
              : gt`Somebody took ${{ names: namesOf(gone) }} out of the assembly since your last sync.`,
            gt`Look if yours still fit.`,
          ]
            .filter((line) => line !== null)
            .join(" ")}
        </p>
      )}
      {(held?.count ?? 0) < count ? (
        <p className="text-warning-foreground">
          <HowHeld count={count} held={held?.count} />
        </p>
      ) : null}
    </>
  );
}

/** Each of the new parts was compared, and so was everything else on the robot. */
function PlacedFacts({ count, others, alsoChanged, held }: CadPlacedCheck) {
  const gt = useGT();
  return (
    <>
      <p>
        {gt`${plural(
          { count },
          {
            one: part`The new part is where you placed it.`,
            other: part`The ${{ count }} new parts are where you placed them.`,
          },
        )}`}{" "}
        {alsoChanged.length > 0 || held?.moved.length
          ? null
          : gt`${plural(
              { count: others },
              {
                one: part`The other part is as in main.`,
                other: part`The other ${{ count: others }} parts are as in main.`,
              },
            )}`}
      </p>
      {(held?.count ?? 0) < count ? null : (
        <p>
          <HowHeld count={count} held={held?.count} />
        </p>
      )}
    </>
  );
}

/** The smallest that is written out. Less than that is still said to have moved, and far less is rounding. */
const LEAST = 0.001;
const ROUNDING = 0.0001;
const wordsOfMove = ({ millimeters, degrees }: CadPieceMove) => {
  const inWords = (value: number, unit: string) =>
    value <= ROUNDING
      ? []
      : value < LEAST
        ? `< ${LEAST}${unit}`
        : `${Number(value.toFixed(3))}${unit}`;
  return [inWords(millimeters, " mm"), inWords(degrees, "°")].flat().join(", ");
};

function HowHeld({
  count,
  held = 0,
}: {
  readonly count: number;
  readonly held?: number | undefined;
}) {
  const gt = useGT();
  if (held === 0) return <LooseParts count={count} />;
  const words =
    held < count
      ? gt`${{ held }} of the ${{ count }} new parts are held together with the part chosen for them, as a group. The others are loose.`
      : count === 1
        ? gt`The new part is held together with the part chosen for it, as a group.`
        : gt`Each new part is held together with the part chosen for it, as a group.`;
  return (
    <SharedTooltipTrigger
      label={gt`Weaver compared all other parts and mates. Onshape does not say whether mates inside modules still work.`}
      render={
        <span tabIndex={0} className="cursor-help underline decoration-dotted underline-offset-2">
          {words}
        </span>
      }
    />
  );
}

const LooseParts = ({ count }: { readonly count: number }) =>
  count === 1 ? (
    <T>The new part is loose. Hold it with mates in Onshape.</T>
  ) : (
    <T>The new parts are loose. Hold them with mates in Onshape.</T>
  );

/** A shared table can reach every tab of the document. */
const MOST_NAMES = 4;
function useListed() {
  const gt = useGT();
  return (names: ReadonlyArray<string>) => {
    const shown = names.slice(0, MOST_NAMES).join(", ");
    const more = names.length - MOST_NAMES;
    return more <= 0 ? shown : gt`${{ names: shown }} and ${{ count: more }} more`;
  };
}

/** The other Part Studios that change with the merge, because they use the same Variable Studio. */
function AlsoChanges({ partStudios, warnings, assemblies = [] }: CadOtherTabs) {
  const gt = useGT();
  const listed = useListed();
  return (
    <>
      {partStudios.length === 0 ? null : (
        <p>
          <span className="font-medium text-foreground">
            {gt`Also changes ${{ names: listed(partStudios) }}.`}
          </span>{" "}
          {warnings?.length ? null : (
            <T>That caused no new errors there, but Weaver does not show it.</T>
          )}
        </p>
      )}
      {assemblies.length === 0 ? null : (
        <p>{gt`Weaver did not check ${{ names: listed(assemblies) }} in detail.`}</p>
      )}
    </>
  );
}

/** What went as it should, and all that is merged. */
function CheckDetails(
  props: Parameters<typeof ReadyToMerge>[0] & {
    readonly isOpen: boolean;
    readonly onOpenChange: (isOpen: boolean) => void;
  },
) {
  const { batch, draft, alsoChanges } = props;
  const gt = useGT();
  const tabs = alsoChanges?.partStudios.length ?? 0;
  const unchecked = alsoChanges?.assemblies?.length ?? 0;
  // Nothing to decide, but the closed line must not sound as if all had been checked.
  const limits =
    unchecked === 0
      ? null
      : gt`${plural(
          { count: unchecked },
          {
            one: part`${{ count: unchecked }} assembly not checked in detail`,
            other: part`${{ count: unchecked }} assemblies not checked in detail`,
          },
        )}`;
  const partLooks = mergedLooks(batch);
  const { operations, variableChanges = [] } = batch.plan;
  const hasChanges = changeCount({ ...batch.plan, partLooks }) > 0;
  return (
    <details open={props.isOpen} onToggle={(event) => props.onOpenChange(event.currentTarget.open)}>
      <summary className="flex cursor-pointer list-none items-start gap-1.5 rounded-md px-1.5 py-1 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <ChevronDownIcon
          aria-hidden
          className={cn("mt-px size-3.5 shrink-0", !props.isOpen && "-rotate-90")}
        />
        <span className="min-w-0">
          {tabs === 0 && limits}
          {tabs > 0
            ? gt`${plural(
                { count: tabs },
                {
                  one: part`Also changes ${{ count: tabs }} other tab`,
                  other: part`Also changes ${{ count: tabs }} other tabs`,
                },
              )}`
            : limits
              ? null
              : hasChanges
                ? gt`Changes`
                : gt`Details`}
          {tabs > 0 && limits ? `, ${limits}` : null}
        </span>
      </summary>
      <div className="flex flex-col gap-1.5 pt-1.5 ps-6.5">
        {alsoChanges ? <AlsoChanges {...alsoChanges} /> : null}
        {props.placed ? <PlacedFacts {...props.placed} /> : null}
        {props.problems.length > 0 ? null : (
          <p>
            <T>Every feature rebuilt on the temporary branch.</T>{" "}
            {props.shape?._tag === "same" ? (
              <T>Onshape built the same shape as this computer did.</T>
            ) : null}
          </p>
        )}
        {hasChanges ? (
          <CadChangeList
            otherParts={batch.plan.otherParts}
            operations={operations}
            baseFeatures={draft?.baseFeatures ?? []}
            values={valueChanges(draft?.variableStudios ?? [], variableChanges)}
            looks={partLooks}
          />
        ) : null}
      </div>
    </details>
  );
}

/** A deletion goes by position, so Onshape can take another part than the one that was picked here. */
function OtherPartsWarning({ names, uncheckedCount, fewer }: CadOtherPartsGone) {
  const gt = useGT();
  const listed = useListed();
  const shown = listed(names.slice(0, 3));
  const count = names.length - 3;
  if (names.length === 0 && uncheckedCount === null)
    return (
      <p className="text-warning-foreground">
        <T>Check that only the parts you deleted are gone. Weaver could not check it.</T>
      </p>
    );
  return (
    <div
      role="note"
      className="flex items-start gap-2 rounded-md border border-warning/32 bg-warning-surface px-2.5 py-2"
    >
      <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
      <div className="min-w-0 wrap-anywhere">
        {names.length === 0 ? null : fewer ? (
          <p className="text-foreground">
            {gt`Onshape has fewer parts after these changes. Gone: ${{ names: listed(names) }}.`}
          </p>
        ) : (
          <p className="text-foreground">
            {count > 0
              ? gt`These changes also remove parts you did not delete: ${{ names: shown }} and ${{ count }} more.`
              : gt`These changes also remove parts you did not delete: ${{ names: shown }}.`}
          </p>
        )}
        {uncheckedCount === null ? (
          <p className="text-foreground">
            <T>Weaver could not check that only the parts you deleted are gone.</T>
          </p>
        ) : uncheckedCount > 0 && fewer ? (
          <p className="text-foreground">
            {gt`${plural(
              { count: uncheckedCount },
              {
                one: part`Onshape has ${{ count: uncheckedCount }} fewer part after these changes. Weaver cannot tell which one is gone.`,
                other: part`Onshape has ${{ count: uncheckedCount }} fewer parts after these changes. Weaver cannot tell which ones are gone.`,
              },
            )}`}
          </p>
        ) : uncheckedCount > 0 ? (
          <p className="text-foreground">
            {gt`${plural(
              { count: uncheckedCount },
              {
                one: part`${{ count: uncheckedCount }} part that your draft still shows may be missing in Onshape. Weaver cannot tell which one.`,
                other: part`${{ count: uncheckedCount }} parts that your draft still shows may be missing in Onshape. Weaver cannot tell which ones.`,
              },
            )}`}
          </p>
        ) : null}
        <p>
          <T>Look at the model before you merge, or discard this.</T>
        </p>
      </div>
    </div>
  );
}

/** Only a warning, because deleting a part can be just what the user wants. */
function AssemblyWarning({ lostParts, isComplete }: CadAssemblyCheck) {
  const gt = useGT();
  const [first, ...others] = lostParts;
  return (
    <>
      {first === undefined ? null : (
        <div
          role="note"
          className="flex items-start gap-2 rounded-md border border-warning/32 bg-warning-surface px-2.5 py-2"
        >
          <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <div className="min-w-0 wrap-anywhere">
            <p className="text-foreground">
              {others.length === 0
                ? gt`${{ assembly: first.assembly }} loses a part.`
                : gt`These changes leave copies in assemblies without a part.`}
            </p>
            {lostParts.map(({ assembly, copies, ...lost }, index) => {
              const name = lost.part ?? gt`a part without a name`;
              return (
                // oxlint-disable-next-line react/no-array-index-key -- names can repeat, and the list never changes under a check
                <p key={index}>
                  {gt`${plural(
                    { count: copies },
                    {
                      one: part`Your changes remove ${{ name }}. Its copy in ${{ assembly }} stays there without a part.`,
                      other: part`Your changes remove ${{ name }}. Its ${{ count: copies }} copies in ${{ assembly }} stay there without a part.`,
                    },
                  )}`}
                </p>
              );
            })}
          </div>
        </div>
      )}
      {isComplete ? null : (
        <p className="text-warning-foreground">
          <T>Weaver could not check every assembly for lost parts.</T>
        </p>
      )}
    </>
  );
}

function MergeButton(
  props: BatchCardProps & {
    readonly canMerge: boolean;
    /** The user did not see this shape before, so they choose it knowingly. */
    readonly isAnotherShape: boolean;
  },
) {
  const { batch, draft, actions, isAnotherShape } = props;
  const gt = useGT();
  const count = changeCount({ ...batch.plan, partLooks: mergedLooks(batch) });
  // A field saved by this click may be ahead of the draft the panel knows about.
  const [savedRevision, setSavedRevision] = useState<number | null>(null);
  const waiting = savedRevision !== null && draft !== null && draft.revision < savedRevision;
  const placed = batch.plan.placed?.count ?? 0;
  // The user has said yes once and reads on this card what others did, so this is the second one.
  const isAnswered =
    batch.asks?.reason === "others-changed" &&
    !isAnotherShape &&
    !props.isOnOtherRobot &&
    batch.mayBeInMain !== true &&
    !hasNewerChanges(batch, draft);
  const label = isAnswered
    ? gt`Send and merge`
    : placed === 0
      ? gt`${plural(
          { count },
          {
            one: part`Merge ${{ count }} change`,
            other: part`Merge ${{ count }} changes`,
          },
        )}`
      : count === 0
        ? gt`${plural(
            { count: placed },
            {
              one: part`Merge ${{ count: placed }} new part`,
              other: part`Merge ${{ count: placed }} new parts`,
            },
          )}`
        : gt`Merge all`;
  return (
    <>
      <Button
        size="xs"
        variant={isAnotherShape ? "outline" : "default"}
        disabled={
          waiting || props.openEdits?.isSettling || !props.canMerge || actions.pending !== null
        }
        onClick={async () => {
          if (draft !== null && props.openEdits !== undefined) {
            const revision = await props.openEdits.settle(draft.revision);
            if (revision === null) return;
            // The newer size was not in the branch the user reviewed.
            if (revision !== draft.revision) return setSavedRevision(revision);
          }
          void actions.merge(batch);
        }}
      >
        <GitMergeIcon aria-hidden />
        {isAnotherShape ? gt`Merge anyway` : label}
      </Button>
      {props.openEdits?.isStopped ? <OpenEditNote className="text-warning-foreground" /> : null}
      {waiting && !hasNewerChanges(batch, draft) ? (
        <p className="text-warning-foreground">
          <NewerLeftOut />
        </p>
      ) : null}
    </>
  );
}

function mergedLooks(batch: CadBatch) {
  const { partLooks: wanted = [] } = batch.plan;
  const { missing = [] } = (batch.state._tag === "ready-to-merge" && batch.state.looks) || {};
  // Those that reach no part are not merged either.
  return wanted.filter(
    ({ madeBy, nth }) => !missing.some((one) => one.madeBy === madeBy && one.nth === nth),
  );
}

/** Continues a batch that was cut off. Only possible while the draft is still the one it was made from. */
function ResumeButton(props: BatchCardProps & { readonly label: string }) {
  const { batch, draft, actions } = props;
  if (draft?.revision !== batch.plan.draftRevision || hasNewerPlaces(props)) return null;
  return (
    <Button
      size="xs"
      disabled={props.openEdits?.isSettling || actions.pending !== null}
      onClick={async () => {
        // An undo can still be on its way, and then this is not what the user wants to send any more.
        if (!props.openEdits) return void actions.resume(batch);
        await props.openEdits.settle(draft.revision, async (revision) => {
          if (revision === batch.plan.draftRevision) await actions.resume(batch);
        });
      }}
    >
      {props.label}
    </Button>
  );
}

/** Finds out what became of a merge. The server only reads Onshape for it and never merges twice. */
function CheckMergeButton({ batch, actions }: Pick<BatchCardProps, "batch" | "actions">) {
  return (
    <Button
      size="xs"
      disabled={actions.pending !== null}
      onClick={() => void actions.checkMerge(batch.batchId)}
    >
      <T>Check what happened</T>
    </Button>
  );
}

/** After a merge: catch the local copy up, clear away the branch, or put the card away. */
function AfterMergeButtons(props: BatchCardProps & { readonly readingDetails?: boolean }) {
  const { batch, draft, syncing, actions, onDismiss } = props;
  const gt = useGT();
  // The confirmation belongs to the verified merge, even if refreshing the assembly takes longer.
  if (
    props.readingDetails === false &&
    !batch.agreed?.missingLooks?.length &&
    (batch.finishing || (!isCopyBehind(batch, draft) && !hasBranches(batch)))
  )
    return batch.queuedRevision === undefined ? (
      <ClearSuccess onDismiss={onDismiss} delay={4000} />
    ) : null;
  // It syncs and deletes by itself. Whoever did it too would only throw away what is being read.
  if (batch.finishing)
    return (
      <p className="flex min-h-6 items-center gap-1.5 text-muted-foreground">
        <CircleDashedIcon aria-hidden className="size-3.5 shrink-0 text-info" />
        {gt`Updating the panel`}
      </p>
    );
  if (draft !== null && isCopyBehind(batch, draft)) {
    return (
      <CadSyncButton
        draft={draft}
        syncing={syncing}
        actions={actions}
        syncedAt={null}
        merged={{
          revision: batch.plan.draftRevision,
          mixed: isMixedMerge(batch) || ("lacksLooks" in batch.state && batch.state.lacksLooks),
          savedMeanwhile: isSavedMeanwhile(batch),
        }}
        unreadableEdits={props.unreadableEdits}
        onAsk={props.onAskBeforeSync}
      />
    );
  }
  if (hasBranches(batch)) {
    return (
      <DiscardButton
        batch={batch}
        actions={actions}
        onDiscard={props.onDiscard}
        label={gt`Delete temporary branch`}
      />
    );
  }
  // A skipped name or color is unsent work. Its only notice must stay until the user sees it.
  if (batch.state._tag === "merged" && isAllInMain(batch) && !batch.agreed?.missingLooks?.length) {
    if (props.readingDetails || batch.queuedRevision !== undefined) return null;
    const { alsoChanges, stillFailing, isShapeUnsure } = batch.agreed ?? {};
    const hasNotes = batch.plan.placed || alsoChanges || stillFailing || isShapeUnsure;
    return (
      <ClearSuccess key={batch.batchId} onDismiss={onDismiss} delay={hasNotes ? 8000 : 4000} />
    );
  }
  return (
    <Button size="xs" variant="outline" onClick={onDismiss}>
      <T>Done</T>
    </Button>
  );
}

/** Clear only the confirmation. A stale draft or leftover branch still needs its controls. */
function ClearSuccess({
  onDismiss,
  delay,
}: {
  readonly onDismiss: () => void;
  readonly delay: number;
}) {
  const dismiss = useEffectEvent(onDismiss);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel the timer if this result leaves the panel
  useEffect(() => {
    const timer = window.setTimeout(() => dismiss(), delay);
    return () => window.clearTimeout(timer);
  }, [delay]);
  return null;
}

const CannotContinue = (props: Pick<BatchCardProps, "batch" | "draft" | "robot">) =>
  hasNewerChanges(props.batch, props.draft) ? (
    <p>
      <T>The draft has changed since, so this cannot continue. Go back to it and send again.</T>
    </p>
  ) : hasNewerPlaces(props) ? (
    <p>
      <T>
        The new parts have changed since, so this cannot continue. Go back to the draft and send
        again.
      </T>
    </p>
  ) : null;

function StoppedText({ failure }: { readonly failure: StoppedFailure }) {
  const gt = useGT();
  switch (failure.reason) {
    case "rolled-back":
      return (
        <T>
          Features below it cannot be checked. Move it to the end of the feature list in Onshape,
          then go back to your draft and send again.
        </T>
      );
    case "branch-missing":
      return <T>It was deleted in Onshape. Go back to your draft and send again.</T>;
    case "branch-changed":
      return (
        <T>
          It was changed in Onshape, so it no longer matches your draft. Go back to your draft and
          send again.
        </T>
      );
    case "not-confirmed":
      return (
        <T>
          Onshape took the changes but does not show them yet. This can happen in a large document.
          Try again in a moment.
        </T>
      );
    case "unexpected-result":
      return (
        <T>
          What is on the temporary branch is not what your draft asked for. Go back to your draft
          and send again.
        </T>
      );
    case "picks-unreadable":
      return <T>Weaver could not read what some picks refer to. This happens now and then.</T>;
    case "pick-missing":
      return (
        <T>
          A feature you changed uses a face or edge that Onshape cannot find. Go back to your draft
          and pick it again.
        </T>
      );
    case "other-app":
      return <T>This version cannot continue it. Go back to your draft and send again.</T>;
    case "too-few-bar-moves":
      return (
        <>
          {failure.barMoves === undefined
            ? null
            : gt`To add features between others, this has to move Onshape's rollback bar ${{ needed: failure.barMoves.needed }} more times, and Onshape allows ${{ left: failure.barMoves.left }} for now.`}{" "}
          <T>
            Try again later. If it still does not fit, send fewer new features between others at a
            time.
          </T>
        </>
      );
    case "assembly-missing":
      return <T>Somebody deleted it. Go back to your draft and open another assembly.</T>;
    case "placed-part-gone":
      return (
        <T>
          Onshape no longer has the part that <Var>{failure.part}</Var> is a copy of. Go back to
          your draft and take it back.
        </T>
      );
    case "placed-part-unclear":
      return (
        <T>
          Weaver cannot be sure which part in Onshape <Var>{failure.part}</Var> is, and does not
          guess. Go back to your draft and send again. If it stays so, take the new parts out of the
          assembly and place them again after the merge.
        </T>
      );
    case "already-placed":
      return (
        <T>
          <Var>{failure.part}</Var> is at that very place in Onshape. An earlier send may have put
          it there. Go back to your draft and sync the assembly.
        </T>
      );
    case "maybe-placed":
      return (
        <T>
          Onshape did not answer when Weaver placed <Var>{failure.part}</Var>, and the assembly has
          one more of it since. Go back to your draft and sync the assembly. If it is yours, take
          the new part back. If not, send again.
        </T>
      );
    case "placed-twice":
      return (
        <T>
          <Var>{failure.part}</Var> is there twice at the same spot. Go back to your draft and take
          one back.
        </T>
      );
    case "hold-target-gone":
      return (
        <T>
          The part that <Var>{failure.part}</Var> is held to was replaced or removed in Onshape. Go
          back to your draft, sync the assembly, and hold it to another part or leave it loose.
        </T>
      );
  }
}

function FailedCard(props: BatchCardProps & { readonly failure: CadBatchFailure }) {
  const { batch, actions, failure } = props;
  const gt = useGT();
  const moreBroke = useMoreBroke();
  const messages = useMessages();
  const sendError = failure._tag === "onshape" ? failure.error : null;
  const hasWrongAccount = useWrongAccount({ actions, error: sendError }) !== null;
  const isAskedAbove = useWrongAccount({ actions, error: actions.failed?.error }) !== null;
  const back = (
    <DiscardButton
      batch={batch}
      actions={actions}
      onDiscard={props.onDiscard}
      label={gt`Back to draft`}
    />
  );
  switch (failure._tag) {
    case "rebuild-failed": {
      const { names, affected } = problemCauses(failure.problems);
      return (
        <Card
          tone="error"
          batch={batch}
          buttons={
            <>
              <AskAgent
                threadRef={props.actions.threadRef}
                isOfOtherPart={props.isOfOtherPart}
                text={[
                  gt`These features do not work in Onshape after the draft's changes: ${{ names: names.join(", ") }}. Find out why and fix the draft.`,
                  ...moreBroke(affected),
                  ...(isOnNewerMain(batch)
                    ? [gt`Onshape may also have newer edits that the draft does not have yet.`]
                    : []),
                ].join(" ")}
              />
              {back}
            </>
          }
        >
          {affected === 0 ? null : (
            <p>
              <T>Fix these first. What broke because of them may then work again.</T>
            </p>
          )}
          <ProblemList problems={failure.problems} />
          <FailedOnNewerMain batch={batch} />
          <p>
            <MainUntouched />
          </p>
          {props.notices}
        </Card>
      );
    }
    case "rejected":
      return (
        <Card
          tone="error"
          batch={batch}
          buttons={
            failure.step === "discard" ? (
              <DiscardButton
                batch={batch}
                isOfOtherPart={props.isOfOtherPart}
                actions={actions}
                onDiscard={props.onDiscard}
                label={gt`Try again`}
              />
            ) : (
              back
            )
          }
        >
          <p>
            {failure.message ?? (
              <T>
                Onshape gave no reason (code <Var>{failure.status}</Var>).
              </T>
            )}{" "}
            <MainUntouched />
          </p>
          {/* The first thing that needs more than the right to view. */}
          {failure.step === "create-branch" && failure.status === 403 ? (
            <p>
              <T>
                Maybe you can only view the document that your changes go to. Ask its owner to let
                you edit it, then send again. Your changes stay on this computer.
              </T>
            </p>
          ) : null}
          <OnNewerMain batch={batch} />
          {failure.operationIndex === null ? null : (
            <CadChangeList
              operations={batch.plan.operations.slice(
                failure.operationIndex,
                failure.operationIndex + 1,
              )}
              baseFeatures={props.draft?.baseFeatures ?? []}
              values={[]}
              looks={undefined}
            />
          )}
          {props.notices}
        </Card>
      );
    case "holds-change-others":
      return (
        <Card tone="error" batch={batch} buttons={back}>
          {failure.moved.length === 0 ? null : (
            <p>
              <T>
                These would move: <Var>{failure.moved.map(({ name }) => name).join(", ")}</Var>.
              </T>
            </p>
          )}
          {failure.changed.length === 0 ? null : (
            <p>
              <T>
                These would not stay as they are: <Var>{failure.changed.join(", ")}</Var>.
              </T>
            </p>
          )}
          <p>
            <T>
              Go back to your draft and leave <Var>{failure.parts.join(", ")}</Var> loose, then send
              again.
            </T>{" "}
            <MainUntouched />
          </p>
          {props.notices}
        </Card>
      );
    case "other-part-studio": {
      const { name, problems } = failure;
      const isUnread = problems.length === 0;
      return (
        <Card
          tone="error"
          batch={batch}
          buttons={
            <>
              {isUnread ? (
                <ResumeButton {...props} label={gt`Try again`} />
              ) : (
                <AskAgent
                  threadRef={props.actions.threadRef}
                  isOfOtherPart={props.isOfOtherPart}
                  text={gt`The draft's new values in a Variable Studio break these features of another Part Studio, ${{ name }}: ${{ names: problems.map(problemName).join(", ") }}. Find values that work for both.`}
                />
              )}
              {back}
            </>
          }
        >
          <p>
            {isUnread ? (
              <T>It may use the values you changed, and Onshape did not show it to Weaver.</T>
            ) : (
              <T>It uses the values you changed.</T>
            )}{" "}
            <MainUntouched />
          </p>
          <ProblemList problems={problems} hasOtherCause />
          {props.notices}
        </Card>
      );
    }
    case "target-not-empty":
      return (
        <Card
          tone="error"
          batch={batch}
          buttons={
            <>
              {/* Its branch has to go first, so that nothing of the part stays in the old place. */}
              <DiscardButton
                batch={batch}
                actions={actions}
                onDiscard={props.onDiscard}
                label={gt`Use another link`}
                asksForLink
              />
              {back}
            </>
          }
        >
          <p>
            <T>
              It has features by now, and Weaver only adds a new part to an empty Part Studio. Your
              part is safe here.
            </T>
          </p>
          {props.notices}
        </Card>
      );
    case "onshape":
      return (
        <Card
          tone="error"
          batch={batch}
          buttons={
            <>
              {/* A refused "Back to draft" brings its own button. */}
              {needsOnshapeOpened(props.actions.failed?.error) ? null : (
                <OpenOnshapeButton error={failure.error} />
              )}
              {isAskedAbove ? null : <OtherAccount actions={actions} error={failure.error} />}
              {/* With this account it can only fail again. */}
              {hasWrongAccount ? null : <ResumeButton {...props} label={gt`Try again`} />}
              {back}
            </>
          }
        >
          <p>
            {cadFailureText(failure.error, messages)}{" "}
            {/* New parts go onto the branch only after its features were checked. */}
            {failure.during === "checking" &&
            batch.plan.placed === undefined &&
            !hasNewerChanges(batch, props.draft) ? (
              <T>Every change is on the temporary branch, and trying again goes on from there.</T>
            ) : (
              <MainUntouched />
            )}
          </p>
          <CannotContinue {...props} />
          <OnNewerMain batch={batch} />
          {props.notices}
        </Card>
      );
    case "stopped": {
      const mayBeOver =
        failure.reason === "picks-unreadable" ||
        failure.reason === "too-few-bar-moves" ||
        failure.reason === "not-confirmed";
      return (
        <Card
          tone="error"
          batch={batch}
          buttons={
            <>
              {/* The others stay as they are however often they are tried. */}
              {mayBeOver ? <ResumeButton {...props} label={gt`Try again`} /> : null}
              {back}
            </>
          }
        >
          <p>
            <StoppedText failure={failure} /> <MainUntouched />
          </p>
          {mayBeOver ? <CannotContinue {...props} /> : null}
          <OnNewerMain batch={batch} />
          {props.notices}
        </Card>
      );
    }
  }
}

/** A batch of a part that is not open. Its model and its draft are not here, so it can only be put away. */
function OtherPartCard({ batch, actions, onDiscard, notices }: BatchCardProps) {
  const gt = useGT();
  return (
    <Card
      tone="warning"
      batch={batch}
      buttons={
        <DiscardButton
          batch={batch}
          isOfOtherPart
          actions={actions}
          onDiscard={onDiscard}
          label={gt`Discard`}
        />
      }
    >
      <p>
        <T>They cannot be merged from here.</T>{" "}
        {/* In any other state it may have some of them, or none. */}
        {batch.state._tag === "ready-to-merge" ? (
          <T>The temporary branch in Onshape has them until you discard it.</T>
        ) : null}
      </p>
      {notices}
    </Card>
  );
}

/** Whether the user would go back to the draft from here, which another part's batch has none of. */
const leadsToDraft = ({ state }: CadBatch) =>
  state._tag === "conflicted" ||
  state._tag === "ready-to-merge" ||
  (state._tag === "interrupted" && state.during === "applying") ||
  (state._tag === "failed" &&
    !(state.failure._tag === "rejected" && state.failure.step === "discard"));

/** It goes on by itself. It can be ready in between, which is no question to the user. */
const isUnderWay = ({ state }: CadBatch) =>
  ["draft", "applying", "checking", "ready-to-merge", "merging"].includes(state._tag);

/** Main has just what was checked, and Weaver has seen it there. */
const isAllInMain = (batch: CadBatch) =>
  !isMixedMerge(batch) && !("lacksLooks" in batch.state && batch.state.lacksLooks);

/** What goes in, or went in, as in the button's count. */
function usePlanSummary() {
  const gt = useGT();
  return ({ plan, agreed }: CadBatch) => {
    const changes = changeCount(plan) - (agreed?.missingLooks?.length ?? 0);
    const parts = plan.placed?.count ?? 0;
    return [
      changes === 0
        ? null
        : gt`${plural(
            { count: changes },
            {
              one: part`${{ count: changes }} change`,
              other: part`${{ count: changes }} changes`,
            },
          )}`,
      parts === 0
        ? null
        : gt`${plural(
            { count: parts },
            {
              one: part`${{ count: parts }} new part`,
              other: part`${{ count: parts }} new parts`,
            },
          )}`,
    ]
      .filter((text) => text !== null)
      .join(", ");
  };
}

function isDraftForSend(batch: CadBatch, draft: CadDraft | null) {
  const here = draft?.manifest?.source;
  const sameDocument =
    here &&
    here.documentId === batch.plan.source.documentId &&
    here.workspaceId === batch.plan.source.workspaceId &&
    !(batch.state._tag === "merged" && here.microversionId === batch.state.microversionId) &&
    draft?.documentHistory;
  return isCopyBehind(batch, draft) || !!sameDocument;
}

export function canQueueDraft(batch: CadBatch, draft: CadDraft | null) {
  return !!(
    batch.agreed &&
    batch.queuedRevision === undefined &&
    (isUnderWay(batch) || batch.canQueue) &&
    draft &&
    isDraftForSend(batch, draft) &&
    draft.revision > batch.plan.draftRevision
  );
}

/** A second click consents to just the draft on screen. */
function NextSend({
  batch,
  draft,
  actions,
  openEdits,
  leavesCopies,
  unreadableEdits,
  hideDraftActions,
}: BatchCardProps) {
  const gt = useGT();
  const summaryId = useId();
  if (batch.queuedRevision !== undefined)
    return (
      <>
        <p role="status">
          <T>Next send queued</T>
        </p>
        {draft && draft.revision > batch.queuedRevision && isDraftForSend(batch, draft) ? (
          <p>
            <T>Newer edits stay in the draft.</T>
          </p>
        ) : null}
      </>
    );
  if (!draft || !canQueueDraft(batch, draft)) return null;
  const changes = changeCount(draft);
  const summary = gt`${plural(
    { count: changes },
    {
      one: part`${{ count: changes }} change`,
      other: part`${{ count: changes }} changes`,
    },
  )}`;
  return (
    <>
      <NewerChanges batch={batch} draft={draft} />
      {openEdits?.isStopped ? <OpenEditNote className="text-warning-foreground" /> : null}
      <InModelHeader at="end">
        <div className={cn("flex items-center gap-1.5", hideDraftActions && "invisible")}>
          <SendCount id={summaryId} changes={changes} summary={summary} />
          <CadSendButton
            threadRef={actions.threadRef}
            queueOnly
            aria-describedby={summaryId}
            disabled={
              !!leavesCopies || unreadableEdits || openEdits?.isSettling || actions.pending !== null
            }
            onClick={async () => {
              if (openEdits)
                await openEdits.settle(draft.revision, (revision) =>
                  actions.queue(batch, revision),
                );
              else void actions.queue(batch, draft.revision);
            }}
          />
        </div>
      </InModelHeader>
    </>
  );
}

const inPlace = (place: HTMLElement | null | undefined, news: ReactNode) =>
  place ? createPortal(news, place) : news;

/** The current step, elapsed time and a way out until the merge starts. */
function GoingOn(props: BatchCardProps) {
  const messages = useMessages();
  const { batch, actions, notices } = props;
  const gt = useGT();
  const { state } = batch;
  const isStopping = actions.pending === "stop";
  const total = changeCount(batch.plan);
  const started = Date.parse(batch.createdAt);
  const where = isStopping
    ? gt`Stopping`
    : state._tag === "merging"
      ? gt`Merging into your main workspace`
      : state._tag === "merged-unverified"
        ? gt`Checking your main workspace`
        : state._tag === "applying" && batch.branchWorkspaceId !== null && total > 0
          ? gt`Sending, ${{ sent: sentCount(batch) }} of ${{ total }}`
          : state._tag === "draft" || state._tag === "applying"
            ? gt`Sending to Onshape`
            : gt`Checking in Onshape`;
  return (
    <section
      aria-label={gt`Send to Onshape and merge`}
      className={cn(CAD_SURFACE_CLASS, "flex w-full max-w-75 flex-col gap-1.5 py-1 pr-1 pl-3")}
    >
      <div className="flex flex-col gap-1.5 pr-2 text-muted-foreground empty:hidden">
        {inPlace(
          props.newsPlace,
          <>
            {/* Known since the merge, and nothing that the check could still change. */}
            <MixedMerge batch={batch} />
            {notices}
            <NextSend {...props} />
          </>,
        )}
      </div>
      {/* Reserve the same bottom line through checking, merging and the receipt. */}
      <div className="flex min-h-8 items-center gap-2">
        <CircleDashedIcon aria-hidden className="size-3.5 shrink-0 text-info" />
        {props.robot && !isStopping ? (
          <p
            // Reserve the second line before a longer time wraps and moves Stop.
            className="flex min-h-[2lh] min-w-0 flex-1 items-center font-medium tabular-nums"
            ref={tickTextContent(
              (now) =>
                gt`Sending to Onshape, ${{ seconds: Math.max(0, Math.floor((now - started) / 1000)) }} s`,
              true,
            )}
          />
        ) : (
          <>
            <p className="min-w-0 flex-1 font-medium">{where}</p>
            <time
              className="min-w-10 shrink-0 text-right tabular-nums text-muted-foreground"
              ref={tickLiveDuration(started, messages)}
            />
          </>
        )}
        {["merging", "merged-unverified"].includes(state._tag) ? null : (
          <Button
            size="xs"
            variant="outline"
            disabled={actions.pending !== null}
            onClick={() => void actions.stopSend(batch.batchId)}
          >
            <T>Stop</T>
          </Button>
        )}
      </div>
    </section>
  );
}

/** The branch check is still worth reporting if someone saved to main during the merge. */
function SendNotes({ alsoChanges, missingLooks }: NonNullable<CadBatch["agreed"]>) {
  const gt = useGT();
  const listed = useListed();
  return (
    <>
      {alsoChanges ? (
        <p>{gt`Also updated ${{ names: listed(alsoChanges.partStudios) }}.`}</p>
      ) : null}
      {alsoChanges?.assemblies?.length ? (
        <p>{gt`Weaver did not check ${{ names: listed(alsoChanges.assemblies) }} in detail.`}</p>
      ) : null}
      {missingLooks?.length ? (
        <p className="text-warning-foreground">{gt`Skipped names or colors for ${{ names: listed(missingLooks) }}.`}</p>
      ) : null}
    </>
  );
}

/** Where one click has brought it, and what it passed over on the way. */
function InMain(props: BatchCardProps) {
  const { batch, draft, notices } = props;
  const title = useBatchTitle()(batch);
  const [expanded, setExpanded] = useState(false);
  // A skipped edit is still in the draft. Keep the warning and the count visible.
  const skipped = !!batch.agreed?.missingLooks?.length;
  const showDetails = skipped || expanded;
  const updates = inPlace(
    props.newsPlace,
    <>
      {notices}
      {batch.canQueue || batch.queuedRevision !== undefined ? (
        <NextSend {...props} />
      ) : hasNewerChanges(batch, draft) ? (
        <LeftToDo batch={batch} draft={draft} />
      ) : null}
    </>,
  );
  if (batch.finishing === "restoring" && !skipped)
    return (
      <p role="status" className={CAD_NOTE_CLASS}>
        <T>Loading the newest model</T>
      </p>
    );
  if (props.dismissed && batch.finishing && !skipped)
    return (
      <div
        className={cn(CAD_SURFACE_CLASS, "flex max-w-full flex-col gap-1.5 px-3 py-1 empty:hidden")}
      >
        {updates}
      </div>
    );
  const heading = (
    <>
      <CheckIcon aria-hidden className="size-4 shrink-0" />
      {title}
    </>
  );
  return (
    <section
      aria-label={title}
      className={cn(CAD_SURFACE_CLASS, "flex w-full max-w-75 flex-col gap-1.5 px-3 py-1")}
    >
      <div className="flex flex-wrap items-center gap-1.5 empty:hidden">
        <AfterMergeButtons {...props} readingDetails={expanded} />
      </div>
      <div className="flex flex-col gap-1.5 text-muted-foreground empty:hidden">
        {showDetails ? <SendDetails batch={batch} /> : null}
        {updates}
      </div>
      <h3 className="flex min-h-8 items-center gap-1.5 text-sm font-medium text-success-foreground">
        {skipped ? (
          heading
        ) : (
          <button
            type="button"
            className="flex w-full items-center gap-1.5 rounded-sm"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {heading}
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "ml-auto size-4 shrink-0 text-muted-foreground",
                expanded && "rotate-180",
              )}
            />
          </button>
        )}
      </h3>
    </section>
  );
}

function SendDetails({ batch }: Pick<BatchCardProps, "batch">) {
  const gt = useGT();
  const summary = usePlanSummary()(batch);
  const { stillFailing = 0 } = batch.agreed ?? {};
  return (
    <>
      {summary ? <p className="font-medium text-foreground">{summary}</p> : null}
      {batch.state._tag === "merged" && batch.agreed?.isShapeUnsure ? (
        <p>
          <T>Onshape rebuilt everything without new errors. Weaver could not compare the shapes.</T>
          {batch.agreed.arePartsUnchecked ? (
            <>
              {" "}
              <T>Nobody could check whether parts are missing.</T>
            </>
          ) : null}
        </p>
      ) : null}
      {batch.state._tag !== "merged" || stillFailing === 0 ? null : (
        <p>
          {gt`${plural(
            { count: stillFailing },
            {
              one: part`${{ count: stillFailing }} feature has the same problem as before.`,
              other: part`${{ count: stillFailing }} features have the same problems as before.`,
            },
          )}`}
        </p>
      )}
      {batch.plan.placed === undefined ? null : (
        <p>
          <HowHeld {...batch.plan.placed} />
        </p>
      )}
      {batch.agreed ? <SendNotes {...batch.agreed} /> : null}
      <div>
        <OpenTabInOnshape tab={batch.plan.placed?.on ?? batch.plan.source} />
      </div>
    </>
  );
}

/** Progress and the short result belong over the model, outside the inspector. */
export const isSendProgress = (batch: CadBatch) =>
  (batch.agreed && isUnderWay(batch)) ||
  (batch.state._tag === "merged-unverified" && !!batch.finishing);

export const isSendResult = (batch: CadBatch) =>
  !batch.brokenSizes && !!batch.agreed && batch.state._tag === "merged" && isAllInMain(batch);

/** Where the applied changes stand and what the user can do about them. */
export function CadBatchCard(props: BatchCardProps) {
  const { batch, draft, actions, notices } = props;
  const { state } = batch;
  const gt = useGT();
  const moreBroke = useMoreBroke();
  if (props.isOfOtherPart && leadsToDraft(batch)) return <OtherPartCard {...props} />;
  if (isSendProgress(batch)) return <GoingOn {...props} />;
  const issue = batch.brokenSizes;
  if (issue && showsSizeFailure(batch))
    return (
      <Card
        batch={batch}
        tone="error"
        buttons={
          <Button
            size="xs"
            disabled={
              !draft ||
              props.isOfOtherPart ||
              props.unreadableEdits ||
              !!batch.finishing ||
              actions.pending !== null ||
              props.openEdits?.isSettling ||
              !!changeCount(draft)
            }
            onClick={async () => {
              if (!draft) return;
              if (!props.openEdits)
                return void actions.takeBackSizes(issue.batchId, draft.revision);
              await props.openEdits.settle(draft.revision, async (revision) => {
                if (revision === draft.revision)
                  await actions.takeBackSizes(issue.batchId, revision);
              });
            }}
          >
            <T>Take back this Send</T>
          </Button>
        }
      >
        <p>{gt`Onshape could not rebuild ${{ names: issue.features.join(", ") }} after the size change.`}</p>
        {draft && changeCount(draft) > 0 ? (
          <p>
            <T>Finish your current edits before taking back the sizes.</T>
          </p>
        ) : null}
        {notices}
      </Card>
    );
  if (isSendResult(batch)) return <InMain {...props} />;
  switch (state._tag) {
    case "draft":
    case "applying":
    case "checking":
      return (
        <Card batch={batch} tone="checking">
          <p>
            <MainUntouched /> <T>You can discard these changes when this finishes.</T>
          </p>
          <BuiltOnNewerMain batch={batch} />
          <ApplySteps batch={batch} />
          <LaterEdits batch={batch} draft={draft} />
          {notices}
        </Card>
      );
    case "conflicted":
      return (
        <Card
          tone="warning"
          batch={batch}
          buttons={
            <>
              <AskAgent
                threadRef={props.actions.threadRef}
                isOfOtherPart={props.isOfOtherPart}
                text={gt`The draft conflicts with newer edits in Onshape on these features: ${{ names: state.conflicts.map(conflictName).join(", ") }}. Help me resolve it.`}
              />
              <DiscardButton
                batch={batch}
                actions={actions}
                onDiscard={props.onDiscard}
                label={gt`Back to draft`}
              />
            </>
          }
        >
          <p>
            <T>The same things changed in Onshape since you last synced.</T> <MainUntouched />
          </p>
          <ul tabIndex={0} aria-label={gt`Conflicts`} className={LIST_CLASS}>
            {state.conflicts.map((conflict) => (
              <li
                key={
                  conflict._tag === "variable-value"
                    ? `${conflict.table} ${conflict.name}`
                    : `${conflict.featureId}:${conflict._tag === "same-field" ? conflict.field : ""}`
                }
              >
                <span className="font-medium text-foreground" dir={textDirection(conflict.name)}>
                  {conflictName(conflict)}
                </span>{" "}
                <ConflictText conflict={conflict} />
              </li>
            ))}
          </ul>
          <p>
            <T>Go back to your draft, take these changes out, then send again.</T>
          </p>
          {notices}
        </Card>
      );
    case "ready-to-merge":
      return (
        <ReadyToMerge
          {...props}
          problems={state.problems}
          assemblies={state.assemblies}
          otherPartsGone={state.otherPartsGone}
          alsoChanges={state.alsoChanges}
          placed={state.placed}
          shape={state.shape}
          looks={state.looks}
        />
      );
    case "merging":
      return <Merging {...props} />;
    case "merged-unverified":
      return (
        <Card
          tone="warning"
          batch={batch}
          buttons={
            <>
              <CheckMergeButton batch={batch} actions={actions} />
              <AfterMergeButtons {...props} />
            </>
          }
        >
          <p>
            {state.lacksHolds ? (
              <T>
                The merge reached your main workspace, but Weaver has not confirmed yet that the
                assembly there is the one that was checked. If it stays so, look in Onshape whether
                each new part is held, and nothing else moved.
              </T>
            ) : null}{" "}
            {state.lacksLooks ? (
              <T>
                The merge reached your main workspace, but Weaver has not seen every name and color
                of your parts there yet. Your draft still has them, and syncing drops them.
              </T>
            ) : state.lacksHolds ? null : (
              <T>
                The merge reached your main workspace. Weaver has not confirmed yet that every
                feature still rebuilds there.
              </T>
            )}
          </p>
          <MixedMerge batch={batch} />
          <LeftToDo batch={batch} draft={draft} />
          {notices}
        </Card>
      );
    case "merged":
      return (
        <Card
          tone={isMixedMerge(batch) ? "warning" : "success"}
          batch={batch}
          buttons={<AfterMergeButtons {...props} />}
        >
          <p>
            {batch.agreed?.alsoChanges ? (
              <T>Your changes caused no new errors in this Part Studio.</T>
            ) : isMixedMerge(batch) ? (
              <T>
                There are no new errors in this Part Studio after the merge. Other tabs were not
                checked.
              </T>
            ) : (
              <T>
                The changes reached your main workspace and caused no new errors in this Part
                Studio. Other tabs were not checked.
              </T>
            )}
          </p>
          {batch.plan.placed === undefined ? null : (
            <p>
              <HowHeld {...batch.plan.placed} />
            </p>
          )}
          <MixedMerge batch={batch} />
          <LeftToDo batch={batch} draft={draft} />
          {notices}
        </Card>
      );
    case "merged-broken": {
      const { names, affected } = problemCauses(state.problems);
      return (
        <Card
          tone="error"
          batch={batch}
          buttons={
            <>
              {/* A fix made in a draft from before the merge could not be applied. */}
              {isCopyBehind(batch, draft) ? null : (
                <AskAgent
                  threadRef={props.actions.threadRef}
                  isOfOtherPart={props.isOfOtherPart}
                  text={[
                    gt`After merging, these features broke in Onshape's main workspace: ${{ names: names.join(", ") }}. Check whether they still are, find out why and fix them in the draft.`,
                    ...moreBroke(affected),
                  ].join(" ")}
                />
              )}
              <AfterMergeButtons {...props} />
            </>
          }
        >
          <p>
            <T>
              The merge reached your main workspace. Fix what broke here and send again, or restore
              the earlier version from the document's history in Onshape. Restoring also drops
              anything saved after it.
            </T>
          </p>
          <ProblemList problems={state.problems} hasOtherCause />
          <MixedMerge batch={batch} />
          <LeftToDo batch={batch} draft={draft} />
          {notices}
        </Card>
      );
    }
    case "failed":
      return <FailedCard {...props} failure={state.failure} />;
    case "interrupted":
      return state.during === "merging" ? (
        <Card
          tone="warning"
          batch={batch}
          buttons={
            <>
              <CheckMergeButton batch={batch} actions={actions} />
              <DiscardButton
                batch={batch}
                isOfOtherPart={props.isOfOtherPart}
                actions={actions}
                onDiscard={props.onDiscard}
                label={gt`Back to draft`}
              />
            </>
          }
        >
          <p>
            <T>
              Your main workspace may or may not have the changes. Check before you do anything
              else.
            </T>
          </p>
          <NewerChanges batch={batch} draft={draft} />
          {notices}
        </Card>
      ) : (
        <Card
          tone="warning"
          batch={batch}
          buttons={
            <>
              <ResumeButton
                {...props}
                label={batch.agreed ? gt`Continue and merge if clean` : gt`Check and continue`}
              />
              <DiscardButton
                batch={batch}
                actions={actions}
                onDiscard={props.onDiscard}
                label={gt`Back to draft`}
              />
            </>
          }
        >
          <p>
            <T>Some changes may be on the temporary branch.</T> <MainUntouched />
          </p>
          <CannotContinue {...props} />
          {notices}
        </Card>
      );
    case "discarded":
      return (
        <Card
          tone="warning"
          batch={batch}
          buttons={
            <>
              {draft === null ? null : (
                <CadSyncButton
                  draft={draft}
                  syncing={props.syncing}
                  actions={actions}
                  syncedAt={null}
                  merged={{
                    revision: batch.plan.draftRevision,
                    mixed: true,
                    savedMeanwhile: false,
                  }}
                  unreadableEdits={props.unreadableEdits}
                  onAsk={props.onAskBeforeSync}
                />
              )}
              <Button size="xs" variant="outline" onClick={props.onDismiss}>
                <T>Done</T>
              </Button>
            </>
          }
        >
          <p>
            <T>
              Weaver could not confirm what became of the merge, and Onshape has changed since. Some
              of these changes may be in your main workspace. Look it over in Onshape before you
              send again.
            </T>
          </p>
          {notices}
        </Card>
      );
  }
}

/** Main may not be what was checked. Says why only when that is known. */
function MixedMerge({ batch }: Pick<BatchCardProps, "batch">) {
  const { state, plan } = batch;
  if (!isMixedMerge(batch)) return null;
  if (!isSavedMeanwhile(batch))
    return (
      <p className="text-warning-foreground">
        <T>
          Your main workspace may have more or less than what was checked. Look it over in Onshape.
        </T>
      </p>
    );
  const names = "overwritten" in state ? state.overwritten?.join(", ") : undefined;
  return (
    <>
      <p className="text-warning-foreground">
        {names === undefined ? (
          <T>
            Someone saved to Onshape just before the merge. Where you both changed the same thing,
            only one version was kept. Look it over in Onshape.
          </T>
        ) : (
          <T>
            Someone saved to Onshape just before the merge, and this may have overwritten their
            changes to: <Var>{names}</Var>.
          </T>
        )}
      </p>
      <p>
        <T>
          To get something of theirs back, open Versions and history in Onshape. The entry right
          before your merge has the document as they left it. If your merge is there twice, look
          before the first one.
        </T>
      </p>
      {/* Or it is as wide as the card. */}
      <div className="flex">
        <OpenTabInOnshape tab={plan.source} />
      </div>
    </>
  );
}

/** What is left to do before the next changes can be applied. */
function LeftToDo({ batch, draft }: Pick<BatchCardProps, "batch" | "draft">) {
  if (batch.finishing) return null;
  if (!isCopyBehind(batch, draft)) {
    return !hasBranches(batch) ? null : (
      <p>
        <T>Delete the temporary branch before you send again.</T>
      </p>
    );
  }
  return (
    <>
      <p>
        <T>Your local copy is from before the merge. Sync to catch it up.</T>
      </p>
      {hasNewerChanges(batch, draft) ? (
        <p className="text-warning-foreground">
          <T>Your draft has newer changes that are not in Onshape. Syncing drops them.</T>
        </p>
      ) : null}
    </>
  );
}
