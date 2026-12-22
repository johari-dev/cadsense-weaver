import * as Context from "effect/Context";
import type * as Stream from "effect/Stream";

import type { PrimaryConnectionTarget } from "../connection/model.ts";

export class PlatformConnectionSource extends Context.Service<
  PlatformConnectionSource,
  {
    /** The app's local server, emitted again whenever its address or identity may have changed. */
    readonly targets: Stream.Stream<PrimaryConnectionTarget>;
  }
>()("@t3tools/client-runtime/platform/source/PlatformConnectionSource") {}
