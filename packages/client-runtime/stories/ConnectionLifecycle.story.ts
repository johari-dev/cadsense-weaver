import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Connection } = Story;

const defineServer = (id: string) =>
  Story.Host.define(id, { label: "This computer", httpBaseUrl: "http://127.0.0.1:3873" });

describe("Spec: Connection Lifecycle and Registry", () => {
  it.effect(
    "presents a restarting server as reconnecting, reconnects on wakeup, and keeps cached config",
    () => {
      const server = defineServer("env-restart");
      return Story.make({ name: "server-restart", hosts: [server] })(
        Story.Client.setPrimary(server),
        Story.Client.awaitConnected(server, { minGeneration: 1 }),

        Connection.seedServerConfigCache(server),
        Connection.setEndpoint(server, { socketOpenDelay: "50 millis" }),
        Story.Host.dropSockets(server, { code: 1012 }),
        Story.Client.awaitPhase(server, "backoff"),
        Connection.expectState(server, { presented: { phase: "reconnecting" } }),
        Story.Window.wakeup("application-active"),
        Story.Client.awaitPhase(server, "connecting"),
        Connection.expectState(server, {
          presented: { phase: ["connecting", "reconnecting"], error: null, traceId: null },
        }),
        Connection.setEndpoint(server, { socketOpenDelay: null }),
        Story.advance("1 second"),
        Story.Client.awaitConnected(server, { minGeneration: 2 }),
        Connection.expectStorage(server, { hasServerConfigCache: true, ownedDataCleared: false }),
      );
    },
  );

  it.effect("backs off while the server is down and connects at once on retryNow", () => {
    const server = defineServer("env-down");
    return Story.make({ name: "server-down-backoff", hosts: [server] })(
      Connection.setEndpoint(server, { failSocketOpen: true }),
      Story.Client.setPrimary(server),
      Story.Client.awaitPhase(server, "backoff"),
      Connection.expectState(server, { failure: { tag: "ConnectionTransientError" } }),
      ...Array.from({ length: 10 }, () => Story.advance("1 second")),
      Connection.expectState(server, { minAttempt: 3 }),

      Connection.setEndpoint(server, { failSocketOpen: false }),
      Story.Client.retryNow(server),
      Story.settle(12),
      Story.Client.awaitConnected(server, { minGeneration: 1 }),
    );
  });

  it.effect("stays idle while the server rejects its credential and recovers on retryNow", () => {
    const server = defineServer("env-blocked");
    return Story.make({ name: "rejected-credential", hosts: [server] })(
      Story.Host.configure(server, "accept only current-token", (host) =>
        host.setAcceptedBearerTokens(["current-token"]),
      ),
      Story.Client.setPrimary(server, { bearerToken: "old-token" }),
      Story.Client.awaitPhase(server, "blocked"),
      Connection.expectState(server, {
        failure: {
          tag: "ConnectionBlockedError",
          reason: "authentication",
          traceId: "trace-bearer-rejected",
        },
      }),
      Story.advance("1 hour"),
      Connection.expectTransport(server, {
        socketCount: 0,
        httpRequests: { pathname: "/api/auth/websocket-ticket/rpc", count: 1 },
      }),

      Story.Client.setBearerToken("current-token"),
      Story.Client.retryNow(server),
      Story.Client.awaitConnected(server, { minGeneration: 1 }),
      Connection.expectState(server, { prepared: { bearerToken: "current-token" } }),
    );
  });

  it.effect("blocks a server that speaks another protocol version until it is replaced", () => {
    const server = defineServer("env-protocol");
    return Story.make({ name: "protocol-mismatch", hosts: [server] })(
      Connection.setProtocolVersion(server, ORCHESTRATION_PROTOCOL_VERSION + 1),
      Story.Client.setPrimary(server),
      Story.Client.awaitPhase(server, "blocked"),
      Connection.expectState(server, {
        failure: { tag: "ConnectionBlockedError", reason: "unsupported" },
      }),
      Connection.expectTransport(server, { socketCount: 0 }),

      Connection.setProtocolVersion(server, ORCHESTRATION_PROTOCOL_VERSION),
      Story.Client.retryNow(server),
      Story.Client.awaitConnected(server, { minGeneration: 1 }),
    );
  });

  it.effect("sends no credential to a server with another identity", () => {
    const expected = defineServer("env-expected");
    const other = Story.Host.define("env-other", {
      label: "Another server",
      httpBaseUrl: "http://127.0.0.1:3999",
    });
    return Story.make({ name: "identity-mismatch", hosts: [other, expected] })(
      Story.Host.configure(expected, "answer as another server", (host) => {
        host.endpointBehavior().descriptorOverride = {
          ...host.descriptor,
          environmentId: other.environmentId,
        };
      }),
      Story.Client.setPrimary(expected, { bearerToken: "secret-token" }),
      Story.Client.awaitPhase(expected, "blocked"),
      Connection.expectTransport(expected, {
        socketCount: 0,
        httpRequests: { pathname: "/api/auth/websocket-ticket/rpc", count: 0 },
      }),
    );
  });

  it.effect("probes on foreground wakeups and reconnects when the probe fails", () => {
    const server = defineServer("env-wakeups");
    return Story.make({ name: "foreground-wakeups", hosts: [server] })(
      Story.Client.setPrimary(server),
      Story.Client.awaitConnected(server, { minGeneration: 1 }),

      Story.Window.wakeup("application-active"),
      Story.settle(),
      Story.Client.expectConnected(server, { generation: 1 }),

      // Waking from sleep counts a confirmed resume once the socket answers.
      Story.Window.wakeup("application-active-long"),
      Story.settle(),
      Connection.expectState(server, {
        phase: "connected",
        generation: 1,
        minConfirmedResumes: 1,
      }),

      Story.Host.setProbeBehavior(server, { mode: "fail", message: "probe died" }),
      Story.Window.wakeup("application-active"),
      Story.settle(),
      Story.Host.setProbeBehavior(server, { mode: "ok" }),
      Story.advance("1 second"),
      Story.Client.awaitConnected(server, { minGeneration: 2 }),
    );
  });

  it.effect("rescues one timed-out probe and replaces a socket that stops answering", () => {
    const server = defineServer("env-liveness");
    return Story.make({ name: "liveness-probe-and-stall", hosts: [server] })(
      Story.Client.setPrimary(server),
      Story.Client.awaitConnected(server, { minGeneration: 1 }),

      Connection.remember(server),
      Story.Host.setProbeBehavior(server, { mode: "silent" }),
      Story.Window.wakeup("application-active"),
      Story.settle(1),
      Story.advance("14 seconds"),
      Story.Host.setProbeBehavior(server, { mode: "ok" }),
      Story.advance("2 seconds"),
      Story.Client.expectConnected(server, { generation: 1 }),
      Connection.expectTransport(server, { socketCountUnchanged: true }),

      Connection.setEndpoint(server, { suppressPong: true }),
      Story.Host.setProbeBehavior(server, { mode: "silent" }),
      Connection.sendPendingRpc(server),
      Story.advance("20 seconds"),
      Story.Client.awaitConnected(server, { minGeneration: 2 }),
    );
  });

  it.effect("ignores wakeups while a request hangs and retries once it times out", () => {
    const server = defineServer("env-setup-timeout");
    const descriptor = "/.well-known/t3/environment";
    return Story.make({ name: "hung-setup-timeout", hosts: [server] })(
      Connection.setEndpoint(server, { httpSilent: true }),
      Story.Client.setPrimary(server),
      Story.Client.awaitPhase(server, "connecting"),
      Story.settle(12),
      Connection.expectTransport(server, { httpRequests: { pathname: descriptor, count: 1 } }),

      // The request hedges once after two seconds; the wakeup must not add another.
      Story.Window.wakeup("application-active"),
      Story.advance("5 seconds"),
      Connection.expectTransport(server, { httpRequests: { pathname: descriptor, count: 2 } }),
      Connection.expectState(server, { phase: "connecting", failure: null }),

      Story.advance("5 seconds"),
      Connection.expectState(server, { phase: "backoff", failure: { reason: "timeout" } }),
      Connection.setEndpoint(server, { httpSilent: false }),
      Story.advance("5 seconds"),
      Story.Client.awaitConnected(server, { minGeneration: 1 }),
    );
  });

  it.effect("follows the server's name without reconnecting", () => {
    const server = defineServer("env-label");
    return Story.make({ name: "server-label", hosts: [server] })(
      Story.Client.setPrimary(server),
      Story.Client.awaitConnected(server, { minGeneration: 1 }),
      Story.Host.configure(server, "rename", (host) => {
        const renamed = {
          ...host.serverConfig,
          environment: { ...host.descriptor, label: "Renamed computer" },
        };
        host.serverConfig = renamed;
        host.pushServerConfig({ version: 1, type: "snapshot", config: renamed });
      }),
      Story.settle(2),
      Story.Client.expectConnected(server, { generation: 1 }),
      Connection.expectEntry(server, { label: "Renamed computer" }),
    );
  });

  it.effect("keeps followStream alive across a reconnect", () => {
    const server = defineServer("env-follow");
    return Story.make({ name: "followstream-reconnect", hosts: [server] })(
      Story.Client.setPrimary(server),
      Story.Client.awaitConnected(server, { minGeneration: 1 }),
      Connection.startFollowStream(server, { expectInitialUrl: "http://127.0.0.1:3873" }),
      Story.Client.reconnect(server),
      Connection.expectFollowStreamObserved(server, "http://127.0.0.1:3873"),
    );
  });

  it.effect("replaces a server that came back with a new identity and clears its data", () => {
    const first = defineServer("env-first");
    const second = Story.Host.define("env-second", {
      label: "This computer",
      httpBaseUrl: "http://127.0.0.1:3874",
    });
    return Story.make({ name: "server-identity-change", hosts: [first, second] })(
      Story.Client.setPrimary(first),
      Story.Client.awaitConnected(first, { minGeneration: 1 }),
      Connection.seedServerConfigCache(first),

      Story.Client.setPrimary(second),
      Story.Client.awaitConnected(second, { minGeneration: 1 }),
      Connection.expectEntry(first, null),
      Connection.expectTransport(first, { allSocketsClosed: true }),
      Connection.expectStorage(first, { hasServerConfigCache: false, ownedDataCleared: true }),
    );
  });
});
