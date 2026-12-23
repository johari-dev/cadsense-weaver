import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";

import { backgroundWorkNotification } from "./notification.ts";

const childThreadId = ThreadId.make("thread:child");

describe("backgroundWorkNotification", () => {
  it("names one piece of work and the thread of a subagent", () => {
    assert.deepEqual(
      backgroundWorkNotification([
        {
          kind: "subagent",
          label: "Review src/math.ts",
          outcome: "completed",
          childThreadId,
        },
      ]),
      {
        source: { kind: "subagent", childThreadId },
        outcome: "completed",
        summary: 'Subagent "Review src/math.ts" finished',
      },
    );
    assert.deepEqual(
      backgroundWorkNotification([
        { kind: "command", label: "npm test\nnpm run lint", outcome: "failed", exitCode: 1 },
      ]),
      {
        source: { kind: "command" },
        outcome: "failed",
        summary: 'Command "npm test" failed (exit 1)',
        detail: "npm test\nnpm run lint",
      },
    );
    assert.equal(
      backgroundWorkNotification([{ kind: "monitor", label: "Three ticks", outcome: "updated" }])
        .summary,
      'Monitor "Three ticks" reported new output',
    );
    assert.equal(
      backgroundWorkNotification([
        { kind: "command", label: `${"a".repeat(78)}😀 and more`, outcome: "completed" },
      ]).summary,
      `Command "${"a".repeat(78)}…" finished`,
    );
  });
});
