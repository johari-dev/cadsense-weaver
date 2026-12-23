/** Recordings the Replay (dev) agent offers as models: `scripts/dev-replay/<id>.ndjson`. */
export const DEV_REPLAY_SCENARIOS = [
  { id: "showcase", name: "Showcase" },
  { id: "todo-list", name: "Plan and reads" },
  { id: "approval", name: "Write approval" },
  { id: "question", name: "Question" },
  { id: "multi-turn", name: "Multi turn" },
  { id: "command-output", name: "Command output" },
  // Streams for minutes, for scenarios that need a turn to stay running.
  { id: "long-stream", name: "Long stream" },
] as const;
