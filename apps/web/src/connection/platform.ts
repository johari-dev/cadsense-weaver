import { msg } from "gt-react";
import {
  ClientCapabilities,
  Persistence,
  PlatformConnectionSource,
} from "@t3tools/client-runtime/platform";
import {
  ConnectionTransientError,
  mapRemoteEnvironmentError,
  PrimaryConnectionTarget,
  Wakeups,
} from "@t3tools/client-runtime/connection";
import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import { translatableDetail } from "@t3tools/client-runtime/errors";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { APP_VERSION } from "../branding";
import { clearComposerDraftsEnvironment } from "../composerDraftStore";
import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import * as PrimaryEnvironmentHttpLayer from "../environments/primary/httpLayer";
import { readPrimaryEnvironmentTarget } from "../environments/primary/target";
import { clientPresentationMetadata } from "./clientMetadata";
import * as ConnectionStorage from "./storage";
import { browserThreadTriageOutboxStore } from "./threadTriageOutboxStore";

const layerWakeups = Layer.effect(
  Wakeups.ConnectionWakeups,
  Stream.mergeAll(
    [
      // A lid wake can leave the window visible and the old socket open but silent.
      Stream.callback<"application-active-long">((queue) =>
        Effect.acquireRelease(
          Effect.sync(() =>
            window.desktopBridge?.onSystemResume?.(() => {
              Queue.offerUnsafe(queue, "application-active-long");
            }),
          ),
          (unsubscribe) => Effect.sync(() => unsubscribe?.()),
        ).pipe(Effect.asVoid),
      ),
      Stream.callback<"application-active">((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const listener = () => {
              if (document.visibilityState === "visible") {
                Queue.offerUnsafe(queue, "application-active");
              }
            };
            document.addEventListener("visibilitychange", listener);
            return listener;
          }),
          (listener) =>
            Effect.sync(() => {
              document.removeEventListener("visibilitychange", listener);
            }),
        ).pipe(Effect.asVoid),
      ),
      // A window left visible beside another app never fires visibilitychange when refocused.
      Stream.callback<"application-focused">((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const listener = () => {
              if (document.visibilityState === "visible") {
                Queue.offerUnsafe(queue, "application-focused");
              }
            };
            window.addEventListener("focus", listener);
            return listener;
          }),
          (listener) =>
            Effect.sync(() => {
              window.removeEventListener("focus", listener);
            }),
        ).pipe(Effect.asVoid),
      ),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    // Every subscription shares one Electron listener.
    Stream.share({ capacity: "unbounded" }),
    Effect.map((changes) => ({ changes })),
  ),
);

const layerCapabilities = Layer.effectContext(
  Effect.sync(() =>
    Context.make(
      ClientCapabilities.ClientPresentation,
      ClientCapabilities.ClientPresentation.of({
        metadata: clientPresentationMetadata({
          appVersion: APP_VERSION,
          identity: {
            userAgent: navigator.userAgent,
            platform: navigator.platform,
            maxTouchPoints: navigator.maxTouchPoints,
          },
          desktopBridge: window.desktopBridge,
        }),
      }),
    ).pipe(
      Context.add(
        ClientCapabilities.PrimaryEnvironmentAuth,
        ClientCapabilities.PrimaryEnvironmentAuth.of({
          bearerToken: Effect.tryPromise({
            try: readDesktopPrimaryBearerToken,
            catch: (cause) =>
              new ConnectionTransientError({
                reason: "remote-unavailable",
                ...translatableDetail(
                  msg`Could not load the desktop primary credential: ${{ cause: String(cause) }}`,
                ),
              }),
          }).pipe(Effect.map(Option.fromNullishOr)),
        }),
      ),
    ),
  ),
);

// The desktop bridge has no event for a server that comes up later or moves to another port.
const PLATFORM_POLL_INTERVAL = "3 seconds";

const layerPlatformConnectionSource = Layer.effect(
  PlatformConnectionSource.PlatformConnectionSource,
  Effect.sync(() => {
    let found: { readonly address: string; readonly target: PrimaryConnectionTarget } | null = null;
    const findTarget = Effect.gen(function* () {
      const { httpBaseUrl, wsBaseUrl } = (yield* Effect.try({
        try: () => readPrimaryEnvironmentTarget(),
        catch: (cause) =>
          new ConnectionTransientError({ reason: "remote-unavailable", detail: String(cause) }),
      })).target;
      const address = `${httpBaseUrl}|${wsBaseUrl}`;
      if (found?.address === address) return found.target;
      const { environmentId, label } = yield* fetchRemoteEnvironmentDescriptor({
        httpBaseUrl,
      }).pipe(
        Effect.provide(PrimaryEnvironmentHttpLayer.layer),
        Effect.mapError(mapRemoteEnvironmentError),
      );
      const target = new PrimaryConnectionTarget({ environmentId, label, httpBaseUrl, wsBaseUrl });
      found = { address, target };
      return target;
    }).pipe(
      Effect.tapError((error) => Effect.logWarning("Could not find the local server.", { error })),
      Effect.option,
    );
    return PlatformConnectionSource.PlatformConnectionSource.of({
      targets: Stream.tick(PLATFORM_POLL_INTERVAL).pipe(
        Stream.mapEffect(() => findTarget),
        Stream.filter(Option.isSome),
        Stream.map(({ value }) => value),
        Stream.changes,
      ),
    });
  }),
);

const layerEnvironmentOwnedDataCleanup = Layer.succeed(
  Persistence.EnvironmentOwnedDataCleanup,
  Persistence.EnvironmentOwnedDataCleanup.of({
    clear: Effect.fn("Persistence.EnvironmentOwnedDataCleanup.clear")(function (environmentId) {
      return Effect.sync(() => clearComposerDraftsEnvironment(environmentId)).pipe(
        Effect.andThen(
          Effect.ignore(browserThreadTriageOutboxStore.clearEnvironment(environmentId)),
        ),
      );
    }),
  }),
);

type ConnectionPlatformLayerSource =
  | typeof ConnectionStorage.layer
  | typeof layerWakeups
  | typeof layerCapabilities
  | typeof layerPlatformConnectionSource
  | typeof layerEnvironmentOwnedDataCleanup;

export const layer: Layer.Layer<
  Layer.Success<ConnectionPlatformLayerSource>,
  Layer.Error<ConnectionPlatformLayerSource>,
  Layer.Services<ConnectionPlatformLayerSource>
> = Layer.mergeAll(
  ConnectionStorage.layer,
  layerWakeups,
  layerCapabilities,
  layerPlatformConnectionSource,
  layerEnvironmentOwnedDataCleanup,
);
