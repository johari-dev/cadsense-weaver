import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as PlatformConnectionSource from "../platform/source.ts";
import * as RpcSession from "../rpc/session.ts";
import * as ConnectionDriver from "./driver.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as ConnectionResolver from "./resolver.ts";

export type ConnectionLayerOptions = RpcSession.RpcSessionOptions;

export function layerWithOptions(options: ConnectionLayerOptions) {
  const layerDriver = ConnectionDriver.layer.pipe(
    Layer.provide(Layer.mergeAll(ConnectionResolver.layer, RpcSession.layer(options))),
  );
  const layerRegistry = EnvironmentRegistry.layer.pipe(Layer.provide(layerDriver));
  const layerConnectionStartup = Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const platformSource = yield* PlatformConnectionSource.PlatformConnectionSource;
      yield* platformSource.targets.pipe(
        Stream.runForEach((target) => registry.reconcilePlatform(target)),
        Effect.forkScoped,
      );
    }).pipe(Effect.withSpan("clientRuntime.connection.application.start")),
  );
  return layerConnectionStartup.pipe(
    Layer.provideMerge(layerRegistry),
    Layer.provideMerge(Layer.succeed(RpcSession.ServerConfigSubscription, options)),
  );
}

export const layer = layerWithOptions({});
