import {
  CadBatchId,
  CadPartStudioRef,
  CadVariableChange,
  CadVariableStudio,
  OnshapeElementId,
  OnshapeFeatureId,
  OnshapeFeatureStatus,
  OnshapeMicroversionId,
  OnshapeUserId,
  ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { shownName } from "@t3tools/shared/cadNames";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ServerConfig from "../../config.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import * as BatchOnshape from "./BatchOnshape.ts";
import { sameRows } from "./tables.ts";

const Check = Schema.Struct({
  threadId: ThreadId,
  batchId: CadBatchId,
  accountId: OnshapeUserId,
  source: CadPartStudioRef,
  merged: OnshapeMicroversionId,
  statuses: Schema.Record(OnshapeFeatureId, OnshapeFeatureStatus),
  before: CadVariableStudio,
  changes: Schema.Array(CadVariableChange),
  features: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        elementId: OnshapeElementId,
        featureId: OnshapeFeatureId,
        name: Schema.String,
      }),
    ),
  ),
  complete: Schema.optionalKey(Schema.Boolean),
});
type Check = typeof Check.Type;
const json = Schema.fromJsonString(Check);
const decode = Schema.decodeEffect(json);
const encode = Schema.encodeEffect(json);

// Only literal dimensions. Expressions that need other variables or computation
// keep the ordinary rebuild before merge.
const length = (text: string) => {
  const parsed = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(mm|cm|m|in|ft|yd)$/.exec(
    text.trim(),
  );
  return !!parsed && Number.isFinite(Number(parsed[1]));
};
export const simpleSizes = (before: CadVariableStudio, changes: readonly CadVariableChange[]) =>
  changes.length > 0 &&
  new Set(changes.map((row) => row.name)).size === changes.length &&
  changes.every(({ elementId, name, expression }) => {
    const found = before.variables.filter((row) => row.name === name);
    const row = found[0];
    return (
      elementId === before.elementId &&
      found.length === 1 &&
      row?.type === "LENGTH" &&
      length(expression) &&
      length(row.expression) &&
      row.expression.trim() !== expression.trim()
    );
  });

export const inverse = ({ before, changes }: Check) =>
  changes.map(({ name, elementId }) => ({
    elementId,
    name,
    expression: before.variables.find((row) => row.name === name)!.expression,
  }));

/** Only rows this Send changed must still be exactly as sent. Other rows come from today's Main. */
export const undoConflicts = ({ before, changes }: Check, current: CadVariableStudio) =>
  changes.flatMap(({ name, expression }) => {
    const was = before.variables.find((row) => row.name === name)!;
    const variables = current.variables.filter((row) => row.name === name);
    if (
      before.elementId === current.elementId &&
      sameRows({ ...before, variables: [{ ...was, expression }] }, { ...current, variables })
    )
      return [];
    return [
      {
        _tag: "variable-value" as const,
        table: current.name,
        name,
        local: was.expression,
        main: variables[0]?.expression ?? null,
      },
    ];
  });

// A later Send can replace the entire batch file while Onshape is rebuilding.
// Each receipt lives independently until verified clean or explicitly taken back.
export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bridge = yield* OnshapeBridge.OnshapeBridge;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const dir = path.join(stateDir, "cad-size-checks");
  const file = (id: CadBatchId) => path.join(dir, encodeURIComponent(id) + ".json");
  const checks = new Map<CadBatchId, Check>();
  if (yield* fs.exists(dir))
    for (const name of yield* fs.readDirectory(dir)) {
      if (!name.endsWith(".json")) continue;
      const check = yield* fs.readFileString(path.join(dir, name)).pipe(
        Effect.flatMap(decode),
        Effect.orElseSucceed(() => null),
      );
      if (
        check &&
        path.basename(file(check.batchId)) === name &&
        simpleSizes(check.before, check.changes)
      )
        checks.set(check.batchId, check);
      else yield* Effect.logWarning("Could not read a saved CAD size check.");
    }
  const records = yield* SubscriptionRef.make<ReadonlyMap<CadBatchId, Check>>(checks);
  // A late sibling read cannot bring back a warning already resolved on Main.
  const update = (id: CadBatchId, next: Check | null, expected?: Check) =>
    SubscriptionRef.updateEffect(
      records,
      Effect.fnUntraced(function* (old) {
        if (expected && old.get(id) !== expected) return old;
        const changed = new Map(old);
        if (!next) {
          yield* fs.remove(file(id), { force: true });
          changed.delete(id);
        } else {
          const contents = yield* encode(next);
          yield* writeFileStringAtomically({ filePath: file(id), contents }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          );
          changed.set(id, next);
        }
        return changed;
      }),
    ).pipe(Effect.uninterruptible);
  const save = (check: Check) => update(check.batchId, check);
  const remove = (id: CadBatchId) => update(id, null);
  // Retry disconnected reads only. A block or a rate limit needs user action.
  const read = <A, E extends { _tag: string }>(call: Effect.Effect<A, E>) =>
    call.pipe(
      Effect.retry({
        times: 2,
        schedule: Schedule.exponential("300 millis"),
        while: (e) => e._tag === "OnshapeUnavailableError",
      }),
    );
  const verify = Effect.fn("SizeChecks.verify")(function* (check: Check) {
    const { source, accountId, merged, statuses, batchId } = check;
    const main = BatchOnshape.make({ bridge, source, accountId });
    const features = [...(check.features ?? [])];
    let complete = true;
    let saved = check;
    const inspect = Effect.fnUntraced(function* (elementId: OnshapeElementId, name?: string) {
      const studio =
        elementId === source.elementId
          ? main
          : BatchOnshape.make({ bridge, source: { ...source, elementId }, accountId });
      const now = yield* read(studio.listAt(merged));
      if (now.microversionId !== merged) {
        complete = false;
        return;
      }
      const problems = now.features.filter(({ featureId }) =>
        ["ERROR", "UNKNOWN"].includes(now.statuses[featureId] ?? "UNKNOWN"),
      );
      if (!problems.length) return;
      const old =
        elementId === source.elementId ? null : yield* read(studio.listAt(source.microversionId));
      if (old && old.microversionId !== source.microversionId) {
        complete = false;
        return;
      }
      const count = features.length;
      for (const feature of problems) {
        const { featureId } = feature;
        const before = (old?.statuses ?? statuses)[featureId] ?? "UNKNOWN";
        const status = now.statuses[featureId] ?? "UNKNOWN";
        if (status === before) continue;
        if (status === "UNKNOWN") {
          complete = false;
          continue;
        }
        if (features.some((f) => f.elementId === elementId && f.featureId === featureId)) continue;
        features.push({
          elementId,
          featureId,
          name: (name ? name + " / " : "") + shownName(feature),
        });
      }
      if (features.length > count) {
        const next = { ...saved, features: [...features] };
        yield* update(batchId, next, saved);
        saved = next;
      }
    });
    // Publish the selected tab before any dependent read can stall or fail.
    yield* inspect(source.elementId);
    for (const tab of yield* read(main.tabsAt(merged))) {
      if (tab.elementType === "PARTSTUDIO" && tab.id !== source.elementId)
        yield* inspect(tab.id, tab.name);
    }
    if (complete)
      yield* update(batchId, features.length ? { ...saved, complete: true } : null, saved);
  });

  /** A later ordinary Send can repair the part. Only its confirmed version
   * can clear the warning, and only for features actually known to work. */
  const repaired = Effect.fn("SizeChecks.repaired")(function* (
    check: Check,
    version: OnshapeMicroversionId,
  ) {
    const { features, accountId, source } = check;
    if (!features?.length || version === check.merged) return;
    const still = [];
    for (const elementId of new Set(features.map((f) => f.elementId))) {
      const studio = BatchOnshape.make({ bridge, accountId, source: { ...source, elementId } });
      const now = yield* read(studio.listAt(version));
      if (now.microversionId !== version || !now.isRolledToEnd) return;
      for (const feature of features) {
        if (feature.elementId !== elementId) continue;
        if (["ERROR", "UNKNOWN"].includes(now.statuses[feature.featureId] ?? "UNKNOWN"))
          still.push(feature);
      }
    }
    if (still.length !== features.length)
      yield* update(check.batchId, still.length ? { ...check, features: still } : null, check);
  });
  const active = new Set<CadBatchId>();
  const scope = yield* Effect.scope;
  const start = Effect.fnUntraced(function* (check: Check) {
    if (check.complete || active.has(check.batchId)) return;
    active.add(check.batchId);
    yield* Effect.timed(verify(check)).pipe(
      Effect.tap(([elapsed]) =>
        Effect.logInfo("CAD size Send", { rebuildMs: Math.round(Duration.toMillis(elapsed)) }),
      ),
      Effect.catch(() =>
        Effect.logWarning("Could not finish a CAD size check. The receipt is saved."),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          active.delete(check.batchId);
        }),
      ),
      Effect.interruptible,
      Effect.forkIn(scope),
    );
  });
  return { records, save, start, remove, repaired };
});
