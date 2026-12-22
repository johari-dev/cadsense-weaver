import {
  McpServerName,
  OrchestratorMcpFailure,
  ProjectId,
  SecretRef,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  Settings.ServerSettingsService,
  ThreadCommandExecutor.ThreadCommandExecutor,
  McpSignIn.McpSignIn,
  SecretRequests.SecretRequests,
  Project.ProjectService,
];
// A secret is never a plain value: settings.json holds plain values as written.
const McpValueRead = Schema.Union([Schema.String, Schema.Struct({ stored: Schema.Boolean })]);
const McpValueWrite = Schema.Union([
  Schema.String,
  Schema.Struct({ secretRef: SecretRef, prefix: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ stored: Schema.Literal(true) }),
]);
const mcpServerFields = <Value extends Schema.Top>(value: Value) =>
  Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
    command: Schema.optionalKey(TrimmedNonEmptyString),
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    env: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    url: Schema.optionalKey(TrimmedNonEmptyString),
    headers: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    oauth: Schema.optionalKey(
      Schema.Struct({
        clientId: TrimmedNonEmptyString,
        clientSecret: Schema.optionalKey(value),
      }),
    ),
  });
const shared = { failure: OrchestratorMcpFailure, failureMode: "return" as const, dependencies };
const McpServersReadTool = Tool.make("t3_mcp_servers_read", {
  ...shared,
  description:
    "List the MCP servers the app gives agents, or with `projectId` that project's own entries. A secret shows as `{ stored }`.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const McpServerUpdateTool = Tool.make("t3_mcp_server_update", {
  ...shared,
  description:
    "Add, replace or remove (`server: null`) an MCP server the app gives agents. Only when the user asks. Give `command` (+ `args`, `env`) or `url` (+ `headers`, `oauth`). Never write a secret as plain text: use `{ secretRef, prefix? }` from `request_secret`, `${ENV_VAR}`, or `{ stored: true }` to keep one. With `projectId`, that project only; there `{ enabled }` alone switches the app's server.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    name: McpServerName,
    server: Schema.NullOr(mcpServerFields(McpValueWrite)),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
  }),
}).annotate(Tool.Destructive, true);
export const McpServersToolkit = Toolkit.make(McpServersReadTool, McpServerUpdateTool);
