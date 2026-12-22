/**
 * `<img>` and `WebSocket` cannot set a bearer header, so the preview stream mints a short-lived
 * ticket and passes it as `wsTicket`. Callers fetch a fresh one each time they (re)connect.
 */
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import type { PreparedConnection } from "../connection/model.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import {
  PREVIEW_STREAM_BASE_PATH,
  type PreviewStreamAccess,
} from "../preview/serverBrowserStream.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";

const TICKET_TIMEOUT_MS = 8_000;

export const resolvePreviewStreamAccess = Effect.fn(
  "clientRuntime.state.resolvePreviewStreamAccess",
)(function* (prepared: PreparedConnection) {
  const httpBase = environmentEndpointUrl(prepared.httpBaseUrl, PREVIEW_STREAM_BASE_PATH);
  const wsBase = httpBase.replace(/^http/, "ws");
  if (prepared.httpAuthorization === null) {
    return { httpBase, wsBase, query: {}, credentials: true } satisfies PreviewStreamAccess;
  }
  const endpoint = { params: { use: "media" as const } };
  const { ticket } = yield* executeAuthenticatedEnvironmentHttpRequest({
    prepared,
    group: "auth",
    url: (urls) => urls.webSocketTicketFor(endpoint),
    timeoutMs: TICKET_TIMEOUT_MS,
    request: ({ client, headers }) => client.webSocketTicketFor({ headers, ...endpoint }),
  });
  return {
    httpBase,
    wsBase,
    query: { wsTicket: Redacted.value(ticket) },
    credentials: false,
  } satisfies PreviewStreamAccess;
});
