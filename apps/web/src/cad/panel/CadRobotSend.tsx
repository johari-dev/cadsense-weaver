import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type CadAssembly,
  type CadBatch,
  type CadDraftPreview,
  type CadLocalCopyStatus,
  type CadPlacing,
  CadRequestError,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { FileDiffIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { InModelHeader } from "../CadToolRail";
import { Button } from "../../components/ui/button";
import { CadConfirm } from "./CadConfirm";
import { CadSendButton } from "./CadSendButton";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import { type EnvironmentQueryView, useEnvironmentQuery } from "../../state/query";
import { NO_MODEL } from "../edit/useBatchChecks";
import { CadPreviewNote } from "./CadPreviewNote";
import {
  BatchAnnouncement,
  CadBatchCard,
  UnreadableEdits,
  isSendProgress,
  isSendResult,
} from "./CadBatchCard";
import { changeCount } from "./cadChanges";
import { cadEnvironment } from "./cadEnvironment";
import { cadFailureText } from "./cadErrorText";
import { ActionFailure, RetryButton, useOnshapeSession } from "./CadNotes";
import {
  dismissalOf,
  hasBranches,
  isCopyBehind,
  isOver,
  isOfOtherPart,
  waitsForDraft,
  isSamePart,
  shownBatch,
} from "./cadStage";
import { isOn, type NewParts } from "./newParts";
import { CadFirstSend } from "./CadFirstSend";
import { discardWith, type LinkQuestion } from "./linkQuestion";
import { CadSyncQuestion, type SyncQuestion } from "./CadSyncButton";
import { SignInButton } from "./SignInButton";
import { type OpenEdits, OpenEditNote } from "./openEdits";
import { CAD_NOTE_CLASS, CAD_SURFACE_CLASS } from "./surface";
import { type SendWay, useCadActions } from "./useCadActions";

type OpenCopy = NonNullable<CadLocalCopyStatus["copy"]>;
const Dismissed = Schema.NullOr(Schema.String);

/** Parts go to Onshape together with the open part, which has to be in the robot's own document. */
export const canSendWith = (copy: OpenCopy | null, { ref }: Pick<CadAssembly, "ref">) =>
  copy?.onshape?.source.documentId === ref.documentId &&
  copy.onshape.source.workspaceId === ref.workspaceId;

/** Without a place in Onshape, or with one in another document that it can still leave. */
export const needsLinkFor = (copy: OpenCopy | null, assembly: Pick<CadAssembly, "ref">) =>
  copy !== null &&
  !canSendWith(copy, assembly) &&
  (copy.onshape === null || copy.onshape.canMove === true);

/** The batch that put parts on this robot, while there is something to say about it. */
export const isOfRobot = (batch: CadBatch, assembly: Pick<CadAssembly, "ref">) =>
  isOn(batch.plan.placed?.on, assembly);

/**
 * Sends the open part's changes and the new parts as one, and shows how that stands, like beside the part. For as
 * long as there are new parts the button is there. If it cannot be used, it says why, and what to click.
 */
export function RobotSend(props: {
  readonly threadRef: ScopedThreadRef;
  readonly assembly: CadAssembly;
  /** The robot on screen. Its list of pieces, and so `assembly`, comes a moment later. */
  readonly robotNow: Pick<CadAssembly, "ref">;
  /** Null without an open part. Then the server opens one of the robot's document. */
  readonly copy: OpenCopy | null;
  readonly onShowPart: () => void;
  readonly syncing: boolean;
  readonly statusLine: HTMLDivElement | null;
  readonly loading: ReactNode;
  readonly pendingShape: {
    readonly note?: "checking" | "corrected";
    readonly revision: number;
    readonly preview: CadDraftPreview | undefined;
  } | null;
  readonly batchQuery: EnvironmentQueryView<CadBatch | null>;
  readonly newParts: Pick<NewParts, "placing" | "look" | "asOnScreen" | "takeBack">;
  /** All that others changed is marked on the model. */
  readonly showsChanges: boolean;
  /** As in `needsLinkFor`. */
  readonly needsLink: boolean;
  readonly link: LinkQuestion;
  readonly openEdits: OpenEdits;
  /** The part's sizes are beside this, and say themselves when its draft cannot be read. */
  readonly showsSizes: boolean;
}) {
  const { threadRef, assembly, copy, batchQuery, newParts, needsLink, link, openEdits } = props;
  const { placing } = newParts;
  const hasNew = placing !== null && placing.parts.length > 0;
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const linkHint = useId();
  const summaryId = useId();
  const messages = useMessages();
  const session = useOnshapeSession(threadRef).data;
  const user = session?._tag === "signed-in" ? session.accountId : session?._tag;
  const latest = batchQuery.data;
  const actions = useCadActions(
    threadRef,
    `${user}:${latest?.batchId}:${latest?.state._tag}`,
    latest && hasBranches(latest) ? `${user}:${latest.batchId}` : undefined,
  );
  const draftQuery = useEnvironmentQuery(
    cadEnvironment.draft({ environmentId, input: { threadId } }),
  );
  const [dismissed, setDismissed] = useLocalStorage(
    `t3code:cad-dismissed-batch:${scopedThreadKey(threadRef)}`,
    null,
    Dismissed,
  );
  const [isSaving, setSaving] = useState(false);
  /** Fixed when the question opens, so a change made meanwhile is refused instead of lost or sent unseen. */
  const [toClose, setToClose] = useState<{
    readonly of: OpenCopy;
    readonly placing: CadPlacing;
    readonly way: SendWay;
    readonly isOpen: boolean;
  } | null>(null);
  const reasonId = useId();
  /** What was on screen when the user pressed Send, which can save a number that was still being typed. */
  const pressed = useRef<number | null>(null);
  const [asked, setAsked] = useState<{ question: SyncQuestion; isOpen: boolean } | null>(null);
  const draft = copy === null ? null : draftQuery.data;
  const batch = shownBatch(latest, draft, dismissed);
  const isOther = batch !== null && copy !== null && isOfOtherPart(batch, copy);
  const broken = [...(copy === null ? [] : [draftQuery]), batchQuery].find(
    ({ error }) => error !== null,
  );
  const isToldBeside = props.showsSizes && copy !== null && draftQuery.error !== null;
  const hasUnreadableEdits = copy !== null && copy.workingFilesProblem !== null;
  const isSignedOut = session?._tag === "signed-out";
  const name = copy?.onshape?.name ?? gt`New part`;
  /** It says there which edits they are, and how its last send stands. */
  const showPart = (
    <Button size="xs" variant="outline" onClick={props.onShowPart}>
      {gt`Go to ${{ name }}`}
    </Button>
  );
  const notices = (
    <>
      {isOther ? (
        <p>
          <T>These changes are for another Part Studio, not for the part you have open.</T>
        </p>
      ) : null}
      {isSignedOut ? (
        <p className="flex flex-wrap items-center gap-2">
          <T>You are signed out of Onshape.</T>
          <SignInButton />
        </p>
      ) : null}
      <ActionFailure actions={actions} />
      {isFailure(actions.failed?.error, "already-merged") && draft !== null ? (
        <Button
          size="xs"
          variant="outline"
          disabled={props.syncing || actions.pending !== null}
          onClick={() => void actions.sync()}
        >
          {gt`Sync ${{ name }}`}
        </Button>
      ) : null}
      {broken === undefined || isToldBeside ? null : (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-destructive-foreground">
            {cadFailureText(broken.failure, messages)}
          </p>
          <RetryButton onClick={broken.refresh} />
        </div>
      )}
      {!copy?.workingFilesProblem ? null : (
        <UnreadableEdits threadRef={props.threadRef} problem={copy.workingFilesProblem}>
          {showPart}
        </UnreadableEdits>
      )}
    </>
  );
  const question =
    asked === null ? null : (
      <CadSyncQuestion
        asked={asked.question}
        open={asked.isOpen}
        onOpenChange={(isOpen) => setAsked({ ...asked, isOpen })}
        actions={actions}
      />
    );
  // Also of the open part alone: there is one send at a time, and nobody should have to look for it.
  // A newer draft can take over the controls before the four seconds are up or while details are open.
  // Only retain a result that was actually on screen, never resurrect one on initial load.
  const [shown, setShown] = useState<CadBatch["batchId"] | null>(null);
  const card =
    batch ??
    (latest &&
    latest.batchId === shown &&
    isSendResult(latest) &&
    dismissalOf(latest) !== dismissed &&
    copy &&
    !isOfOtherPart(latest, copy)
      ? latest
      : null);
  const showing = card?.batchId ?? null;
  if (showing !== shown) setShown(showing);
  // The batch can finish before the copy status catches up, then the draft read follows.
  // Keep the old draft's send guards, but don't offer Sync for it on the confirmation.
  const awaitingCopy =
    card?.state._tag === "merged" &&
    !card.finishing &&
    !hasBranches(card) &&
    card.queuedRevision === undefined &&
    !card.agreed?.missingLooks?.length &&
    copy?.onshape &&
    isSamePart(copy.onshape.source, card.plan.source) &&
    draft &&
    draftQuery.error === null &&
    ((props.syncing && isCopyBehind(card, draft)) ||
      (copy.onshape.source.microversionId === card.state.microversionId &&
        draft.revision < copy.draftRevision));
  const cleared = card && (card.finishing || awaitingCopy) && dismissed === dismissalOf(card);
  const isBusyWithSend = batch !== null && !isOver(batch, draft);
  /** Both can have the same revision of parts. */
  const isOfThisRobot =
    card === null || card.plan.placed === undefined || isOfRobot(card, props.robotNow);
  // Sign-in is what starts recovery. Don't ask the user to do that work by hand.
  const needsSignIn =
    isSignedOut &&
    card &&
    card.state._tag === "merged" &&
    isSendResult(card) &&
    !card.agreed?.missingLooks?.length &&
    (hasBranches(card) || isCopyBehind(card, draft));
  const result =
    card === null ? null : needsSignIn ? (
      <div className={CAD_NOTE_CLASS}>{notices}</div>
    ) : awaitingCopy && cleared ? (
      notices
    ) : (
      <>
        {cleared ? null : <BatchAnnouncement batch={card} />}
        <CadBatchCard
          key={card.batchId}
          batch={card}
          draft={isOther || (awaitingCopy && isCopyBehind(card, draft)) ? null : draft}
          isOfOtherPart={isOther}
          syncing={props.syncing}
          actions={actions}
          onDiscard={discardWith(actions, link)}
          // The part would go for good to another document than its copies are in.
          leavesCopies={
            needsLink && placing?.parts.some((one) => one.part._tag === "draft") === true
          }
          unreadableEdits={hasUnreadableEdits}
          notices={notices}
          rebuiltModel={NO_MODEL}
          robot={isOfThisRobot ? { placing, showsChanges: props.showsChanges } : undefined}
          isOnOtherRobot={!isOfThisRobot}
          onShowPart={copy === null || isOther ? undefined : props.onShowPart}
          dismissed={dismissed === dismissalOf(card)}
          onDismiss={() => setDismissed(dismissalOf(card))}
          onAskBeforeSync={(question) => setAsked({ question, isOpen: true })}
          openEdits={openEdits}
        />
        {question}
      </>
    );
  // The card of the last send has them.
  const hasNotices =
    card === null &&
    ((isSignedOut && !needsLink && !link.isAsking) ||
      actions.failed !== null ||
      (broken !== undefined && !isToldBeside) ||
      hasUnreadableEdits);
  const noticesHere = hasNotices ? (
    <div className={cn(CAD_SURFACE_CLASS, "flex w-75 max-w-full flex-col items-start gap-2 p-3")}>
      {notices}
    </div>
  ) : null;
  // Keep questions and their controls in the inspector. Progress stays over the model even when it is closed.
  const { statusLine, pendingShape } = props;
  const [corrected, setCorrected] = useState<number | null>(null);
  const showShape =
    pendingShape &&
    !(pendingShape.note === "corrected" && corrected === pendingShape.revision) &&
    !link.isAsking &&
    !openEdits.isStopped &&
    !broken &&
    !hasUnreadableEdits &&
    !actions.failed &&
    (!card ||
      (cleared &&
        card.queuedRevision === undefined &&
        pendingShape.revision >= card.plan.draftRevision));
  const progress = card && (isSendProgress(card) || isSendResult(card));
  const correction = showShape && pendingShape?.note === "corrected" ? pendingShape.revision : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismiss the notice once for the edit the viewer just replaced
  useEffect(() => {
    if (correction === null || !statusLine) return;
    const timer = window.setTimeout(() => setCorrected(correction), 4000);
    return () => window.clearTimeout(timer);
  }, [correction, statusLine]);
  // The download and the first frame can both arrive after finishing has ended.
  // Give the same line back to loading once the confirmation has cleared.
  const lastSend = (
    <>
      {progress ? null : result}
      {statusLine &&
        createPortal(
          <>
            {progress ? result : null}
            {!progress && !showShape ? props.loading : null}
            {showShape && pendingShape ? (
              <p role="status" className={cn(CAD_NOTE_CLASS, "wrap-anywhere")}>
                {pendingShape.note === "corrected" ? (
                  gt`Onshape returned a different shape. The preview has been updated.`
                ) : pendingShape.note === "checking" && !isSignedOut ? (
                  gt`Onshape is checking this preview.`
                ) : (
                  <CadPreviewNote
                    key={pendingShape.revision}
                    preview={
                      isSignedOut && pendingShape.preview?._tag !== "failed"
                        ? {
                            _tag: "unavailable",
                            reason: "unknown",
                            draftRevision: pendingShape.revision,
                          }
                        : pendingShape.preview?._tag === "ready"
                          ? undefined
                          : pendingShape.preview
                    }
                    draft={draft?.revision === pendingShape.revision ? draft : null}
                  />
                )}
              </p>
            ) : null}
          </>,
          statusLine,
        )}
    </>
  );
  const changes = draft === null ? 0 : changeCount(draft);
  const count = placing?.parts.length ?? 0;
  // As it was sent, all of it is on that card. The parts in Onshape leave the list, which is a change too.
  const isAsSent =
    card !== null &&
    (changes === 0 || draft?.revision === card.plan.draftRevision) &&
    (!hasNew || (isOfThisRobot && card.plan.placed?.revision === placing.revision));
  if ((!hasNew && (changes === 0 || (card?.agreed && isBusyWithSend))) || isAsSent)
    // At the same place as below, or the card would lose the question it asks as soon as the draft changes.
    return (
      <>
        {lastSend}
        {/* Nobody knows then whether a send is under way, and until that is known no other part is opened. */}
        {batchQuery.error === null ? null : noticesHere}
      </>
    );
  const summary = [
    changes === 0
      ? null
      : gt`${plural(
          { count: changes },
          {
            one: part`${{ count: changes }} change`,
            other: part`${{ count: changes }} changes`,
          },
        )}`,
    ...(draft?.otherParts ?? []).map(({ name }) => name),
    count === 0
      ? null
      : gt`${plural(
          { count },
          { one: part`${{ count }} new part`, other: part`${{ count }} new parts` },
        )}`,
  ]
    .filter((text) => text !== null)
    .join(", ");
  const onPress = () => {
    pressed.current = newParts.look();
  };
  const asSeen = async () => {
    const seen = pressed.current ?? newParts.look();
    pressed.current = null;
    return await newParts.asOnScreen(seen);
  };
  const waitingForPart = waitsForDraft(props.syncing, copy, draft, placing);
  const isReady = canSendWith(copy, assembly);
  /** An open part that cannot go into the robot's document any more. */
  const isElsewhere = hasNew && copy !== null && !isReady && !needsLink;
  // Closing that one would lose them, and Onshape cannot take them from another document like this.
  const stuck = isElsewhere ? placing.parts.filter((one) => one.part._tag === "draft") : [];
  /** Without the draft of the part to close, nobody knows yet if its last send has left something open. */
  const isLoading =
    copy !== null && (draft === null || (isElsewhere && draft.revision !== copy.draftRevision));
  const isOpenNow = ({ onshape }: OpenCopy) =>
    onshape !== null && copy?.onshape != null && isSamePart(onshape.source, copy.onshape.source);
  const send = async (way: SendWay) => {
    if (isLoading) return;
    setSaving(true);
    const places = hasNew ? asSeen() : null;
    const apply = async (revision: number | null) => {
      if (!places) return revision === null ? undefined : await actions.apply(way, revision);
      const now = await places;
      if (now === null || now.parts.length === 0) return;
      if (isReady && revision !== null) await actions.apply(way, revision, now);
      else if (isElsewhere) setToClose({ of: copy, placing: now, way, isOpen: true });
      else await actions.applyPlaces(way, now);
    };
    const sending = draft ? openEdits.settle(draft.revision, apply) : apply(null);
    await sending.finally(() => setSaving(false));
  };
  /** A part of the robot's own document cannot be added as a bought one. */
  const toKeep =
    copy?.onshape?.source.documentId === assembly.ref.documentId
      ? gt`To keep it in the assembly, open it from the assembly's own workspace and place it again.`
      : gt`To keep it in the assembly, paste its link under “Add a bought part”.`;
  /** What keeps the button from being used, and the way on. */
  const reason: { readonly text: string; readonly action?: ReactNode } | null = isBusyWithSend
    ? {
        text:
          batch.agreed && isAtWork(batch)
            ? gt`This can go after the send above.`
            : gt`Finish the last send first, then send this.`,
      }
    : stuck.length > 0
      ? {
          text: `${gt`${plural(
            { count: stuck.length },
            {
              one: part`${{ count: stuck.length }} new part is a copy of ${{ name }}, which is not in the assembly's workspace in Onshape. Take it back before you send.`,
              other: part`${{ count: stuck.length }} new parts are copies of ${{ name }}, which is not in the assembly's workspace in Onshape. Take them back before you send.`,
            },
          )}`} ${toKeep}`,
          action: (
            <Button size="xs" variant="outline" onClick={() => void newParts.takeBack(stuck)}>
              {gt`${plural(
                { count: stuck.length },
                { one: part`Take it back`, other: part`Take them back` },
              )}`}
            </Button>
          ),
        }
      : actions.pending === "apply" && !isReady
        ? { text: gt`Getting ready. This can take a moment.` }
        : null;
  return (
    <>
      {lastSend}
      {link.isAsking && copy !== null ? (
        <CadFirstSend
          statusLine={statusLine}
          threadRef={threadRef}
          copy={copy}
          syncing={props.syncing}
          isHeld={false}
          showsMilestone={false}
          isAsking
          onAsk={() => link.ask()}
          onClose={() => link.stop()}
          places={{
            count,
            asSeen: async () => {
              setSaving(true);
              const now = await asSeen();
              setSaving(false);
              return now;
            },
            onPress,
          }}
          className={cn(CAD_SURFACE_CLASS, "w-75 max-w-full")}
        />
      ) : (
        <InModelHeader at="end">
          <div className="flex flex-col items-end gap-0.5">
            <div className="flex items-center gap-1.5">
              {changes === 0 ? (
                <span id={summaryId} hidden>
                  {summary}
                </span>
              ) : (
                <SharedTooltipTrigger
                  label={summary}
                  render={
                    <span
                      id={summaryId}
                      role="img"
                      tabIndex={0}
                      aria-label={summary}
                      className="flex items-center gap-1"
                    >
                      <FileDiffIcon aria-hidden className="size-3.5" />
                      <span>{changes}</span>
                    </span>
                  }
                />
              )}
              {needsLink && !isBusyWithSend ? (
                // Asking before the last batch is known could start on top of unfinished work.
                <CadSendButton
                  threadRef={actions.threadRef}
                  key="link"
                  aria-describedby={
                    reason === null ? `${summaryId} ${linkHint}` : `${summaryId} ${reasonId}`
                  }
                  disabled={!batchQuery.isSuccess}
                  onClick={() => link.ask()}
                />
              ) : (
                <CadSendButton
                  threadRef={actions.threadRef}
                  aria-describedby={reason === null ? summaryId : `${reasonId} ${summaryId}`}
                  disabledReason={
                    !reason && waitingForPart && actions.pending === null
                      ? gt`Your part is being read from Onshape.`
                      : undefined
                  }
                  disabled={
                    isBusyWithSend ||
                    stuck.length > 0 ||
                    isLoading ||
                    // Sending before the last batch is known could start on top of unfinished work.
                    !batchQuery.isSuccess ||
                    isSaving ||
                    waitingForPart ||
                    isSignedOut ||
                    actions.pending !== null ||
                    broken !== undefined ||
                    hasUnreadableEdits
                  }
                  onPointerDown={onPress}
                  onClick={() => void send("merge")}
                  onCheckFirst={() => void send("check")}
                />
              )}
            </div>
            {needsLink && reason === null ? (
              <p
                id={linkHint}
                className="max-w-32 text-right leading-4 text-muted-foreground"
              >{gt`Choose an empty Part Studio first.`}</p>
            ) : null}
          </div>
        </InModelHeader>
      )}
      {openEdits.isStopped ? <OpenEditNote className={CAD_NOTE_CLASS} /> : null}
      {reason === null ? null : (
        <div
          className={cn(
            CAD_SURFACE_CLASS,
            "flex w-75 max-w-full flex-col items-start gap-2 p-3 text-muted-foreground",
          )}
        >
          <p id={reasonId} role="status">
            {reason.text}
          </p>
          {reason.action}
        </div>
      )}
      {toClose === null ? null : (
        <CloseQuestion
          of={toClose.of}
          // What came up since may be a reason not to close it, or another part is open by now.
          open={
            toClose.isOpen &&
            isElsewhere &&
            isOpenNow(toClose.of) &&
            batchQuery.isSuccess &&
            !isBusyWithSend
          }
          onOpenChange={(isOpen) => setToClose({ ...toClose, isOpen })}
          isMerging={toClose.way === "merge"}
          onConfirm={() =>
            void actions.applyPlaces(toClose.way, toClose.placing, toClose.of.draftRevision)
          }
        />
      )}
      {noticesHere}
    </>
  );
}

const isRequestError = Schema.is(CadRequestError);
const isFailure = (error: unknown, reason: CadRequestError["reason"]) =>
  isRequestError(error) && error.reason === reason;
const isAtWork = ({ state }: CadBatch) => !["merged", "merged-unverified"].includes(state._tag);

/** Asks before a part of another document makes room. */
function CloseQuestion(props: {
  readonly of: OpenCopy;
  /** The new parts go on into main, if nothing has to be decided. */
  readonly isMerging: boolean;
  readonly open: boolean;
  readonly onOpenChange: (isOpen: boolean) => void;
  readonly onConfirm: () => void;
}) {
  const { of, isMerging, ...dialog } = props;
  const gt = useGT();
  const name = of.onshape?.name ?? gt`New part`;
  const hasChanges = of.operationCount > 0;
  return (
    <CadConfirm
      {...dialog}
      title={gt`Close ${{ name }} and send?`}
      description={gt`New parts go to Onshape through a Part Studio in the assembly's workspace. ${{ name }} is somewhere else, so it closes.`}
      warnings={[
        hasChanges
          ? gt`What you or an agent changed in it and did not merge is lost, and so is its history. To keep that, cancel and send it beside the part first.`
          : // Only the server knows whether undo or redo leads anywhere.
            gt`Its undo and redo steps are lost.`,
      ]}
      confirmLabel={hasChanges ? gt`Drop changes and send` : gt`Close and send`}
      variant={hasChanges ? "destructive" : "default"}
    >
      {isMerging ? (
        <p className="text-muted-foreground">
          <T>If Onshape finds nothing wrong, the new parts go into your main workspace.</T>
        </p>
      ) : null}
    </CadConfirm>
  );
}
