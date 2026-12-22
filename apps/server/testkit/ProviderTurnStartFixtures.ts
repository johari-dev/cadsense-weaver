import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../src/config.ts";
import * as BackgroundCompactionService from "../src/orchestration-v2/BackgroundCompactionService.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../src/orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "../src/orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../src/project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../src/project/ProjectFaviconResolver.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";

const makeIsolatedProjectService = (prefix: string) => {
  const layerBase = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix }),
    ServerSettings.layerTest(),
    SqlitePersistence.layerMemory,
    ThreadCommandExecutor.layer,
    IdAllocator.layer,
    WorkspacePaths.layer,
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  const layerStores = Layer.mergeAll(ProjectionStore.layer, ProjectStore.layer);
  const layerEventSink = EventSink.layerFromStores.pipe(
    Layer.provide(
      Layer.mergeAll(
        EventStore.layer,
        CommandReceiptStore.layer,
        EffectOutbox.layer,
        TurnItemPositionStore.layer,
        ThreadViewers.layer,
      ),
    ),
    Layer.provide(layerStores),
  );
  return ProjectService.layer.pipe(
    Layer.provide(LegacyV1ThreadImporter.layer),
    Layer.provide(layerEventSink),
    Layer.provide(layerStores),
    Layer.provide(ProjectEnrichmentService.layer.pipe(Layer.provide(ProjectFaviconResolver.layer))),
    Layer.provide(layerBase),
  );
};

// Build isolated support layers in a private MemoMap so internal stores/services
// never collide with the caller's memoized layers (e.g. SqlitePersistence, ProjectService).
const isolateMemoMap = <A, E, R>(layer: Layer.Layer<A, E, R>): Layer.Layer<A, E, R> =>
  Layer.fromBuild((_, scope) =>
    Effect.flatMap(Layer.makeMemoMap, (isolatedMemoMap) =>
      Layer.buildWithMemoMap(layer, isolatedMemoMap, scope),
    ),
  );

export const layer = Layer.mergeAll(
  BackgroundCompactionService.layer,
  isolateMemoMap(
    Layer.unwrap(Effect.sync(() => makeIsolatedProjectService("t3-turn-start-"))).pipe(Layer.orDie),
  ),
);
