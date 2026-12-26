import {
  CAD_WS_METHODS,
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
  type WsRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";

import { rpcRequestDuration, rpcRequestsTotal, withMetrics } from "./Metrics.ts";

type WsRpcMethod = RpcGroup.Rpcs<typeof WsRpcGroup>["_tag"];

// Trace queries and dashboards depend on these labels, including deviations from method prefixes.
const RPC_AGGREGATES = {
  [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: "orchestrationV2",
  [ORCHESTRATION_V2_WS_METHODS.getWorkflowScript]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.getNativeChildWork]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.searchThreads]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.searchThread]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.searchThreadStream]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.getThreadTitles]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: "orchestrationV2",
  [ORCHESTRATION_V2_WS_METHODS.launchThread]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: "orchestrationV2",
  [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: "orchestrationV2",
  [ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput]: "orchestrationV2",
  [ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion]: "orchestrationV2",
  [WS_METHODS.projectsMutate]: "orchestration",
  [WS_METHODS.serverProbe]: "server",
  [WS_METHODS.serverGetConfig]: "server",
  [WS_METHODS.serverRefreshProviders]: "server",
  [WS_METHODS.toolsList]: "server",
  [WS_METHODS.toolsAgentMcpServers]: "server",
  [WS_METHODS.serverUpdateProvider]: "server",
  [WS_METHODS.providerAuthStart]: "provider",
  [WS_METHODS.providerAuthComplete]: "provider",
  [WS_METHODS.providerMcpSignInStart]: "provider",
  [WS_METHODS.providerMcpSignInComplete]: "provider",
  [WS_METHODS.mcpGatewayServers]: "provider",
  [WS_METHODS.mcpServerIcons]: "provider",
  [WS_METHODS.mcpGatewaySignInStart]: "provider",
  [WS_METHODS.mcpGatewaySignInComplete]: "provider",
  [WS_METHODS.mcpGatewayRemoveServer]: "provider",
  [WS_METHODS.providerAuthRespond]: "provider",
  [WS_METHODS.providerAuthCancel]: "provider",
  [WS_METHODS.providerAuthRemoveMethod]: "provider",
  [WS_METHODS.providerAuthLogout]: "provider",
  [WS_METHODS.providerAuthSubscribe]: "provider",
  [WS_METHODS.providerInstallStart]: "provider",
  [WS_METHODS.providerInstallCancel]: "provider",
  [WS_METHODS.providerInstallSubscribe]: "provider",
  [WS_METHODS.providerInstallRemove]: "provider",
  [WS_METHODS.serverUpsertKeybinding]: "server",
  [WS_METHODS.serverRemoveKeybinding]: "server",
  [WS_METHODS.serverRunStorageCleanup]: "server",
  [WS_METHODS.serverGetStorageCleanupReport]: "server",
  [WS_METHODS.serverGetDatabaseStorage]: "server",
  [WS_METHODS.serverReclaimDatabaseSpace]: "server",
  [WS_METHODS.serverGetSettings]: "server",
  [WS_METHODS.serverUpdateSettings]: "server",
  [WS_METHODS.serverGetProviderRuntimeModeLimits]: "server",
  [WS_METHODS.serverCheckSecretSource]: "server",
  [WS_METHODS.serverGetTraceDiagnostics]: "server",
  [WS_METHODS.serverGetProcessDiagnostics]: "server",
  [WS_METHODS.serverGetHostResources]: "server",
  [WS_METHODS.serverGetProcessResourceHistory]: "server",
  [WS_METHODS.serverGetResourceTelemetryHistory]: "server",
  [WS_METHODS.serverRetryResourceTelemetry]: "server",
  [WS_METHODS.serverCheckOtlpEndpoint]: "server",
  [WS_METHODS.serverListTextGeneratorModels]: "server",
  [WS_METHODS.serverSignalProcess]: "server",
  [WS_METHODS.serverReportClientActivity]: "server",
  [WS_METHODS.secretsAnswerRequest]: "secrets",
  [WS_METHODS.secretsStorePasted]: "secrets",
  [WS_METHODS.projectsListEntries]: "workspace",
  [WS_METHODS.projectsReadFile]: "workspace",
  [WS_METHODS.projectsSearchContents]: "workspace",
  [WS_METHODS.projectsSearchEntries]: "workspace",
  [WS_METHODS.projectsEnsureScratch]: "orchestration",
  [WS_METHODS.projectsCreateNew]: "orchestration",
  [WS_METHODS.projectsCreateFromThread]: "orchestration",
  [WS_METHODS.threadsMoveWorkspace]: "orchestration",
  [WS_METHODS.shellOpenInEditor]: "workspace",
  [WS_METHODS.filesystemBrowse]: "workspace",
  [WS_METHODS.filesystemGetMetadata]: "workspace",
  [WS_METHODS.assetsCreateUrl]: "workspace",
  [WS_METHODS.assetsPersistChatAttachments]: "orchestration",
  [WS_METHODS.attachmentsCreateUploadUrl]: "workspace",
  [WS_METHODS.attachmentsDelete]: "workspace",
  [WS_METHODS.mcpAppsCallTool]: "provider",
  [WS_METHODS.mcpAppsToolInfo]: "provider",
  [WS_METHODS.mcpAppsUpdateModelContext]: "provider",
  [WS_METHODS.mcpAppsReadResource]: "provider",
  [WS_METHODS.subscribeResourceTelemetry]: "server",
  [WS_METHODS.previewOpen]: "preview",
  [WS_METHODS.previewResize]: "preview",
  [WS_METHODS.previewAdjust]: "preview",
  [WS_METHODS.previewClose]: "preview",
  [WS_METHODS.previewList]: "preview",
  [WS_METHODS.previewClearProfile]: "preview",
  [WS_METHODS.previewReportProfiles]: "preview",
  [WS_METHODS.previewReportStatus]: "preview",
  [WS_METHODS.subscribePreviewEvents]: "preview",
  [WS_METHODS.subscribeHtmlPreviewTheme]: "preview",
  [WS_METHODS.subscribeServerConfig]: "server",
  [WS_METHODS.subscribeServerLifecycle]: "server",
  [WS_METHODS.subscribeAuthAccess]: "auth",
  [CAD_WS_METHODS.subscribeSession]: "cad",
  [CAD_WS_METHODS.readLink]: "cad",
  [CAD_WS_METHODS.openLink]: "cad",
  [CAD_WS_METHODS.importPartStudio]: "cad",
  [CAD_WS_METHODS.startPart]: "cad",
  [CAD_WS_METHODS.setTarget]: "cad",
  [CAD_WS_METHODS.sync]: "cad",
  [CAD_WS_METHODS.readDraft]: "cad",
  [CAD_WS_METHODS.updateDraft]: "cad",
  [CAD_WS_METHODS.readHistory]: "cad",
  [CAD_WS_METHODS.readDraftVersion]: "cad",
  [CAD_WS_METHODS.saveMilestone]: "cad",
  [CAD_WS_METHODS.readMilestone]: "cad",
  [CAD_WS_METHODS.restoreMilestone]: "cad",
  [CAD_WS_METHODS.subscribeMilestones]: "cad",
  [CAD_WS_METHODS.subscribeRequests]: "cad",
  [CAD_WS_METHODS.subscribeLocalCopy]: "cad",
  [CAD_WS_METHODS.subscribeLocalRebuild]: "cad",
  [CAD_WS_METHODS.rebuildMilestone]: "cad",
  [CAD_WS_METHODS.apply]: "cad",
  [CAD_WS_METHODS.merge]: "cad",
  [CAD_WS_METHODS.checkMerge]: "cad",
  [CAD_WS_METHODS.discard]: "cad",
  [CAD_WS_METHODS.stopSend]: "cad",
  [CAD_WS_METHODS.subscribeBatch]: "cad",
  [CAD_WS_METHODS.readModel]: "cad",
  [CAD_WS_METHODS.openAssembly]: "cad",
  [CAD_WS_METHODS.syncAssembly]: "cad",
  [CAD_WS_METHODS.cancelAssembly]: "cad",
  [CAD_WS_METHODS.readAssembly]: "cad",
  [CAD_WS_METHODS.readAssemblyModel]: "cad",
  [CAD_WS_METHODS.subscribeAssembly]: "cad",
  [CAD_WS_METHODS.updatePlacing]: "cad",
  [CAD_WS_METHODS.stepPlacing]: "cad",
  [CAD_WS_METHODS.subscribePlacing]: "cad",
  [CAD_WS_METHODS.loadBoughtPart]: "cad",
  [CAD_WS_METHODS.forgetBoughtPart]: "cad",
  [CAD_WS_METHODS.subscribeBoughtParts]: "cad",
} as const satisfies Readonly<Record<WsRpcMethod, string>>;

const RPC_SPAN_PREFIX = "ws.rpc";
const DEFAULT_RPC_SPAN_ATTRIBUTES = {
  "rpc.transport": "websocket",
  "rpc.system": "effect-rpc",
} as const;
const RPC_METHODS_WITH_TRACING_DISABLED: ReadonlySet<string> = new Set([
  WS_METHODS.serverGetTraceDiagnostics,
  WS_METHODS.serverGetProcessDiagnostics,
  WS_METHODS.serverGetProcessResourceHistory,
  WS_METHODS.serverSignalProcess,
]);

/** Add after RpcScopeAuthorization to wrap authorization and record rejected calls. */
export class RpcInstrumentation extends RpcMiddleware.Service<RpcInstrumentation>()(
  "t3/server/RpcInstrumentation",
) {}

const MAX_USER_AGENT_LENGTH = 256;

/** Built once per socket so every call's span names the client that sent it. */
export const makeRpcInstrumentationLayer = (client: {
  readonly userAgent: string | undefined;
  readonly surface: string | undefined;
}) => {
  const connectionAttributes = {
    ...DEFAULT_RPC_SPAN_ATTRIBUTES,
    ...(client.userAgent
      ? { "user_agent.original": client.userAgent.slice(0, MAX_USER_AGENT_LENGTH) }
      : {}),
    ...(client.surface === undefined ? {} : { "t3.client.surface": client.surface }),
  };
  return Layer.succeed(RpcInstrumentation)((effect, { rpc }) => {
    const method = rpc._tag;
    const measured = effect.pipe(
      withMetrics({ counter: rpcRequestsTotal, timer: rpcRequestDuration, attributes: { method } }),
    );

    if (RPC_METHODS_WITH_TRACING_DISABLED.has(method)) {
      return measured.pipe(Effect.provideService(References.TracerEnabled, false));
    }
    // The ambient span is the socket's `GET /ws` request, open for the whole connection. Parenting
    // every call to it grows one trace past the collector's per-trace limit, which then drops it.
    return Effect.currentParentSpan.pipe(
      Effect.option,
      Effect.flatMap((connection) =>
        measured.pipe(
          Effect.withSpan(`${RPC_SPAN_PREFIX}.${method}`, {
            root: true,
            links: Option.match(connection, {
              onNone: () => [],
              onSome: (span) => [{ span, attributes: {} }],
            }),
            attributes: {
              ...connectionAttributes,
              "rpc.method": method,
              "rpc.aggregate": RPC_AGGREGATES[method as WsRpcMethod],
            },
          }),
        ),
      ),
    );
  });
};
