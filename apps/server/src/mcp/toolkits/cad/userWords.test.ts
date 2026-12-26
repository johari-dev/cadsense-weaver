import type { OrchestrationV2Run, OrchestrationV2TurnItem } from "@t3tools/contracts";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import { lastCompaction, wordsBefore } from "./userWords.ts";

// Failures these guard against: a requirement gets lost without a word, at the start, in the middle or at the end of a
// long chat. The agent is told what the user did not say or took back. Words are changed, so that 1/2 is no size any
// more, or a command in them runs. It hears the message twice that is just being sent. It is told although nothing was
// shortened, or only a helper's context.

const thread = { id: ThreadId.make("mine") };
const run = (ordinal: number, more: Partial<OrchestrationV2Run> = {}) =>
  ({ id: `run-${ordinal}`, ordinal, status: "completed", startedAt: 1, ...more }) as never;
const says = (ordinal: number, text: string, more: object = {}) =>
  ({
    type: "user_message",
    id: `said-${ordinal}`,
    runId: `run-${ordinal}`,
    ordinal: ordinal * 1_000_000,
    createdBy: "user",
    messageId: `message-${ordinal}`,
    attachments: [],
    text,
    ...more,
  }) as unknown as OrchestrationV2TurnItem;
const shortens = (ordinal: number, more: object = {}) =>
  ({
    type: "compaction",
    id: `shortened-${ordinal}`,
    status: "completed",
    runId: `run-${ordinal}`,
    ordinal: ordinal * 1_000_000 + 5,
    providerThreadId: "root",
    providerTurnId: "turn",
    ...more,
  }) as unknown as OrchestrationV2TurnItem;

const chat = (
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  runs = [1, 2, 3, 4, 5].map((ordinal) => run(ordinal)),
) => ({
  thread: thread as never,
  runs,
  providerThreads: [
    { id: "root", appThreadId: thread.id, ownerNodeId: null },
    { id: "helper", appThreadId: thread.id, ownerNodeId: "node" },
  ] as never,
  turnItems,
});
const told = (records: ReturnType<typeof chat>) => {
  const last = lastCompaction(records);
  return last === null ? null : wordsBefore(records, last);
};
/** Only the messages in it, without what is added unseen. */
const messages = (records: ReturnType<typeof chat>) =>
  told(records)?.replaceAll("\u2060", "").replace(/\]$/, "").split("\n\n").slice(1) ?? [];

it("gives the user's own words from before, and nobody else's", () => {
  const strip = "Keep x = 6.5 to x = 8 empty.\nIt is for the cable.";
  const records = chat([
    says(1, strip),
    says(2, "Use belts", { createdBy: "agent" }),
    says(2, "Use chains", { senderThreadId: "other" }),
    says(3, "/compact"),
    shortens(3),
    says(4, "Now the standoffs"),
  ]);
  expect(messages(records)).toEqual([`(1) ${strip}`]);
});

it("says nothing when nothing was shortened, or only for a helper", () => {
  expect(told(chat([says(1, "Hello")]))).toBeNull();
  expect(told(chat([says(1, "Hello"), shortens(2, { providerThreadId: "helper" })]))).toBeNull();
  expect(told(chat([says(1, "Hello"), shortens(2, { status: "failed" })]))).toBeNull();
  expect(told(chat([says(1, "/compact"), shortens(1)]))).toBeNull();
});

it("leaves out what was taken back or cleared", () => {
  const items = [says(1, "One"), says(2, "Two"), says(3, "Three"), shortens(3)];
  const runs = (second: Partial<OrchestrationV2Run>) => [run(1), run(2, second), run(3)];
  expect(messages(chat(items, runs({ status: "rolled_back" })))).toEqual(["(1) One", "(2) Three"]);
  expect(messages(chat(items, runs({ freshContext: true })))).toEqual(["(1) Two", "(2) Three"]);
  // Stopped before the agent had it, or put back to wait.
  for (const status of ["cancelled", "pending"]) {
    const [one, , three, shortened] = items;
    const steers = [one!, says(2, "Make it 20 mm", { status }), three!, shortened!];
    expect(messages(chat(steers))).toEqual(["(1) One", "(2) Three"]);
  }
});

it("knows whether the turn's own message was in the context that was shortened", () => {
  const items = [says(1, "One"), says(2, "Two")];
  // By the provider in the middle of the turn, so its message is gone as well.
  const during = chat([...items, shortens(2)], [run(1), run(2, { status: "running" })]);
  expect(messages(during)).toEqual(["(1) One", "(2) Two"]);
  // By Weaver before the turn began: that message is still to come.
  const ahead = chat([...items, shortens(2, { providerTurnId: null })], [run(1), run(2)]);
  expect(messages(ahead)).toEqual(["(1) One"]);
});

it("keeps sizes, addresses and paths as they are, and holds no command", () => {
  const plain =
    "Bore 1/2 in, 3/8 deep, see https://example.com/a/b, me@example.com and parts/plate.json";
  expect(told(chat([says(1, plain), shortens(1)]))).toContain(plain);
  const [slash] = messages(chat([says(1, "/plate.step needs 12 mm clearance"), shortens(1)]));
  expect(slash).toBe("(1) /plate.step needs 12 mm clearance");
  const inside = told(
    chat([
      says(
        1,
        '/x, then /deploy, @owner, @"My Part.step", @./plate.step, @~/b.step, $ship and (€run)',
      ),
      shortens(1),
    ]),
  );
  expect(inside).not.toMatch(/@[^\s\u2060]|(?<![.~])[/\p{Sc}][a-z]/u);
  expect(inside?.replaceAll("\u2060", "")).toContain(
    '/x, then /deploy, @owner, @"My Part.step", @./plate.step, @~/b.step, $ship and (€run)',
  );
});

it("has only what the user typed, and says which answer they mean", () => {
  const quote = serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("here"),
    threadId: thread.id,
    messageId: MessageId.make("answer"),
    text: `The wall is 4 mm. ${"It is thick. ".repeat(40)}`,
    comment: "Make that 6 mm",
    start: 0,
    end: 9,
    prefix: "",
    suffix: "",
  });
  const pick = formatComposerContextReference({
    kind: "cad",
    contextId: toComposerContextId("pick"),
    label: "Face of Rib",
  });
  const context = { records: [{ kind: "cad", contextId: "pick", note: "WRITTEN BY THE APP" }] };
  const [said] = messages(
    chat([says(1, `${quote} and move ${pick} up`, { context }), shortens(1)]),
  );
  expect(said).toMatch(
    /^\(1\) \(on your words "The wall is 4 mm\. [^"]{100,150}…"\) Make that 6 mm and move .*Face of Rib.* up$/,
  );
  expect(said).not.toContain("t3-");
  // The agent's own question, and what the app writes for a message that is only a picture.
  const records = chat([
    says(1, "Remove the clearance?\nNo", { messageId: "async-answer:1" }),
    says(2, ATTACHMENT_ONLY_BOOTSTRAP_PROMPT, { attachments: [{}] }),
    says(3, `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`, { attachments: [{}] }),
    says(4, "Ultrathink:\nMake it wider"),
    shortens(4),
  ]);
  expect(messages(records)).toEqual([
    "(1) (your question, and the answer) Remove the clearance?\nNo",
    "(2) (with 1 attached)",
    "(3) (with 1 attached)",
    "(4) Make it wider",
  ]);
});

it("keeps the first and the newest messages of a long chat, and says what is missing", () => {
  const long = (name: string, length: number) => `${name} ${"x".repeat(length)} end of ${name}`;
  const records = chat([
    says(1, long("brief", 5_000)),
    says(2, long("second", 9_000)),
    says(3, long("third", 6_000)),
    says(4, "Make it 4 mm wider", { attachments: [{}] }),
    shortens(4),
  ]);
  const [first, gap, second, third, fourth] = messages(records);
  expect(first).toMatch(/^\(1\) brief x+ end of brief$/);
  expect(gap).toMatch(/^\(2\) second x+… \(the rest is left out here, t3_thread_read has it\)$/);
  expect(second).toMatch(/^\(3\) third x+ end of third$/);
  expect(third).toBe("(4) Make it 4 mm wider (with 1 attached)");
  expect(fourth).toBeUndefined();
  expect(told(records)!.length).toBeLessThan(17_000);
  const short = Array.from({ length: 2_000 }, (_, at) => says(1, "Go on, 8", { ordinal: at }));
  expect(told(chat([...short, shortens(1)]))!.length).toBeLessThan(17_000);

  const many = chat([
    says(1, "The brief"),
    ...[2, 3, 4].map((ordinal) => says(ordinal, long(`no. ${ordinal}`, 7_950))),
    shortens(4),
  ]);
  expect(messages(many).map((one) => one.slice(0, 40))).toEqual([
    "(1) The brief",
    "(1 message after it left out here, t3_thread_read has them.)".slice(0, 40),
    `(3) no. 3 ${"x".repeat(30)}`,
    `(4) no. 4 ${"x".repeat(30)}`,
  ]);
});
