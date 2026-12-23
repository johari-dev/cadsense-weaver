import { OPENCODE2_NESTED_BACKGROUND_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

export function openCode2NestedBackgroundInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: OPENCODE2_NESTED_BACKGROUND_PROMPT },
      { type: "await_run_status", targetRunIndex: 1, status: "completed" },
      // The middle agent answers once more when its own subagent ends.
      {
        type: "await_turn_item",
        targetRunIndex: 1,
        itemType: "assistant_message",
        itemText: "GRANDCHILD_OK",
        inSubagentThreads: true,
      },
    ],
  };
}
