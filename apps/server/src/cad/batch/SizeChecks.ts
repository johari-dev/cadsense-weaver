import {
  CadBatchId,
  CadPartStudioRef,
  CadVariableChange,
  CadVariableStudio,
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
  features: Schema.optionalKey(Schema.Array(Schema.String)),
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
  const save = Effect.fnUntraced(function* (check: Check) {
    const contents = yield* encode(check);
    yield* writeFileStringAtomically({ filePath: file(check.batchId), contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    yield* SubscriptionRef.update(records, (old) => new Map(old).set(check.batchId, check));
  }, Effect.uninterruptible);
  const remove = Effect.fnUntraced(function* (id: CadBatchId) {
    yield* fs.remove(file(id), { force: true });
    yield* SubscriptionRef.update(records, (old) => {
      const next = new Map(old);
      next.delete(id);
      return next;
    });
  }, Effect.uninterruptible);

  const verify = Effect.fn("SizeChecks.verify")(function* (check: Check) {
    const { source, accountId, merged, statuses } = check;
    const main = BatchOnshape.make({ bridge, source, accountId });
    const tabs = yield* main.tabsAt(merged);
    const others = tabs.filter(
      (tab) => tab.elementType === "PARTSTUDIO" && tab.id !== source.elementId,
    );
    const names: string[] = [];
    for (const tab of [undefined, ...others]) {
      const studio = tab
        ? BatchOnshape.make({ bridge, source: { ...source, elementId: tab.id }, accountId })
        : main;
      const now = yield* studio.listAt(merged);
      if (
        now.microversionId !== merged ||
        now.features.some(({ featureId }) => (now.statuses[featureId] ?? "UNKNOWN") === "UNKNOWN")
      )
        return;
      const errors = now.features.filter(({ featureId }) => now.statuses[featureId] === "ERROR");
      if (!errors.length) continue;
      const old = tab ? yield* studio.listAt(source.microversionId) : null;
      if (old && old.microversionId !== source.microversionId) return;
      for (const feature of errors) {
        if ((old?.statuses ?? statuses)[feature.featureId] === "ERROR") continue;
        names.push((tab ? tab.name + " / " : "") + shownName(feature));
      }
    }
    if (names.length) yield* save({ ...check, features: names });
    else yield* remove(check.batchId);
  });
  const active = new Set<CadBatchId>();
  const scope = yield* Effect.scope;
  const start = Effect.fnUntraced(function* (check: Check) {
    if (check.features || active.has(check.batchId)) return;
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
  return { records, save, start, remove };
});
