import { describe, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { HttpAuth } = Story;

const TOKEN = "local-token";
const defineServer = (id: string) =>
  Story.Host.define(id, { label: "This computer", httpBaseUrl: "http://127.0.0.1:3873" });

describe("Spec: Authenticated Environment HTTP Requests", () => {
  it.effect("authorizes every loader with the bearer token and keeps thread IDs encoded", () => {
    const server = defineServer("env-http-loaders");
    return Story.make({ name: "http-loaders-bearer", hosts: [server] })(
      Story.Client.setPrimary(server, { bearerToken: TOKEN }),
      Story.Client.awaitConnected(server),
      HttpAuth.serveAllLoaders(server),
      ...HttpAuth.DOCUMENT_LOADERS.flatMap((loader) => [
        HttpAuth.fetch(server, loader),
        HttpAuth.expectLoaded(loader),
        HttpAuth.expectRequests({
          count: 1,
          authorization: `Bearer ${TOKEN}`,
          credentials: undefined,
        }),
      ]),

      HttpAuth.fetch(server, "bounded-thread", { threadId: HttpAuth.MCP_THREAD_ID }),
      HttpAuth.expectSuccess(HttpAuth.BOUNDED_THREAD),
      HttpAuth.expectRequests({ count: 1, pathnameContains: "/mcp%3A3534bc83-" }),
    );
  });

  it.effect("sends the session cookie when the connection has no bearer token", () => {
    const server = defineServer("env-http-cookie");
    return Story.make({ name: "http-loaders-cookie", hosts: [server] })(
      Story.Client.setPrimary(server),
      Story.Client.awaitConnected(server),
      HttpAuth.serveAllLoaders(server),
      ...HttpAuth.DOCUMENT_LOADERS.flatMap((loader) => [
        HttpAuth.fetch(server, loader),
        HttpAuth.expectLoaded(loader),
        HttpAuth.expectRequests({ count: 1, authorization: undefined, credentials: "include" }),
      ]),
    );
  });

  it.effect("mints a media ticket for the preview stream only when a token authorizes it", () => {
    const server = defineServer("env-http-preview");
    const urls = {
      httpBase: "http://127.0.0.1:3873/api/preview-stream",
      wsBase: "ws://127.0.0.1:3873/api/preview-stream",
    };
    return Story.make({ name: "http-preview-stream-access", hosts: [server] })(
      Story.Client.setPrimary(server, { bearerToken: TOKEN }),
      Story.Client.awaitConnected(server),
      HttpAuth.serveAllLoaders(server),
      HttpAuth.fetch(server, "preview-stream"),
      HttpAuth.expectSuccess({ ...urls, query: { wsTicket: "media-ticket" }, credentials: false }),
      HttpAuth.expectRequests({ count: 1, authorization: `Bearer ${TOKEN}` }),

      HttpAuth.fetch(server, "preview-stream", { cookie: true }),
      HttpAuth.expectSuccess({ ...urls, query: {}, credentials: true }),
      HttpAuth.expectRequests({ count: 0 }),
    );
  });

  it.effect("reports a rejected credential, a missing scope and a server error once each", () => {
    const server = defineServer("env-http-errors");
    const rejected = {
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-rejected",
    };
    const unscoped = {
      _tag: "EnvironmentScopeRequiredError",
      code: "insufficient_scope",
      requiredScope: "orchestration:read",
      traceId: "trace-scope",
    };
    return Story.make({ name: "http-errors", hosts: [server] })(
      Story.Client.setPrimary(server, { bearerToken: TOKEN }),
      Story.Client.awaitConnected(server),
      HttpAuth.respond(server, "shell", { kind: "status", status: 401, body: rejected }),
      HttpAuth.fetch(server, "shell"),
      HttpAuth.expectFailure(rejected),
      HttpAuth.expectRequests({ count: 1 }),

      HttpAuth.respond(server, "shell", { kind: "status", status: 403, body: unscoped }),
      HttpAuth.fetch(server, "shell"),
      HttpAuth.expectFailure(unscoped),
      HttpAuth.expectRequests({ count: 1 }),

      HttpAuth.respond(server, "shell", { kind: "status", status: 500, body: { message: "no" } }),
      HttpAuth.fetch(server, "shell"),
      HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthUndeclaredStatusError", status: 500 }),
      HttpAuth.expectRequests({ count: 1 }),
    );
  });

  it.effect("retries a hung session read after 1s and lets a history page take 20s", () => {
    const server = defineServer("env-http-timeouts");
    return Story.make({ name: "session-timeout-and-history-stall", hosts: [server] })(
      Story.Client.setPrimary(server, { bearerToken: TOKEN }),
      Story.Client.awaitConnected(server),

      HttpAuth.respond(server, "session", { kind: "hang-first-gate-second" }),
      HttpAuth.startFetch("slow-session", server, "session", { timeoutMs: 1_000 }),
      HttpAuth.awaitRequest(server, "session"),
      Story.advance("1 second"),
      HttpAuth.awaitRequest(server, "session"),
      Story.advance("1500 millis"),
      HttpAuth.releaseGate(server, "session"),
      HttpAuth.awaitFetch("slow-session"),
      HttpAuth.expectSuccess(HttpAuth.SESSION),
      HttpAuth.expectRequests({ count: 2, aborted: [true, false] }),

      HttpAuth.respond(server, "thread-history", { kind: "gate-then-ok" }),
      HttpAuth.startFetch("slow-history", server, "thread-history"),
      HttpAuth.awaitRequest(server, "thread-history"),
      Story.advance("20 seconds"),
      HttpAuth.releaseGate(server, "thread-history"),
      HttpAuth.awaitFetch("slow-history"),
      HttpAuth.expectSuccess(HttpAuth.THREAD_HISTORY),
      HttpAuth.expectRequests({ count: 1, aborted: [false] }),
    );
  });
});
