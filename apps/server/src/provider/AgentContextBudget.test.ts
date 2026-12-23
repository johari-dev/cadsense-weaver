import { expect, it } from "@effect/vitest";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";
import { McpServer } from "effect/ai";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as CadRpc from "../cad/CadRpc.ts";
import { CAD_ENABLED } from "../cad/enabled.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";

const layerAdvertisedTools = McpHttpServer.layerTools.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(McpSignIn.layer),
  Layer.provide(CadRpc.layerServices.pipe(Layer.provide(AssetSigner.layer))),
  Layer.provide(Layer.succeed(McpSignInNotices.McpSignInNotices, { announce: () => Effect.void })),
  Layer.provide(Layer.mergeAll(McpProviderSessions.layer, ThreadViewers.layer)),
  Layer.provide(PreviewBrowser.layer),
  Layer.provide(Layer.mergeAll(PreviewManager.layer, PreviewAutomationBroker.layer)),
  Layer.provide(makeMcpTestBaseLayer({ prefix: "t3-agent-context-budget-" })),
  Layer.provide(FetchHttpClient.layer),
);

it.layer(layerAdvertisedTools)("AgentContextBudget", (it) => {
  // Claude Code loads these tools up front instead of behind ToolSearch, outside this budget.
  it.effect(
    "only t3_background_wait, request_secret, and send_to_user ask Claude Code to load them up front",
    () =>
      Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;
        const alwaysLoad = mcp.tools
          .filter(({ tool }) => tool._meta?.["anthropic/alwaysLoad"] !== undefined)
          .map(({ tool }) => [tool.name, tool._meta]);
        expect(alwaysLoad).toEqual([
          ["t3_background_wait", { "anthropic/alwaysLoad": true }],
          ["send_to_user", { "anthropic/alwaysLoad": true }],
          ["request_secret", { "anthropic/alwaysLoad": true }],
        ]);
      }),
  );

  it.effect("offers the CAD tools only while the CAD panel can be opened", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      expect(mcp.tools.some(({ tool }) => tool.name.startsWith("cad_"))).toBe(CAD_ENABLED);
    }),
  );
});
