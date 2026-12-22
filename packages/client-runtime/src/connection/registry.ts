import { routineSpan } from "@t3tools/shared/routineSpan";
import { EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Persistence from "../platform/persistence.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import { PrimaryConnectionTarget, type SupervisorConnectionState } from "./model.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

export class EnvironmentNotRegisteredError extends Schema.TaggedError<EnvironmentNotRegisteredError>()(
  "EnvironmentNotRegisteredError",
  {
    environmentId: EnvironmentId,
  },
) {
  override get message(): string {
    return `Environment ${this.environmentId} is not registered.`;
  }
}

/** Holds the connection to the app's local server, keyed by its environment id. */
export class EnvironmentRegistry extends Context.Service<
  EnvironmentRegistry,
  {
    /** Empty until the local server first answers, and never more than one entry. */
    readonly entries: SubscriptionRef.SubscriptionRef<
      ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
    >;
    /**
     * Connects to `target`, or keeps the current connection when nothing changed. A server with
     * another identity replaces the previous one and clears what this app cached for it.
     */
    readonly reconcilePlatform: (target: PrimaryConnectionTarget) => Effect.Effect<void>;
    readonly retryNow: (environmentId: EnvironmentId) => Effect.Effect<void>;
    readonly state: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<SupervisorConnectionState, EnvironmentNotRegisteredError>;
    readonly stateChanges: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<SupervisorConnectionState>;
    readonly run: <A, E, R>(
      environmentId: EnvironmentId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<
      A,
      E | EnvironmentNotRegisteredError,
      Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
    >;
    readonly runStream: <A, E, R>(
      environmentId: EnvironmentId,
      stream: Stream.Stream<A, E, R>,
    ) => Stream.Stream<
      A,
      E | EnvironmentNotRegisteredError,
      Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
    >;
    /** Restarts `stream` whenever the environment's supervisor is replaced. */
    readonly followStream: <A, E, R>(
      environmentId: EnvironmentId,
      stream: Stream.Stream<A, E, R>,
      options?: {
        readonly onRemoved?: Stream.Stream<
          A,
          E,
          Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
        >;
      },
    ) => Stream.Stream<A, E, Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>>;
  }
>()("@t3tools/client-runtime/connection/registry/EnvironmentRegistry") {}

interface ActiveConnection {
  readonly target: PrimaryConnectionTarget;
  readonly supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  readonly scope: Scope.Closeable;
}

/** @public */
export const make = Effect.gen(function* () {
  const registryScope = yield* Scope.Scope;
  const cache = yield* Persistence.EnvironmentCacheStore;
  const ownedDataCleanup = yield* Persistence.EnvironmentOwnedDataCleanup;
  const driver = yield* ConnectionDriver.ConnectionDriver;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const active = yield* SubscriptionRef.make(Option.none<ActiveConnection>());
  const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
    new Map(),
  );
  const lock = yield* Semaphore.make(1);

  const setEntry = (target: PrimaryConnectionTarget) =>
    SubscriptionRef.set(entries, new Map([[target.environmentId, { target }]]));

  const followServerLabel = (environmentId: EnvironmentId, label: string) =>
    SubscriptionRef.updateSome(entries, (current) => {
      const entry = current.get(environmentId);
      return entry === undefined || entry.target.label === label
        ? Option.none()
        : Option.some(
            new Map([
              [environmentId, { target: new PrimaryConnectionTarget({ ...entry.target, label }) }],
            ]),
          );
    });

  const reconcilePlatform = Effect.fn("EnvironmentRegistry.reconcilePlatform", {
    attributes: routineSpan,
  })(
    function* (target: PrimaryConnectionTarget) {
      const previous = Option.getOrUndefined(yield* SubscriptionRef.get(active));
      if (previous !== undefined) {
        if (Equal.equals(previous.target, target)) return;
        yield* SubscriptionRef.set(active, Option.none());
        yield* Scope.close(previous.scope, Exit.void);
      }
      yield* setEntry(target);
      const scope = yield* Scope.fork(registryScope);
      const supervisor = yield* EnvironmentSupervisor.make(
        { target },
        { followLabel: (label) => followServerLabel(target.environmentId, label) },
      ).pipe(
        Effect.provideService(ConnectionDriver.ConnectionDriver, driver),
        Effect.provideService(ConnectionWakeups.ConnectionWakeups, wakeups),
        Scope.provide(scope),
      );
      yield* SubscriptionRef.set(active, Option.some({ target, supervisor, scope }));
      if (previous !== undefined && previous.target.environmentId !== target.environmentId) {
        const { environmentId } = previous.target;
        yield* cache.clear(environmentId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not clear the previous environment's cached data.", {
              environmentId,
              error,
            }),
          ),
          Effect.andThen(ownedDataCleanup.clear(environmentId)),
        );
      }
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  const supervisorFor = (environmentId: EnvironmentId) =>
    Option.filter(
      (connection: ActiveConnection) => connection.target.environmentId === environmentId,
    );

  const acquireSupervisor = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const connection = supervisorFor(environmentId)(yield* SubscriptionRef.get(active));
    if (Option.isNone(connection)) {
      return yield* new EnvironmentNotRegisteredError({ environmentId });
    }
    return connection.value.supervisor;
  });

  const run: EnvironmentRegistry["Service"]["run"] = Effect.fn("EnvironmentRegistry.run")(
    function* <A, E, R>(environmentId: EnvironmentId, effect: Effect.Effect<A, E, R>) {
      const supervisor = yield* acquireSupervisor(environmentId);
      return yield* Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisor,
      );
    },
  );

  const runStream: EnvironmentRegistry["Service"]["runStream"] = <A, E, R>(
    environmentId: EnvironmentId,
    stream: Stream.Stream<A, E, R>,
  ) =>
    Stream.unwrap(
      acquireSupervisor(environmentId).pipe(
        Effect.map((supervisor) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        ),
      ),
    );

  const followStream: EnvironmentRegistry["Service"]["followStream"] = <A, E, R>(
    environmentId: EnvironmentId,
    stream: Stream.Stream<A, E, R>,
    options?: {
      readonly onRemoved?: Stream.Stream<
        A,
        E,
        Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
      >;
    },
  ) =>
    Stream.suspend(() => {
      // Stays set until `onRemoved` finishes so a rapid re-add that interrupts a pending reset
      // still runs `onRemoved` before starting the replacement supervisor's stream.
      let hadSupervisor = false;
      let needsReset = false;
      return SubscriptionRef.changes(active).pipe(
        Stream.map((connection) =>
          Option.map(supervisorFor(environmentId)(connection), ({ supervisor }) => supervisor),
        ),
        Stream.changesWith(
          (previous, current) => Option.getOrNull(previous) === Option.getOrNull(current),
        ),
        Stream.switchMap((current) => {
          if (hadSupervisor) needsReset = true;
          hadSupervisor = Option.isSome(current);
          const reset =
            needsReset && options?.onRemoved !== undefined
              ? Stream.concat(
                  options.onRemoved,
                  Stream.drain(
                    Stream.fromEffect(
                      Effect.sync(() => {
                        needsReset = false;
                      }),
                    ),
                  ),
                )
              : Stream.empty;
          return Option.match(current, {
            onNone: () => reset,
            onSome: (supervisor) =>
              Stream.concat(
                reset,
                Stream.provideService(
                  stream,
                  EnvironmentSupervisor.EnvironmentSupervisor,
                  supervisor,
                ),
              ),
          });
        }),
      );
    });

  const retryNow = (environmentId: EnvironmentId) =>
    acquireSupervisor(environmentId).pipe(
      Effect.flatMap((supervisor) => supervisor.retryNow),
      Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }),
      Effect.withSpan("EnvironmentRegistry.retryNow"),
    );

  const state = Effect.fn("EnvironmentRegistry.state")(function* (environmentId: EnvironmentId) {
    const supervisor = yield* acquireSupervisor(environmentId);
    return yield* SubscriptionRef.get(supervisor.state);
  });
  const stateChanges = (environmentId: EnvironmentId) =>
    followStream(
      environmentId,
      Stream.unwrap(
        EnvironmentSupervisor.EnvironmentSupervisor.pipe(
          Effect.map((supervisor) => SubscriptionRef.changes(supervisor.state)),
        ),
      ),
    );

  return EnvironmentRegistry.of({
    entries,
    reconcilePlatform,
    retryNow,
    state,
    stateChanges,
    run,
    runStream,
    followStream,
  });
});

export const layer = Layer.effect(EnvironmentRegistry, make);
