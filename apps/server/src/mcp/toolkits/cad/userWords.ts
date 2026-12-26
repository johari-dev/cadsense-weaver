import type { OrchestrationV2TurnItem, ThreadId, TurnItemId } from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";

import { isSlashCommandMessage } from "../../../orchestration-v2/ContextHandoffDelivery.ts";
import { turnItemsSinceContextBoundary } from "../../../orchestration-v2/contextBoundary.ts";
import type { ProjectionRecords } from "../../../orchestration-v2/ProjectionStore.ts";
import { cancelledBeforeStart } from "../../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

type Compaction = Extract<OrchestrationV2TurnItem, { type: "compaction" }>;
type Records = ProjectionRecords<"runs" | "providerThreads" | "turnItems">;

/** About 4 000 tokens, given once each time a context was shortened. */
const MAX_TEXT = 16_000;
/** Of the first message, which often says what the whole design is for. The newest ones share the rest. */
const MAX_FIRST = 8_000;
/** Less than this of a message says too little. */
const MIN_PIECE = 200;

/**
 * The user's words, in which an agent's app finds no command, file or skill to run. What is added is not seen, and
 * never stands inside of a size such as 1/2, an address or a path.
 */
const inert = (text: string) =>
  text
    .replace(/(?<![\p{L}\p{N}_/:.])\/(?=[\p{L}\p{N}_])/gu, "$&\u2060")
    .replace(/(?<![\p{L}\p{N}_])[@\p{Sc}](?=[\p{L}\p{N}_])/gu, "$&\u2060");

/** The items of runs that the agent has been told of and that were not taken back. */
const live = (records: Pick<Records, "runs" | "turnItems">) => {
  const gone = new Set(
    records.runs
      .filter((run) => run.status === "rolled_back" || cancelledBeforeStart(run))
      .map(({ id }) => id),
  );
  return turnItemsSinceContextBoundary(records).turnItems.filter(
    ({ runId }) => runId === null || !gone.has(runId),
  );
};

/** The last time that the agent's own context was shortened, and not that of a helper it had. */
export const lastCompaction = (records: Records & Pick<ProjectionRecords<never>, "thread">) => {
  const own = new Set(
    records.providerThreads
      .filter((one) => one.appThreadId === records.thread.id && one.ownerNodeId === null)
      .map(({ id }) => id),
  );
  return live(records)
    .filter(
      (item): item is Compaction =>
        item.type === "compaction" &&
        item.status === "completed" &&
        item.providerThreadId !== null &&
        own.has(item.providerThreadId),
    )
    .reduce<Compaction | null>(
      (last, item) => (last === null || item.ordinal > last.ordinal ? item : last),
      null,
    );
};

/** Whether the agent was in the middle of its latest turn then, so that nothing ahead of a message can tell it. */
export const isMidTurn = ({ runs }: Pick<Records, "runs">, { runId, providerTurnId }: Compaction) =>
  providerTurnId !== null &&
  runs
    .filter(({ status }) => status !== "queued")
    .reduce((latest, run) => (run.ordinal > latest.ordinal ? run : latest), {
      id: null as string | null,
      ordinal: -1,
    }).id === runId;

/** All that fits: the first message, then from the newest one back. */
const fitting = (texts: ReadonlyArray<string>) => {
  const kept = new Map<number, string>();
  let left = MAX_TEXT;
  const isWhole = (at: number, most: number) => {
    const text = texts[at]!;
    const room = Math.min(left, most);
    if (text.length > room && room < MIN_PIECE) return false;
    const piece = text.slice(0, room).toWellFormed();
    kept.set(
      at,
      text.length > room ? `${piece}… (the rest is left out here, t3_thread_read has it)` : text,
    );
    left -= piece.length;
    return text.length <= room;
  };
  isWhole(0, MAX_FIRST);
  for (let at = texts.length - 1; at > 0 && isWhole(at, left); at--);
  const missing = texts.length - kept.size;
  return [...kept]
    .toSorted(([a], [b]) => a - b)
    .flatMap(([at, text]) => [
      `(${at + 1}) ${text}`,
      ...(at === 0 && missing > 0
        ? [
            `(${missing} ${missing === 1 ? "message" : "messages"} after it left out here, t3_thread_read has them.)`,
          ]
        : []),
    ]);
};

/** What the user wrote before the context was shortened. Null when that is nothing. */
export const wordsBefore = (
  records: Pick<Records, "runs" | "turnItems">,
  { ordinal, runId, providerTurnId }: Compaction,
): string | null => {
  const texts = live(records)
    .filter((item) => item.type === "user_message")
    .filter(
      (item) =>
        item.createdBy === "user" &&
        item.senderThreadId === undefined &&
        !isSlashCommandMessage({ role: "user", text: item.text }) &&
        item.ordinal < ordinal &&
        // Shortened before the turn began, so its own message comes after.
        (providerTurnId !== null || item.runId !== runId),
    )
    .toSorted((a, b) => a.ordinal - b.ordinal)
    .flatMap(({ text, context, attachments }) => {
      const words = projectComposerContextForProvider({ text, records: context?.records ?? [] });
      const files = attachments.length === 0 ? "" : ` (with ${attachments.length} attached)`;
      const all = `${inert(words.trim())}${files}`.trim();
      return all === "" ? [] : [all];
    });
  return texts.length === 0
    ? null
    : `[Your context was shortened. This is what the user wrote before that, word for word, oldest first. What they want of the design still holds, unless a later message changes it. What they asked for then may be done already: the draft shows it.\n\n${fitting(texts).join("\n\n")}]`;
};

/**
 * The user's own messages from before the thread's context was last shortened, which a summary can have lost. Null
 * when it never was, when `isWanted` says no, or when they cannot be read: no turn or edit ever fails over it.
 */
export const earlierWords = Effect.fn("CadToolkit.earlierWords")(
  function* (
    threadId: ThreadId,
    isWanted: (compaction: { readonly id: TurnItemId; readonly isMidTurn: boolean }) => boolean,
  ) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const records = yield* threads.getThreadRecords(
      threadId,
      ["runs", "providerThreads", "turnItems"],
      { turnItemTypes: ["compaction"], turnItemStatuses: ["completed"] },
    );
    const last = lastCompaction(records);
    if (last === null || !isWanted({ id: last.id, isMidTurn: isMidTurn(records, last) }))
      return null;
    const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_message"],
    });
    const text = wordsBefore({ runs: records.runs, turnItems }, last);
    return text === null ? null : { compactionId: last.id, text };
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not read what the user wrote before.", { cause }).pipe(
      Effect.as(null),
    ),
  ),
);
