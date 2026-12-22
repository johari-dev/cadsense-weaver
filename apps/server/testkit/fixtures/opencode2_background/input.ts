import { OPENCODE2_BACKGROUND_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

export function openCode2BackgroundInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: OPENCODE2_BACKGROUND_PROMPT },
      {
        type: "await_turn_item",
        targetRunIndex: 1,
        itemType: "subagent",
        itemStatus: "completed",
      },
      { type: "release_replay_gate", label: "session.execution.started.3" },
      { type: "await_run_status", targetRunIndex: 2, status: "completed" },
    ],
  };
}
