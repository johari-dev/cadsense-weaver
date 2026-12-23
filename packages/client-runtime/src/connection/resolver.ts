import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";

import {
  appendClientConnectionParams,
  resolveRemoteWebSocketConnectionUrl,
  rpcSocketUrl,
} from "../authorization/remote.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import {
  appendOrchestrationProtocol,
  orchestrationProtocolCompatibilityError,
} from "./compatibility.ts";
import { environmentMismatchError, mapRemoteEnvironmentError } from "./errors.ts";
import type { ConnectionAttemptError, PreparedConnection } from "./model.ts";

/** Checks that the local server is the expected one and authorizes a socket to it. */
export class ConnectionResolver extends Context.Service<
  ConnectionResolver,
  {
    readonly prepare: (
      entry: ConnectionCatalogEntry,
    ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/connection/resolver/ConnectionResolver") {}

/** @public */
export const make = Effect.gen(function* () {
  const auth = yield* ClientCapabilities.PrimaryEnvironmentAuth;
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const httpClient = yield* HttpClient.HttpClient;

  const prepare = Effect.fn("clientRuntime.connection.broker.prepare")(function* ({
    target,
  }: ConnectionCatalogEntry) {
    yield* Effect.annotateCurrentSpan({ "connection.environment.id": target.environmentId });
    const descriptor = yield* fetchRemoteEnvironmentDescriptor({
      httpBaseUrl: target.httpBaseUrl,
    }).pipe(
      Effect.mapError(mapRemoteEnvironmentError),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    // Checked before the token is sent: another program may have taken the port.
    if (descriptor.environmentId !== target.environmentId) {
      return yield* environmentMismatchError({
        expected: target.environmentId,
        actual: descriptor.environmentId,
      });
    }
    const compatibilityError = orchestrationProtocolCompatibilityError(descriptor);
    if (compatibilityError !== null) return yield* compatibilityError;

    const bearerToken = Option.getOrNull(yield* auth.bearerToken);
    let socketUrl: string;
    if (bearerToken === null) {
      const url = rpcSocketUrl(target.wsBaseUrl);
      appendClientConnectionParams(url, presentation.metadata);
      socketUrl = url.toString();
    } else {
      socketUrl = yield* resolveRemoteWebSocketConnectionUrl({
        wsBaseUrl: target.wsBaseUrl,
        httpBaseUrl: target.httpBaseUrl,
        bearerToken,
        clientMetadata: presentation.metadata,
      }).pipe(
        Effect.mapError(mapRemoteEnvironmentError),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
    }
    return {
      environmentId: target.environmentId,
      label: target.label,
      httpBaseUrl: target.httpBaseUrl,
      socketUrl: appendOrchestrationProtocol(socketUrl),
      httpAuthorization: bearerToken === null ? null : { _tag: "Bearer", token: bearerToken },
      target,
      descriptor,
    } satisfies PreparedConnection;
  });

  return ConnectionResolver.of({ prepare });
});

export const layer = Layer.effect(ConnectionResolver, make);
