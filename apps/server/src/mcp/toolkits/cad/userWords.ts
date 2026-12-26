import type { OrchestrationV2TurnItem, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import {
  replaceComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { turnItemsSinceContextBoundary } from "../../../orchestration-v2/contextBoundary.ts";
import type { ProjectionRecords } from "../../../orchestration-v2/ProjectionStore.ts";
import { cancelledBeforeStart } from "../../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import type * as TurnNotes from "../../../orchestration-v2/TurnNotes.ts";

type Compaction = Extract<OrchestrationV2TurnItem, { type: "compaction" }>;
type Records = ProjectionRecords<"runs" | "providerThreads" | "turnItems">;

/** About 4 000 tokens, given once each time a context was shortened. */
const MAX_TEXT = 16_000;
/** Of the first message, which often says what the whole design is for. The newest ones share the rest. */
const MAX_FIRST = 8_000;
/** Less than this of a message says too little. */
const MIN_PIECE = 200;
/** A command with nothing else, such as /compact, says nothing of the design. */
const COMMAND = /^\s*\/[^\s/]+\s*$/;
/** For the number and the space around a message. */
const AROUND = 10;
/** Of an answer that the user quoted, enough to know which one they meant. */
const MAX_QUOTE = 160;

/**
 * The user's words, in which an agent's app finds no command, file or skill to run. What is added is not seen, and
 * never stands inside of a size such as 1/2, an address or a path.
 */
const inert = (text: string) =>
  text
    .replace(/(?<![\p{L}\p{N}_/:.])\/(?=[\p{L}\p{N}_])/gu, "$&\u2060")
    // A file can be named as @./plate.step or @"My plate.step".
    .replace(/(?<![\p{L}\p{N}_])(?:@(?=\S)|\p{Sc}(?=[\p{L}\p{N}_]))/gu, "$&\u2060");

/** What the user typed. A pick or a file is only its name, and of an answer they quoted just the beginning. */
const typed = (text: string) => {
  // What the app adds for the effort, and for a message that is only a file.
  const own = stripAttachmentOnlyBootstrapPrompt(text.replace(/^\s*Ultrathink:\s*/i, ""));
  const quoted = collectAssistantCitations(own).reduceRight((words, { citation, start, end }) => {
    const line = citation.text.replaceAll(/\s+/g, " ").trim();
    const quote = `(on your words "${line.slice(0, MAX_QUOTE).toWellFormed()}${line.length > MAX_QUOTE ? "…" : ""}")`;
    return `${words.slice(0, start)}${[quote, citation.comment].filter(Boolean).join(" ")}${words.slice(end)}`;
  }, own);
  return replaceComposerContextReferences(quoted, ({ label }) => label).trim();
};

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
    left -= piece.length + AROUND;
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
        // One that the user stopped before the agent had it, or that still waits.
        item.status !== "cancelled" &&
        item.status !== "pending" &&
        !COMMAND.test(item.text) &&
        item.ordinal < ordinal &&
        // Shortened before the turn began, so its own message comes after.
        (providerTurnId !== null || item.runId !== runId),
    )
    .toSorted((a, b) => a.ordinal - b.ordinal)
    .flatMap(({ text, attachments, messageId }) => {
      const asked = messageId.startsWith("async-answer:") ? "(your question, and the answer) " : "";
      const files = attachments.length === 0 ? "" : ` (with ${attachments.length} attached)`;
      const all = `${asked}${inert(typed(text))}${files}`.trim();
      return all === "" ? [] : [all];
    });
  return texts.length === 0
    ? null
    : `[Your context was shortened. This is what the user wrote before that, word for word, oldest first. What they want of the design still holds, unless a later message changes it. What they asked for then may be done already: the draft shows it.\n\n${fitting(texts).join("\n\n")}]`;
};

/** The words that a message or an answer has brought to the agent. */
interface Brought {
  readonly compactionId: TurnItemId;
  /** The run whose message began with them. Null when only an answer had them, maybe one to a helper. */
  readonly runId: RunId | null;
}

/**
 * The user's own messages from before the thread's context was last shortened, for its agent, whose summary can have
 * lost them. Null when it has them, when there are none, or when they cannot be read: nothing ever fails over it.
 */
export class UserWords extends Context.Service<
  UserWords,
  {
    /** For the message that starts this run. Given again until a turn that began with them was completed. */
    readonly ahead: (turn: TurnNotes.StartingTurn) => Effect.Effect<TurnNotes.Note | null>;
    /** For the next answer in a turn that runs, when the context was shortened in it or its message lacked them. */
    readonly within: (threadId: ThreadId) => Effect.Effect<string | null>;
  }
>()("t3/mcp/toolkits/cad/userWords") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const brought = new Map<ThreadId, Brought>();

  const read = Effect.fnUntraced(
    function* (
      threadId: ThreadId,
      has: (compactionId: TurnItemId, statusOf: (runId: RunId) => string | undefined) => boolean,
      runId: RunId | null,
    ) {
      const records = yield* threads.getThreadRecords(
        threadId,
        ["runs", "providerThreads", "turnItems"],
        { turnItemTypes: ["compaction"], turnItemStatuses: ["completed"] },
      );
      const last = lastCompaction(records);
      const statusOf = (id: RunId) => records.runs.find((run) => run.id === id)?.status;
      if (last === null || has(last.id, statusOf)) return null;
      const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["user_message"],
      });
      // Again, because agents often ask for several things at once.
      if (has(last.id, statusOf)) return null;
      brought.set(threadId, { compactionId: last.id, runId });
      return wordsBefore({ runs: records.runs, turnItems }, last);
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not read what the user wrote before.", { cause }).pipe(
        Effect.as(null),
      ),
    ),
  );

  return UserWords.of({
    ahead: Effect.fn("UserWords.ahead")(({ threadId, runId }) =>
      read(
        threadId,
        (compactionId, statusOf) => {
          const before = brought.get(threadId);
          return (
            before?.compactionId === compactionId &&
            before.runId !== null &&
            before.runId !== runId &&
            statusOf(before.runId) === "completed"
          );
        },
        runId,
      ).pipe(
        Effect.map((text) =>
          text === null
            ? null
            : {
                text,
                unsent: Effect.sync(() => {
                  if (brought.get(threadId)?.runId === runId) brought.delete(threadId);
                }),
              },
        ),
      ),
    ),
    within: Effect.fn("UserWords.within")((threadId) =>
      read(
        threadId,
        (compactionId, statusOf) => {
          const before = brought.get(threadId);
          if (before?.compactionId !== compactionId) return false;
          return (
            before.runId === null ||
            ["starting", "running", "waiting", "completed"].includes(statusOf(before.runId) ?? "")
          );
        },
        null,
      ),
    ),
  });
});

export const layer = Layer.effect(UserWords, make);
