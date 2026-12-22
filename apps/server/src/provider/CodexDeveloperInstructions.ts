import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import {
  APP_INSTRUCTIONS,
  BROWSER_INSTRUCTIONS,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

export interface CodexRuntimeInfo {
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/**
 * Keep this outside collaboration mode; model-catalog mode text overrides client
 * developer_instructions. Codex cuts each value over 1,000 tokens, counted as UTF-8 bytes / 4.
 */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  browser: boolean,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  return {
    app_instructions: { kind: "application", value: APP_INSTRUCTIONS },
    app_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(browser ? { app_browser: { kind: "application", value: BROWSER_INSTRUCTIONS } } : {}),
  };
}
