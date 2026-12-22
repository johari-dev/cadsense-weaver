import { expect } from "@effect/vitest";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type {
  ConnectionBlockedReason,
  ConnectionTransientReason,
  SupervisorConnectionState,
} from "../../src/connection/model.ts";
import {
  presentConnectionState,
  type EnvironmentConnectionPhase,
} from "../../src/connection/presentation.ts";
import type { EnvironmentNotRegisteredError } from "../../src/connection/registry.ts";
import * as EnvironmentSupervisor from "../../src/connection/supervisor.ts";
import { FakeWebSocket, type FakeHost } from "../FakeHost.ts";
import { doStep, expectStep } from "./Actors.ts";
import { createHostStore, type HostRef, type StoryStep } from "./Runner.ts";

interface HostConnectionContext {
  rememberedSocketCount: number | undefined;
  rememberedSocket: FakeWebSocket | undefined;
  rememberedHttpCounts: Map<string, number>;
  phaseWatchFiber: Fiber.Fiber<void, EnvironmentNotRegisteredError> | undefined;
  watchedPhases: Array<SupervisorConnectionState["phase"]>;
  followStreamFiber: Fiber.Fiber<void, never> | undefined;
  followedUrls: Queue.Queue<string> | undefined;
}

const hostStore = createHostStore<HostConnectionContext>("ConnectionHostContext", () =>
  Effect.sync(() => ({
    rememberedSocketCount: undefined,
    rememberedSocket: undefined,
    rememberedHttpCounts: new Map(),
    phaseWatchFiber: undefined,
    watchedPhases: [],
    followStreamFiber: undefined,
    followedUrls: undefined,
  })),
);

const countHttpRequests = (host: FakeHost, pathname: string): number =>
  host.httpRequests.filter((r) => r.pathname === pathname).length;

export const Connection = {
  setProtocolVersion(box: HostRef, orchestrationProtocolVersion: number): StoryStep {
    return doStep(
      `${box.environmentId} speaks protocol ${orchestrationProtocolVersion}`,
      (state) => {
        const host = state.host(box);
        host.descriptor = { ...host.descriptor, orchestrationProtocolVersion };
      },
    );
  },

  setEndpoint(
    box: HostRef,
    patch: {
      readonly origin?: string;
      readonly httpDelay?: Duration.Input | null;
      readonly socketOpenDelay?: Duration.Input | null;
      readonly failSocketOpen?: boolean;
      readonly suppressPong?: boolean;
      readonly httpSilent?: boolean;
      readonly socketSilent?: boolean;
    },
  ): StoryStep {
    return doStep(
      `configure endpoint on ${box.environmentId}${patch.origin ? ` (${patch.origin})` : ""}`,
      (state) => {
        const behavior = state.host(box).endpointBehavior(patch.origin);
        for (const [k, v] of Object.entries(patch)) {
          if (k !== "origin" && v !== undefined) Object.assign(behavior, { [k]: v });
        }
      },
    );
  },

  seedServerConfigCache(box: HostRef): StoryStep {
    return doStep(`seed serverConfig cache for ${box.environmentId}`, (state) => {
      state.storage.serverConfigCache.set(box.environmentId, state.host(box).serverConfig);
    });
  },

  remember(box: HostRef): StoryStep {
    return doStep(`remember counters on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* hostStore.getOrCreate(state, box);
        const host = state.host(box);
        ctx.rememberedSocketCount = host.sockets.length;
        ctx.rememberedSocket = host.sockets.at(-1);
        ctx.rememberedHttpCounts.clear();
        for (const req of host.httpRequests) {
          ctx.rememberedHttpCounts.set(
            req.pathname,
            (ctx.rememberedHttpCounts.get(req.pathname) ?? 0) + 1,
          );
        }
      }),
    );
  },

  watchPhases(box: HostRef): StoryStep {
    return doStep(`watch supervisor phases on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* hostStore.getOrCreate(state, box);
        ctx.watchedPhases = [];
        ctx.phaseWatchFiber = yield* state
          .registry()
          .stateChanges(box.environmentId)
          .pipe(
            Stream.runForEach((next) => Effect.sync(() => void ctx.watchedPhases.push(next.phase))),
            Effect.forkScoped,
          );
      }),
    );
  },

  expectWatchedPhases(
    box: HostRef,
    expected: {
      readonly all: SupervisorConnectionState["phase"];
      readonly previousSocketClosed?: boolean;
    },
  ): StoryStep {
    return expectStep(`${box.environmentId} watched phases remained ${expected.all}`, (state) =>
      Effect.gen(function* () {
        const ctx = hostStore.require(state, box);
        if (ctx.phaseWatchFiber !== undefined) {
          const fiber = ctx.phaseWatchFiber;
          ctx.phaseWatchFiber = undefined;
          yield* Fiber.interrupt(fiber);
        }
        if (expected.previousSocketClosed === true) {
          expect(ctx.rememberedSocket?.readyState).toBe(FakeWebSocket.CLOSED);
        }
        expect(ctx.watchedPhases.every((phase) => phase === expected.all)).toBe(true);
      }),
    );
  },

  startFollowStream(box: HostRef, options?: { readonly expectInitialUrl?: string }): StoryStep {
    return doStep(`start followStream on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* hostStore.getOrCreate(state, box);
        const observedUrls = yield* Queue.unbounded<string>();
        ctx.followedUrls = observedUrls;
        ctx.followStreamFiber = yield* state
          .registry()
          .followStream(
            box.environmentId,
            Stream.unwrap(
              Effect.map(EnvironmentSupervisor.EnvironmentSupervisor, (sup) =>
                SubscriptionRef.changes(sup.prepared).pipe(
                  Stream.filter(Option.isSome),
                  Stream.map((p) => p.value.httpBaseUrl),
                ),
              ),
            ),
          )
          .pipe(
            Stream.runForEach((url) => Queue.offer(observedUrls, url)),
            Effect.forkScoped,
          );
        if (options?.expectInitialUrl !== undefined) {
          expect(yield* Queue.take(observedUrls)).toBe(options.expectInitialUrl);
        }
      }),
    );
  },

  expectFollowStreamObserved(box: HostRef, expectedUrl: string): StoryStep {
    return expectStep(`${box.environmentId} followStream observed ${expectedUrl}`, (state) =>
      Effect.gen(function* () {
        const ctx = hostStore.require(state, box);
        if (ctx.followedUrls === undefined)
          throw new Error(`No active followStream for '${box.environmentId}'`);
        let sawUrl = false;
        for (let i = 0; i < 6 && !sawUrl; i += 1) {
          const next = yield* Queue.poll(ctx.followedUrls);
          if (Option.isSome(next) && next.value === expectedUrl) sawUrl = true;
          else yield* Effect.yieldNow;
        }
        expect(
          sawUrl || (yield* state.currentPrepared(box.environmentId))?.httpBaseUrl === expectedUrl,
        ).toBe(true);
        if (ctx.followStreamFiber !== undefined) {
          const fiber = ctx.followStreamFiber;
          ctx.followStreamFiber = undefined;
          yield* Fiber.interrupt(fiber);
        }
      }),
    );
  },

  expectState(
    box: HostRef,
    expected: {
      readonly phase?: SupervisorConnectionState["phase"];
      readonly generation?: number;
      readonly minConfirmedResumes?: number;
      readonly minAttempt?: number;
      readonly failure?: null | {
        readonly tag?: "ConnectionBlockedError" | "ConnectionTransientError";
        readonly reason?: ConnectionBlockedReason | ConnectionTransientReason;
        readonly traceId?: string;
      };
      readonly presented?: {
        readonly phase?: EnvironmentConnectionPhase | ReadonlyArray<EnvironmentConnectionPhase>;
        readonly error?: string | null;
        readonly traceId?: string | null;
      };
      readonly prepared?: {
        readonly httpBaseUrl?: string;
        readonly bearerToken?: string;
      };
    },
  ): StoryStep {
    return expectStep(`${box.environmentId} connection state`, (state) =>
      Effect.gen(function* () {
        const current = yield* state.currentState(box.environmentId);
        expect(current).toBeDefined();
        if (current === undefined) return;
        if (expected.phase !== undefined) expect(current.phase).toBe(expected.phase);
        if (expected.generation !== undefined) expect(current.generation).toBe(expected.generation);
        if (expected.minConfirmedResumes !== undefined) {
          expect(current.confirmedResumes).toBeGreaterThanOrEqual(expected.minConfirmedResumes);
        }
        if (expected.minAttempt !== undefined)
          expect(current.attempt).toBeGreaterThanOrEqual(expected.minAttempt);
        if (expected.failure === null) {
          expect(current.lastFailure).toBeNull();
        } else if (expected.failure !== undefined) {
          const { tag, ...rest } = expected.failure;
          expect(current.lastFailure).toMatchObject({ ...(tag ? { _tag: tag } : {}), ...rest });
        }
        if (expected.presented !== undefined) {
          const presented = presentConnectionState(current);
          const { phase, ...rest } = expected.presented;
          if (phase !== undefined) {
            if (Array.isArray(phase)) expect(phase).toContain(presented.phase);
            else expect(presented.phase).toBe(phase);
          }
          if (Object.keys(rest).length > 0) expect(presented).toMatchObject(rest);
        }
        if (expected.prepared !== undefined) {
          const prepared = yield* state.currentPrepared(box.environmentId);
          expect(prepared).toBeDefined();
          if (expected.prepared.httpBaseUrl !== undefined)
            expect(prepared?.httpBaseUrl).toBe(expected.prepared.httpBaseUrl);
          if (expected.prepared.bearerToken !== undefined) {
            expect(prepared?.httpAuthorization).toEqual({
              _tag: "Bearer",
              token: expected.prepared.bearerToken,
            });
          }
        }
      }),
    );
  },

  expectTransport(
    box: HostRef,
    expected: {
      readonly socketCount?: number;
      readonly minSocketCount?: number;
      readonly socketCountUnchanged?: boolean;
      readonly allSocketsClosed?: boolean;
      readonly httpRequests?: {
        readonly pathname: string;
        readonly count?: number;
        readonly increased?: boolean;
        readonly minIncrease?: number;
      };
    },
  ): StoryStep {
    return expectStep(`${box.environmentId} transport counters`, (state) => {
      const host = state.host(box);
      if (expected.socketCount !== undefined)
        expect(host.sockets).toHaveLength(expected.socketCount);
      if (expected.minSocketCount !== undefined)
        expect(host.sockets.length).toBeGreaterThanOrEqual(expected.minSocketCount);
      if (expected.socketCountUnchanged === true) {
        expect(host.sockets).toHaveLength(
          hostStore.require(state, box).rememberedSocketCount ?? -1,
        );
      }
      if (expected.allSocketsClosed === true) {
        expect(host.sockets.every((s) => s.readyState === FakeWebSocket.CLOSED)).toBe(true);
      }
      if (expected.httpRequests !== undefined) {
        const current = countHttpRequests(host, expected.httpRequests.pathname);
        if (expected.httpRequests.count !== undefined)
          expect(current).toBe(expected.httpRequests.count);
        if (
          expected.httpRequests.increased === true ||
          expected.httpRequests.minIncrease !== undefined
        ) {
          const prev =
            hostStore
              .require(state, box)
              .rememberedHttpCounts.get(expected.httpRequests.pathname) ?? 0;
          if (expected.httpRequests.increased === true) expect(current).toBeGreaterThan(prev);
          if (expected.httpRequests.minIncrease !== undefined) {
            expect(current - prev).toBeGreaterThanOrEqual(expected.httpRequests.minIncrease);
          }
        }
      }
    });
  },

  expectEntry(box: HostRef, expected: { readonly label: string } | null): StoryStep {
    return expectStep(`${box.environmentId} registry entry`, (state) =>
      Effect.gen(function* () {
        const entries = yield* SubscriptionRef.get(state.registry().entries);
        expect(entries.get(box.environmentId)?.target.label).toBe(expected?.label);
      }),
    );
  },

  expectStorage(
    box: HostRef,
    expected: { readonly hasServerConfigCache?: boolean; readonly ownedDataCleared?: boolean },
  ): StoryStep {
    return expectStep(`${box.environmentId} persisted storage`, (state) => {
      if (expected.hasServerConfigCache !== undefined) {
        expect(state.storage.serverConfigCache.has(box.environmentId)).toBe(
          expected.hasServerConfigCache,
        );
      }
      if (expected.ownedDataCleared !== undefined) {
        expect(state.storage.ownedDataCleared.includes(box.environmentId)).toBe(
          expected.ownedDataCleared,
        );
      }
    });
  },

  sendPendingRpc(box: HostRef): StoryStep {
    return doStep(`send unanswered RPC on ${box.environmentId}`, (state) =>
      state.registry().run(
        box.environmentId,
        Effect.gen(function* () {
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
          yield* session.probe.pipe(Effect.ignore, Effect.forkScoped({ startImmediately: true }));
        }),
      ),
    );
  },
};
