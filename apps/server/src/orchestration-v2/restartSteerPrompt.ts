import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2RunAttempt,
  parseGoalCommand,
} from "@t3tools/contracts";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { cadViewNote } from "@t3tools/shared/cadView";
import * as Effect from "effect/Effect";

import { isSlashCommandMessage, withInlineContext } from "./ContextHandoffDelivery.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Whether a message is a command its provider runs itself. */
const isProviderCommand = (
  message: Pick<OrchestrationV2ConversationMessage, "text" | "attachments">,
) =>
  message.attachments.length === 0 &&
  message.text.trim().startsWith("/") &&
  (["/compact", "/logout"].includes(message.text.trim().toLowerCase()) ||
    parseGoalCommand(message) !== null);

/** Steers have no turn notes of their own, including when carried into a restart. */
export function steerPrompt(message: Pick<OrchestrationV2ConversationMessage, "text" | "context">) {
  const text = projectComposerContextForProvider({
    text: message.text,
    records: message.context?.records ?? [],
  });
  const view = message.context?.cadView;
  if (!view || isSlashCommandMessage({ role: "user", text })) return { text };
  const prompt = withInlineContext(cadViewNote(view, true), text);
  return { text: prompt, inlineContextLength: prompt.length - text.length };
}

export const restartSteerPrompt = Effect.fn("ProviderTurnStartService.restartSteerPrompt")(
  function* (input: {
    readonly attempt: OrchestrationV2RunAttempt;
    readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    readonly manualResume: boolean;
    readonly session: ProviderAdapterSessionRuntime;
  }) {
    const { attempt, providerMessage } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    // Read after the interrupt settles so late receipts from the previous turn are visible.
    const carriedSteers =
      attempt.reason === "steering_restart" &&
      input.session.supportsRestartSteerReceipts?.() === true &&
      !input.manualResume &&
      !isSlashCommandMessage(providerMessage) &&
      !isProviderCommand(providerMessage) &&
      input.attempts.some(
        (previous) =>
          previous.runId === attempt.runId &&
          previous.attemptOrdinal === attempt.attemptOrdinal - 1 &&
          previous.providerInstanceId === attempt.providerInstanceId &&
          previous.providerThreadId === attempt.providerThreadId,
      )
        ? (yield* store.getThreadRecords(providerMessage.threadId, ["turnItems"], {
            turnItemTypes: ["user_message"],
            turnItemStatuses: ["pending"],
            turnItemRunIds: [attempt.runId],
          })).turnItems
            .flatMap((item) =>
              item.type === "user_message" &&
              item.providerThreadId === attempt.providerThreadId &&
              item.messageId !== providerMessage.id &&
              !item.textOmitted &&
              !isSlashCommandMessage({ role: "user", text: item.text }) &&
              (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
                ? [item]
                : [],
            )
            .toSorted((a, b) => a.ordinal - b.ordinal)
        : [];
    const promptMessages = [...carriedSteers, providerMessage];
    // A single note at the top would assign the last camera to the entire group.
    const inlineViews =
      carriedSteers.length > 0 && promptMessages.some((part) => part.context?.cadView);
    const promptText = promptMessages
      .map((part, index) => {
        if (inlineViews && part.context?.cadView) return steerPrompt(part).text;
        const text = projectComposerContextForProvider({
          text: part.text,
          records: part.context?.records ?? [],
        });
        return part.createdBy === "user" &&
          (inlineViews || promptMessages[index - 1]?.createdBy === "agent")
          ? `User message:\n${text}`
          : text;
      })
      .join("\n\n");
    const promptAttachments = promptMessages.flatMap((part) => part.attachments);
    return {
      promptText,
      promptAttachments,
      carriedSteerMessageIds: carriedSteers.map((steer) => steer.messageId),
    };
  },
);
