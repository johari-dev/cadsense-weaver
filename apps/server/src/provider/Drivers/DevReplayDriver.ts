import { ProviderDriverKind, TextGenerationError } from "@t3tools/contracts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { buildServerProvider } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DEV_REPLAY_SCENARIOS } from "../devReplayScenarios.ts";
import { ProviderDriverError } from "../Errors.ts";

export const DEV_REPLAY_DRIVER = ProviderDriverKind.make("devReplay");
export const DEV_REPLAY_DISPLAY_NAME = "Replay (dev)";

const DevReplaySettings = Schema.Struct({});

export type DevReplayDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | Path.Path
  | ProviderHost.ProviderHost
  | SecureRandom.SecureRandom;

/** The agent's script, or undefined in a bundled server, which does not ship it. */
export const resolveDevReplayAgent = Effect.gen(function* () {
  const path = yield* Path.Path;
  const script = yield* path.fromFileUrl(
    new URL("../../../scripts/dev-replay-agent.ts", import.meta.url),
  );
  return (yield* (yield* FileSystem.FileSystem).exists(script)) ? script : undefined;
});

/**
 * A free agent for dev servers and the app scenarios: it plays recorded turns through the real
 * ACP adapter, so no run needs a paid model. Dev servers add its instance at startup.
 */
export const DevReplayDriver: ProviderDriver<typeof DevReplaySettings.Type, DevReplayDriverEnv> = {
  driverKind: DEV_REPLAY_DRIVER,
  metadata: {
    displayName: DEV_REPLAY_DISPLAY_NAME,
    supportsMultipleInstances: false,
    hasDefaultInstance: false,
  },
  configSchema: DevReplaySettings,
  defaultConfig: () => ({}),
  create: Effect.fn("DevReplayDriver.create")(
    function* ({ instanceId, displayName, accentColor, environment, enabled }) {
      const script = yield* resolveDevReplayAgent;
      const command = yield* HostProcess.ExecutablePath;
      const env = yield* mergeProviderInstanceEnvironment(environment);
      const selfInvocation = yield* resolveSelfInvocation();
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: DEV_REPLAY_DRIVER,
        instanceId,
      });
      const snapshot = withInstanceIdentity({
        instanceId,
        driverKind: DEV_REPLAY_DRIVER,
        displayName: displayName ?? DEV_REPLAY_DISPLAY_NAME,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      })(
        buildServerProvider({
          presentation: { displayName: DEV_REPLAY_DISPLAY_NAME },
          enabled,
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          models: DEV_REPLAY_SCENARIOS.map(({ id, name }) => ({
            slug: id,
            name,
            isCustom: false,
            supportsTextGeneration: false,
            capabilities: null,
          })),
          probe: {
            installed: script !== undefined,
            version: null,
            status: script === undefined ? "error" : "ready",
            auth: { status: "unknown" },
            ...(script === undefined ? { message: "Only runs in a dev server." } : {}),
          },
        }),
      );
      const orchestrationAdapter = yield* makeLazyProviderAdapter({
        instanceId,
        driver: DEV_REPLAY_DRIVER,
        planSelectionTransition: (transition) => Effect.succeed(acpSelectionTransition(transition)),
        loadModule: () =>
          Promise.all([
            import("@t3tools/provider-acp/server/adapter"),
            import("@t3tools/provider-acp/server/AcpSessionRuntime"),
          ]),
        create: ([{ AcpProviderCapabilities, makeAcpAdapter }, AcpSessionRuntime]) =>
          makeAcpAdapter({
            instanceId,
            selfInvocation,
            flavor: {
              driver: DEV_REPLAY_DRIVER,
              capabilities: AcpProviderCapabilities,
              makeRuntime: ({ processEnvironment, ...input }) =>
                Layer.build(
                  AcpSessionRuntime.layer({
                    ...input,
                    clientCapabilities: { ...input.clientCapabilities, plan: {} },
                    spawn: {
                      command,
                      args: script === undefined ? [] : [script],
                      env: { ...env, ...processEnvironment },
                    },
                  }),
                ).pipe(
                  Effect.flatMap((context) =>
                    Effect.provide(Effect.service(AcpSessionRuntime.AcpSessionRuntime), context),
                  ),
                ),
            },
          }),
      });

      return {
        instanceId,
        driverKind: DEV_REPLAY_DRIVER,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot: {
          resolveMaintenance: () =>
            Effect.succeed(
              makeManualOnlyProviderMaintenanceCapabilities({
                provider: DEV_REPLAY_DRIVER,
                packageName: null,
              }),
            ),
          getSnapshot: Effect.succeed(snapshot),
          refresh: Effect.succeed(snapshot),
          streamChanges: Stream.empty,
        },
        orchestrationAdapter,
        textGeneration: {
          generateThreadTitle: () =>
            Effect.fail(
              new TextGenerationError({
                operation: "generateThreadTitle",
                detail: "The replay agent only plays recordings.",
              }),
            ),
        },
      } satisfies ProviderInstance;
    },
    (effect, { instanceId }) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DEV_REPLAY_DRIVER,
              instanceId,
              detail: "Failed to start the replay agent.",
              cause,
            }),
        ),
      ),
  ),
};
