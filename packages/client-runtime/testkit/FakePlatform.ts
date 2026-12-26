import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
  ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Random from "effect/Random";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { PrimaryConnectionTarget } from "../src/connection/model.ts";
import * as ConnectionWakeups from "../src/connection/wakeups.ts";
import * as ClientCapabilities from "../src/platform/capabilities.ts";
import * as Persistence from "../src/platform/persistence.ts";
import * as PlatformConnectionSource from "../src/platform/source.ts";
import { EnvironmentQueryStore } from "../src/state/queryPersistence.ts";

export interface InMemoryStorage {
  readonly shellCache: Map<EnvironmentId, Persistence.CachedShellSnapshot>;
  readonly threadCache: Map<string, OrchestrationV2ThreadDetailSnapshot>;
  readonly serverConfigCache: Map<EnvironmentId, ServerConfig>;
  readonly queryCache: Map<string, string>;
  readonly ownedDataCleared: Array<EnvironmentId>;
  readonly counters: {
    shellSaves: number;
    serverConfigSaves: number;
    threadLoads: number;
    threadSaves: number;
    threadRemoves: number;
  };
  beforeLoadThread?:
    | ((
        environmentId: EnvironmentId,
        threadId: ThreadId,
      ) => Effect.Effect<void, Persistence.ConnectionPersistenceError>)
    | undefined;
  beforeSaveThread?: () => Effect.Effect<void>;
  beforeSaveShell?:
    | ((
        environmentId: EnvironmentId,
        snapshot: OrchestrationV2ShellSnapshot,
        origin?: Persistence.CachedShellSnapshot["origin"],
      ) => Effect.Effect<void>)
    | undefined;
  /** Build Effect layers backed by this storage (can be called again to simulate app restart!). */
  readonly makeLayer: () => Layer.Layer<Persistence.EnvironmentCacheStore>;
}

const threadKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}::${threadId}`;
const queryKey = (environmentId: EnvironmentId, key: string) => `${environmentId}::${key}`;

export const makeInMemoryStorage = (): InMemoryStorage => {
  const shellCache = new Map<EnvironmentId, Persistence.CachedShellSnapshot>();
  const threadCache = new Map<string, OrchestrationV2ThreadDetailSnapshot>();
  const serverConfigCache = new Map<EnvironmentId, ServerConfig>();
  const queryCache = new Map<string, string>();
  const ownedDataCleared: Array<EnvironmentId> = [];
  const counters = {
    shellSaves: 0,
    serverConfigSaves: 0,
    threadLoads: 0,
    threadSaves: 0,
    threadRemoves: 0,
  };

  const storage: InMemoryStorage = {
    shellCache,
    threadCache,
    serverConfigCache,
    queryCache,
    ownedDataCleared,
    counters,
    makeLayer: () => {
      const cacheStore = Layer.succeed(
        Persistence.EnvironmentCacheStore,
        Persistence.EnvironmentCacheStore.of({
          loadShell: (environmentId) =>
            Effect.sync(() => Option.fromNullishOr(shellCache.get(environmentId))),
          saveShell: Effect.fn("InMemoryCacheStore.saveShell")(
            function* (environmentId, snapshot, origin) {
              if (storage.beforeSaveShell !== undefined) {
                yield* storage.beforeSaveShell(environmentId, snapshot, origin);
              }
              counters.shellSaves += 1;
              shellCache.set(environmentId, {
                ...snapshot,
                ...(origin === undefined ? {} : { origin }),
              });
            },
          ),
          loadThread: Effect.fn("InMemoryCacheStore.loadThread")(
            function* (environmentId, threadId) {
              if (storage.beforeLoadThread !== undefined) {
                yield* storage.beforeLoadThread(environmentId, threadId);
              }
              counters.threadLoads += 1;
              return Option.fromNullishOr(threadCache.get(threadKey(environmentId, threadId)));
            },
          ),
          saveThread: Effect.fn("InMemoryCacheStore.saveThread")(
            function* (environmentId, snapshot) {
              if (storage.beforeSaveThread) yield* storage.beforeSaveThread();
              counters.threadSaves += 1;
              threadCache.set(threadKey(environmentId, snapshot.projection.thread.id), snapshot);
            },
          ),
          removeThread: (environmentId, threadId) =>
            Effect.sync(() => {
              counters.threadRemoves += 1;
              threadCache.delete(threadKey(environmentId, threadId));
            }),
          loadServerConfig: (environmentId) =>
            Effect.sync(() => Option.fromNullishOr(serverConfigCache.get(environmentId))),
          saveServerConfig: (environmentId, config) =>
            Effect.sync(() => {
              counters.serverConfigSaves += 1;
              serverConfigCache.set(environmentId, config);
            }),
          clear: (environmentId) =>
            Effect.sync(() => {
              shellCache.delete(environmentId);
              serverConfigCache.delete(environmentId);
              const prefix = `${environmentId}::`;
              for (const cache of [threadCache, queryCache]) {
                for (const key of Array.from(cache.keys())) {
                  if (key.startsWith(prefix)) cache.delete(key);
                }
              }
            }),
        }),
      );

      const queryStore = Layer.succeed(EnvironmentQueryStore, {
        load: (environmentId, key) =>
          Effect.sync(() => Option.fromNullishOr(queryCache.get(queryKey(environmentId, key)))),
        save: (environmentId, key, payload) =>
          Effect.sync(() => {
            queryCache.set(queryKey(environmentId, key), payload);
          }),
      });

      const ownedDataCleanup = Layer.succeed(Persistence.EnvironmentOwnedDataCleanup, {
        clear: (environmentId) =>
          Effect.sync(() => {
            ownedDataCleared.push(environmentId);
          }),
      });

      return Layer.mergeAll(cacheStore, queryStore, ownedDataCleanup);
    },
  };

  return storage;
};

export interface FakePlatform {
  readonly storage: InMemoryStorage;
  readonly emitWakeup: (wakeup: ConnectionWakeups.ConnectionWakeup) => Effect.Effect<void>;
  /** Publishes the local server, as the desktop shell does at startup and after a restart. */
  readonly setTarget: (target: PrimaryConnectionTarget) => Effect.Effect<void>;
  readonly setPrimaryBearerToken: (token: string | null) => void;
  readonly makeLayer: () => Layer.Layer<
    | ConnectionWakeups.ConnectionWakeups
    | PlatformConnectionSource.PlatformConnectionSource
    | ClientCapabilities.PrimaryEnvironmentAuth
    | ClientCapabilities.ClientPresentation
    | Persistence.EnvironmentCacheStore
  >;
}

/** Deterministic Random (returns 1.0 for max jitter) so backoff math is exact under TestClock. */
export const layerDeterministicRandom = Layer.succeed(Random.Random, {
  nextDoubleUnsafe: () => 1,
  nextIntUnsafe: () => 1,
});

export const makeFakePlatform = Effect.fn("ClientTestkit.makeFakePlatform")(function* (
  storage: InMemoryStorage,
) {
  const wakeupsPubSub = yield* PubSub.unbounded<ConnectionWakeups.ConnectionWakeup>();
  const targetRef = yield* SubscriptionRef.make(Option.none<PrimaryConnectionTarget>());
  let primaryBearerToken: string | null = null;

  const makeLayer: FakePlatform["makeLayer"] = () =>
    Layer.mergeAll(
      storage.makeLayer(),
      ConnectionWakeups.layer({ changes: Stream.fromPubSub(wakeupsPubSub) }),
      Layer.succeed(
        PlatformConnectionSource.PlatformConnectionSource,
        PlatformConnectionSource.PlatformConnectionSource.of({
          targets: SubscriptionRef.changes(targetRef).pipe(
            Stream.filter(Option.isSome),
            Stream.map(({ value }) => value),
          ),
        }),
      ),
      Layer.succeed(
        ClientCapabilities.PrimaryEnvironmentAuth,
        ClientCapabilities.PrimaryEnvironmentAuth.of({
          bearerToken: Effect.sync(() => Option.fromNullishOr(primaryBearerToken)),
        }),
      ),
      Layer.succeed(
        ClientCapabilities.ClientPresentation,
        ClientCapabilities.ClientPresentation.of({
          metadata: { surface: "web", deviceType: "desktop", label: "Test Client", os: "macos" },
        }),
      ),
    );

  return {
    storage,
    emitWakeup: (wakeup) => PubSub.publish(wakeupsPubSub, wakeup),
    setTarget: (target) => SubscriptionRef.set(targetRef, Option.some(target)),
    setPrimaryBearerToken: (token) => {
      primaryBearerToken = token;
    },
    makeLayer,
  } satisfies FakePlatform;
});
