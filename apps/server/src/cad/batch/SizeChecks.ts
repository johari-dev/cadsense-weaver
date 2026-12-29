import {
  CadBatchId,
  type CadOtherTabs,
  type CadRequestError,
  CadPartStudioRef,
  CadVariableChange,
  CadVariableStudio,
  OnshapeApiVersion,
  OnshapeElementId,
  OnshapeFeatureId,
  OnshapeFeatureStatus,
  OnshapeMicroversionId,
  OnshapeUnavailableError,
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
import { mayUse } from "../variableUsers.ts";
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
  repair: Schema.optionalKey(OnshapeMicroversionId),
});
type Check = typeof Check.Type;
const hasDetails = Schema.is(BatchOnshape.ListDetails);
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
    SubscriptionRef.modifyEffect(
      records,
      Effect.fnUntraced(function* (old) {
        if (expected && old.get(id) !== expected) return [false, old] as const;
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
        return [true, changed] as const;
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
  // The original verdict and a later checked repair can arrive in either order.
  // Never hold the receipt lock during an Onshape read. If a competing save won,
  // compare again with the latest repair before publishing any late findings.
  const reconcile = Effect.fnUntraced(function* (
    id: CadBatchId,
    found: NonNullable<Check["features"]>,
    complete: boolean,
  ) {
    for (;;) {
      const current = (yield* SubscriptionRef.get(records)).get(id);
      if (!current) return;
      const { repair, source, accountId, ...rest } = current;
      let features = [...(current.features ?? [])];
      for (const f of found)
        if (!features.some((old) => old.elementId === f.elementId && old.featureId === f.featureId))
          features.push(f);
      if (repair) {
        for (const elementId of new Set(features.map((f) => f.elementId))) {
          const studio = BatchOnshape.make({ bridge, accountId, source: { ...source, elementId } });
          const now: BatchOnshape.BranchFeatures = yield* read(studio.listAt(repair));
          if (now.microversionId !== repair || !now.isRolledToEnd)
            return yield* new OnshapeUnavailableError({ maybeSent: true, answer: "unreadable" });
          // A complete list gives UNKNOWN for a missing status and omits deleted features.
          features = features.filter((f) => {
            if (f.elementId !== elementId) return true;
            const status = now.statuses[f.featureId];
            return status === "ERROR" || status === "UNKNOWN";
          });
        }
      }
      const done = current.complete || complete;
      const next = done
        ? features.length
          ? { ...rest, accountId, source, features, complete: true }
          : null
        : { ...current, features };
      if (yield* update(id, next, current)) return;
    }
  });
  const repaired = Effect.fn("SizeChecks.repaired")(function* (
    check: Check,
    version: OnshapeMicroversionId,
  ) {
    if (version === check.merged) return;
    const id = check.batchId;
    for (;;) {
      const current = (yield* SubscriptionRef.get(records)).get(id);
      if (!current) return;
      if (yield* update(id, { ...current, repair: version }, current)) {
        if (current.features?.length) yield* reconcile(id, [], false);
        return;
      }
    }
  });
  type Report = (check: Check, tabs: CadOtherTabs) => Effect.Effect<void, CadRequestError>;
  type Main = ReturnType<typeof BatchOnshape.make>;
  const verify = Effect.fn("SizeChecks.verify")(function* (
    check: Check,
    report: Report,
    main: Main,
    selected: ReturnType<Main["listAt"]>,
  ) {
    const { source, accountId, merged, statuses, batchId } = check;
    if (check.repair && check.features?.length) yield* reconcile(batchId, [], false);
    if (check.complete) return;
    let complete = true;
    const partStudios: string[] = [];
    const names = check.before.variables.map((row) => row.name);
    const inspect = Effect.fnUntraced(function* (elementId: OnshapeElementId, name?: string) {
      const studio =
        elementId === source.elementId
          ? main
          : BatchOnshape.make({ bridge, source: { ...source, elementId }, accountId });
      const now = yield* studio === main ? selected : read(studio.listAt(merged));
      if (now.microversionId !== merged) {
        complete = false;
        return;
      }
      const problems = now.features.filter(({ featureId }) =>
        ["ERROR", "UNKNOWN"].includes(now.statuses[featureId] ?? "UNKNOWN"),
      );
      if (!problems.length) {
        // Size-only edits cannot change which tabs reference the table.
        // Require both the synced reference and a matching, rebuilt tab.
        if (
          name &&
          now.isRolledToEnd &&
          check.before.usedBy?.includes(name) &&
          mayUse(now.features, names)
        )
          partStudios.push(name);
        return;
      }
      const old =
        elementId === source.elementId ? null : yield* read(studio.listAt(source.microversionId));
      if (old && old.microversionId !== source.microversionId) {
        complete = false;
        return;
      }
      const features = [];
      for (const feature of problems) {
        const { featureId } = feature;
        const before = (old?.statuses ?? statuses)[featureId] ?? "UNKNOWN";
        const status = now.statuses[featureId] ?? "UNKNOWN";
        if (status === before) continue;
        if (status === "UNKNOWN") {
          complete = false;
          continue;
        }
        features.push({
          elementId,
          featureId,
          name: (name ? name + " / " : "") + shownName(feature),
        });
      }
      if (features.length) yield* reconcile(batchId, features, false);
    });
    // Publish the selected tab before any dependent read can stall or fail.
    yield* inspect(source.elementId);
    const tabs = yield* read(main.tabDirectoryAt(merged));
    for (const tab of tabs) {
      if (tab.elementType === "PARTSTUDIO" && tab.id !== source.elementId)
        yield* inspect(tab.id, tab.name);
    }
    // A synced reference identifies its tab by name only.
    const unique = partStudios.filter(
      (name) => tabs.filter((t) => t.elementType === "PARTSTUDIO" && t.name === name).length === 1,
    );
    if (unique.length) {
      const assemblies = tabs.flatMap((tab) => (tab.elementType === "ASSEMBLY" ? [tab.name] : []));
      yield* report(check, {
        partStudios: unique,
        notChecked: [],
        ...(assemblies.length && { assemblies }),
      });
    }
    if (complete) yield* reconcile(batchId, [], true);
  });

  const active = new Set<CadBatchId>();
  const scope = yield* Effect.scope;
  const start = Effect.fnUntraced(function* (check: Check, report: Report) {
    if ((check.complete && !check.repair) || active.has(check.batchId)) return;
    const main = BatchOnshape.make({ bridge, source: check.source, accountId: check.accountId });
    // Share just this receipt's immutable selected tab. Reporting sibling results
    // takes the same action lock as refresh, so refresh must never join verify.
    const selected = yield* Effect.cached(read(main.listAt(check.merged)));
    active.add(check.batchId);
    yield* Effect.timed(verify(check, report, main, selected)).pipe(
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
    return selected.pipe(
      BatchOnshape.refusedMeansBlocked,
      Effect.flatMap(({ microversionId, features, details, isRolledToEnd }) => {
        if (microversionId !== check.merged || !hasDetails(details))
          return Effect.fail(
            new OnshapeUnavailableError({ maybeSent: true, answer: "unreadable" }),
          );
        return Effect.succeed({
          ...details,
          features,
          apiVersion: OnshapeApiVersion.literal,
          ...(isRolledToEnd && { isRolledToEnd: true as const }),
        });
      }),
    );
  });
  return { records, save, start, remove, repaired };
});
