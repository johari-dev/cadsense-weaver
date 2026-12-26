import {
  clampedPositiveInt,
  NonNegativeInt,
  OrchestrationSearchThreadsInput,
  OrchestrationThreadSearchMatch,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadListInput,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    OrchestratorMcpService.OrchestratorMcpService,
  ],
};

const ProjectListTool = Tool.make("t3_project_list", {
  ...shared,
  description: "List projects, for a `projectId` to list or search threads by.",
  parameters: Schema.Struct({
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Struct({
    projects: Schema.Array(
      Schema.Struct({ id: ProjectId, title: Schema.String, workspaceRoot: Schema.String }),
    ),
    nextCursor: Schema.NullOr(NonNegativeInt),
  }),
  dependencies: [...shared.dependencies, ProjectService.ProjectService],
})
  .annotate(Tool.Title, "List projects")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadListTool = Tool.make("t3_thread_list", {
  ...shared,
  description:
    "List threads, newest first. Default: this project. Page with `cursor`. `settled` means the thread is marked as done. `completed` is a run status.",
  parameters: OrchestratorMcpThreadListInput,
  success: OrchestratorMcpThreadListResult,
})
  .annotate(Tool.Title, "List threads")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadReadTool = Tool.make("t3_thread_read", {
  ...shared,
  description:
    "Read a thread. View `messages` (default) or `activity` (all items). Newest first; older: `beforePosition=earlierPosition`. From the start: `afterPosition=-1`, then `nextPosition`. Cut-off text: `itemId` with `textOffset=nextTextOffset`. In your reply, name a thread by its `link` verbatim.",
  parameters: OrchestratorMcpThreadReadInput,
  success: OrchestratorMcpThreadReadResult,
})
  .annotate(Tool.Title, "Read a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadSearchTool = Tool.make("t3_thread_search", {
  ...shared,
  description:
    "Search threads by title, project and message text. Default: this project. Not exhaustive.",
  parameters: Schema.Struct({
    ...OrchestrationSearchThreadsInput.fields,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    currentThreadId: ThreadId,
    matches: Schema.Array(
      Schema.Struct({
        threadId: OrchestrationThreadSearchMatch.fields.threadId,
        projectId: OrchestrationThreadSearchMatch.fields.projectId,
        title: Schema.String,
        link: Schema.String,
        source: Schema.Literals(["title", "user", "assistant"]),
        snippet: Schema.optional(OrchestrationThreadSearchMatch.fields.snippet),
        messageCreatedAt: Schema.optional(OrchestrationThreadSearchMatch.fields.messageCreatedAt),
      }),
    ),
  }),
  dependencies: [...shared.dependencies, ThreadSearch.ThreadSearch],
})
  .annotate(Tool.Title, "Search threads")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const BackgroundWaitTool = Tool.make("t3_background_wait", {
  ...shared,
  description:
    "Keep this thread Working until background commands or Monitors finish. Call it before you end your turn to wait. Not for subagents or servers left running. `waiting=false` clears.",
  parameters: Schema.Struct({
    taskIds: Schema.Array(TrimmedNonEmptyString).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(20),
    ),
    waiting: Schema.optional(Schema.Boolean),
    needsUserAction: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    matched: Schema.Array(Schema.String),
    unmatched: Schema.Array(Schema.String),
  }),
})
  .annotate(Tool.Title, "Wait on background work")
  // Only marks which tasks keep the thread Working; Claude Plan mode blocks tools without this.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  // Claude Code defers MCP tools behind ToolSearch; agents that call this without loading guess `taskId`.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true })
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutBackgroundWait);

export const ThreadToolkit = Toolkit.make(
  ProjectListTool,
  ThreadListTool,
  ThreadReadTool,
  ThreadSearchTool,
  BackgroundWaitTool,
);
