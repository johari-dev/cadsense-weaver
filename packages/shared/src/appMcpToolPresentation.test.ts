import { describe, expect, it } from "vite-plus/test";

import { APP_MCP_TOOL_NAMES, resolveAppMcpToolPresentation } from "./appMcpToolPresentation.ts";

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
