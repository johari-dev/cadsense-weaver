import { isAtomCommandOutcomeUnknown } from "@t3tools/client-runtime/state/runtime";
import type { CadBatch, CadBatchId } from "@t3tools/contracts";

import type { CadActions } from "./useCadActions";

/** The question where in Onshape a part should go. The same one beside the part and beside the robot. */
export interface LinkQuestion {
  readonly isAsking: boolean;
  /** With a batch, asks once that one is discarded. */
  readonly ask: (after?: CadBatchId) => void;
  /** With a batch, only if the question waits for that one. */
  readonly stop: (after?: CadBatchId) => void;
}

/** Discards the batch as the user confirmed it, and then asks where else the part should go if wanted. */
export const discardWith =
  (actions: CadActions, link: LinkQuestion) => async (asked: CadBatch, asksForLink: boolean) => {
    // An earlier wish ends here too: whoever goes back to the draft does not want another link.
    if (asksForLink) link.ask(asked.batchId);
    else link.stop(asked.batchId);
    const result = await actions.discard(asked);
    // The branch may still be there after an answer. Without one, the batch will say so itself.
    const isKept =
      result._tag === "Success"
        ? result.value.state._tag !== "discarded"
        : !isAtomCommandOutcomeUnknown(result);
    if (asksForLink && isKept) link.stop(asked.batchId);
  };
