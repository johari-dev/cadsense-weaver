import {
  type AtomCommandResult,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { CadBatchId, ScopedThreadRef } from "@t3tools/contracts";
import { useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { cadEnvironment } from "./cadEnvironment";

export type CadAction = "import" | "sync" | "apply" | "merge" | "check" | "discard";

interface ActionState {
  /** One at a time: each may change what the others would do. */
  readonly pending: CadAction | null;
  readonly failed: {
    readonly action: CadAction;
    readonly error: unknown;
    readonly situation: string;
  } | null;
}

/**
 * The panel's calls to Onshape. Call these from a click and nowhere else. A failure is forgotten once
 * `situation` is no longer what it was at the click, because it no longer says what stands in the way.
 */
export function useCadActions({ environmentId, threadId }: ScopedThreadRef, situation: string) {
  const [state, setState] = useState<ActionState>({ pending: null, failed: null });
  const quiet = { reportFailure: false };
  const importPartStudio = useAtomCommand(cadEnvironment.importPartStudio, quiet);
  const sync = useAtomCommand(cadEnvironment.sync, quiet);
  const apply = useAtomCommand(cadEnvironment.apply, quiet);
  const merge = useAtomCommand(cadEnvironment.merge, quiet);
  const discard = useAtomCommand(cadEnvironment.discard, quiet);

  const run = async (action: CadAction, call: Promise<AtomCommandResult<unknown, unknown>>) => {
    setState({ pending: action, failed: null });
    const result = await call;
    setState({
      pending: null,
      // A lost connection says nothing about the result. The status streams do, once it is back.
      failed:
        result._tag === "Failure" && !isAtomCommandOutcomeUnknown(result)
          ? { action, error: squashAtomCommandFailure(result), situation }
          : null,
    });
  };

  return {
    pending: state.pending,
    failed: state.failed?.situation === situation ? state.failed : null,
    importPartStudio: (url: string) =>
      run("import", importPartStudio({ environmentId, input: { threadId, url } })),
    /** `discardRevision` is the draft whose changes the user agreed to lose. */
    sync: (discardRevision?: number) =>
      run(
        "sync",
        sync({
          environmentId,
          input: { threadId, ...(discardRevision === undefined ? {} : { discardRevision }) },
        }),
      ),
    apply: (revision: number) =>
      run("apply", apply({ environmentId, input: { threadId, revision } })),
    merge: (batchId: CadBatchId) =>
      run("merge", merge({ environmentId, input: { threadId, batchId } })),
    /** In a state where the server only finds out what became of a merge. */
    checkMerge: (batchId: CadBatchId) =>
      run("check", merge({ environmentId, input: { threadId, batchId } })),
    discard: (batchId: CadBatchId) =>
      run("discard", discard({ environmentId, input: { threadId, batchId } })),
  };
}
export type CadActions = ReturnType<typeof useCadActions>;
