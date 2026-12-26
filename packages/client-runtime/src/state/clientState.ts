import * as Layer from "effect/Layer";

import * as AssetUrlMinter from "./assetUrlMinter.ts";
import * as EnvironmentServers from "./environmentServers.ts";
import * as EnvironmentShells from "./environmentShells.ts";
import * as EnvironmentThreads from "./environmentThreads.ts";
import * as ProjectFaviconUrls from "./projectFaviconUrls.ts";
import * as ThreadCommandQueue from "./threadCommandQueue.ts";

/** The client's sync engines, one per environment or thread, shared by every atom over them. */
export const layer = (subscription?: EnvironmentServers.ServerConfigSubscriptionOptions) =>
  Layer.mergeAll(
    ThreadCommandQueue.layer.pipe(
      Layer.provideMerge(EnvironmentShells.layer),
      Layer.provideMerge(EnvironmentThreads.layer),
    ),
    EnvironmentServers.layer(subscription),
    ProjectFaviconUrls.layer.pipe(Layer.provideMerge(AssetUrlMinter.layer)),
  );
