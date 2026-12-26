import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  CadAssembly,
  CadBatch,
  CadLocalCopyStatus,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { useId, useRef, useState } from "react";

import { CadSendButton } from "./CadSendButton";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import { type EnvironmentQueryView, useEnvironmentQuery } from "../../state/query";
import { NO_MODEL } from "../edit/useBatchChecks";
import { BatchAnnouncement, CadBatchCard } from "./CadBatchCard";
import { changeCount } from "./cadChanges";
import { cadEnvironment } from "./cadEnvironment";
import { cadFailureText } from "./cadErrorText";
import { ActionFailure, RetryButton, useOnshapeSession } from "./CadNotes";
import { dismissalOf, hasBranches, isOfOtherPart, shownBatch } from "./cadStage";
import { isOn, type NewParts } from "./newParts";
import { CadFirstSend } from "./CadFirstSend";
import { discardWith, type LinkQuestion } from "./linkQuestion";
import { CadSyncQuestion, type SyncQuestion } from "./CadSyncButton";
import { SignInButton } from "./SignInButton";
import { CAD_SURFACE_CLASS } from "./surface";
import { useCadActions } from "./useCadActions";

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
export const isOfRobot = (batch: CadBatch, assembly: CadAssembly) =>
  isOn(batch.plan.placed?.on, assembly);

/** Sends the open part's changes and the new parts as one, and shows how that stands, like beside the part. */
export function RobotSend(props: {
  readonly threadRef: ScopedThreadRef;
  readonly assembly: CadAssembly;
  readonly copy: OpenCopy;
  readonly syncing: boolean;
  readonly batchQuery: EnvironmentQueryView<CadBatch | null>;
  readonly newParts: Pick<NewParts, "placing" | "look" | "asOnScreen">;
  /** All that others changed is marked on the model. */
  readonly showsChanges: boolean;
  /** As in `needsLinkFor`. */
  readonly needsLink: boolean;
  readonly link: LinkQuestion;
}) {
  const { threadRef, assembly, copy, batchQuery, newParts, needsLink, link } = props;
  const { placing } = newParts;
  const hasNew = placing !== null && placing.parts.length > 0;
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const linkHint = useId();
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
  /** What was on screen when the user pressed Send, which can save a number that was still being typed. */
  const pressed = useRef<number | null>(null);
  const [asked, setAsked] = useState<{ question: SyncQuestion; isOpen: boolean } | null>(null);
  const draft = draftQuery.data;
  const batch = shownBatch(latest, draft, dismissed);
  const isOther = batch !== null && isOfOtherPart(batch, copy);
  const broken = [draftQuery, batchQuery].find(({ error }) => error !== null);
  const isSignedOut = session?._tag === "signed-out";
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
      {broken === undefined ? null : (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-destructive-foreground">
            {cadFailureText(broken.failure, messages)}
          </p>
          <RetryButton onClick={broken.refresh} />
        </div>
      )}
      {copy.workingFilesProblem === null ? null : (
        <p>
          <T>
            Some edits to the working files could not be read, so they are not in the draft. Fix
            them before you send.
          </T>
        </p>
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
  if (batch !== null) {
    // One without parts for this robot is of the open part alone, and shown beside that.
    if (!isOfRobot(batch, assembly))
      return !hasNew ? null : (
        <p className={cn(CAD_SURFACE_CLASS, "w-75 max-w-full p-3")}>
          {needsLink && !("mergedInto" in batch.state) ? (
            <T>
              Your part was sent to another document than the robot's. Discard that beside the part,
              then send it from here.
            </T>
          ) : (
            <T>Your part's last changes are still open. Finish them beside the part first.</T>
          )}
        </p>
      );
    return (
      <>
        <BatchAnnouncement batch={batch} />
        <CadBatchCard
          key={batch.batchId}
          batch={batch}
          draft={isOther ? null : draft}
          isOfOtherPart={isOther}
          syncing={props.syncing}
          actions={actions}
          onDiscard={discardWith(actions, link)}
          unreadableEdits={copy.workingFilesProblem !== null}
          notices={notices}
          rebuiltModel={NO_MODEL}
          robot={{ placing, showsChanges: props.showsChanges }}
          onDismiss={() => setDismissed(dismissalOf(batch))}
          onAskBeforeSync={(question) => setAsked({ question, isOpen: true })}
        />
        {question}
      </>
    );
  }
  if (!hasNew) return null;
  const changes = draft === null ? 0 : changeCount(draft);
  const count = placing.parts.length;
  const onPress = () => {
    pressed.current = newParts.look();
  };
  const asSeen = async () => {
    const seen = pressed.current ?? newParts.look();
    pressed.current = null;
    setSaving(true);
    const now = await newParts.asOnScreen(seen);
    setSaving(false);
    return now;
  };
  const send = async () => {
    if (draft === null) return;
    const now = await asSeen();
    if (now !== null && now.parts.length > 0) await actions.apply(draft.revision, now);
  };
  const hasNotices =
    (isSignedOut && !needsLink && !link.isAsking) ||
    actions.failed !== null ||
    broken !== undefined ||
    copy.workingFilesProblem !== null;
  return (
    <>
      {link.isAsking ? (
        <CadFirstSend
          threadRef={threadRef}
          copy={copy}
          syncing={props.syncing}
          isHeld={false}
          showsMilestone={false}
          isAsking
          onAsk={() => link.ask()}
          onClose={() => link.stop()}
          places={{ count, asSeen, onPress }}
          className={cn(CAD_SURFACE_CLASS, "w-75 max-w-full")}
        />
      ) : (
        <div className={cn(CAD_SURFACE_CLASS, "flex items-center gap-2 py-0.5 pr-0.5 pl-2.5")}>
          <div>
            <span className="font-medium">
              {changes === 0
                ? null
                : `${gt`${plural(
                    { count: changes },
                    {
                      one: part`${{ count: changes }} change`,
                      other: part`${{ count: changes }} changes`,
                    },
                  )}`}, `}
              {gt`${plural(
                { count },
                { one: part`${{ count }} new part`, other: part`${{ count }} new parts` },
              )}`}
            </span>
            {needsLink ? (
              <p
                id={linkHint}
                className="text-muted-foreground"
              >{gt`Choose an empty Part Studio first.`}</p>
            ) : null}
          </div>
          {needsLink ? (
            // Asking before the last batch is known could start on top of unfinished work.
            <CadSendButton
              key="link"
              aria-describedby={linkHint}
              disabled={!batchQuery.isSuccess}
              onClick={() => link.ask()}
            />
          ) : (
            <CadSendButton
              disabled={
                draft === null ||
                // Sending before the last batch is known could start on top of unfinished work.
                !batchQuery.isSuccess ||
                isSaving ||
                props.syncing ||
                isSignedOut ||
                actions.pending !== null ||
                broken !== undefined ||
                copy.workingFilesProblem !== null
              }
              onPointerDown={onPress}
              onClick={() => void send()}
            />
          )}
        </div>
      )}
      {hasNotices ? (
        <div
          className={cn(CAD_SURFACE_CLASS, "flex w-75 max-w-full flex-col items-start gap-2 p-3")}
        >
          {notices}
        </div>
      ) : null}
    </>
  );
}
