import { msg } from "gt-i18n";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import { translatableDetail } from "../errors/translatable.ts";
import * as RpcSession from "../rpc/session.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  type ConnectionAttemptError,
  ConnectionTransientError,
  type PreparedConnection,
  type PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "./model.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const RETRY_BASE_DELAY_MS = 1_000;
// The server runs beside this window, so a restart is never far away.
const RETRY_MAX_DELAY_MS = 15_000;
const SESSION_LOSS_RETRY_DELAY_MS = 250;
// A cold server with a large database can take longer than 15 seconds to
// send its first config, so each stage has its own budget.
const ESTABLISHMENT_TIMEOUT = Duration.seconds(15);
const SYNCHRONIZATION_TIMEOUT = Duration.seconds(75);
const CONNECTION_PROBE_TIMEOUT = Duration.seconds(15);
const QUICK_CONNECTION_PROBE_TIMEOUT = Duration.seconds(3);
const BACKOFF_RESET_AFTER_MS = 30_000;

type SupervisorSignal =
  | { readonly _tag: "RetryRequested" }
  | { readonly _tag: "Wakeup"; readonly reason: ConnectionWakeups.ConnectionWakeup };

// Every reader of these refs, every environment query among them, wakes on each publish, and
// an attempt reports a stage or lease it already holds. Only a change is published.
function setIfChanged<A>(
  ref: SubscriptionRef.SubscriptionRef<A>,
  next: A,
  same: (current: A, next: A) => boolean,
) {
  return SubscriptionRef.updateSome(ref, (current) =>
    same(current, next) ? Option.none() : Option.some(next),
  );
}

const sameConnectionState = (current: SupervisorConnectionState, next: SupervisorConnectionState) =>
  (Object.keys(next) as Array<keyof SupervisorConnectionState>).every((key) =>
    Object.is(current[key], next[key]),
  );

const setLease = <A>(
  ref: SubscriptionRef.SubscriptionRef<Option.Option<A>>,
  next: Option.Option<A>,
) =>
  setIfChanged(
    ref,
    next,
    (current, value) => Option.getOrUndefined(current) === Option.getOrUndefined(value),
  );

function retryDelayMs(failureCount: number, random: number): number {
  const ceiling = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (failureCount + 1));
  return Math.round(ceiling / 2 + (ceiling / 2) * random);
}

const connectingState = (
  generation: number,
  attempt: number,
  lastFailure: ConnectionAttemptError | null,
  stage: SupervisorConnectionState["stage"] = "preparing",
): SupervisorConnectionState => ({
  phase: "connecting",
  stage,
  attempt,
  generation,
  lastFailure,
  retryAt: null,
});

export class EnvironmentSupervisor extends Context.Service<
  EnvironmentSupervisor,
  {
    readonly target: PrimaryConnectionTarget;
    readonly state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>;
    readonly session: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>;
    /** Socket that is synchronizing initial config; lets shell sync pipeline on open. */
    readonly openingSession?: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>;
    readonly prepared: SubscriptionRef.SubscriptionRef<Option.Option<PreparedConnection>>;
    readonly retryNow: Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/connection/supervisor/EnvironmentSupervisor") {}

export interface EnvironmentSupervisorOptions {
  /** Shows the name the connected server reports for itself, as it changes. */
  readonly followLabel?: (label: string) => Effect.Effect<void>;
}

/**
 * Keeps one connection to the local server: connects, probes it when the app returns to the
 * foreground, and reconnects with backoff when the server restarts. Runs for as long as its scope.
 */
export const make = Effect.fn("EnvironmentSupervisor.make")(function* (
  entry: ConnectionCatalogEntry,
  options?: EnvironmentSupervisorOptions,
): Effect.fn.Return<
  EnvironmentSupervisor["Service"],
  never,
  ConnectionDriver.ConnectionDriver | Scope.Scope | ConnectionWakeups.ConnectionWakeups
> {
  const target = entry.target;
  yield* Effect.annotateCurrentSpan({
    "environment.id": target.environmentId,
    "environment.label": target.label,
  });

  const driver = yield* ConnectionDriver.ConnectionDriver;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const signals = yield* Queue.unbounded<SupervisorSignal>();
  const state = yield* SubscriptionRef.make(connectingState(0, 1, null));
  const session = yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>());
  const openingSession = yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>());
  const prepared = yield* SubscriptionRef.make(Option.none<PreparedConnection>());
  // Tells a retry nobody has acted on from a signal left over from one that was.
  let retryRequested = false;
  // Set when the computer wakes, until a probe confirms that the socket survived.
  let resuming = false;

  const clearLease = Effect.all(
    [
      setLease(session, Option.none()),
      setLease(openingSession, Option.none()),
      setLease(prepared, Option.none()),
    ],
    { discard: true },
  );

  // Thread lists compare `confirmedResumes` with the count they saw last, so every later state
  // keeps it.
  let confirmedResumes = 0;
  const setState = (next: SupervisorConnectionState) =>
    setIfChanged(
      state,
      confirmedResumes === 0 ? next : { ...next, confirmedResumes },
      sameConnectionState,
    );
  const confirmResume = Effect.suspend(() => {
    confirmedResumes += 1;
    return SubscriptionRef.update(state, (current) => ({ ...current, confirmedResumes }));
  });

  const logUnexpectedFailure = (cause: Cause.Cause<unknown>) => {
    const died = cause.reasons.find(Cause.isDieReason);
    return Effect.logError("The connection failed unexpectedly.").pipe(
      Effect.annotateLogs({
        "environment.id": target.environmentId,
        "cause.reason_count": cause.reasons.length,
        ...(died ? safeErrorLogAttributes(died.defect) : {}),
      }),
    );
  };

  const failureOf = (cause: Cause.Cause<ConnectionAttemptError>) => {
    const failure = cause.reasons.find(Cause.isFailReason)?.error;
    return failure !== undefined
      ? Effect.succeed(failure)
      : logUnexpectedFailure(cause).pipe(
          Effect.as<ConnectionAttemptError>(
            new ConnectionTransientError({
              reason: "transport",
              ...translatableDetail(msg("The connection failed unexpectedly.")),
            }),
          ),
        );
  };

  const timeoutError = () =>
    new ConnectionTransientError({
      reason: "timeout",
      ...translatableDetail(msg("The local server did not respond during connection setup.")),
    });

  /** Only a retry interrupts an attempt; wakeups meanwhile are dropped. */
  const awaitRetry = Queue.take(signals).pipe(
    Effect.repeat({ until: (next) => next._tag === "RetryRequested" && retryRequested }),
    Effect.asVoid,
  );

  const establish = Effect.fnUntraced(function* (
    generation: number,
    attempt: number,
    lastFailure: ConnectionAttemptError | null,
  ) {
    let synchronizing = false;
    const connecting = driver.connect(
      entry,
      Effect.fnUntraced(function* (progress) {
        if (progress.stage === "synchronizing") synchronizing = true;
        yield* setLease(
          prepared,
          "prepared" in progress ? Option.some(progress.prepared) : Option.none(),
        );
        yield* setLease(
          openingSession,
          progress.stage === "synchronizing"
            ? Option.fromUndefinedOr(progress.session)
            : Option.none(),
        );
        yield* setState(connectingState(generation, attempt, lastFailure, progress.stage));
      }),
    );
    const deadline = Effect.sleep(ESTABLISHMENT_TIMEOUT).pipe(
      Effect.andThen(
        Effect.suspend(() => (synchronizing ? Effect.sleep(SYNCHRONIZATION_TIMEOUT) : Effect.void)),
      ),
      Effect.andThen(Effect.failSync(timeoutError)),
    );
    return yield* Effect.raceFirst(connecting, deadline);
  });

  const probeWithin = (
    lease: ConnectionDriver.EnvironmentConnectionLease,
    duration: Duration.Duration,
  ) =>
    lease.session.probe.pipe(
      Effect.timeoutOrElse({
        duration,
        orElse: () =>
          Effect.fail(
            new ConnectionTransientError({
              reason: "timeout",
              ...translatableDetail(
                msg("The local server did not respond to a connection health check."),
              ),
            }),
          ),
      }),
    );

  /** Probes the live session on a retry or wakeup. Fails when the server stops answering. */
  const monitor = Effect.fnUntraced(function* (lease: ConnectionDriver.EnvironmentConnectionLease) {
    const quickProbe = probeWithin(lease, QUICK_CONNECTION_PROBE_TIMEOUT);
    for (;;) {
      const next = yield* Queue.take(signals);
      yield* next._tag === "RetryRequested"
        ? quickProbe
        : // A busy server can miss one probe while the socket is still healthy.
          probeWithin(lease, CONNECTION_PROBE_TIMEOUT).pipe(
            Effect.retry({ times: 1, while: (error) => error.reason === "timeout" }),
            Effect.raceFirst(awaitRetry.pipe(Effect.andThen(quickProbe))),
          );
      retryRequested = false;
      if (resuming) {
        resuming = false;
        yield* confirmResume;
      }
    }
  });

  const followServerLabel = (
    follow: NonNullable<EnvironmentSupervisorOptions["followLabel"]>,
    live: RpcSession.RpcSession,
  ) =>
    live.subscribeServerConfig().pipe(
      Stream.filter((event) => event.type === "snapshot"),
      Stream.map((event) => event.config.environment.label),
      Stream.changes,
      Stream.runForEach(follow),
      Effect.ignoreCause({ log: true }),
    );

  // Advanced as a session goes live, so no two sessions share one.
  let generation = 0;
  const run = Effect.gen(function* () {
    let failureCount = 0;
    let latestFailure: ConnectionAttemptError | null = null;

    for (;;) {
      if (retryRequested) {
        retryRequested = false;
        failureCount = 0;
        latestFailure = null;
      }
      const attempt = failureCount + 1;
      yield* setState(connectingState(generation, attempt, latestFailure));

      let connectedAt: number | undefined;
      const exit: Exit.Exit<void, ConnectionAttemptError> = yield* Effect.gen(function* () {
        const lease = yield* Effect.raceFirst(
          establish(generation, attempt, latestFailure),
          awaitRetry,
        );
        if (lease === undefined) return;
        connectedAt = yield* Clock.currentTimeMillis;
        generation += 1;
        yield* setLease(prepared, Option.some(lease.prepared));
        yield* setLease(session, Option.some(lease.session));
        yield* setLease(openingSession, Option.none());
        if (options?.followLabel !== undefined) {
          yield* followServerLabel(options.followLabel, lease.session).pipe(Effect.forkScoped);
        }
        yield* setState({
          phase: "connected",
          stage: null,
          attempt,
          generation,
          lastFailure: null,
          retryAt: null,
        });
        return yield* Effect.raceFirst(lease.session.closed, monitor(lease));
      }).pipe(Effect.scoped, Effect.exit);
      yield* clearLease;

      const established = connectedAt !== undefined;
      if (
        connectedAt !== undefined &&
        (yield* Clock.currentTimeMillis) - connectedAt >= BACKOFF_RESET_AFTER_MS
      ) {
        failureCount = 0;
      }
      resuming = false;
      // Only a retry ends an attempt without a failure.
      if (Exit.isSuccess(exit)) continue;

      const error = yield* failureOf(exit.cause);
      // Losing a live session is not a failed connection: its replacement reports no failure
      // until it fails itself.
      latestFailure = established ? null : error;
      if (error._tag === "ConnectionBlockedError") {
        yield* setState({
          phase: "blocked",
          stage: null,
          attempt,
          generation,
          lastFailure: error,
          retryAt: null,
        });
        yield* Queue.take(signals);
        failureCount = 0;
        continue;
      }

      // The first loss of a live session retries almost at once; the ladder
      // still counts it, so a server that keeps dropping sessions backs off.
      const delayMs =
        established && failureCount === 0
          ? Math.round(SESSION_LOSS_RETRY_DELAY_MS * (0.5 + (yield* Random.next) / 2))
          : retryDelayMs(failureCount, yield* Random.next);
      failureCount += 1;
      yield* setState({
        phase: "backoff",
        stage: null,
        attempt,
        generation,
        lastFailure: latestFailure,
        retryAt: (yield* Clock.currentTimeMillis) + delayMs,
      });
      const woken = yield* Queue.take(signals).pipe(Effect.timeoutOption(delayMs));
      if (Option.isSome(woken)) failureCount = 0;
    }
  });

  yield* Effect.addFinalizer(() => Queue.shutdown(signals).pipe(Effect.andThen(clearLease)));
  yield* wakeups.changes.pipe(
    Stream.filter(ConnectionWakeups.reachesConnectionSupervisor),
    Stream.runForEach((reason) => {
      if (reason === "application-active-long") resuming = true;
      return Queue.offer(signals, { _tag: "Wakeup", reason });
    }),
    Effect.forkScoped,
  );
  yield* run.pipe(
    Effect.catchCause((cause) =>
      logUnexpectedFailure(cause).pipe(Effect.andThen(Effect.sleep(RETRY_BASE_DELAY_MS))),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  return EnvironmentSupervisor.of({
    target,
    state,
    session,
    openingSession,
    prepared,
    retryNow: Effect.suspend(() => {
      retryRequested = true;
      return Queue.offer(signals, { _tag: "RetryRequested" }).pipe(Effect.asVoid);
    }).pipe(Effect.withSpan("EnvironmentSupervisor.retryNow")),
  });
});
