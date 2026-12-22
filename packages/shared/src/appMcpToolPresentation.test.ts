import { describe, expect, it } from "vite-plus/test";

import {
  APP_MCP_TOOL_NAMES,
  resolveAppMcpSummaryAction,
  resolveAppMcpToolPresentation,
} from "./appMcpToolPresentation.ts";

describe("resolveAppMcpToolPresentation", () => {
  it("recognizes every tool across provider prefixes and completion suffixes", () => {
    for (const tool of APP_MCP_TOOL_NAMES) {
      const presentation = resolveAppMcpToolPresentation(tool);
      for (const prefix of [
        "mcp__t3-code__",
        "mcp__t3_code__",
        "mcp__t3code__",
        "T3-code.",
        "t3code.",
        "t3-code-direct.",
        "mcp__t3_code_direct__",
        "t3_code/",
        "t3code:",
        "mcp_t3-code_",
        "T3 Code ",
        "Cadsense Weaver ",
        "t3-code · ",
      ]) {
        expect(resolveAppMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveAppMcpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveAppMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveAppMcpSummaryAction("mcp__t3-code__t3_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveAppMcpSummaryAction("t3_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveAppMcpSummaryAction("t3_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveAppMcpSummaryAction("t3_thread_configure", {})).toBe("thread-configuration");
    expect(resolveAppMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveAppMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
