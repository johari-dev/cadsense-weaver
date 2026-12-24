import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  CadAssembly,
  CadBatch,
  CadLocalCopyStatus,
  CadPlacing,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import { type EnvironmentQueryView, useEnvironmentQuery } from "../../state/query";
import { NO_MODEL } from "../edit/useBatchChecks";
import { CadBatchCard } from "./CadBatchCard";
import { changeCount } from "./cadChanges";
import { cadEnvironment } from "./cadEnvironment";
import { cadFailureText } from "./cadErrorText";
import { ActionFailure, RetryButton, useOnshapeSession } from "./CadNotes";
import { dismissalOf, hasBranches, isOfOtherPart, shownBatch } from "./cadStage";
import { CadSyncQuestion, type SyncQuestion } from "./CadSyncButton";
import { SignInButton } from "./SignInButton";
import { CAD_SURFACE_CLASS } from "./surface";
import { useCadActions } from "./useCadActions";

type OpenCopy = NonNullable<CadLocalCopyStatus["copy"]>;
const Dismissed = Schema.NullOr(Schema.String);

/** Parts go to Onshape together with the open part, which has to be in the robot's own document. */
export const canSendWith = (copy: OpenCopy | null, { ref }: CadAssembly) =>
  copy?.onshape?.source.documentId === ref.documentId &&
  copy.onshape.source.workspaceId === ref.workspaceId;

/** The batch that put parts on this robot, while there is something to say about it. */
export const isOfRobot = (batch: CadBatch, { ref }: CadAssembly) =>
  batch.plan.placed?.on.elementId === ref.elementId &&
  batch.plan.placed.on.documentId === ref.documentId;

/** Sends the open part's changes and the new parts as one, and shows how that stands, like beside the part. */
export function RobotSend(props: {
  readonly threadRef: ScopedThreadRef;
  readonly assembly: CadAssembly;
  readonly copy: OpenCopy;
  readonly syncing: boolean;
  readonly batchQuery: EnvironmentQueryView<CadBatch | null>;
  /** The new parts as they are on screen. Null without any. */
  readonly placing: CadPlacing | null;
}) {
  const { threadRef, assembly, copy, batchQuery, placing } = props;
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const messages = useMessages();
  const session = useOnshapeSession(threadRef).data;
  const user = session?._tag === "signed-in" ? session.accountId : session?._tag;
  const latest = batchQuery.data;
  const actions = useCadActions(
    threadRef,
    `${user}:${latest?.batchId}:${latest?.state._tag}:${placing?.revision}`,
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
  const [asked, setAsked] = useState<{ question: SyncQuestion; isOpen: boolean } | null>(null);
  const draft = draftQuery.data;
  const batch = shownBatch(latest, draft, dismissed);
  const isOther = batch !== null && isOfOtherPart(batch, copy);
  const broken = [draftQuery, batchQuery].find(({ error }) => error !== null);
  const isSignedOut = session?._tag === "signed-out";
  const notices = (
    <>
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
            them before you apply.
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
      return placing === null ? null : (
        <p className={cn(CAD_SURFACE_CLASS, "w-75 max-w-full p-3")}>
          <T>Your part's last changes are still open. Finish them beside the part first.</T>
        </p>
      );
    return (
      <>
        <CadBatchCard
          key={batch.batchId}
          batch={batch}
          draft={isOther ? null : draft}
          isOfOtherPart={isOther}
          syncing={props.syncing}
          actions={actions}
          onDiscard={async (asked) => {
            await actions.discard(asked);
          }}
          unreadableEdits={copy.workingFilesProblem !== null}
          notices={notices}
          rebuiltModel={NO_MODEL}
          placing={placing}
          onDismiss={() => setDismissed(dismissalOf(batch))}
          onAskBeforeSync={(question) => setAsked({ question, isOpen: true })}
        />
        {question}
      </>
    );
  }
  if (placing === null || draft === null) return null;
  const changes = changeCount(draft);
  const count = placing.parts.length;
  const hasNotices =
    isSignedOut ||
    actions.failed !== null ||
    broken !== undefined ||
    copy.workingFilesProblem !== null;
  return (
    <>
      <div className={cn(CAD_SURFACE_CLASS, "flex items-center gap-2 py-0.5 pr-0.5 pl-2.5")}>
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
        <Button
          size="xs"
          disabled={
            props.syncing ||
            isSignedOut ||
            actions.pending !== null ||
            broken !== undefined ||
            copy.workingFilesProblem !== null
          }
          onClick={() => void actions.apply(draft.revision, placing)}
        >
          <T>Apply</T>
        </Button>
      </div>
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
