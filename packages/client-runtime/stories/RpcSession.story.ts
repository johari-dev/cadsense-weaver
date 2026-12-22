import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  WS_METHODS,
  diffServerSettingsWire,
  type ServerConfig as ServerConfigType,
} from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  KEYBINDINGS_DEFAULTS_DIGEST,
  compileResolvedKeybindingsConfig,
} from "@t3tools/shared/keybindings";
import { describe, expect, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Rpc } = Story;

const T0 = "2026-04-10T00:00:00.000Z";
const T1 = "2026-04-10T00:05:00.000Z";

const COMPACT_CONFIG_OPTS = {
  keybindingsOverridesOnly: true,
  modelCapabilityProfiles: true,
  sparseSettings: true,
  providerStatusDeltas: true,
} as const;

const DELTA_OPTS = {
  keybindingsOverridesOnly: true,
  modelCapabilityProfiles: true,
  sparseSettings: true,
  providerStatusDeltas: true,
} as const;

const KEYBINDINGS_EMPTY_EVENT = {
  version: 1,
  type: "keybindingsUpdated",
  payload: { keybindings: [], issues: [] },
} as const;

const TEST_PROVIDER: ServerConfigType["providers"][number] = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: T0,
  models: [{ slug: "gpt-a", name: "GPT A", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

const SHARED_CAPABILITY_DESCRIPTORS = [
  {
    id: "effort",
    label: "Effort",
    type: "select" as const,
    currentValue: "high",
    options: [
      { id: "low", label: "Low" },
      { id: "high", label: "High", isDefault: true },
    ],
  },
];

const FULL_COMPACT_PROVIDERS: ServerConfigType["providers"] = [
  {
    ...TEST_PROVIDER,
    models: [
      {
        slug: "gpt-a",
        name: "GPT A",
        isCustom: false,
        capabilities: { optionDescriptors: SHARED_CAPABILITY_DESCRIPTORS },
      },
      {
        slug: "gpt-b",
        name: "GPT B",
        isCustom: false,
        capabilities: { optionDescriptors: SHARED_CAPABILITY_DESCRIPTORS },
      },
    ],
  },
];

describe("Spec: RPC Session, Wire Protocol, and Server Config Stream", () => {
  it.effect("reassembles a slow 4000 B/s split-frame handshake", () => {
    const wireHost = Rpc.box("rpc-split-host");

    return Story.make({ name: "rpc-split-handshake", hosts: [wireHost] })(
      Rpc.serveSplitConfig(wireHost, {
        cwd: `/workspace/${"🚀".repeat(8_000)}`,
        partBytes: 4_000,
        interval: "1 second",
      }),
      Story.Client.setPrimary(wireHost, { bearerToken: "wire-token" }),
      Rpc.advanceUntilConnected(wireHost, { maxSeconds: 20 }),
      Rpc.expectSocket(
        wireHost,
        "negotiates frameParts and splits >4 parts",
        (socket, { splitPartCount }) => {
          expect(socket.url).toContain("frameParts=1");
          expect(splitPartCount).toBeGreaterThan(4);
        },
      ),
      Rpc.expectSession(wireHost, "preserves multi-byte emoji cwd", ({ initialConfig }) => {
        expect(initialConfig.cwd).toContain("🚀");
      }),
    );
  });

  it.effect("sends the caller's trace context with a probe", () => {
    const wireHost = Rpc.box("rpc-probe-trace-host");
    return Story.make({ name: "rpc-traced-probe", hosts: [wireHost] })(
      Story.Client.setPrimary(wireHost, { bearerToken: "wire-token" }),
      Story.Client.awaitConnected(wireHost, { minGeneration: 1 }),
      Rpc.probe(wireHost, { spanName: "test.caller" }),
      Rpc.expectRequests(wireHost, WS_METHODS.serverProbe, "carries trace context", (reqs) => {
        const probeReq = reqs.at(-1)!;
        expect(typeof probeReq.traceId).toBe("string");
        expect(typeof probeReq.spanId).toBe("string");
        expect(typeof probeReq.sampled).toBe("boolean");
      }),
    );
  });

  it.effect("acknowledges every chunk of a stream", () => {
    const wireHost = Rpc.box("rpc-ack-host");
    return Story.make({ name: "rpc-stream-acks", hosts: [wireHost] })(
      Story.Client.setPrimary(wireHost, { bearerToken: "wire-token" }),
      Story.Client.awaitConnected(wireHost, { minGeneration: 1 }),
      Rpc.recordStream(wireHost, WS_METHODS.subscribeServerConfig),
      Rpc.subscribeStream(wireHost, "acked", {
        method: WS_METHODS.subscribeServerConfig,
        input: { omitKeybindings: true },
      }),
      Rpc.sendStreamChunks(
        wireHost,
        "acked",
        Array.from({ length: 4 }, () => KEYBINDINGS_EMPTY_EVENT),
      ),
      Rpc.expectStreamAcks(wireHost, "acked", 4),
      Rpc.interruptStream(wireHost, "acked"),
    );
  });

  it.effect("keeps session.probe responsive after interrupting a stalled 64-chunk burst", () => {
    const wireHost = Rpc.box("rpc-burst-host");

    return Story.make({ name: "rpc-burst-interrupt", hosts: [wireHost] })(
      Story.Client.setPrimary(wireHost, { bearerToken: "wire-token" }),
      Story.Client.awaitConnected(wireHost, { minGeneration: 1 }),
      Rpc.recordStream(wireHost, WS_METHODS.subscribeServerConfig),
      Rpc.subscribeStream(wireHost, "burst", {
        method: WS_METHODS.subscribeServerConfig,
        input: { omitKeybindings: true },
        stallOnFirst: true,
      }),
      Rpc.sendStreamChunks(
        wireHost,
        "burst",
        Array.from({ length: 64 }, () => KEYBINDINGS_EMPTY_EVENT),
        { awaitConsumed: "first" },
      ),
      Rpc.interruptStream(wireHost, "burst"),
      Rpc.probe(wireHost),
    );
  });

  it.effect(
    "suppresses keepalive pings during active traffic, pings when idle, and closes after 15s silence",
    () => {
      const host = Rpc.box("rpc-keepalive-host");

      return Story.make({ name: "rpc-keepalive", hosts: [host] })(
        Rpc.openDirect(host),
        Story.Host.configure(host, "suppress automatic Pong", (h) => {
          h.endpointBehavior(h.httpBaseUrl).suppressPong = true;
        }),
        Rpc.sendPong(host, { count: 5, interval: "4 seconds" }),
        Rpc.expectPings(host, 0),

        Story.advance("5 seconds"),
        Rpc.expectPings(host, 1),
        Rpc.sendPong(host),
        Rpc.expectDirectOpen(host),

        Rpc.subscribeStream(host, "drain", {
          method: WS_METHODS.subscribeServerConfig,
          input: { omitKeybindings: true },
        }),
        Story.advance("15 seconds"),
        Rpc.expectDirectClosed(host, { tag: "ConnectionTransientError", reason: "transport" }),
        Rpc.expectSocket(host, "single socket used", (_socket, { socketCount }) => {
          expect(socketCount).toBe(1);
        }),
        Rpc.probe(host, { expectFailure: true }),
        Rpc.expectStreamFailed(host, "drain"),
        Rpc.closeDirect(host),
      );
    },
  );

  it.effect(
    "probes instead of dropping after a throttled clock wakeup, then enforces ping timeout",
    () => {
      const host = Rpc.box("rpc-throttle-host");

      return Story.make({ name: "rpc-throttled-clock", hosts: [host] })(
        Story.Host.configure(host, "suppress automatic Pong", (h) => {
          h.endpointBehavior(h.httpBaseUrl).suppressPong = true;
        }),
        Rpc.openDirect(host, {
          sessionOptions: { pingInterval: "10 seconds" },
          throttledClock: true,
        }),
        Story.advance("7 seconds"),
        Rpc.sendPong(host),
        Rpc.injectClockThrottle(host, 16_000),
        Story.advance("3 seconds"),
        Rpc.expectPings(host, 0),

        Story.advance("23 seconds"),
        Rpc.expectPings(host, 1),
        Rpc.expectDirectOpen(host),

        Rpc.sendPong(host),
        Story.advance("9 seconds"),
        Rpc.expectPings(host, 1),
        Story.advance("1 second"),
        Rpc.expectPings(host, 2),
        Story.advance("4999 millis"),
        Rpc.expectDirectOpen(host),
        Story.advance("1 millis"),
        Rpc.expectDirectClosed(host, { tag: "ConnectionTransientError", reason: "transport" }),
        Rpc.closeDirect(host),
      );
    },
  );

  it.effect("closes the underlying WebSocket cleanly when the direct session scope closes", () => {
    const host = Rpc.box("rpc-scope-close-host");

    return Story.make({ name: "rpc-scope-close", hosts: [host] })(
      Rpc.openDirect(host),
      Rpc.expectSocket(host, "socket is open", (_s, { open }) => expect(open).toBe(true)),
      Rpc.closeDirect(host),
      Rpc.expectSocket(host, "socket is closed", (_s, { open }) => expect(open).toBe(false)),
    );
  });

  it.effect(
    "expands compact snapshots, merges live config deltas on one stream, and replays the merged state",
    () => {
      const compactHost = Rpc.box("rpc-compact-host");
      const initialSettings = { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "onReturn" as const };
      const nextSettings = { ...initialSettings, disabledSkills: ["example"] };
      const overrideRule = compileResolvedKeybindingsConfig([
        { key: "mod+alt+k", command: "rightPanel.toggle" },
      ]);

      return Story.make({
        name: "rpc-compact-config-multiplex",
        hosts: [compactHost],
        connection: COMPACT_CONFIG_OPTS,
      })(
        Rpc.serveConfig(compactHost, ({ config, index }) =>
          index === 0
            ? Rpc.compactSnapshot(config, {
                providers: FULL_COMPACT_PROVIDERS,
                settings: initialSettings,
              })
            : Rpc.snapshot({ ...config, providers: FULL_COMPACT_PROVIDERS }),
        ),
        Story.Client.setPrimary(compactHost, { bearerToken: "compact-token" }),
        Story.Client.awaitConnected(compactHost, { minGeneration: 1 }),
        Rpc.expectRequests(
          compactHost,
          WS_METHODS.subscribeServerConfig,
          "sends compact capability flags and digests",
          (reqs) => {
            expect(reqs[0]!.payload).toMatchObject({
              ...COMPACT_CONFIG_OPTS,
              keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
              settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
              workspaceSnapshotsOnDemand: true,
              discoveryDeltas: true,
              checkStampDeltas: true,
            });
          },
        ),
        Rpc.expectSession(
          compactHost,
          "expands default keybindings, capability profiles, and sparse settings",
          ({ initialConfig }) => {
            expect(initialConfig.keybindings).toEqual(DEFAULT_RESOLVED_KEYBINDINGS);
            expect(initialConfig.providers).toEqual(FULL_COMPACT_PROVIDERS);
            expect(initialConfig.settings).toEqual(initialSettings);
          },
        ),

        Rpc.startConfigSub(compactHost, { count: 5, subscribeOptions: COMPACT_CONFIG_OPTS }),
        Rpc.expectRequests(
          compactHost,
          WS_METHODS.subscribeServerConfig,
          "multiplexes on 1 wire request",
          (reqs) => expect(reqs).toHaveLength(1),
        ),
        Rpc.sendConfig(compactHost, {
          chunks: [
            {
              version: 1,
              type: "settingsPatched",
              payload: diffServerSettingsWire(initialSettings, nextSettings),
            },
            {
              version: 1,
              type: "keybindingsUpdated",
              payload: { keybindings: overrideRule, issues: [], overridesOnly: true },
            },
            {
              version: 1,
              type: "checkStampsUpdated",
              payload: {
                providers: [{ instanceId: TEST_PROVIDER.instanceId, checkedAt: T1 }],
              },
            },
            {
              version: 1,
              type: "discoveryUpdated",
              payload: { availableEditors: ["file-manager"] },
            },
          ],
        }),
        Rpc.expectConfigSub(compactHost, "delivers expanded live merges", (live) => {
          expect(live.map((e) => e.type)).toEqual([
            "snapshot",
            "settingsUpdated",
            "keybindingsUpdated",
            "checkStampsUpdated",
            "discoveryUpdated",
          ]);
          if (live[1]?.type === "settingsUpdated") {
            expect(live[1].payload.settings).toEqual(nextSettings);
          }
          if (live[2]?.type === "keybindingsUpdated") {
            expect(live[2].payload.keybindings).toHaveLength(DEFAULT_RESOLVED_KEYBINDINGS.length);
            expect(
              live[2].payload.keybindings.filter((r) => r.command === "rightPanel.toggle"),
            ).toEqual(overrideRule);
          }
        }),
        Rpc.expectConfigReplay(
          compactHost,
          { count: 1, subscribeOptions: COMPACT_CONFIG_OPTS },
          "replays the merged snapshot",
          (replayed) => {
            expect(replayed[0]).toMatchObject({
              type: "snapshot",
              config: {
                settings: nextSettings,
                providers: [{ instanceId: "codex", checkedAt: T1 }],
                availableEditors: ["file-manager"],
              },
            });
          },
        ),
      );
    },
  );

  it.effect(
    "opens dedicated config streams with exact payload flags when delta options are opted out",
    () => {
      const host = Rpc.box("rpc-optout-host");

      return Story.make({
        name: "rpc-config-opt-outs",
        hosts: [host],
        connection: COMPACT_CONFIG_OPTS,
      })(
        Story.Client.setPrimary(host, { bearerToken: "optout-token" }),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Rpc.expectConfigReplay(
          host,
          { count: 1, subscribeOptions: { discoveryDeltas: false } },
          "receives snapshot with discoveryDeltas opted out",
          (events) => expect(events).toHaveLength(1),
        ),
        Rpc.expectConfigReplay(
          host,
          { count: 1, subscribeOptions: { checkStampDeltas: false } },
          "receives snapshot with checkStampDeltas opted out",
          (events) => expect(events).toHaveLength(1),
        ),
        Rpc.expectRequests(
          host,
          WS_METHODS.subscribeServerConfig,
          "sends exact opt-out flags on dedicated subscriptions",
          (reqs) => {
            expect(reqs.slice(1).map((r) => r.payload)).toEqual([
              expect.objectContaining({ discoveryDeltas: false, checkStampDeltas: true }),
              expect.objectContaining({ discoveryDeltas: true, checkStampDeltas: false }),
            ]);
          },
        ),
      );
    },
  );

  it.effect(
    "filters unknown forward-compat config members while preserving verbatim server settings",
    () => {
      const edgeHost = Rpc.box("rpc-forward-compat-host");
      const shortcut = compileResolvedKeybindingsConfig([
        { key: "mod+j", command: "rightPanel.toggle" },
      ])[0]!.shortcut;
      const serverCustomSettings = { ...DEFAULT_SERVER_SETTINGS, disabledSkills: ["example"] };

      return Story.make({ name: "rpc-forward-compat-config", hosts: [edgeHost] })(
        Rpc.serveConfig(edgeHost, ({ config }) => ({
          version: 1,
          type: "snapshot",
          config: {
            ...Rpc.encodeConfig({ ...config, settings: serverCustomSettings }),
            keybindings: [
              { command: "someFuture.toggle", shortcut },
              { command: "rightPanel.toggle", shortcut },
            ],
            issues: [{ kind: "keybindings.future-issue", message: "Newer server" }],
            availableEditors: ["some-future-editor", "file-manager"],
          },
        })),
        Rpc.openDirect(edgeHost, { sessionOptions: DELTA_OPTS }),
        Rpc.expectSession(
          edgeHost,
          "filters unknown members and preserves verbatim server settings",
          ({ initialConfig }) => {
            expect(initialConfig.keybindings).toEqual([{ command: "rightPanel.toggle", shortcut }]);
            expect(initialConfig.issues).toEqual([]);
            expect(initialConfig.availableEditors).toEqual(["file-manager"]);
            expect(initialConfig.settings).toEqual(serverCustomSettings);
          },
        ),
        Rpc.closeDirect(edgeHost),
      );
    },
  );

  it.effect(
    "falls back once on the same socket when provider or checkStamp deltas lack a baseline",
    () => {
      const edgeHost = Rpc.box("rpc-missing-baseline-host");
      const { models: _m, ...missingBaselineDelta } = TEST_PROVIDER;
      const missingBaselineEvents = [
        {
          version: 1,
          type: "providerStatusDeltas",
          payload: { providers: [missingBaselineDelta] },
        },
        {
          version: 1,
          type: "checkStampsUpdated",
          payload: { providers: [{ instanceId: TEST_PROVIDER.instanceId, checkedAt: T1 }] },
        },
      ];

      return Story.make({ name: "rpc-missing-baseline-fallback", hosts: [edgeHost] })(
        ...missingBaselineEvents.flatMap((deltaEvent) => [
          Rpc.serveConfig(edgeHost, ({ config, index }) =>
            index === 0
              ? Rpc.compactSnapshot(config, { providers: [] })
              : Rpc.snapshot({ ...config, providers: [TEST_PROVIDER] }),
          ),
          Rpc.openDirect(edgeHost, { sessionOptions: DELTA_OPTS }),
          Rpc.startConfigSub(edgeHost, {
            subscribeOptions: DELTA_OPTS,
            until: (ev) => ev.type === "snapshot" && ev.config.providers.length === 1,
          }),
          Rpc.sendConfig(edgeHost, { rawChunks: [deltaEvent] }),
          Rpc.awaitConfigInterrupted(edgeHost, 0),
          Rpc.sendConfig(edgeHost, { exit: "success" }),
          Rpc.expectConfigSub(edgeHost, "recovers provider snapshot on fallback", (events) => {
            const recovered = events.at(-1);
            expect(recovered?.type).toBe("snapshot");
            if (recovered?.type === "snapshot") {
              expect(recovered.config.providers.map((p) => p.instanceId)).toEqual([
                TEST_PROVIDER.instanceId,
              ]);
            }
          }),
          Rpc.expectRequests(
            edgeHost,
            WS_METHODS.subscribeServerConfig,
            "single fallback disables delta flags",
            (reqs) => {
              expect(reqs).toHaveLength(2);
              expect(reqs[1]!.payload).toMatchObject({ modelCapabilityProfiles: true });
              expect(reqs[1]!.payload).not.toHaveProperty("providerStatusDeltas");
              expect(reqs[1]!.payload).not.toHaveProperty("checkStampDeltas");
            },
          ),
          Rpc.closeDirect(edgeHost),
        ]),
      );
    },
  );

  it.effect(
    "rejects mismatched or malformed initial config and closes on post-ready errors or interrupts",
    () => {
      const wrongEnvHost = Rpc.box("rpc-wrong-env-host");
      const malformedHost = Rpc.box("rpc-malformed-host");
      const postReadyHost = Rpc.box("rpc-post-ready-host");

      return Story.make({
        name: "rpc-config-error-handling",
        hosts: [wrongEnvHost, malformedHost, postReadyHost],
      })(
        Rpc.serveConfig(wrongEnvHost, ({ config }) =>
          Rpc.snapshot({
            ...config,
            environment: {
              ...config.environment,
              environmentId: EnvironmentId.make("wrong-env-id"),
            },
          }),
        ),
        Rpc.openDirect(wrongEnvHost, { awaitReady: false }),
        Rpc.expectDirectReadyFailure(wrongEnvHost, { tag: "ConnectionBlockedError" }),
        Rpc.closeDirect(wrongEnvHost),

        Rpc.serveConfig(malformedHost, () => ({ version: 1, type: "snapshot", config: "bad" })),
        Rpc.openDirect(malformedHost, { awaitReady: false }),
        Rpc.expectDirectReadyFailure(malformedHost, { tag: "ConnectionBlockedError" }),
        Rpc.expectDirectClosed(malformedHost, {
          tag: "ConnectionBlockedError",
          reason: "unsupported",
        }),
        Rpc.closeDirect(malformedHost),

        Rpc.openDirect(postReadyHost),
        Rpc.sendConfig(postReadyHost, {
          rawChunks: (config) => [
            { version: 1, type: "snapshot", config: { ...Rpc.encodeConfig(config), cwd: 42 } },
          ],
        }),
        Rpc.expectDirectClosed(postReadyHost, {
          tag: "ConnectionTransientError",
          reason: "remote-unavailable",
        }),
        Rpc.closeDirect(postReadyHost),

        Rpc.openDirect(postReadyHost),
        Rpc.sendConfig(postReadyHost, { exit: "interrupt" }),
        Rpc.expectDirectClosed(postReadyHost, {
          tag: "ConnectionTransientError",
          reason: "remote-unavailable",
        }),
        Rpc.closeDirect(postReadyHost),
      );
    },
  );

  it.effect(
    "preserves durable server config state across Defect and EnvironmentAuthorizationError reconnects",
    () => {
      const durableHost = Rpc.box("rpc-durable-host");
      return Story.make({
        name: "rpc-durable-config-reconnect",
        hosts: [durableHost],
        connection: COMPACT_CONFIG_OPTS,
      })(
        Story.Client.setPrimary(durableHost, { bearerToken: "durable-token" }),
        Story.Client.awaitConnected(durableHost, { minGeneration: 1 }),
        Rpc.openDurableConfig(durableHost, COMPACT_CONFIG_OPTS),
        Story.Host.configure(durableHost, "update label before defect", (h) => {
          h.serverConfig = {
            ...h.serverConfig,
            environment: { ...h.descriptor, label: "Recovered After Defect" },
          };
        }),
        Rpc.sendConfig(durableHost, { defect: "config stream died" }),
        Story.Client.awaitPhase(durableHost, "backoff"),
        Story.advance("5 seconds"),
        Story.Client.awaitConnected(durableHost, { minGeneration: 2 }),
        Rpc.expectDurableConfig(
          durableHost,
          "recovers the config after defect reconnect",
          (c) => c.environment.label === "Recovered After Defect",
          (c) => expect(c.environment.label).toBe("Recovered After Defect"),
        ),

        Story.Host.configure(durableHost, "update label before auth error", (h) => {
          h.serverConfig = {
            ...h.serverConfig,
            environment: { ...h.descriptor, label: "Recovered After Auth Error" },
          };
        }),
        Rpc.sendConfig(durableHost, { authError: "config subscription rejected" }),
        Story.Client.awaitPhase(
          durableHost,
          "blocked",
          (s) =>
            s.lastFailure?._tag === "ConnectionBlockedError" &&
            s.lastFailure.reason === "permission",
        ),
        Story.Client.retryNow(durableHost),
        Story.advance("100 millis"),
        Rpc.expectDurableConfig(
          durableHost,
          "recovers the config after auth error reconnect",
          (c) => c.environment.label === "Recovered After Auth Error",
          (c) => expect(c.environment.label).toBe("Recovered After Auth Error"),
        ),
      );
    },
  );
});
