import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";

/** What the app refreshes once a run ends. The default does nothing. */
export class RunFinalizationObserver extends Context.Reference<{
  readonly refreshAfterTurn: (cwd: string) => Effect.Effect<void>;
}>("t3/orchestration-v2/RunFinalizationObserver", {
  defaultValue: () => ({ refreshAfterTurn: () => Effect.void }),
}) {}

export const layerObserver = Layer.effect(
  RunFinalizationObserver,
  Effect.gen(function* () {
    const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
    return {
      refreshAfterTurn: Effect.fn("RunFinalizationObserver.refreshAfterTurn")(function (
        cwd: string,
      ) {
        return workspaceEntries.refresh(cwd, "passive");
      }),
    };
  }),
);
