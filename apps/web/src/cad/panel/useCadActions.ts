import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type CadAssemblyStatus,
  type CadBatch,
  type CadBatchId,
  type CadPlacing,
  type CadSyncInput,
  CadRequestError,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";

import { useAtomCommand } from "../../state/use-atom-command";
import { cadEnvironment } from "./cadEnvironment";

/** By thread, the send whose merge was asked for. Outlives the view that asked, which can close meanwhile. */
const useAskedMerges = create<Readonly<Record<string, CadBatch | undefined>>>(() => ({}));
/** So long the news of a merge may come after the answer to it. Both come from the same server. */
const NEWS_BY_MS = 5_000;
const forgetMerge = (key: string, asked: CadBatch) =>
  useAskedMerges.setState((now) => (now[key] === asked ? { [key]: undefined } : now));
/** The same send can be ready once more on another branch, because main had moved. */
const isAsAsked = (asked: CadBatch, now: CadBatch | null) =>
  now?.batchId === asked.batchId &&
  now.state._tag === asked.state._tag &&
  now.checkedBranch === asked.checkedBranch &&
  now.branchWorkspaceId === asked.branchWorkspaceId;
/** Keep replacement and milestone restoration guarded until the server announces the merge. */
export const useIsMerging = (threadRef: ScopedThreadRef) => {
  const key = scopedThreadKey(threadRef);
  return useAskedMerges((now) => now[key] !== undefined);
};
/** The user has clicked Merge on just this send, and the server has not said yet what becomes of it. */
export const useIsMergeAsked = (threadRef: ScopedThreadRef, batch: CadBatch | null) => {
  const key = scopedThreadKey(threadRef);
  return useAskedMerges((now) => {
    const asked = now[key];
    return asked !== undefined && isAsAsked(asked, batch);
  });
};
/**
 * For the panel, once. From the first news of that send its own state says what may change, and an answer to the
 * request can stay away for good. `batch` is undefined until it is known.
 */
export function useEndsMerge(threadRef: ScopedThreadRef, batch: CadBatch | null | undefined) {
  const key = scopedThreadKey(threadRef);
  const asked = useAskedMerges((now) => now[key]);
  const isEnded = asked !== undefined && batch !== undefined && !isAsAsked(asked, batch);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- kept outside React for all views, and only the server's news of the send ends it
  useEffect(() => {
    if (isEnded) forgetMerge(key, asked);
  }, [isEnded, key, asked]);
}

export type CadAction =
  | "import"
  | "cancel"
  | "open-part"
  | "start"
  | "send"
  | "sync"
  | "apply"
  | "merge"
  | "stop"
  | "check"
  | "discard";

const isRequestError = Schema.is(CadRequestError);

const isRefusedFor = (
  result: AtomCommandResult<unknown, unknown>,
  reason: CadRequestError["reason"],
) => {
  if (result._tag !== "Failure") return false;
  const error = squashAtomCommandFailure(result);
  return isRequestError(error) && error.reason === reason;
};
/** The server refused, because this would drop changes, or versions that undo or redo leads to. */
export const wouldDropWork = (result: AtomCommandResult<unknown, unknown>) =>
  isRefusedFor(result, "draft-has-edits");

export const syncRefusal = (result: AtomCommandResult<unknown, unknown>) => {
  if (result._tag !== "Failure") return undefined;
  const error = squashAtomCommandFailure(result);
  return isRequestError(error) && error.reason === "draft-has-edits" ? error : undefined;
};

type SeenPlacing = Pick<CadPlacing, "on" | "revision">;

interface ActionState {
  /** One at a time: each may change what the others would do. */
  readonly pending: CadAction | null;
  readonly failed: {
    readonly action: CadAction;
    readonly error: unknown;
    readonly situation: string;
    readonly branches: string | undefined;
  } | null;
}

/** Whether a click on Send is the yes to the merge too, or only to a check on a temporary branch. */
export type SendWay = "merge" | "check";

/**
 * Call these from a click and nowhere else. Each answers with its result, which a
 * lost connection leaves unknown. A failure is forgotten once `situation` is another than at the click. A failed discard stays while there
 * are branches: the server may settle a lost merge first, and then fail to delete the branch.
 */
export function useCadActions(
  threadRef: ScopedThreadRef,
  situation: string,
  /** Names the batch whose temporary branches are still there, for the user signed in now. */
  branches?: string,
) {
  const { environmentId, threadId } = threadRef;
  const [state, setState] = useState<ActionState>({ pending: null, failed: null });
  const quiet = { reportFailure: false };
  const readLink = useAtomCommand(cadEnvironment.readLink, quiet);
  const importPartStudio = useAtomCommand(cadEnvironment.importPartStudio, quiet);
  const openAssembly = useAtomCommand(cadEnvironment.openAssembly, quiet);
  const syncAssembly = useAtomCommand(cadEnvironment.syncAssembly, quiet);
  const cancelAssembly = useAtomCommand(cadEnvironment.cancelAssembly, quiet);
  const opening = useRef<AbortController>(null);
  const startPart = useAtomCommand(cadEnvironment.startPart, quiet);
  const setTarget = useAtomCommand(cadEnvironment.setTarget, quiet);
  const sync = useAtomCommand(cadEnvironment.sync, quiet);
  const apply = useAtomCommand(cadEnvironment.apply, quiet);
  const merge = useAtomCommand(cadEnvironment.merge, quiet);
  const checkMerge = useAtomCommand(cadEnvironment.checkMerge, quiet);
  const discard = useAtomCommand(cadEnvironment.discard, quiet);
  const stopSend = useAtomCommand(cadEnvironment.stopSend, quiet);

  const inputOf = (way: SendWay, revision: number, placing?: SeenPlacing) => ({
    environmentId,
    input: {
      threadId,
      revision,
      ...(way === "merge" && { mergesWhenClean: true }),
      ...(placing && { placing: { on: placing.on, revision: placing.revision } }),
    },
  });

  const whileMerging = async <E>(
    asked: CadBatch,
    request: Promise<AtomCommandResult<CadBatch, E>>,
  ) => {
    const key = scopedThreadKey(threadRef);
    useAskedMerges.setState({ [key]: asked });
    const result = await request;
    // The answer can be here before that news, and then the news ends it.
    const isUnderWay = result._tag === "Success" && !isAsAsked(asked, result.value);
    // Not only then: by the time this window looks again, all can be as at the click.
    if (isUnderWay) setTimeout(forgetMerge, NEWS_BY_MS, key, asked);
    else forgetMerge(key, asked);
    return result;
  };
  const run = async <Result extends AtomCommandResult<unknown, unknown>>(
    action: CadAction,
    call: Promise<Result>,
    /** The caller turns this refusal into a question, so it is no failure to show. */
    isQuestion: (result: Result) => boolean = () => false,
  ) => {
    setState({ pending: action, failed: null });
    const result = await call;
    // A lost connection says nothing about the result. The status streams do, once it is back.
    const failed =
      result._tag === "Failure" &&
      !isAtomCommandOutcomeUnknown(result) &&
      !isAtomCommandInterrupted(result) &&
      !isQuestion(result)
        ? { action, error: squashAtomCommandFailure(result), situation, branches }
        : null;
    setState({ pending: null, failed });
    return result;
  };

  const { failed } = state;
  const stillApplies =
    failed?.action === "discard" && failed.branches !== undefined
      ? failed.branches === branches
      : failed?.situation === situation;
  // Forgotten for good, or it would be back when the user signs in again.
  if (failed !== null && !stillApplies) setState({ ...state, failed: null });

  return {
    /** Of whose chat they are. */
    threadRef,
    pending: state.pending,
    failed: stillApplies ? failed : null,
    /** Opens an assembly once its parts are known, or a Part Studio, in a thread without a CAD. */
    open: (url: string, openingId?: string) => {
      const { signal } = (opening.current = new AbortController());
      const openEither = async () => {
        const link = await readLink({ environmentId, input: { url } }, { signal });
        if (link._tag === "Failure") return link;
        if (link.value._tag !== "tab") {
          const reason = link.value._tag === "version" ? "saved-version" : "no-tab";
          return AsyncResult.failure(Cause.fail(new CadRequestError({ reason })));
        }
        const input = {
          environmentId,
          input: { threadId, url: link.value.url, onlyIfEmpty: true },
        };
        // A stop can cross the answer. After the server returns, interrupting the call alone does nothing.
        if (openingId)
          signal.addEventListener(
            "abort",
            () => {
              void cancelAssembly({ environmentId, input: { threadId, openingId } });
            },
            { once: true },
          );
        const opened = await openAssembly(
          openingId ? { environmentId, input: { ...input.input, openingId } } : input,
          { signal },
        );
        return isRefusedFor(opened, "not-an-assembly")
          ? importPartStudio(input, { signal })
          : opened;
      };
      return run("import", openEither());
    },
    /** Ends an `open` that has not answered yet. */
    stopOpening: () => opening.current?.abort(),
    /** Closes a robot that has nothing to show yet. */
    cancelAssembly: ({ revision }: CadAssemblyStatus) =>
      run("cancel", cancelAssembly({ environmentId, input: { threadId, revision } })),
    /**
     * Opens a part of the robot instead of the one that is open. The answer can be `wouldDropWork`, which
     * is a failure like any other unless the caller `canAsk` about it.
     */
    openPart: (
      url: string,
      canAsk: boolean,
      discardRevision?: number,
      onlyOver?: { draft: number; placing: SeenPlacing },
    ) =>
      run(
        "open-part",
        importPartStudio({
          environmentId,
          input: {
            threadId,
            url,
            ...(discardRevision === undefined ? {} : { discardRevision }),
            ...(onlyOver && { onlyOver }),
          },
        }),
        (result) => canAsk && wouldDropWork(result),
      ),
    syncAssembly: () => run("sync", syncAssembly({ environmentId, input: { threadId } })),
    /** Only for a thread without a part, because it does not ask about losing one. */
    startPart: () => run("start", startPart({ environmentId, input: { threadId } })),
    /** Sends the draft at `revision` to an empty Part Studio, which it then belongs to. `placing` as in `apply`. */
    sendTo: (
      way: SendWay,
      url: string,
      revision: number,
      placing?: SeenPlacing,
      onLinked?: (from: number, to: number) => void,
    ) => {
      const send = async () => {
        const linked = await setTarget({ environmentId, input: { threadId, revision, url } });
        if (linked._tag === "Failure") return linked;
        onLinked?.(revision, linked.value.revision);
        return apply(inputOf(way, linked.value.revision, placing));
      };
      return run("send", send());
    },
    /**
     * `discardRevision` is the draft whose changes the user agreed to lose. Without it, the answer can be
     * `wouldDropWork`, and the caller must ask.
     */
    sync: (input: Omit<CadSyncInput, "threadId"> = {}) =>
      run(
        "sync",
        sync({
          environmentId,
          input: { threadId, ...input },
        }),
        (result) => input.discardRevision === undefined && wouldDropWork(result),
      ),
    /** With the new parts on the robot as they were on screen, if any. */
    apply: (way: SendWay, revision: number, placing?: SeenPlacing) =>
      run("apply", apply(inputOf(way, revision, placing))),
    takeBackSizes: (undoSizeSend: CadBatchId, revision: number) =>
      run(
        "apply",
        apply({
          environmentId,
          input: { threadId, revision, mergesWhenClean: true, undoSizeSend },
        }),
      ),
    queue: (batch: CadBatch, revision: number) => {
      const { input } = inputOf("merge", revision);
      return run("apply", apply({ environmentId, input: { ...input, queueAfter: batch.batchId } }));
    },
    /** A check stays a check. Continuing a send cannot approve a different batch. */
    resume: ({ batchId, agreed, plan }: CadBatch) => {
      const { input } = inputOf("check", plan.draftRevision, plan.placed);
      return run(
        "apply",
        apply({ environmentId, input: { ...input, ...(agreed && { resumeSend: batchId }) } }),
      );
    },
    /**
     * Sends the new parts on the robot without an open part of its document. `closes` is the draft of an open
     * part of another one, which the user agreed to close.
     */
    applyPlaces: (way: SendWay, { on, revision }: SeenPlacing, closes?: number) =>
      run(
        "apply",
        apply({
          environmentId,
          input: {
            threadId,
            placing: { on, revision },
            ...(way === "merge" && { mergesWhenClean: true }),
            ...(closes === undefined ? {} : { closes }),
          },
        }),
      ),
    /** Merges the checked branch of the batch as the user confirmed it, and no other. */
    merge: (batch: CadBatch) => {
      const { batchId, checkedBranch } = batch;
      if (checkedBranch === null) return;
      const input = { threadId, batchId, checkedBranch };
      // A copy, so that a second click on the same send has a lock of its own.
      return run("merge", whileMerging({ ...batch }, merge({ environmentId, input })));
    },
    /** Only finds out what became of a merge. */
    checkMerge: (batchId: CadBatchId) =>
      run("check", checkMerge({ environmentId, input: { threadId, batchId } })),
    /** Before its merge. Refused once that has begun. */
    stopSend: (batchId: CadBatchId) =>
      run("stop", stopSend({ environmentId, input: { threadId, batchId } })),
    /** Refused when the batch is no longer the one the user confirmed. */
    discard: ({ batchId, state, checkedBranch, branchWorkspaceId, replacedBranchIds }: CadBatch) =>
      run(
        "discard",
        discard({
          environmentId,
          input: {
            threadId,
            batchId,
            seen: { state: state._tag, checkedBranch, branchWorkspaceId, replacedBranchIds },
          },
        }),
      ),
  };
}
export type CadActions = ReturnType<typeof useCadActions>;
