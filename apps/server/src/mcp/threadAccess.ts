import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadShell,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { hasPendingBackgroundSubagent } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  hasThreadLinks,
  parseThreadLinkHref,
  threadLinkCandidates,
  threadLinkRefs,
} from "@t3tools/shared/threadLinks";
import * as Effect from "effect/Effect";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

// Attached-thread context ids are the thread id behind a `thread_` kind prefix.
const attachedThreadContextPrefix = "thread_";

/** The threads here that an id an agent pasted may name: a thread link or an attached-thread id. */
const candidateThreadIds = (threadId: ThreadId, environmentId: EnvironmentId) => {
  if (!hasThreadLinks(threadId)) {
    return threadId.startsWith(attachedThreadContextPrefix)
      ? [ThreadId.make(threadId.slice(attachedThreadContextPrefix.length))]
      : [];
  }
  const link = parseThreadLinkHref(threadId);
  const refs =
    link === null
      ? threadLinkRefs(threadId, environmentId)
      : threadLinkCandidates(link, environmentId);
  return refs.filter((ref) => ref.environmentId === environmentId).map((ref) => ref.threadId);
};

/** The failure for an unknown thread id, naming the thread the caller likely meant. */
export const threadNotFound = Effect.fn("mcp.threadNotFound")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadShell">,
  scope: McpInvocationContext.McpInvocationScope,
  threadId: ThreadId,
) {
  for (const candidate of candidateThreadIds(threadId, scope.environmentId)) {
    const shell = yield* threads.getThreadShell(candidate).pipe(Effect.orElseSucceed(() => null));
    if (shell !== null && shell.deletedAt === null) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: `\`${threadId}\` is not a thread id. Pass \`${candidate}\` instead.`,
      });
    }
  }
  return yield* new OrchestratorMcpFailure({
    code: "thread_not_found",
    message: `Thread ${threadId} was not found.`,
  });
});

export const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });

export interface CallerLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export interface Caller {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly caller: OrchestrationV2ThreadShell;
  readonly limits: CallerLimits;
}

export const loadCaller = Effect.fn("mcp.loadCaller")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const caller = yield* threads
    .getThreadShell(scope.thread.threadId)
    .pipe(Effect.mapError(unavailable));
  if (caller === null || caller.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The calling thread was not found.",
    });
  }
  return {
    scope,
    threads,
    caller,
    limits: { runtimeMode: caller.runtimeMode, interactionMode: caller.interactionMode },
  } satisfies Caller;
});

/** Background subagents keep their credentials until the provider exits; archived threads and other instances cannot act. */
const isLiveCallerShell = (
  shell: OrchestrationV2ThreadShell,
  providerInstanceId: ProviderInstanceId,
) =>
  shell.archivedAt === null &&
  shell.providerInstanceId === providerInstanceId &&
  (shell.activeRunId !== null ||
    hasPendingBackgroundSubagent(shell.pendingBackgroundTasks, providerInstanceId));

/** Callers need a live run, or its background subagent, in an unarchived thread. */
export const assertLiveCaller = ({ caller, scope }: Caller) =>
  isLiveCallerShell(caller, scope.thread.providerInstanceId)
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "The calling provider no longer owns an active thread run.",
        }),
      );

export const assertFullAccess = ({ limits }: Caller, message: string) =>
  limits.runtimeMode === "full-access" && limits.interactionMode === "default"
    ? Effect.void
    : Effect.fail(new OrchestratorMcpFailure({ code: "capability_denied", message }));
