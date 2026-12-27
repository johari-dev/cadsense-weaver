import {
  type CadConflict,
  type CadManifest,
  type CadMismatch,
  type CadOperation,
  CadRequestError,
  type OnshapeFeature,
  type OnshapeFeatureId,
} from "@t3tools/contracts";
import {
  isNamedAfterVariable,
  isOldVariable,
  showsNoValue,
  shownName,
  templateOf,
} from "@t3tools/shared/cadNames";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";

import {
  hasQuery,
  isAsAnswered,
  isEdited,
  isJsonObject,
  isSketchNumber,
  sameFeatureJson,
} from "./sameFeatureJson.ts";

type Json = Schema.Json;
type JsonObject = { readonly [key: string]: Json };
type FeatureIds = Readonly<Record<OnshapeFeatureId, OnshapeFeatureId>>;

/**
 * For features the batch leaves alone on its own branch, where one of its steps may be what changed the
 * ids. Everywhere else ids follow the shared rule.
 */
const sameButForIds = (left: Json | undefined, right: Json | undefined): boolean => {
  const withoutIds = (value: Json | undefined): Json | undefined => {
    if (Array.isArray(value)) return value.map((item: Json) => withoutIds(item) ?? null);
    if (!isJsonObject(value)) return value;
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, item]) =>
        key === "deterministicIds" ? [] : [[key, withoutIds(item) ?? null]],
      ),
    );
  };
  return sameFeatureJson(withoutIds(left), withoutIds(right));
};

const byId = (features: ReadonlyArray<OnshapeFeature>) =>
  new Map(features.map((feature) => [feature.featureId, feature]));

/**
 * The operations that turn `base` into `working`, in an order in which each can work: a feature only
 * refers to earlier ones, so adds and edits go in build order, and deletes go last, from the end.
 */
export const diffFeatures = (
  base: ReadonlyArray<OnshapeFeature>,
  working: ReadonlyArray<OnshapeFeature>,
): Result.Result<ReadonlyArray<CadOperation>, CadRequestError> => {
  const baseById = byId(base);
  const workingById = byId(working);
  const kept = base.filter(({ featureId }) => workingById.has(featureId));
  const keptInDraft = working.filter(({ featureId }) => baseById.has(featureId));
  if (
    workingById.size !== working.length ||
    kept.some(({ featureId }, index) => keptInDraft[index]?.featureId !== featureId)
  ) {
    return Result.fail(new CadRequestError({ reason: "reordered" }));
  }

  const written = working.flatMap((feature, index): Array<CadOperation> => {
    const before = baseById.get(feature.featureId);
    if (before === undefined) {
      const afterFeatureId = working[index - 1]?.featureId ?? null;
      return [{ _tag: "add-feature", feature, afterFeatureId }];
    }
    return isEdited(before, feature) ? [{ _tag: "update-feature", feature }] : [];
  });
  const deleted = base
    .filter(({ featureId }) => !workingById.has(featureId))
    .toReversed()
    .map(({ featureId }): CadOperation => ({ _tag: "delete-feature", featureId }));
  return Result.succeed([...written, ...deleted]);
};

/** A parameter, or one of the feature's own fields. They are kept apart because their names overlap. */
interface Field {
  readonly in: "parameters" | "feature";
  readonly name: string;
}

const parameterId = (parameter: Json) =>
  isJsonObject(parameter) && typeof parameter.parameterId === "string"
    ? parameter.parameterId
    : null;

const parametersOf = (feature: OnshapeFeature): ReadonlyArray<Json> =>
  Array.isArray(feature.parameters) ? feature.parameters : [];

const fieldsOf = (...features: ReadonlyArray<OnshapeFeature>): ReadonlyArray<Field> => {
  const parameters = new Set(
    features.flatMap(parametersOf).flatMap((parameter) => parameterId(parameter) ?? []),
  );
  const own = new Set(features.flatMap((feature) => Object.keys(feature)));
  for (const name of ["featureId", "nodeId", "parameters"]) own.delete(name);
  return [
    ...[...parameters].map((name): Field => ({ in: "parameters", name })),
    ...[...own].map((name): Field => ({ in: "feature", name })),
  ];
};

const read = (feature: OnshapeFeature, field: Field): Json | undefined =>
  field.in === "feature"
    ? feature[field.name]
    : parametersOf(feature).find((parameter) => parameterId(parameter) === field.name);

const write = (feature: OnshapeFeature, field: Field, value: Json | undefined): OnshapeFeature => {
  if (field.in === "feature") {
    const { [field.name]: _replaced, ...rest } = feature;
    // The rest keeps the typed fields unless one of them is the field being written.
    return { ...rest, ...(value === undefined ? {} : { [field.name]: value }) } as OnshapeFeature;
  }
  const parameters = parametersOf(feature);
  const index = parameters.findIndex((parameter) => parameterId(parameter) === field.name);
  if (index === -1) return { ...feature, parameters: [...parameters, ...(value ? [value] : [])] };
  return {
    ...feature,
    parameters: parameters.flatMap((parameter, at) =>
      at === index ? (value === undefined ? [] : [value]) : [parameter],
    ),
  };
};

const editedFields = (base: OnshapeFeature, working: OnshapeFeature) =>
  fieldsOf(base, working).filter((field) => isEdited(read(base, field), read(working, field)));

/** Sync may only move edits the field planner can express (e.g. no unnamed or reordered parameters). */
export const fitsFields = (base: OnshapeFeature, working: OnshapeFeature) => {
  const rebuilt = editedFields(base, working).reduce(
    (feature, field) => write(feature, field, read(working, field)),
    base,
  );
  return !isEdited(rebuilt, working);
};

/** Whether an update leaves the lines, the name and the suppression as they are, and all else but parameters. */
export const changesOnlyParameters = (from: OnshapeFeature, to: OnshapeFeature) =>
  editedFields(from, to).every((field) => field.in === "parameters");

/**
 * The name for Onshape of a feature that the draft adds or renames. One copied from a feature of `base` is
 * in Onshape's form already, unless all it would show is a `?`: then it only reads like that one.
 */
export const nameToSend = (feature: OnshapeFeature, base: ReadonlyArray<OnshapeFeature>) => {
  const { name, featureType } = feature;
  const isCopy =
    !isNamedAfterVariable(feature) &&
    !showsNoValue(feature) &&
    base.some((one) => one.name === name && one.featureType === featureType);
  return isCopy ? name : templateOf(feature);
};

/** One write to the branch. `operationIndex` points into the plan the user approved. */
export type BatchStep = { readonly operationIndex: number } &
  /** `written` is the name that an older version of Weaver has sent for this step. */
  (
    | { readonly _tag: "add"; readonly feature: OnshapeFeature; readonly written: string }
    /** `from` is the feature in main, `to` is that same feature with only the draft's changes. */
    | {
        readonly _tag: "update";
        readonly from: OnshapeFeature;
        readonly to: OnshapeFeature;
        readonly written: string;
      }
    | { readonly _tag: "delete"; readonly featureId: OnshapeFeatureId }
  );

/** A reference that is nothing but its ids, as in a sketch, and has lost them. */
const isEmptyReference = (value: JsonObject) =>
  Array.isArray(value.deterministicIds) &&
  value.deterministicIds.length === 0 &&
  !hasQuery(value) &&
  (value.queryStatement === undefined || value.queryStatement === null);

/**
 * A pick that says nothing at all, not even with an empty list of ids. Onshape never writes one, so
 * someone has left them out of the file.
 */
const isWithoutIds = (value: JsonObject) =>
  Object.entries(value).every(
    ([key, item]) =>
      key === "btType" ||
      key === "nodeId" ||
      item === null ||
      (typeof item === "string" && item.trim() === ""),
  );

/** Whether a feature has a pick like that. */
const hasPickWithoutIds = (feature: OnshapeFeature) =>
  holds(
    feature,
    ({ queries }) =>
      Array.isArray(queries) && queries.some((one: Json) => isJsonObject(one) && isWithoutIds(one)),
  );

/** A reference that is nothing but its ids, and still has them. */
const isIdReference = (value: JsonObject) => hasIds(value) && !hasQuery(value);

const holds = (value: Json | undefined, isIt: (node: JsonObject) => boolean): boolean =>
  Array.isArray(value)
    ? value.some((item: Json) => holds(item, isIt))
    : isJsonObject(value) && (isIt(value) || Object.values(value).some((one) => holds(one, isIt)));

/** Names an item of a list by its own id, so that one added before it does not matter. */
const keyOf = (item: Json, index: number) => {
  if (!isJsonObject(item)) return String(index);
  const { entityId } = item;
  return parameterId(item) ?? (typeof entityId === "string" ? entityId : String(index));
};

/** `missing` is a reference main does not have at all. One that is empty in main goes back empty. */
type FilledIn = "all" | "unreadable" | "missing";

/** Every pick and reference in a feature by its `nodeId`, which holds within one copy of a list. */
const nodesOf = (feature: OnshapeFeature) => {
  const nodes = new Map<
    string,
    { readonly node: JsonObject; readonly path: ReadonlyArray<string> }
  >();
  const visit = (value: Json | undefined, path: ReadonlyArray<string>) => {
    if (Array.isArray(value)) {
      value.forEach((item: Json, index) => visit(item, [...path, keyOf(item, index)]));
    }
    if (!isJsonObject(value)) return;
    if (Array.isArray(value.deterministicIds) && typeof value.nodeId === "string") {
      nodes.set(value.nodeId, { node: value, path });
    }
    for (const [key, item] of Object.entries(value)) visit(item, [...path, key]);
  };
  visit(feature, []);
  return nodes;
};

const valueAt = (feature: OnshapeFeature, path: ReadonlyArray<string>) =>
  path.reduce<Json | undefined>((parent, key) => {
    if (Array.isArray(parent))
      return parent.find((one: Json, at: number) => keyOf(one, at) === key);
    return isJsonObject(parent) ? parent[key] : undefined;
  }, feature);

const nodeAt = (feature: OnshapeFeature, path: ReadonlyArray<string>) => {
  const node = valueAt(feature, path);
  return isJsonObject(node) && Array.isArray(node.deterministicIds) ? node : undefined;
};

const hasIds = (value: JsonObject | undefined) =>
  Array.isArray(value?.deterministicIds) && value.deterministicIds.length > 0;

/**
 * Fills in emptied references from main before sending, because an empty one cuts what it refers to.
 * An older copy cannot stand in while main's whole list has no ids: nobody could tell whether the
 * reference has been pointed elsewhere since.
 */
const withReferences = (
  feature: OnshapeFeature,
  main: OnshapeFeature,
  base: OnshapeFeature,
  isMainUnread: boolean,
) => {
  let result: FilledIn = "all";
  const inMain = nodesOf(main);
  const inBase = nodesOf(base);
  const visit = (value: Json, key: string): Json => {
    if (Array.isArray(value)) return value.map((item: Json) => visit(item, key));
    if (!isJsonObject(value)) return value;
    if (!isEmptyReference(value) && !(key === "queries" && isWithoutIds(value))) {
      return Object.fromEntries(
        Object.entries(value).map(([name, item]) => [name, visit(item, name)]),
      );
    }
    const nodeId = typeof value.nodeId === "string" ? value.nodeId : "";
    const synced = inBase.get(nodeId);
    const current = inMain.get(nodeId)?.node ?? (synced && nodeAt(main, synced.path));
    if (current?.deterministicIds !== undefined && hasIds(current)) {
      return { ...value, deterministicIds: current.deterministicIds };
    }
    if (isMainUnread) result = "unreadable";
    else if (current === undefined) result = "missing";
    return { ...value, deterministicIds: [] };
  };
  return { feature: visit(feature, "") as OnshapeFeature, result: result as FilledIn };
};

/**
 * Fits the plan onto main as it is now. Only the fields the draft changed are written, so edits made
 * to main since the sync survive. Steps main already contains are left out.
 */
export const planSteps = (input: {
  /** A sync makes a draft, so keep its names as typed. Only conflicts take the requested side. */
  readonly forDraft?: "main" | "local" | { readonly beforeSend: ReadonlyArray<OnshapeFeature> };
  readonly base: ReadonlyArray<OnshapeFeature>;
  readonly main: ReadonlyArray<OnshapeFeature>;
  readonly operations: ReadonlyArray<CadOperation>;
}): {
  readonly conflicts: ReadonlyArray<CadConflict>;
  readonly steps: ReadonlyArray<BatchStep>;
  /** Features to update whose references main's list left out. Not to be sent. */
  readonly unreadable: ReadonlyArray<OnshapeFeatureId>;
  /** A feature has a reference without ids that main does not have at all. */
  readonly hasMissingPick: boolean;
} => {
  const baseById = byId(input.base);
  // Onshape can rewrite the fields it received. Only those fields were verified by
  // holdsPlan. An edit to any other field must still find a concurrent change.
  const beforeSend =
    typeof input.forDraft === "object" ? byId(input.forDraft.beforeSend) : undefined;
  const wasSent = (feature: OnshapeFeature, field: Field) => {
    if (!beforeSend) return false;
    const before = beforeSend.get(feature.featureId);
    return !before || isEdited(read(before, field), read(feature, field));
  };
  const mainById = byId(input.main);
  const conflicts: Array<CadConflict> = [];
  const steps: Array<BatchStep> = [];
  const unreadable: Array<OnshapeFeatureId> = [];
  const isMainUnread = lacksIds(input.main);
  let hasMissingPick = false;

  input.operations.forEach((operation, operationIndex) => {
    if (operation._tag === "add-feature") {
      if (hasPickWithoutIds(operation.feature)) hasMissingPick = true;
      const feature = { ...operation.feature, name: nameToSend(operation.feature, input.base) };
      steps.push({ _tag: "add", operationIndex, feature, written: operation.feature.name });
      return;
    }
    const featureId =
      operation._tag === "delete-feature" ? operation.featureId : operation.feature.featureId;
    const base = baseById.get(featureId);
    const main = mainById.get(featureId);
    if (base === undefined) return;
    const conflict = { featureId, name: shownName(base) };

    if (operation._tag === "delete-feature") {
      if (main === undefined) return;
      const isEditedInMain = fieldsOf(base, main).some(
        (field) => !wasSent(base, field) && !sameFeatureJson(read(base, field), read(main, field)),
      );
      if (isEditedInMain) {
        conflicts.push({ _tag: "edit-versus-delete", ...conflict, deletedBy: "local" });
        if (input.forDraft === "main") return;
      }
      steps.push({ _tag: "delete", operationIndex, featureId });
      return;
    }

    if (main === undefined) {
      conflicts.push({ _tag: "edit-versus-delete", ...conflict, deletedBy: "main" });
      return;
    }
    const { feature } = operation;
    // Left out, Onshape would keep a feature suppressed, but the draft shows it as active.
    const isLeftOut = base.suppressed === true && feature.suppressed === undefined;
    const local = isLeftOut ? { ...feature, suppressed: false } : feature;
    let to = main;
    let hidesReferences = false;
    for (const field of editedFields(base, local)) {
      const isName = field.in === "feature" && field.name === "name";
      const values = {
        base: read(base, field),
        local: isName && !input.forDraft ? nameToSend(local, input.base) : read(local, field),
        main: read(main, field),
      };
      const isChangedInMain = !sameFeatureJson(values.base, values.main);
      if (isChangedInMain && !isEdited(values.main, values.local)) continue;
      if (isChangedInMain && !wasSent(base, field)) {
        conflicts.push({
          _tag: "same-field",
          ...conflict,
          field: field.name,
          ...(isName
            ? { base: shownName(base), local: shownName(local), main: shownName(main) }
            : {
                ...(values.base === undefined ? {} : { base: values.base }),
                ...(values.local === undefined ? {} : { local: values.local }),
                ...(values.main === undefined ? {} : { main: values.main }),
              }),
        });
        if (input.forDraft === "main") continue;
      }
      // Someone may have pointed them elsewhere, and this would undo that without a word.
      hidesReferences ||= isMainUnread && holds(values.main, isEmptyReference);
      to = write(to, field, values.local);
    }
    if (to === main) return;
    // Onshape shows it as `?`, so it gets its name now that it is sent anyway.
    if (!input.forDraft && to.name === main.name && isOldVariable(main))
      to = { ...to, name: templateOf(main) };
    const filled = withReferences(to, main, base, isMainUnread);
    if (hidesReferences || filled.result === "unreadable") unreadable.push(featureId);
    if (filled.result === "missing") hasMissingPick = true;
    steps.push({
      _tag: "update",
      operationIndex,
      from: main,
      to: filled.feature,
      written: local.name === base.name ? main.name : local.name,
    });
  });
  return { conflicts, steps, unreadable, hasMissingPick };
};

/** Where a new feature goes: before the next draft feature that already exists, or at the end. */
export const insertionIndex = (input: {
  readonly working: ReadonlyArray<OnshapeFeature>;
  readonly current: ReadonlyArray<OnshapeFeatureId>;
  readonly featureIds: FeatureIds;
  readonly placeholder: OnshapeFeatureId;
}) => {
  const at = input.working.findIndex(({ featureId }) => featureId === input.placeholder);
  for (const { featureId } of input.working.slice(at + 1)) {
    const index = input.current.indexOf(input.featureIds[featureId] ?? featureId);
    if (index !== -1) return index;
  }
  return input.current.length;
};

/** The branch's feature order once the first `count` steps have landed. */
export const orderAfter = (input: {
  readonly start: ReadonlyArray<OnshapeFeature>;
  readonly working: ReadonlyArray<OnshapeFeature>;
  readonly steps: ReadonlyArray<BatchStep>;
  readonly count: number;
  readonly featureIds: FeatureIds;
}): ReadonlyArray<OnshapeFeatureId> =>
  input.steps.slice(0, input.count).reduce<ReadonlyArray<OnshapeFeatureId>>(
    (current, step) => {
      if (step._tag === "update") return current;
      if (step._tag === "delete") return current.filter((id) => id !== step.featureId);
      const placeholder = step.feature.featureId;
      const index = insertionIndex({ ...input, current, placeholder });
      return current.toSpliced(index, 0, input.featureIds[placeholder] ?? placeholder);
    },
    input.start.map(({ featureId }) => featureId),
  );

/** Where the rollback bar goes around one step: a place in the list, or null to leave it. */
interface BarMoves {
  readonly before: number | null;
  readonly after: number | null;
}

/**
 * Where to put the bar for each step. It starts at `bar` and finishes at the end of `order`. A new feature
 * goes in at the bar, which moves down the list once, because Onshape allows about 100 moves at a time.
 * Neighbors share a move, and an edit waits until the bar is below its feature. With `movesFirst`, the bar
 * goes to the first new feature before the edits above it, so that its answer is known before any change.
 */
export const planBar = (input: {
  readonly order: ReadonlyArray<OnshapeFeatureId>;
  readonly bar: number;
  readonly working: ReadonlyArray<OnshapeFeature>;
  readonly steps: ReadonlyArray<BatchStep>;
  readonly movesFirst: boolean;
}): ReadonlyArray<BarMoves> => {
  const { working, steps } = input;
  let current = input.order;
  let bar = input.bar;
  const placeOf = (step: BatchStep & { readonly _tag: "add" }) =>
    insertionIndex({ working, current, featureIds: {}, placeholder: step.feature.featureId });
  /** Where the next new feature goes if every edit up to it is above that, or else the end. */
  const stopForEdits = (index: number) => {
    const rest = steps.slice(index);
    const at = rest.findIndex((step) => step._tag === "add");
    const next = rest[at];
    if (next?._tag !== "add") return current.length;
    const place = placeOf(next);
    // Someone may have moved features in main, so an edit can also be below it.
    const isAbove = (step: BatchStep) =>
      step._tag !== "update" || current.indexOf(step.to.featureId) < place;
    return rest.slice(0, at).every(isAbove) ? place : current.length;
  };

  return steps.map((step, index): BarMoves => {
    let wanted = bar;
    if (step._tag === "delete") wanted = current.length;
    else if (step._tag === "add") wanted = placeOf(step);
    else if (current.indexOf(step.to.featureId) >= bar || (input.movesFirst && index === 0))
      wanted = stopForEdits(index);
    const before = wanted === bar ? null : wanted;
    bar = wanted;

    if (step._tag === "add") {
      current = current.toSpliced(bar, 0, step.feature.featureId);
      bar += 1;
    } else if (step._tag === "delete") {
      current = current.filter((id) => id !== step.featureId);
      bar = current.length;
    }
    const isLast = index === steps.length - 1;
    return { before, after: isLast && bar !== current.length ? current.length : null };
  });
};

export const countMoves = (moves: ReadonlyArray<BarMoves>) =>
  moves.flatMap(({ before, after }) => [before, after]).filter((move) => move !== null).length;

const isConstraint = ({ btType }: JsonObject) => btType === "BTMSketchConstraint-2";

/**
 * The lines of a sketch, numbered by their order. Nobody has seen which of the two Onshape follows when they
 * differ, as after a line was put between others.
 */
const withNumbers = (feature: OnshapeFeature): OnshapeFeature => {
  const { entities } = feature;
  if (!Array.isArray(entities)) return feature;
  const lines: ReadonlyArray<Json> = entities;
  // Some sketches have no numbers at all.
  if (!lines.some((one) => isJsonObject(one) && one.index)) return feature;
  const numbered = lines.map((one, at) => (isJsonObject(one) ? { ...one, index: at + 1 } : one));
  return { ...feature, entities: numbered };
};

/**
 * A feature ready to send. Placeholders become the ids Onshape chose. A readable query goes without
 * the ids Onshape filled in, because sending those back freezes the pick. A compressed pick keeps them,
 * unless its list came back empty: then its text alone says what it picks.
 */
export const toSend = (feature: OnshapeFeature, featureIds: FeatureIds): OnshapeFeature =>
  withNumbers(withFeatureIds(feature, featureIds, true));

/** Locally only the placeholder ids change. Keep picks and sketch numbering intact. */
export const withFeatureIds = (
  feature: OnshapeFeature,
  featureIds: FeatureIds,
  sending = false,
): OnshapeFeature => {
  const placeholders = Object.entries(featureIds);
  const chosen = new Map(placeholders);
  const visit = (value: Json, key: string): Json => {
    if (typeof value === "string") {
      if (key === "featureId" || key === "featureIds") return chosen.get(value) ?? value;
      // Only queries name a feature in their text. The same words in a name are the user's.
      if (key !== "queryString" && key !== "queryStatement") return value;
      return placeholders.reduce(
        (text, [placeholder, id]) => text.replaceAll(`"${placeholder}"`, () => `"${id}"`),
        value,
      );
    }
    if (Array.isArray(value)) return value.map((item: Json) => visit(item, key));
    if (!isJsonObject(value)) return value;
    const { deterministicIds, queryString } = value;
    const hasIds = Array.isArray(deterministicIds) && deterministicIds.length > 0;
    const isCompressed = typeof queryString === "string" && queryString.includes("qCompressed(");
    const dropsIds = sending && hasQuery(value) && !(isCompressed && hasIds);
    return Object.fromEntries(
      Object.entries(value)
        .filter(([name]) => !(dropsIds && name === "deterministicIds"))
        .map(([name, item]) => [name, visit(item, name)]),
    );
  };
  return visit(feature, "") as OnshapeFeature;
};

interface Difference {
  readonly field: string;
  readonly expected: Json | undefined;
  readonly actual: Json | undefined;
}

const isBlank = (value: Json | undefined) => typeof value !== "string" || value.trim() === "";

/**
 * Inside a sketch constraint Onshape drops a reference's query and keeps the ids it found. Without
 * an id the reference is lost. Whether they are those of the query cannot be seen, so
 * `mayBeIgnored` points out one that still has its old ids. A `nodeId` says nothing: it changes with every read.
 */
const keptOnlyIds = (answer: JsonObject) => isBlank(answer.queryString) && hasIds(answer);

/**
 * The first place where Onshape did not store what was sent, or null. It adds fields of its own, so
 * only the ones we sent count, and it recomputes a quantity's `value` and `units` from its
 * `expression`. A pick without a query may come back with another id, because Onshape follows trimmed
 * geometry; `exactIds` rules that out.
 */
const findDifference = (
  sent: Json | undefined,
  stored: Json | undefined,
  options: {
    readonly exactIds: boolean;
    readonly isInConstraint?: boolean;
  },
  path: ReadonlyArray<string> = [],
): Difference | null => {
  const differs = { field: path.join("."), expected: sent, actual: stored };
  if (typeof sent === "number" && typeof stored === "number") {
    return Math.abs(sent - stored) <= 1e-9 * Math.max(1, Math.abs(sent)) ? null : differs;
  }
  if (sent === null || sent === undefined) {
    return stored === null || stored === undefined ? null : differs;
  }
  if (Array.isArray(sent)) {
    if (!Array.isArray(stored) || stored.length !== sent.length) return differs;
    for (const [index, item] of sent.entries()) {
      const found = findDifference(item, stored[index], options, [...path, keyOf(item, index)]);
      if (found) return found;
    }
    return null;
  }
  if (!isJsonObject(sent)) return sent === stored ? null : differs;
  if (!isJsonObject(stored)) return differs;
  const { exactIds } = options;
  const isInConstraint = options.isInConstraint || isConstraint(sent);
  for (const [key, value] of Object.entries(sent)) {
    const isStored =
      key === "nodeId" ||
      isSketchNumber(key, sent, stored) ||
      (key === "queryString" && (isBlank(value) || (isInConstraint && keptOnlyIds(stored)))) ||
      (key === "deterministicIds" && !(exactIds && isBlank(sent.queryString))) ||
      ((key === "value" || key === "units") && !isBlank(sent.expression));
    if (isStored) continue;
    const found = findDifference(value, stored[key], { ...options, isInConstraint }, [
      ...path,
      key,
    ]);
    if (found) return found;
  }
  return null;
};

/** Leaves out lists and objects, which can be a whole sketch. */
const mismatchIn = (feature: OnshapeFeature, difference: Difference | null): CadMismatch => {
  const { expected, actual } = difference ?? {};
  const isShort = (value: Json | undefined): value is string | number | boolean | null =>
    value !== undefined && (value === null || typeof value !== "object");
  return {
    featureId: feature.featureId,
    name: shownName(feature),
    field: difference?.field ?? null,
    ...(isShort(expected) ? { expected } : {}),
    ...(isShort(actual) ? { actual } : {}),
  };
};

/** What Onshape answered to each write: the feature as it stored it, by its id there. */
type Answers = Readonly<Record<OnshapeFeatureId, OnshapeFeature>>;

/**
 * The first of the `count` steps whose answer does not hold what was sent, or null. Those in `lost` are
 * known to have lost a pick, which says more.
 */
export const findUnstored = (input: {
  readonly lost: ReadonlySet<OnshapeFeatureId>;
  readonly steps: ReadonlyArray<BatchStep>;
  readonly count: number;
  readonly featureIds: FeatureIds;
  readonly answers: Answers;
}): CadMismatch | null => {
  for (const step of input.steps.slice(0, input.count)) {
    if (step._tag === "delete") continue;
    const planned = toSend(step._tag === "add" ? step.feature : step.to, input.featureIds);
    const from = step._tag === "add" ? null : step.from;
    if (input.lost.has(planned.featureId)) continue;
    const answer = input.answers[planned.featureId];
    if (answer === undefined) return mismatchIn(planned, null);
    // The step landed before an update of Weaver, with the name as it is in the draft.
    const isOlder = answer.name === step.written;
    const sent = isOlder ? { ...planned, name: step.written } : planned;
    const exact = findDifference(sent, answer, { exactIds: true });
    if (exact === null) continue;
    // With another id than the one sent, only a feature that did change can hold the update.
    const isUntouched = from !== null && sameFeatureJson(from, answer);
    const difference = isUntouched ? exact : findDifference(sent, answer, { exactIds: false });
    if (difference !== null) return mismatchIn(answer, difference);
  }
  return null;
};

/**
 * Null when nobody else changed the branch: it has the starting point's features and the first
 * `count` steps in the right order, each written feature as Onshape answered, and every other one
 * untouched apart from ids Onshape fills in.
 */
export const findMismatch = (
  input: Parameters<typeof orderAfter>[0] & {
    readonly actual: ReadonlyArray<OnshapeFeature>;
    readonly answers: Answers;
    /** Of the features that no step wrote to, only that they are there and in order. */
    readonly onlyWritten?: boolean;
  },
): CadMismatch | null => {
  const { actual, answers, onlyWritten = false } = input;
  const order = orderAfter(input);
  const expected = byId([...input.start, ...Object.values(answers)]);

  for (let index = 0; index < Math.max(order.length, actual.length); index += 1) {
    const wanted = order[index];
    const found = actual[index];
    if (wanted === found?.featureId) continue;
    const isExtra = found !== undefined && !order.includes(found.featureId);
    const missing = wanted === undefined ? undefined : expected.get(wanted);
    const misplaced = isExtra ? found : (missing ?? found);
    if (misplaced !== undefined) return mismatchIn(misplaced, null);
  }

  for (const feature of actual) {
    if (onlyWritten && answers[feature.featureId] === undefined) continue;
    const before = expected.get(feature.featureId);
    const isSame = answers[feature.featureId] === undefined ? sameButForIds : isAsAnswered;
    if (before === undefined || isSame(before, feature)) continue;
    const field = fieldsOf(before, feature).find(
      (one) => !isSame(read(before, one), read(feature, one)),
    );
    return mismatchIn(
      feature,
      field === undefined
        ? null
        : {
            field: field.in === "feature" ? field.name : `parameters.${field.name}`,
            expected: read(before, field),
            actual: read(feature, field),
          },
    );
  }
  return null;
};

/**
 * Whether main holds all the draft asked for, as the checked branch holds it. Covers operations that
 * needed no step because main already had them.
 */
export const holdsPlan = (input: {
  readonly base: ReadonlyArray<OnshapeFeature>;
  readonly operations: ReadonlyArray<CadOperation>;
  readonly checked: ReadonlyArray<OnshapeFeature>;
  readonly main: ReadonlyArray<OnshapeFeature>;
  readonly featureIds: FeatureIds;
}) => {
  const [base, checked, main] = [byId(input.base), byId(input.checked), byId(input.main)];
  return input.operations.every((operation) => {
    if (operation._tag === "delete-feature") return !main.has(operation.featureId);
    const { featureId } = operation.feature;
    const id = input.featureIds[featureId] ?? featureId;
    const before = base.get(featureId);
    const onBranch = checked.get(id);
    const inMain = main.get(id);
    if (onBranch === undefined || inMain === undefined) return false;
    const fields =
      before === undefined ? fieldsOf(onBranch, inMain) : editedFields(before, operation.feature);
    return fields.every((field) => sameFeatureJson(read(onBranch, field), read(inMain, field)));
  });
};

interface Pick {
  readonly node: JsonObject;
  readonly path: ReadonlyArray<string>;
  readonly parameterId: string | null;
}

const picksOf = (feature: OnshapeFeature): ReadonlyArray<Pick> => {
  const visit = (
    value: Json | undefined,
    path: ReadonlyArray<string>,
    owner: string | null,
  ): ReadonlyArray<Pick> => {
    if (Array.isArray(value)) {
      return value.flatMap((item: Json, index) =>
        visit(item, [...path, keyOf(item, index)], owner),
      );
    }
    if (!isJsonObject(value)) return [];
    const parameter = parameterId(value) ?? owner;
    return [
      ...(Array.isArray(value.deterministicIds)
        ? [{ node: value, path, parameterId: parameter }]
        : []),
      ...Object.entries(value).flatMap(([key, item]) => visit(item, [...path, key], parameter)),
    ];
  };
  return visit(feature, [], null);
};

/** The list the steps make of the one they start from, with every reference that was filled in. */
export const afterSteps = (
  start: ReadonlyArray<OnshapeFeature>,
  steps: ReadonlyArray<BatchStep>,
) => {
  const written = byId(steps.flatMap((step) => (step._tag === "update" ? [step.to] : [])));
  return start.map((feature) => written.get(feature.featureId) ?? feature);
};

/**
 * Whether main has the sketch references of every field the draft wrote, as the checked branch has them.
 * They are nothing but ids, and a list can come without those: then it is `unclear`. `sent` is `afterSteps`.
 */
export const showsReferences = (
  input: Parameters<typeof holdsPlan>[0] & { readonly sent: ReadonlyArray<OnshapeFeature> },
): boolean | "unclear" => {
  const [base, checked, main] = [byId(input.base), byId(input.checked), byId(input.main)];
  const sentById = byId(input.sent);
  const isBranchUnread = lacksIds(input.checked);
  const answers = input.operations.flatMap((operation) => {
    if (operation._tag === "delete-feature") return [];
    const { feature } = operation;
    const id = input.featureIds[feature.featureId] ?? feature.featureId;
    const [before, onBranch, inMain] = [base.get(feature.featureId), checked.get(id), main.get(id)];
    if (onBranch === undefined || inMain === undefined) return [false];
    const sent = before === undefined ? feature : sentById.get(id);
    // Null for a new feature, where every field is the draft's.
    const edited =
      before === undefined
        ? null
        : editedFields(before, feature).map((field) =>
            field.in === "parameters" ? `parameters,${field.name},` : `${field.name},`,
          );
    return picksOf(onBranch).flatMap(({ node, path }): ReadonlyArray<boolean | "unclear"> => {
      const at = `${path.join()},`;
      if (hasQuery(node)) return [];
      if (edited !== null && !edited.some((field) => at.startsWith(field))) return [];
      // One that is dead on the branch says nothing.
      if (!hasIds(node) && !isBranchUnread) return [];
      const wanted = hasIds(node) ? node : sent && nodeAt(sent, path);
      const found = nodeAt(inMain, path);
      if (!hasIds(wanted) || !hasIds(found)) return ["unclear"];
      return [sameFeatureJson(wanted?.deterministicIds, found?.deterministicIds)];
    });
  });
  if (answers.includes(false)) return false;
  return answers.includes("unclear") ? "unclear" : true;
};

/** The input a pick belongs to, wherever it stands in its lists. */
const inputOf = ({ path }: Pick) => path.filter((key) => !/^\d+$/.test(key)).join();

/** What an edit did to a feature: as it is in main, as the draft knew it, and as it was sent. */
export interface FeatureEdit {
  readonly from: OnshapeFeature;
  readonly base: OnshapeFeature;
  readonly to: OnshapeFeature;
}

/**
 * The picks of a feature on the branch that find no geometry, although Onshape may report `OK`. For an
 * edited feature, `edit` excuses each pick that found nothing in main either and that the draft left
 * alone. The draft may have moved it within its input, and may still have the ids it once had. While a
 * feature is suppressed its picks say nothing.
 */
export const lostPicks = (feature: OnshapeFeature, edit: FeatureEdit | null) => {
  if (feature.suppressed === true) return [];
  const known = edit === null || edit.from.suppressed === true ? [] : picksOf(edit.from);
  const lostBefore = known.filter(({ node }) => !hasIds(node));
  // The second holds what main has gained since the sync, which the draft never saw.
  const untouched = edit === null ? [] : [...picksOf(edit.base), ...picksOf(edit.from)];
  return picksOf(feature).filter((pick) => {
    if (hasIds(pick.node)) return false;
    const sent = edit === null ? undefined : valueAt(edit.to, pick.path);
    if (!isJsonObject(sent)) return true;
    const input = inputOf(pick);
    // Main still finds this very pick, so the excuse belongs to another one.
    const isAliveInMain =
      !hasQuery(sent) &&
      hasIds(sent) &&
      known.some(
        (one) =>
          inputOf(one) === input &&
          !hasQuery(one.node) &&
          sameFeatureJson(one.node.deterministicIds, sent.deterministicIds),
      );
    if (isAliveInMain) return true;
    const wasLeftAlone =
      hasQuery(sent) ||
      untouched.some((one) => inputOf(one) === input && !isEdited(one.node, sent));
    const at = lostBefore.findIndex(
      (old) =>
        inputOf(old) === input &&
        (hasQuery(sent) ? old.node.queryString === sent.queryString : !hasQuery(old.node)),
    );
    if (!wasLeftAlone || at === -1) return true;
    // Each excuses one, so a copy of it is a pick of the draft's own.
    lostBefore.splice(at, 1);
    return false;
  });
};

/**
 * Whether a feature has references that are nothing but ids, as sketches do. A synced copy is no proof of
 * them: a sync whose list came without ids keeps the old ones, or leaves those of one feature out.
 */
export const restsOnIds = (feature: OnshapeFeature) =>
  picksOf(feature).some(({ node }) => !hasQuery(node));

/** References that say what they find by ids alone, as in a sketch. Onshape has no text to go by. */
const idOnlyPicks = (feature: OnshapeFeature) =>
  picksOf(feature).filter(({ node }) => isIdReference(node));

/** References by feature, each by its path in there. */
export type References = NonNullable<CadManifest["unseenReferences"]>;

/** The references that are nothing but ids, and do not have them in this list. */
export const referencesWithoutIds = (features: ReadonlyArray<OnshapeFeature>): References =>
  Object.fromEntries(
    features.flatMap((feature) => {
      const paths = picksOf(feature).flatMap(({ node, path }) =>
        isEmptyReference(node) ? [path] : [],
      );
      return paths.length === 0 ? [] : [[feature.featureId, paths]];
    }),
  );

const includesPath = (paths: References[OnshapeFeatureId] = [], path: ReadonlyArray<string>) =>
  paths.some((one) => sameFeatureJson(one, path));

/** All of `lists` together, each reference once, without those in `except`. */
export const joinReferences = (
  lists: ReadonlyArray<References | undefined>,
  except: References = {},
): References => {
  const joined: Record<OnshapeFeatureId, ReadonlyArray<ReadonlyArray<string>>> = {};
  for (const [id, paths] of lists.flatMap((list) => Object.entries(list ?? {}))) {
    const featureId = id as OnshapeFeatureId;
    const more = paths.filter(
      (path) => !includesPath(joined[featureId], path) && !includesPath(except[featureId], path),
    );
    if (more.length > 0) joined[featureId] = [...(joined[featureId] ?? []), ...more];
  }
  return joined;
};

/** How many of a sketch's constraints are not in `before`, whether or not they have an id yet. */
const countNewConstraints = (feature: OnshapeFeature, before: OnshapeFeature) => {
  const constraintsOf = ({ constraints }: OnshapeFeature): ReadonlyArray<Json> =>
    Array.isArray(constraints) ? constraints : [];
  const idOf = (constraint: Json) => (isJsonObject(constraint) ? constraint.entityId : undefined);
  const known = new Set(constraintsOf(before).map(idOf));
  return constraintsOf(feature).filter((one) => {
    const id = idOf(one);
    return id === undefined || !known.has(id);
  }).length;
};

/**
 * Whether Onshape may have kept a reference the draft points elsewhere, although it said OK: it still has
 * its old ids. Onshape may as well have found the same geometry again. A constraint sent without its id
 * must give a new one.
 */
export const mayBeIgnored = (
  { from, to }: { readonly from: OnshapeFeature; readonly to: OnshapeFeature },
  answer: OnshapeFeature,
) =>
  countNewConstraints(to, from) > countNewConstraints(answer, from) ||
  idOnlyPicks(answer).some(({ node, path }) => {
    const sent = valueAt(to, path);
    const old = nodeAt(from, path)?.deterministicIds;
    const isPointedElsewhere =
      isJsonObject(sent) &&
      (hasQuery(sent) || (hasIds(sent) && !sameFeatureJson(sent.deterministicIds, old)));
    return isPointedElsewhere && sameFeatureJson(old, node.deterministicIds);
  });

/**
 * Whether a change replaces a reference that someone may have pointed elsewhere in main: its ids show in
 * only one of the two copies, main's list has none at all, or the draft was made without knowing them
 * (`unseen`). That main still has the synced version proves nothing, because a sync may not have seen the
 * ids either. `to` is what was sent, null for a delete.
 */
export const mayUndo = (
  base: OnshapeFeature,
  main: OnshapeFeature,
  to: OnshapeFeature | null,
  { isMainUnread, unseen }: { readonly isMainUnread: boolean; readonly unseen: References },
) =>
  picksOf(main).some(({ node, path }) => {
    const known = nodeAt(base, path);
    if (known === undefined || hasQuery(node)) return false;
    const gotLate = hasIds(node) && includesPath(unseen[main.featureId], path);
    if (!isMainUnread && !gotLate && hasIds(known) === hasIds(node)) return false;
    const sent = to === null ? undefined : nodeAt(to, path)?.deterministicIds;
    return !sameFeatureJson(sent, node.deterministicIds);
  });

/**
 * Whether a reference in a feature that was left alone finds something else than before. An earlier change
 * can do that, and so can someone else on the branch. One that finds nothing says nothing: a sync keeps the
 * ids of a reference that has been dead for long.
 */
export const findsSomethingElse = (before: OnshapeFeature, now: OnshapeFeature) =>
  idOnlyPicks(before).some(({ node, path }) => {
    const current = nodeAt(now, path);
    return hasIds(current) && !sameFeatureJson(node.deterministicIds, current?.deterministicIds);
  });

/** True when a list has picks but no ids at all, so it says nothing about any of them. */
export const lacksIds = (features: ReadonlyArray<OnshapeFeature>) => {
  const picks = features.flatMap(picksOf);
  return picks.length > 0 && picks.every(({ node }) => !hasIds(node));
};

/**
 * A derived part or a custom feature names the tab of the same document that it comes from, with that tab's version.
 * Seen on real Onshape: a new value in a Variable Studio gives the tab a new version, and this follows by itself. Good
 * for saying what somebody did to a feature, and no proof that nobody has worked in that tab.
 */
const withoutTabVersions = (value: Json): Json => {
  if (Array.isArray(value)) return value.map(withoutTabVersions);
  if (!isJsonObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key === "namespace" && typeof item === "string"
        ? item.replace(/^(e[0-9a-f]{24})::m[0-9a-f]{24}$/, "$1")
        : withoutTabVersions(item),
    ]),
  );
};

export const sameFeaturesButForIds = (
  left: ReadonlyArray<OnshapeFeature>,
  right: ReadonlyArray<OnshapeFeature>,
) =>
  left.length === right.length &&
  left.every((feature, index) =>
    sameButForIds(withoutTabVersions(feature), withoutTabVersions(right[index]!)),
  );
