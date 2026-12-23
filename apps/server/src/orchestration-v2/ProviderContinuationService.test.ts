import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const projectId = ProjectId.make("project:provider-continuation");
const threadId = ThreadId.make("thread:provider-continuation");
const providerThreadId = ProviderThreadId.make("provider-thread:continuation");

const idleAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("ProviderContinuationService tests do not run provider sessions."),
};

const harnessLayer = (
  name: string,
  options: ProviderReplayHarness.ProviderReplayLayerOptions = {},
) =>
  ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerSingle(idleAdapter),
    {
      runEffectWorker: false,
      ...options,
    },
  );

const createThread = (tid: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${tid}`),
      threadId: tid,
      projectId,
      title: tid,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
    });
  });

const awaitEvent = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(predicate),
      Stream.take(1),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
  });

const makeGuard = Effect.fnUntraced(function* () {
  const generation = yield* Ref.make(0);
  const permit = yield* Semaphore.make(1);
  const capture = Effect.gen(function* () {
    const captured = yield* Ref.updateAndGet(generation, (value) => value + 1);
    return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      permit.withPermit(
        Effect.gen(function* () {
          if ((yield* Ref.get(generation)) !== captured) return Option.none();
          return Option.some(yield* effect);
        }),
      );
  });
  return { capture };
});

describe("ProviderContinuationService", () => {
  it.effect("delivers a message_text wake as a real prompt, not a buffered wake", () =>
    Effect.gen(function* () {
      yield* createThread(threadId);
      const notification: OrchestrationV2Notification = {
        source: { kind: "monitor" },
        outcome: "updated",
        summary: "Monitor updated",
      };
      const messageCommitted = yield* awaitEvent(
        (event) => event.type === "message.updated" && event.threadId === threadId,
      );
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      yield* requests.offer({
        threadId,
        providerThreadId,
        driver,
        detail: "Delegated task completed.",
        notification,
        delivery: "message_text",
      });
      yield* Fiber.join(messageCommitted);

      const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
      const message = projection.messages[0];
      assert.isDefined(message);
      assert.equal(message.creationSource, "server");
      assert.equal(message.text, "Delegated task completed.");
      assert.deepEqual(message.notification, notification);
    }).pipe(Effect.provide(harnessLayer("continuation-message-text")), Effect.scoped),
  );

  it.effect(
    "clears a sticky continuation offer when a non-delegated wake dispatch fails generically",
    () =>
      Effect.gen(function* () {
        const cleared = yield* Deferred.make<void>();
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId: ThreadId.make("thread:missing-for-continuation"),
          providerThreadId,
          driver,
          detail: null,
          clearIfCurrent: () => Deferred.succeed(cleared, undefined),
        });
        yield* Deferred.await(cleared);
      }).pipe(Effect.provide(harnessLayer("continuation-generic-failure")), Effect.scoped),
  );

  it.effect("does not revive an old request when a later generation is current", () =>
    Effect.gen(function* () {
      const firstProjectionEntered = yield* Deferred.make<void>();
      const releaseFirstProjection = yield* Deferred.make<void>();
      let reads = 0;

      yield* Effect.gen(function* () {
        yield* createThread(threadId);
        const committedB = yield* awaitEvent(
          (event) =>
            event.type === "message.updated" &&
            event.threadId === threadId &&
            event.payload.text === "B",
        );
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const guard = yield* makeGuard();
        const first = yield* guard.capture;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "A",
          delivery: "message_text",
          dispatchIfCurrent: first,
        });
        yield* Deferred.await(firstProjectionEntered);
        const second = yield* guard.capture;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "B",
          delivery: "message_text",
          dispatchIfCurrent: second,
        });
        yield* Deferred.succeed(releaseFirstProjection, undefined);
        yield* Fiber.join(committedB);
        yield* Effect.yieldNow;

        const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
          threadId,
        );
        assert.deepEqual(
          projection.messages.map((message) => message.text),
          ["B"],
        );
      }).pipe(
        Effect.provide(
          harnessLayer("continuation-generation-guard", {
            wrapProjectionStore: (store) => ({
              ...store,
              getThreadRecords: (tid, sections, filter) =>
                tid === threadId &&
                sections.some((section) => section === "messages") &&
                ++reads === 1
                  ? Deferred.succeed(firstProjectionEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseFirstProjection)),
                      Effect.andThen(store.getThreadRecords(tid, sections, filter)),
                    )
                  : store.getThreadRecords(tid, sections, filter),
            }),
          }),
        ),
        Effect.scoped,
      );
    }),
  );

  it.effect("a wake held by another thread's lock does not delay other threads' wakes", () =>
    Effect.gen(function* () {
      const blockedThreadId = ThreadId.make("thread:continuation-blocked");
      const blockedEntered = yield* Deferred.make<void>();
      const dispatchedAt = new Map<ThreadId, number>();
      let blockedOnce = false;

      yield* Effect.gen(function* () {
        yield* createThread(blockedThreadId);
        yield* createThread(threadId);

        const fastCommitted = yield* awaitEvent(
          (event) => event.type === "message.updated" && event.threadId === threadId,
        );
        const blockedCommitted = yield* awaitEvent(
          (event) => event.type === "message.updated" && event.threadId === blockedThreadId,
        );
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId: blockedThreadId,
          providerThreadId,
          driver,
          detail: "blocked",
          delivery: "message_text",
        });
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "fast",
          delivery: "message_text",
        });
        yield* Deferred.await(blockedEntered);
        yield* Fiber.join(fastCommitted);
        dispatchedAt.set(threadId, yield* Clock.currentTimeMillis);

        yield* TestClock.adjust("10 minutes");
        yield* Fiber.join(blockedCommitted);
        dispatchedAt.set(blockedThreadId, yield* Clock.currentTimeMillis);

        assert.equal(dispatchedAt.get(threadId), 0);
        assert.equal(dispatchedAt.get(blockedThreadId), 10 * 60 * 1000);
      }).pipe(
        Effect.provide(
          harnessLayer("continuation-per-thread-isolation", {
            wrapProjectionStore: (store) => ({
              ...store,
              getThreadRecords: (tid, sections, filter) =>
                tid === blockedThreadId &&
                sections.some((section) => section === "messages") &&
                !blockedOnce
                  ? Effect.sync(() => {
                      blockedOnce = true;
                    }).pipe(
                      Effect.andThen(Deferred.succeed(blockedEntered, undefined)),
                      Effect.andThen(Effect.sleep("10 minutes")),
                      Effect.andThen(store.getThreadRecords(tid, sections, filter)),
                    )
                  : store.getThreadRecords(tid, sections, filter),
            }),
          }),
        ),
        Effect.scoped,
      );
    }),
  );
});
