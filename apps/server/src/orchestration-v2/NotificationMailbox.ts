import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts";

/** A provider's own background work reported to its agent, which already produced the output. */
export function isBufferedProviderNotification(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "notification"
  >,
): boolean {
  return (
    message.createdBy === "agent" &&
    message.creationSource === "provider" &&
    message.notification !== undefined
  );
}
