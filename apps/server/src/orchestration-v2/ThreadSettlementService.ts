import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  type OrchestrationV2ThreadShell,
  type ServerSettings,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSettingsService from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const DAY_MS = 24 * 60 * 60 * 1_000;

function toMillis(value: DateTime.Utc | null | undefined): number | null {
  return value == null ? null : DateTime.toEpochMillis(value);
}

function latestMillis(values: ReadonlyArray<number | null>): number | null {
  let latest: number | null = null;
  for (const value of values) {
    if (value === null) continue;
    if (latest === null || value > latest) latest = value;
  }
  return latest;
}

function threadActivityAtMs(thread: ProjectionStore.ProjectionSettlementCandidate): number {
  return (
    latestMillis([
      toMillis(thread.latestUserMessageAt),
      toMillis(thread.latestRunRequestedAt),
      toMillis(thread.latestRunStartedAt),
      toMillis(thread.latestRunCompletedAt),
    ]) ?? DateTime.toEpochMillis(thread.createdAt)
  );
}

/** Absolute age bounds clock skew in both directions and expires stale pre-adoption data. */
export function threadHasQueuedTurnStart(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "latestUserMessageAt"
    | "latestRunRequestedAt"
    | "latestRunStartedAt"
    | "latestRunCompletedAt"
    | "latestRunId"
    | "status"
  >,
  nowMs: number,
): boolean {
  const messageAtMs = toMillis(thread.latestUserMessageAt);
  if (messageAtMs === null || thread.status === "failed") return false;
  const age = nowMs - messageAtMs;
  if (Number.isNaN(age) || Math.abs(age) > Orchestrator.QUEUED_TURN_START_GRACE_MS) return false;
  if (thread.latestRunId === null) return true;
  return [
    toMillis(thread.latestRunRequestedAt),
    toMillis(thread.latestRunStartedAt),
    toMillis(thread.latestRunCompletedAt),
  ].every((value) => value === null || value < messageAtMs);
}

export function isAutoSettlementCandidate(
  thread: ProjectionStore.ProjectionSettlementCandidate,
  nowMs: number,
): boolean {
  if (thread.archivedAt !== null || thread.settledOverride === "settled") return false;
  if (
    thread.settledOverride === "active" &&
    (thread.snoozedAt == null || !isSnoozed(thread, nowMs))
  ) {
    return false;
  }
  if (thread.pinnedAt != null || thread.autoSettleDisabledAt != null) return false;
  if (thread.pendingRuntimeRequest !== null) return false;
  if (thread.activityRunStatus != null) return false;
  if (backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])) return false;
  return !threadHasQueuedTurnStart(thread, nowMs);
}

export const isSnoozed = ProjectionStore.isSnoozed;

/** When the thread settles by inactivity, or null while it stays open. */
export function resolveAutoSettlementAt(input: {
  readonly thread: ProjectionStore.ProjectionSettlementCandidate;
  readonly nowMs: number;
  readonly autoSettleAfterDays: number | null;
}): DateTime.Utc | null {
  const { thread } = input;
  if (input.autoSettleAfterDays === null) return null;
  if (!isAutoSettlementCandidate(thread, input.nowMs) || isSnoozed(thread, input.nowMs))
    return null;
  const activityAtMs = threadActivityAtMs(thread);
  const snoozedUntilMs = toMillis(thread.snoozedUntil);
  const timerWakeAtMs =
    snoozedUntilMs !== null && snoozedUntilMs <= input.nowMs ? snoozedUntilMs : null;
  const inactivityAtMs =
    latestMillis([activityAtMs, toMillis(thread.lastSnoozeWakeAt), timerWakeAtMs]) ?? activityAtMs;
  return inactivityAtMs < input.nowMs - input.autoSettleAfterDays * DAY_MS
    ? DateTime.makeUnsafe(inactivityAtMs)
    : null;
}

/** Settles threads nobody has used for the number of days set in settings. */
class ThreadSettlementServiceV2 extends Context.Service<
  ThreadSettlementServiceV2,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadSettlementService/ThreadSettlementServiceV2") {}

function autoSettlementConfigured(settings: ServerSettings): boolean {
  return (
    settings.sidebarAutoSettleAfterDays !== null ||
    Object.values(settings.projectSettingsOverrides).some(
      (entry) => entry.sidebarAutoSettleAfterDays != null,
    )
  );
}

function autoSettlementSettingsKey(settings: ServerSettings): string {
  return JSON.stringify([
    settings.sidebarAutoSettleAfterDays,
    Object.entries(settings.projectSettingsOverrides)
      .filter(([, entry]) => entry.sidebarAutoSettleAfterDays !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([projectId, entry]) => [projectId, entry.sidebarAutoSettleAfterDays]),
  ]);
}

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settingsService = yield* ServerSettingsService.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;

  const sweep = Effect.fn("ThreadSettlementServiceV2.sweep")(function* () {
    const settings = yield* settingsService.getSettings;
    if (!autoSettlementConfigured(settings)) return;
    const threads = yield* projections.getSettlementCandidates();
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    yield* Effect.forEach(
      threads,
      (thread) => {
        const settledAt = resolveAutoSettlementAt({
          thread,
          nowMs,
          autoSettleAfterDays: resolveProjectSettings(settings, thread.projectId).settings
            .sidebarAutoSettleAfterDays,
        });
        if (settledAt === null) return Effect.void;
        return Effect.gen(function* () {
          yield* orchestrator.dispatch({
            type: "thread.auto-settle",
            commandId: CommandId.make(`server:auto-settle:${thread.id}:${yield* random.uuidV4()}`),
            threadId: thread.id,
            snapshotAt: thread.updatedAt,
            settledAt,
          });
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("automatic thread settlement skipped", {
                threadId: thread.id,
                cause: Cause.pretty(cause),
              }),
          ),
        );
      },
      { concurrency: 8, discard: true },
    );
  });

  let sweepPending = false;
  const sweeps = yield* makeDrainableWorker(() => {
    // Clear at the start so a change during this sweep can request one follow-up.
    sweepPending = false;
    return sweep().pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("automatic thread settlement sweep failed", {
            cause: Cause.pretty(cause),
          }),
      ),
    );
  });
  const enqueueSweep = Effect.suspend(() => {
    if (sweepPending) return Effect.void;
    sweepPending = true;
    return sweeps.enqueue(undefined);
  });

  const start: ThreadSettlementServiceV2["Service"]["start"] = Effect.fn(
    "ThreadSettlementServiceV2.start",
  )(function* () {
    const settingsChanges = yield* settingsService.subscribeChanges;
    let lastSettings = autoSettlementSettingsKey(
      yield* settingsService.getSettings.pipe(Effect.orDie),
    );
    yield* forkParked(
      enqueueSweep.pipe(
        Effect.andThen(sweeps.drain),
        Effect.repeat(Schedule.spaced("1 minute")),
        Effect.asVoid,
      ),
    );
    yield* forkParked(
      Stream.runForEach(settingsChanges, (settings) => {
        const key = autoSettlementSettingsKey(settings);
        if (key === lastSettings) return Effect.void;
        lastSettings = key;
        return enqueueSweep;
      }),
    );
  });

  return { start, drain: sweeps.drain } satisfies ThreadSettlementServiceV2["Service"];
});
