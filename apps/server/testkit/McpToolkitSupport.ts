import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../src/orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../src/orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../src/orchestration-v2/ThreadSearch.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ProcessRunner from "../src/processRunner.ts";
import * as ManagedProjectFolders from "../src/project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../src/project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../src/project/ProjectFaviconResolver.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as ProviderInstallationGate from "../src/provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../src/provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import * as Scheduler from "../src/scheduling/Scheduler.ts";
import * as SecretRequests from "../src/secrets/SecretRequests.ts";
import * as SecretResolver from "../src/secrets/SecretResolver.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as TextGeneration from "../src/textGeneration/TextGeneration.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

const layerFoundation = Layer.mergeAll(
  FeatureFlags.layer,
  ProcessRunner.layer,
  WorkspacePaths.layer,
  IdAllocator.layer,
  ProjectStore.layer,
  LegacyV1ThreadImporter.layer,
  ProviderInstanceRegistry.layerEmpty,
  ProviderRegistry.layerEmpty,
  ProviderAdapterRegistry.layerFromAdapters([]),
  ThreadSearch.layer,
  SecretResolver.layer,
  Scheduler.layer,
);

const layerProjectSupport = Layer.mergeAll(
  ProjectEnrichmentService.layer.pipe(Layer.provide(ProjectFaviconResolver.layer)),
  ProviderInstallationGate.layer,
  SecretRequests.layer,
).pipe(Layer.provideMerge(layerFoundation));

const layerProjectServices = Layer.mergeAll(ProjectService.layer, TextGeneration.layer).pipe(
  Layer.provideMerge(layerProjectSupport),
);

/**
 * Real supporting service graph for the app's agent tools over an environment's own SQLite
 * database, settings, secrets and orchestration layers. Tests that customize a service can
 * provide their override before providing this layer.
 */
const layerMcpToolkitSupport = ThreadLaunch.layer.pipe(
  Layer.provideMerge(ManagedProjectFolders.layer.pipe(Layer.provideMerge(layerProjectServices))),
);

const defaultEnvironmentDescriptor: ExecutionEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("env-local"),
  label: "Test",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0",
  capabilities: {},
};

export const makeMcpTestBaseLayer = (options?: {
  readonly prefix?: string;
  readonly name?: string;
  readonly baseDir?: string;
  readonly environmentDescriptor?: ExecutionEnvironmentDescriptor;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly runEffectWorker?: boolean;
  readonly recoverOnStartup?: boolean;
  readonly databaseLayer?: ProviderReplayHarness.ProviderReplayLayerOptions["databaseLayer"];
  readonly adapterRegistry?: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2>;
  readonly providerRegistry?: Layer.Layer<ProviderRegistry.ProviderRegistry>;
}) => {
  const descriptor = options?.environmentDescriptor ?? defaultEnvironmentDescriptor;
  const layerConfig = ServerConfig.layerTest(options?.baseDir ?? process.cwd(), {
    prefix: options?.prefix ?? "t3-mcp-test-",
  }).pipe(Layer.provide(NodeServices.layer));
  const layerDatabase =
    options?.databaseLayer ?? SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerAdapters = options?.adapterRegistry ?? ProviderAdapterRegistry.layerFromAdapters([]);
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provideMerge(layerDatabase));
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: options?.name ?? "mcp-test" },
    layerAdapters,
    {
      databaseLayer: layerDatabase,
      ...(options?.recoverOnStartup === true
        ? { recoverOnStartup: true }
        : { runEffectWorker: options?.runEffectWorker ?? false }),
      ...(options?.settings !== undefined ? { settings: options.settings } : {}),
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerSettings = ServerSettings.layerTest(options?.settings);
  const layerThreads = ThreadManagementService.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.mergeAll(layerOrchestrator, layerSettings)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
    Layer.provideMerge(layerSecrets),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerEnv = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(descriptor.environmentId),
      getDescriptor: Effect.succeed(descriptor),
    }),
  );
  const layerBase = layerMcpToolkitSupport.pipe(
    Layer.provideMerge(layerEnv),
    Layer.provideMerge(layerThreads),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return Layer.mergeAll(
    layerBase,
    layerAdapters,
    ...(options?.providerRegistry === undefined ? [] : [options.providerRegistry]),
  );
};
