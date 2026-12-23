import * as Effect from "effect/Effect";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts";
import { FetchHttpClient } from "effect/http";

import type { PreparedConnection } from "../connection/model.ts";
import {
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpApiGroupClient,
  makeEnvironmentHttpApiUrlBuilder,
  type RemoteEnvironmentRequestError,
} from "../rpc/http.ts";

export interface EnvironmentHttpAuthHeaders {
  readonly authorization?: string;
}

export function withOrchestrationProtocolHeader(
  headers: EnvironmentHttpAuthHeaders,
): EnvironmentHttpAuthHeaders & {
  readonly [ORCHESTRATION_PROTOCOL_HEADER]: typeof ORCHESTRATION_PROTOCOL_VERSION_TEXT;
} {
  return {
    ...headers,
    [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  };
}

/** Sends one request with the connection's bearer token, or the browser's session cookie. */
export const executeAuthenticatedEnvironmentHttpRequest = Effect.fn(
  "clientRuntime.state.executeAuthenticatedEnvironmentHttpRequest",
)(function* <
  Group extends Parameters<typeof makeEnvironmentHttpApiGroupClient>[1],
  A,
  E,
  R,
>(input: {
  readonly prepared: Pick<PreparedConnection, "httpBaseUrl" | "httpAuthorization">;
  /** The request's URL, for error reports. */
  readonly url: (urls: ReturnType<typeof makeEnvironmentHttpApiUrlBuilder>[Group]) => string;
  readonly timeoutMs: number;
  /** Extra fetch options, such as refusing redirects for credentialed audio uploads. */
  readonly requestInit?: RequestInit;
  readonly group: Group;
  readonly request: (input: {
    readonly client: Effect.Success<ReturnType<typeof makeEnvironmentHttpApiGroupClient<Group>>>;
    readonly headers: EnvironmentHttpAuthHeaders;
  }) => Effect.Effect<A, E, R>;
}): Effect.fn.Return<
  A,
  RemoteEnvironmentRequestError,
  Effect.Services<ReturnType<typeof makeEnvironmentHttpApiGroupClient<Group>>> | R
> {
  const { httpBaseUrl, httpAuthorization } = input.prepared;
  const client = yield* makeEnvironmentHttpApiGroupClient(httpBaseUrl, input.group);
  const request = input.request({
    client,
    headers:
      httpAuthorization === null ? {} : { authorization: `Bearer ${httpAuthorization.token}` },
  });
  return yield* executeEnvironmentHttpRequest(
    input.url(makeEnvironmentHttpApiUrlBuilder(httpBaseUrl)[input.group]),
    input.timeoutMs,
    httpAuthorization !== null && input.requestInit === undefined
      ? request
      : request.pipe(
          // `FetchHttpClient` reads `RequestInit` from the fiber context per request.
          Effect.provideService(FetchHttpClient.RequestInit, {
            ...input.requestInit,
            ...(httpAuthorization === null ? { credentials: "include" as const } : {}),
          }),
        ),
  );
});
