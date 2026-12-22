import { useMessages, msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useStableCallback } from "../../hooks/useStableCallback";
import { type EnvironmentId, type ThreadId, type RunId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { newThreadId } from "~/lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { threadEnvironment } from "../../state/threads";
import { waitForThreadShell } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { makeThreadErrorSetter } from "../ChatView.logic";
/** Forks a new thread from a run in this one, then opens it. */
export function useForkFromRun({
  environmentId,
  activeThread,
  activeEnvironmentUnavailable,
  setThreadError,
}: {
  readonly environmentId: EnvironmentId;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeEnvironmentUnavailable: boolean;
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const router = useRouter();

  const forkThreadFromRun = useAtomCommand(threadEnvironment.forkFromRun, {
    reportFailure: false,
  });

  const onForkFromRun = async (input: {
    readonly sourceThreadId: ThreadId;
    readonly runId: RunId;
  }) => {
    if (!activeThread || activeEnvironmentUnavailable) return;
    const sourcePathname = (router.state.resolvedLocation ?? router.state.location).pathname;
    const targetThreadId = newThreadId();
    const targetThreadRef = scopeThreadRef(environmentId, targetThreadId);
    const result = await forkThreadFromRun({
      environmentId,
      input: {
        sourceThreadId: input.sourceThreadId,
        targetThreadId,
        runId: input.runId,
        title: m(msg`${{ title: activeThread.title }} fork`),
      },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setThreadError(
          activeThread.id,
          thrownErrorMessage(error, m) ?? m(msg("Failed to fork this response.")),
        );
      }
      return;
    }
    const targetThreadReady = await waitForThreadShell(targetThreadRef);
    if (!targetThreadReady) {
      setThreadError(
        activeThread.id,
        m(
          msg(
            "The fork was created, but its thread data did not arrive. Try opening it from the sidebar.",
          ),
        ),
      );
      return;
    }
    // The source is the chat on screen; latestLocation also holds a pending navigation away from it.
    if (router.latestLocation.pathname !== sourcePathname) return;
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(targetThreadRef),
    });
  };
  return useStableCallback(onForkFromRun);
}
