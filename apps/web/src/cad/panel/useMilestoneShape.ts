import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { CadLocalResult, CadMilestoneId, ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useEffect, useEffectEvent, useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { cadEnvironment } from "./cadEnvironment";

/** Asking while disconnected fails at once and costs nothing. */
const RECONNECT_CHECK_MS = 500;
const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** One decision by the user to look at a milestone. */
export interface MilestoneChoice {
  readonly id: symbol;
  readonly milestoneId: CadMilestoneId;
  readonly revision: number;
  /** Asked again by itself, because someone else had the server build another one meanwhile. */
  readonly isRepeat: boolean;
}

/**
 * Has the server rebuild a milestone for as long as the user looks at it, which can take minutes. It
 * keeps the shapes used last, and only the server knows which, so every choice asks again, and so does
 * each sync while it is wanted.
 */
export function useMilestoneShape(
  { environmentId, threadId }: ScopedThreadRef,
  choice: MilestoneChoice | null,
  /** Another one whenever what the draft starts from may have changed. A milestone starts from it too. */
  latestBase: string | null,
  /** While another shape is chosen, nobody waits for this one, and its rebuild would hold up the draft's. */
  isWanted: boolean,
): {
  readonly result: CadLocalResult | null;
  readonly failure: unknown;
  /** False for an answer from before the last sync, after which it is built again once it is wanted. */
  readonly isLatest: boolean;
} {
  const command = useAtomCommand(cadEnvironment.rebuildMilestone, { reportFailure: false });
  const [answer, setAnswer] = useState<{
    readonly to: symbol;
    readonly base: string | null;
    readonly result: CadLocalResult | null;
    readonly failure: unknown;
  } | null>(null);
  const [base, setBase] = useState(latestBase);
  if (isWanted && base !== latestBase) setBase(latestBase);
  // Not a dependency below: a new function must not start minutes of work over.
  const rebuild = useEffectEvent(command);
  const id = choice?.id;
  const milestoneId = choice?.milestoneId;
  // Back from another thread.
  const isAnswered = useEffectEvent(() => answer?.to === id && answer?.base === base);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the rebuild on the server lasts as long as this call, so it has to end when the user looks at something else
  useEffect(() => {
    if (id === undefined || milestoneId === undefined || isAnswered()) return;
    const stop = new AbortController();
    const { signal } = stop;
    const ask = async () => {
      while (!signal.aborted) {
        const input = { threadId, milestoneId };
        const answered = await rebuild({ environmentId, input }, { signal });
        if (signal.aborted) return;
        if (answered._tag === "Success") {
          return setAnswer({ to: id, base, result: answered.value, failure: null });
        }
        const failure = squashAtomCommandFailure(answered);
        if (!isUnavailable(failure) && !isAtomCommandOutcomeUnknown(answered)) {
          return setAnswer({ to: id, base, result: null, failure });
        }
        await new Promise((resolve) => setTimeout(resolve, RECONNECT_CHECK_MS));
      }
    };
    void ask();
    return () => stop.abort();
  }, [id, milestoneId, base, environmentId, threadId]);

  // An answer to an earlier choice may be about a shape that is gone.
  const isCurrent = answer !== null && answer.to === id && answer.base === base;
  const { result, failure } = isCurrent ? answer : { result: null, failure: null };
  return { result, failure, isLatest: base === latestBase };
}
