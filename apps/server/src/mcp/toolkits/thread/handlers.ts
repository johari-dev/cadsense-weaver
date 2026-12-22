import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { loadCaller, unavailable } from "../../threadAccess.ts";
import { ThreadToolkit } from "./tools.ts";

const DEFAULT_PROJECT_LIST_LIMIT = 50;

export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  t3_project_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const { projects } = yield* service.snapshot.pipe(Effect.mapError(unavailable));
      const start = input.cursor ?? 0;
      const end = start + (input.limit ?? DEFAULT_PROJECT_LIST_LIMIT);
      return {
        projects: projects
          .slice(start, end)
          .map(({ id, title, workspaceRoot }) => ({ id, title, workspaceRoot })),
        nextCursor: end < projects.length ? end : null,
      };
    }),
  ),
  t3_thread_list: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listThreads(scope, input);
    }),
  ),
  t3_thread_read: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.readThread(scope, input);
    }),
  ),
  t3_thread_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const { caller, scope } = yield* loadCaller();
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const { matches } = yield* threadSearch
        .searchThreads({ ...input, projectId: input.projectId ?? caller.projectId })
        .pipe(Effect.mapError(unavailable));
      return {
        currentThreadId: scope.thread.threadId,
        matches: matches.map((match) => ({
          ...match,
          link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
        })),
      };
    }),
  ),
  // Claude can start a turn by itself before its run starts here, so a live-run check would refuse the mark.
  t3_background_wait: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return yield* threads
        .awaitBackgroundTasks({
          threadId: scope.thread.threadId,
          taskIds: input.taskIds,
          awaited: input.waiting ?? true,
          needsUserAction: input.needsUserAction === true,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause.reason === "unmatched" ||
                  cause.reason === "unsupported" ||
                  cause.reason === "user_action_unsupported"
                    ? "invalid_request"
                    : "orchestration_error",
                message: cause.message,
              }),
          ),
        );
    }),
  ),
});
