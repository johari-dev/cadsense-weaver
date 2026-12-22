import {
  type EnvironmentId,
  McpCapabilityUnavailableError,
  PreviewAutomationUnavailableError,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

export type McpCapability = "preview" | "background-wait";

/** The thread whose agent makes the request. */
export interface McpThreadCaller {
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
}

export interface McpInvocationScope {
  readonly environmentId: EnvironmentId;
  readonly capabilities: ReadonlySet<McpCapability>;
  readonly issuedAt: number;
  readonly requestNamespace: string;
  readonly thread: McpThreadCaller;
}

/** A link the app shows as a thread chip; `title` labels it. */
export const threadLinkFor = (
  scope: Pick<McpInvocationScope, "environmentId">,
  threadId: ThreadId,
  title?: string,
): string => formatThreadLink({ environmentId: scope.environmentId, threadId }, title);

export class McpInvocationContext extends Context.Service<
  McpInvocationContext,
  McpInvocationScope
>()("t3/mcp/McpInvocationContext") {}

/**
 * `McpSchema.EnabledWhen` for tools a caller needs a capability for.
 * EnabledWhen only receives the MCP client profile, so read the caller from the request fiber.
 */
const hiddenWithout = (capability: McpCapability) => (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope === undefined || scope.capabilities.has(capability);
};
export const hiddenWithoutPreview = hiddenWithout("preview");
export const hiddenWithoutBackgroundWait = hiddenWithout("background-wait");

export type McpCapabilityError<C extends McpCapability> = C extends "preview"
  ? PreviewAutomationUnavailableError
  : McpCapabilityUnavailableError;

export const requireMcpCapability = <const C extends McpCapability>(
  capability: C,
): Effect.Effect<McpInvocationScope, McpCapabilityError<C>, McpInvocationContext> =>
  McpInvocationContext.pipe(
    Effect.filterOrFail(
      (invocation) => invocation.capabilities.has(capability),
      ({ environmentId, thread: { threadId, providerSessionId, providerInstanceId } }) => {
        const fields = { environmentId, threadId, providerSessionId, providerInstanceId };
        return (
          capability === "preview"
            ? new PreviewAutomationUnavailableError({ capability, ...fields })
            : new McpCapabilityUnavailableError({ capability, ...fields })
        ) as McpCapabilityError<C>;
      },
    ),
    Effect.withSpan("mcp.requireCapability"),
  );
