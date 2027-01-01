import {
  type CadDraft,
  type CadLocalError,
  CadRequestError,
  type CadOperation,
  type CadVariableChange,
  type ThreadId,
  OnshapeFeature,
} from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import { VARIABLE_REFERENCE } from "@t3tools/shared/cadVariables";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { Toolkit } from "effect/ai";

import * as CadBatches from "../../../cad/batch/CadBatches.ts";
import * as CadPlacedDrawing from "../../../cad/assembly/CadPlacedDrawing.ts";
import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import { milestoneName } from "../../../cad/pictures/milestoneShape.ts";
import { deletionKind, reservedPickId } from "../../../cad/local/previewBodies.ts";
import { BUILT_IN, sameJson } from "../../../cad/mirror/featureList.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  isSetAlready,
  lookLines,
  looksWith,
  nameAfter,
  notNamedLines,
  partialPartLines,
  partLines,
  partsMeant,
} from "./looks.ts";
import { type CadProblem, type EditedSize, checkDraft, usersOf, sizeUsers } from "./check.ts";
import {
  changeLines,
  featureLine,
  featurePage,
  firstFew,
  sizeChangeLines,
  variableLines,
} from "./describe.ts";
import { resolveDeletions, studioOnly } from "./deleteParts.ts";
import { fromBrief, inspectPart, readSizes, selectForEdit } from "./assemblyDraft.ts";
import { invalid, toFailure } from "./failures.ts";
import { inTime } from "./inTime.ts";
import { hasNotShown, inputsOf, isObject, mergeFeature, NOT_SHOWN } from "./feature.ts";
import { withObviousConstraints, withoutOutdated } from "./obviousConstraints.ts";
import { custom, incompleteInputs, newProblems, unknownName } from "./requiredInputs.ts";
import { partLag } from "./partLag.ts";
import {
  changedParts,
  currentVerdict,
  drawingNotice,
  previewNotice,
  scheduleCheck,
  sketchNotice,
  trackEdit,
} from "./preview.ts";
import { rebuildDraft } from "./rebuilt.ts";
import { sentLines } from "./sent.ts";
import { settled } from "./settled.ts";
import { heldSketches, looseSketches } from "./sketches.ts";
import { lengthsBefore, pairedDimensions } from "./sketchDimensions.ts";
import { readSteps, type StepEdit } from "./steps.ts";
import { type CadEdit, CadToolkit } from "./tools.ts";
import * as UserWords from "./userWords.ts";

const FEATURES_PER_PAGE = 60;
const MAX_LINES = 60;
/** One budget after the save for local geometry, names and dimensions. */
const LOCAL_RESULT_MS = 2_000;
const SIZE_RESULT_MS = 8_000;
/**
 * Until then a name waits for the parts that were there before the edit. After it, the robot is looked at once
 * more, which can take over 15 seconds. Features that come along get more room for that: a name can wait.
 */
const BODIES_BY_MS = { withFeatures: 26_000, alone: 29_500 };
/** An edit that is not ready to be saved by then is not saved. */
const PREPARED_BY_MS = 45_000;
/** By then it has an answer, also when the disk has none. */
const ANSWERED_BY_MS = 50_000;
/** Of the parts in its answer. cad_check lists more. */
const MAX_PARTS_TOLD = 8;

/** The caller's own thread is the only one these tools can name. */
const threadId = Effect.map(
  McpInvocationContext.McpInvocationContext,
  ({ thread }) => thread.threadId,
);

/** One agent, who has heard what was answered to it. Another one can take over the same thread. */
const session = Effect.map(
  McpInvocationContext.McpInvocationContext,
  ({ thread }) => thread.providerSessionId,
);

const readDraft = Effect.gen(function* () {
  const mirror = yield* CadMirror.CadMirror;
  return yield* mirror.readDraft({ threadId: yield* threadId }).pipe(Effect.mapError(toFailure));
});

/** Names in a refusal, which are only there to help. */
const MAX_NAMED = 12;
const MAX_TEXT = 500;
const clip = (text: string) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text);
const bounded = (lines: ReadonlyArray<string>) =>
  lines.length > MAX_LINES
    ? [...lines.slice(0, MAX_LINES).map(clip), `${lines.length - MAX_LINES} more not shown.`]
    : lines.map(clip);
const lastSend = Effect.fnUntraced(function* (
  id: ThreadId,
  draft: CadDraft | null,
  tabs?: readonly CadDraft[],
) {
  const sent = draft ? yield* sentLines(id, draft, MAX_LINES, tabs) : [];
  return sent.length ? { sent: bounded(sent) } : {};
});

const boundedProblems = (problems: ReadonlyArray<CadProblem>) =>
  problems.slice(0, MAX_LINES).map((item) => ({
    ...item,
    feature: clip(item.feature),
    problem: clip(item.problem),
  }));

/** Longer than any name, short enough to not repeat a whole task. */
const MAX_QUOTED = 200;
const quoted = (text: string) => {
  const line = text.trim().replaceAll(/\s+/g, " ");
  return `"${line.length > MAX_QUOTED ? `${line.slice(0, MAX_QUOTED)}…` : line}"`;
};

/** Why the draft is not as the agent left it, when the user went back and that made this very revision. */
const goingBack = Effect.fnUntraced(function* (revision?: number) {
  const mirror = yield* CadMirror.CadMirror;
  const to = yield* mirror.wentBackTo({ threadId: yield* threadId });
  if (to === null || to.revision !== (revision ?? to.revision)) return null;
  const where =
    to._tag === "milestone"
      ? `to the milestone ${quoted(milestoneName(to.milestone))}`
      : `to the model from before ${to.text === null ? "an earlier message" : `the message ${quoted(to.text)}`}`;
  return `The user went back ${where}. What the draft was until then is saved as the milestone ${quoted(milestoneName(to.present))}. Go on from the draft as it is now, and do not redo what is gone unless the user asks for it.`;
});

/** An error of a tool that got a revision, which says so if that is old because the user went back. */
const refusal = Effect.fnUntraced(function* (error: CadLocalError) {
  const failure = toFailure(error);
  if (error._tag !== "CadRequestError" || error.reason !== "draft-changed") return yield* failure;
  const why = yield* goingBack();
  return yield* why === null ? failure : invalid(`${failure.message} ${why}`);
});

const nameOf = ({ name, featureId }: OnshapeFeature) => `"${name}" (${featureId})`;

const decodeOnshapeFeature = Schema.decodeUnknownEffect(OnshapeFeature);
const decodeFeature = (json: unknown) =>
  decodeOnshapeFeature(json).pipe(
    Effect.mapError((error) =>
      invalid(`This is not a feature, so nothing was saved. ${error.message}`),
    ),
  );

/**
 * Turns the agent's edits into draft operations. Refuses a feature that lacks an input it needs: Onshape
 * would accept it, fail to build it and not say why. `held` are the sketches that got constraints from Weaver.
 */
const operationsFor = Effect.fn("CadToolkit.operationsFor")(function* (
  draft: CadDraft,
  edits: ReadonlyArray<Exclude<StepEdit, { action: "deletePart" }>>,
  generated: boolean,
) {
  const current = new Map<string, OnshapeFeature>(
    draft.workingFeatures.map((feature) => [feature.featureId, feature]),
  );
  const order = draft.workingFeatures.map(({ featureId }) => featureId);
  const operations: Array<CadOperation> = [];
  const sizes: EditedSize[] = [];
  /** What this call adds. */
  const fresh = new Set<string>();
  const existing = Effect.fnUntraced(function* (featureId: string) {
    return (
      current.get(featureId) ??
      (yield* invalid(`The draft has no feature ${featureId}. Nothing was saved.`))
    );
  });
  const complete = Effect.fnUntraced(function* (next: OnshapeFeature, before?: OnshapeFeature) {
    if (
      !generated &&
      reservedPickId.test(next.featureId) &&
      (!before ||
        before.featureId !== next.featureId ||
        before.featureType !== next.featureType ||
        before.namespace !== next.namespace ||
        !sameJson(before.parameters, next.parameters))
    )
      return yield* invalid(
        "That id belongs to a deletePart pick. Remove it and use deletePart again. Nothing was saved.",
      );
    if (Object.values(next).some(hasNotShown))
      return yield* invalid(
        `"${shownName(next)}" has a value that cad_read left out for its length (${NOT_SHOWN}), and it cannot be copied. Nothing was saved.`,
      );
    const unknown = unknownName(next, draft);
    if (unknown)
      return yield* invalid(
        `Invalid feature "${shownName(next)}", so nothing was saved. ${unknown}`,
      );
    const incomplete = newProblems(
      before ? incompleteInputs(before) : [],
      incompleteInputs(next),
      () => next.featureId,
    );
    if (incomplete.length > 0)
      return yield* invalid(
        [
          `"${shownName(next)}" is incomplete, so nothing was saved.`,
          ...incomplete.map(({ input, problem, fix }) => `${input}: ${problem} ${fix}`),
        ].join("\n"),
      );
    if (before) {
      const name = assignedSize(before, next);
      if (name) sizes.push({ name, featureId: before.featureId });
    }
    current.set(next.featureId, next);
    return next;
  });

  for (const edit of edits) {
    if (edit.action === "set_variable" || edit.action === "set_part") continue;
    if (edit.action === "add") {
      const added = yield* decodeFeature({
        // Onshape needs this, and an agent writing a feature by hand often leaves it out.
        btType: edit.feature.featureType === "newSketch" ? "BTMSketch-151" : "BTMFeature-134",
        ...edit.feature,
      });
      const { featureId } = added;
      if (current.has(featureId) || BUILT_IN.has(featureId))
        return yield* invalid(
          `Feature id ${featureId} is taken. Choose a new one. Nothing was saved.`,
        );
      const after = edit.afterFeatureId;
      const afterFeatureId =
        after === undefined
          ? (order.at(-1) ?? null)
          : BUILT_IN.has(after)
            ? null
            : (yield* existing(after)).featureId;
      const feature = yield* complete(added);
      fresh.add(featureId);
      operations.push({ _tag: "add-feature", feature, afterFeatureId });
      order.splice(afterFeatureId === null ? 0 : order.indexOf(afterFeatureId) + 1, 0, featureId);
    } else if (edit.action === "update") {
      const before = yield* existing(edit.featureId);
      const merged = mergeFeature(before, edit.changes);
      if (Result.isFailure(merged)) return yield* invalid(`${merged.failure} Nothing was saved.`);
      const next = withoutOutdated(before, yield* decodeFeature(merged.success));
      // Agents read the name as people do. Written back like that, it is no new one.
      const name = next.name === shownName(before) ? before.name : next.name;
      const feature = yield* complete({ ...next, name }, before);
      operations.push({ _tag: "update-feature", feature });
    } else if (edit.action === "replace") {
      const before = yield* existing(edit.featureId);
      const feature = yield* complete(yield* decodeFeature(edit.feature), before);
      operations.push({ _tag: "update-feature", feature });
    } else {
      const { featureId } = yield* existing(edit.featureId);
      current.delete(featureId);
      fresh.delete(featureId);
      operations.push({ _tag: "delete-feature", featureId });
      order.splice(order.indexOf(featureId), 1);
    }
  }
  // Only now, because a later edit of the same call may change, finish or delete a sketch.
  const held = new Set<string>();
  for (const featureId of fresh) {
    const at = operations.findLastIndex(
      (one) => one._tag !== "delete-feature" && one.feature.featureId === featureId,
    );
    const last = operations[at];
    if (last === undefined || last._tag === "delete-feature") continue;
    const feature = withObviousConstraints(last.feature);
    if (feature === last.feature) continue;
    operations[at] = { ...last, feature };
    held.add(featureId);
  }
  const earlierDeletion = draft.operations.some((op) => {
    if (op._tag === "delete-feature" || op.feature.featureType !== "deleteBodies") return false;
    const active = current.get(op.feature.featureId);
    return active?.featureType === "deleteBodies" && !active.suppressed;
  });
  // Inspect the final definitions, including changes of type or query.
  // A later edit in this call can suppress or remove the deletion.
  const touched = new Set(
    operations.flatMap((op) => (op._tag === "delete-feature" ? [] : [op.feature.featureId])),
  );
  const handwritten = [...current.values()].flatMap((feature) => {
    if (generated || !touched.has(feature.featureId) || feature.featureType !== "deleteBodies")
      return [];
    const kind = deletionKind(draft.workingFeatures, feature);
    return kind && kind !== "generated" ? [{ feature, kind }] : [];
  });
  const customEdit = [...current.values()].some((f) => {
    if (!touched.has(f.featureId) || f.suppressed || !custom(f)) return false;
    const old = draft.workingFeatures.find((before) => before.featureId === f.featureId);
    return (
      !old || old.suppressed || old.featureType !== f.featureType || old.namespace !== f.namespace
    );
  });
  return { operations, held, sizes, earlierDeletion, handwritten, customEdit };
});

/** Only changing an assigned value gets the longer local window. Renaming,
 * suppressing or changing the type of the same feature is an ordinary edit. */
function assignedSize(before: OnshapeFeature, after: OnshapeFeature) {
  if (before.featureType !== "assignVariable" || sameJson(before, after)) return null;
  const inputs = inputsOf(before.parameters);
  const name = inputs.get("name")?.value;
  if (typeof name !== "string" || !Array.isArray(after.parameters)) return null;
  const parameters = after.parameters.map((input: Schema.Json) => {
    if (
      !isObject(input) ||
      typeof input.parameterId !== "string" ||
      !/^(length|angle|number|any)Value$/.test(input.parameterId)
    )
      return input;
    const old = inputs.get(input.parameterId);
    if (!old) return input;
    const { expression: _expression, value: _value, ...rest } = input;
    const { expression: _, value: _oldValue, ...oldRest } = old;
    return sameJson(rest, oldRest) ? old : input;
  });
  return sameJson(before, { ...after, parameters }) ? name : null;
}

/** A syntax error can stop the parser before a self-reference. Ignore quoted text only. */
function selfReference({ name, expression }: CadVariableChange, before: string) {
  const unquoted = expression.replace(/"(?:[^"\\]|\\.)*"/g, " ");
  for (const [, used] of unquoted.matchAll(VARIABLE_REFERENCE)) {
    if (used !== name) continue;
    const current = JSON.stringify(clip(before));
    const shortened = before.length > MAX_TEXT ? " (shortened)" : "";
    return `#${name} cannot refer to itself. Its current expression is ${current}${shortened}. Write the new value or an expression using other sizes. Nothing was saved.`;
  }
}

/** The draft's new values for Variable Studios with the agent's, or undefined when it sets none. */
const valuesFor = Effect.fn("CadToolkit.valuesFor")(function* (
  { variableStudios, variableChanges, revision }: CadDraft,
  requestedRevision: number,
  edits: ReadonlyArray<CadEdit>,
) {
  const values = new Map(
    variableChanges.map((change): [string, CadVariableChange] => [
      `${change.elementId} ${change.name}`,
      change,
    ]),
  );
  const shared: EditedSize[] = [];
  const pending = new Map<string, { change: CadVariableChange; before: string }>();
  const wanted = edits.flatMap((edit) => (edit.action === "set_variable" ? [edit] : []));
  for (const { table, name: written, expression: raw } of wanted) {
    const expression = fromBrief(raw);
    const name = written.replace(/^#/, "");
    const named = variableStudios.filter((one) =>
      table === undefined
        ? one.variables.some((v) => v.name === name)
        : one.elementId === table || one.name === fromBrief(table),
    );
    const [studio] = named;
    if (studio === undefined || named.length > 1)
      return yield* invalid(
        [
          named.length > 1
            ? `${named.length} Variable Studios are called "${table}". Use the id. Nothing was saved.`
            : `The part uses no Variable Studio "${table}" that can be changed from here. Nothing was saved.`,
          firstFew(
            (named.length > 1 ? named : variableStudios).map(
              (one) => `"${one.name}" (${one.elementId})`,
            ),
            MAX_NAMED,
          ),
        ].join("\n"),
      );
    const row = studio.variables.find((one) => one.name === name);
    if (!row)
      return yield* invalid(
        `Variable Studio "${studio.name}" has no #${name}. It has ${firstFew(
          studio.variables.map((one) => `#${one.name}`),
          MAX_NAMED,
        )}. Find one with the search of cad_read. New ones can only be made in Onshape. Nothing was saved.`,
      );
    if (expression.trim() === "")
      return yield* invalid(`#${name} needs an expression. Nothing was saved.`);
    const { elementId } = studio;
    shared.push({ name, elementId });
    const key = `${elementId} ${name}`;
    pending.set(key, {
      change: { elementId, name, expression },
      before: values.get(key)?.expression ?? row.expression,
    });
  }
  // Across a Send, report the current draft but submit only the requested rows.
  // The mirror carries any other edits forward under the copy lock.
  if (requestedRevision !== revision) values.clear();
  // Only the last edit of a row is saved. Its formula replaces the previous
  // one, so a reference to this row cannot mean its previous value.
  for (const [key, { change, before }] of pending) {
    const problem = selfReference(change, before);
    if (problem) return yield* invalid(problem);
    values.set(key, change);
  }
  return { variableChanges: wanted.length === 0 ? undefined : [...values.values()], shared };
});

// Only this call's edits are pending. A single check samples the latest
// drawing without waiting for it or starting another rebuild.
const pendingDrawing = (draft: CadDraft, operations: readonly CadOperation[]) => {
  const touched = new Set(
    operations.flatMap((op) => (op._tag === "delete-feature" ? [] : [op.feature.featureId])),
  );
  const names = draft.workingFeatures
    .filter((f) => touched.has(f.featureId) && !f.suppressed && custom(f))
    .map((f) => `"${shownName(f)}"`);
  return [
    ...(names.length
      ? [`Custom features not yet verified in the picture: ${firstFew(names, 3)}.`]
      : []),
    "Call cad_check once before answering. If the drawing is still pending, describe only the saved edits.",
  ];
};

/** What cad_edit just listed as changed, by the agent's session, so that its next check need not repeat it. */
interface Told {
  readonly revision: number;
  readonly changes: ReadonlyArray<string>;
}

/** Adds what the user wrote before the context was shortened, if this agent has not got it with a message. */
const withUserWords = Effect.fn("CadToolkit.withUserWords")(function* <A extends object, E, R>(
  answering: Effect.Effect<A, E, R>,
) {
  const answer = yield* answering;
  const words = yield* UserWords.UserWords;
  const userSaid = yield* words
    .within(yield* threadId)
    .pipe(Effect.timeoutOrElse({ duration: 100, orElse: () => Effect.succeed(null) }));
  return userSaid === null ? answer : { ...answer, userSaid };
});

const handlersWith = (
  told: Map<string, Told>,
): McpToolAccess.Handlers<Toolkit.Tools<typeof CadToolkit>> => ({
  cad_start: McpToolAccess.actsAsCaller(() =>
    Effect.gen(function* () {
      const mirror = yield* CadMirror.CadMirror;
      return yield* mirror
        .startPart({ threadId: yield* threadId }, "agent")
        .pipe(
          Effect.mapError((error) =>
            error._tag === "CadRequestError" && error.reason === "draft-has-edits"
              ? invalid(
                  "The draft already has a part. Use cad_read to inspect it or name an assembly part. Nothing changed.",
                )
              : toFailure(error),
          ),
        );
    }),
  ),
  cad_read: McpToolAccess.reads(({ part, variable, featureId, search, cursor = 0 }) =>
    Effect.gen(function* () {
      const id = yield* threadId;
      if (variable !== undefined) {
        if (part !== undefined || featureId !== undefined)
          return yield* invalid("Read a shared size or a part, one at a time.");
        const assembly = yield* readSizes(id, variable, cursor);
        if (assembly) {
          const { draft, ...sizes } = assembly;
          return { ...sizes, ...(yield* lastSend(id, draft)) };
        }
      }
      const { early, lag } = yield* settled;
      const named = part === undefined ? null : yield* inspectPart(id, part);
      const remote = named && "features" in named ? named : null;
      const draft = remote
        ? null
        : (named?.draft ??
          (yield* (yield* CadMirror.CadMirror)
            .readDraft({ threadId: id, withRestore: true })
            .pipe(Effect.mapError(toFailure))));
      const undo =
        draft && "restore" in draft && typeof draft.restore === "number"
          ? { restore: draft.restore }
          : {};
      const revision = named?.revision ?? draft!.revision;
      const workingFeatures = remote?.features ?? draft!.workingFeatures;
      const manifest = draft?.manifest;
      const sent = yield* lastSend(id, draft, named?.tabs);
      const warnings = [
        named?.about,
        ...(draft
          ? [early, lag?.words, draft.workingFilesProblem, yield* goingBack(draft.revision)]
          : ["Shared sizes are listed separately by cad_read with variable."]),
      ].flatMap((one) => one ?? []);
      if (featureId !== undefined) {
        const feature = workingFeatures.find((candidate) => candidate.featureId === featureId);
        const why = warnings.join(" ");
        if (feature === undefined)
          return yield* invalid(`The draft has no feature ${featureId}. ${why}`.trim());
        return {
          revision,
          ...undo,
          ...sent,
          ...featurePage(feature, cursor),
          usedBy: bounded(usersOf(workingFeatures, feature).map(nameOf)),
          ...(why === "" ? {} : { warning: why }),
        };
      }

      const changed = new Map(
        (draft?.operations ?? []).flatMap((operation) =>
          operation._tag === "delete-feature"
            ? []
            : [
                [
                  operation.feature.featureId,
                  operation._tag === "add-feature" ? "added in this draft" : "edited in this draft",
                ] as const,
              ],
        ),
      );
      const wanted = (variable ?? search)?.toLowerCase() ?? "";
      const lines = workingFeatures.flatMap((feature, index) => {
        const { name, featureType } = feature;
        const change = changed.get(feature.featureId);
        return [name, shownName(feature), featureType, feature.featureId].some((text) =>
          text.toLowerCase().includes(wanted),
        )
          ? [featureLine(feature, index, change === undefined ? [] : [change])]
          : [];
      });
      const end = cursor + FEATURES_PER_PAGE;
      const page = lines.slice(cursor, end);
      const variables =
        draft && cursor === 0 ? variableLines(draft, wanted, MAX_LINES, page, MAX_TEXT) : [];
      const failed = workingFeatures.filter(
        (feature) => (remote ?? manifest)?.featureStatuses[feature.featureId] === "ERROR",
      );
      return {
        revision,
        ...undo,
        ...sent,
        partStudio: remote
          ? "Source tab, " +
            workingFeatures.length +
            " features. Pass part and this revision to cad_edit."
          : !manifest
            ? `New part, ${workingFeatures.length} features, only on this computer and not in Onshape yet`
            : `${manifest.name}, ${workingFeatures.length} features, synced ${manifest.syncedAt}, element ${manifest.source.elementId}, microversion ${manifest.source.microversionId}`,
        features: page.map(({ text }) => clip(text)),
        ...(draft && cursor === 0 && (wanted === "" || variables.length > 0)
          ? { variables: bounded(variables) }
          : {}),
        failedInOnshape: bounded(failed.map(nameOf)),
        nextCursor: end < lines.length ? end : null,
        ...(warnings.length === 0 ? {} : { warning: warnings.join(" ") }),
      };
    }).pipe(withUserWords),
  ),
  cad_edit: McpToolAccess.actsAsCaller(
    ({ revision: asked, part, edits: written, steps, restore }) =>
      Effect.gen(function* () {
        const startedAt = yield* Clock.currentTimeMillis;
        const mirror = yield* CadMirror.CadMirror;
        const thread = yield* threadId;
        const left = (byMs: number) =>
          Effect.map(Clock.currentTimeMillis, (now) => Math.max(0, byMs - (now - startedAt)));
        if (restore !== undefined) {
          if (written || steps !== undefined || part !== undefined || typeof asked !== "number")
            return yield* invalid(
              "Use restore alone with the answer’s final draft revision. Nothing was saved.",
            );
          const saved = yield* mirror
            .updateDraft({ threadId: thread, revision: asked, operations: [] }, "agent", {
              restoreAnswer: restore,
            })
            .pipe(
              Effect.catch((error) => {
                if (error._tag === "CadRequestError") {
                  if (error.reason === "draft-changed")
                    return Effect.fail(
                      invalid(
                        "The draft changed since that answer. Ask the user which edits to keep. Nothing was saved.",
                      ),
                    );
                  if (error.reason === "nothing-to-apply")
                    return Effect.fail(
                      invalid(
                        "This part already matches that revision. Ask the user which change to undo. Nothing was saved.",
                      ),
                    );
                  if (error.reason === "draft-has-edits")
                    return Effect.fail(
                      invalid(
                        "That revision cannot undo one answer here. It may include newer work, changes in another part or missing history. Ask the user what to undo. Nothing was saved.",
                      ),
                    );
                  if (error.reason === "unknown-version")
                    return Effect.fail(
                      invalid(
                        "That revision is outside the saved history of this part. Check the number with cad_read. After sync, Send or a long answer, ask the user before changing anything. Nothing was saved.",
                      ),
                    );
                }
                return refusal(error);
              }),
              Effect.tap(scheduleCheck(thread)),
            );
          return {
            revision: saved.revision,
            changes: [
              `Restored the draft before that answer (revision ${restore}). Assembly placements, if any, stay in place.`,
            ],
            problems: [],
          };
        }
        if ((steps === undefined) === (written === undefined))
          return yield* invalid("Send either steps or edits. Nothing was saved.");
        const body = typeof asked === "number" && steps?.trim() === "delete" ? part : undefined;
        const { revision, tables, selected } =
          typeof asked === "number" && (part === undefined || body !== undefined)
            ? { revision: asked, tables: undefined, selected: undefined }
            : yield* selectForEdit(thread, asked, part, written ?? []).pipe(
                Effect.timeoutOrElse({
                  duration: "38 seconds",
                  orElse: () =>
                    Effect.fail(
                      invalid("Reading that part took too long. No edit was saved. Read it again."),
                    ),
                }),
              );
        // Saves nothing, so it can be left behind.
        const preparing = Effect.gen(function* () {
          if (body !== undefined) yield* studioOnly(thread);
          // Shared sizes never wait for bodies. Use the draft just verified by selection,
          // check lag once before saving, and let updateDraft recheck the revision under lock.
          const lag = tables ? null : yield* partLag;
          const draft = tables && selected ? selected : yield* readDraft;
          // Only shared sizes can cross our own merge. The copy lock checks
          // that handoff. Never resolve stale feature ids against a newer list.
          if (
            draft.revision !== revision &&
            !(
              written?.every((edit) => edit.action === "set_variable") &&
              mirror.sizesBeforeSend(thread, draft.revision)?.before === revision
            )
          )
            return yield* refusal(new CadRequestError({ reason: "draft-changed" }));
          const read =
            body !== undefined
              ? Result.succeed([{ action: "deletePart", part: body }] as const)
              : steps === undefined
                ? Result.succeed(written ?? [])
                : readSteps(
                    steps,
                    draft.workingFeatures,
                    (features, counts) => lengthsBefore(draft, features, counts),
                    draft,
                  );
          if (Result.isFailure(read)) return yield* invalid(`${read.failure} Nothing was saved.`);
          const requested = read.success.filter((one) => one.action === "set_variable");
          const { variableChanges, shared } = yield* valuesFor(
            draft,
            revision,
            tables ? requested.map((edit, i) => ({ ...edit, table: tables[i]! })) : requested,
          );
          const resolved = yield* resolveDeletions(thread, draft, read.success, variableChanges);
          const { operations, held, sizes, earlierDeletion, handwritten, customEdit } =
            yield* operationsFor(draft, resolved.edits, resolved.notes.length > 0);
          const edits = resolved.edits.flatMap((one) => (one.action === "replace" ? [] : [one]));
          const drawing = yield* CadPlacedDrawing.CadPlacedDrawing;
          const isOnlyNames = read.success.every(({ action }) => action === "set_part");
          const { meant, refused, bodies } = yield* partsMeant(
            draft,
            operations,
            edits,
            // Without them no part can be named, which the answer says. Only the names wait for them, so they
            // leave the features their time.
            Effect.gen(function* () {
              const looking = drawing
                .bodiesAt({ threadId: thread, draftRevision: draft.revision })
                .pipe(Effect.orElseSucceed(() => []));
              const byMs = isOnlyNames ? BODIES_BY_MS.alone : BODIES_BY_MS.withFeatures;
              return (yield* inTime(looking, yield* left(byMs))) ?? [];
            }),
          );
          const applied = isOnlyNames ? looksWith(draft, meant, bodies) : null;
          const first = refused[0] ?? applied?.refused[0];
          // Features and sizes are never lost over a name. Alone, it is refused like any other edit.
          if (first !== undefined && isOnlyNames)
            return yield* invalid(`${first.why} Nothing was saved.`);
          // Looking for the bodies can take long, and the robot can have been synced meanwhile.
          const late = (yield* partLag) ?? lag;
          const looks = applied?.looks ?? null;
          const sizeOnly = sizes.length + shared.length === read.success.length;
          return {
            draft,
            deletionNotes: resolved.notes,
            handwritten,
            customEdit,
            deletionWarning:
              resolved.warning ??
              (earlierDeletion &&
              (shared.length ||
                operations.some(
                  (op) => op._tag === "delete-feature" || op.feature.featureType !== "deleteBodies",
                ))
                ? "These edits can change an earlier deletion. The wrong part may be gone. Tell the user."
                : undefined),
            operations,
            held,
            sizeOnly,
            shared,
            sizes:
              part === undefined && typeof asked === "number" && sizeOnly
                ? [...sizes, ...shared]
                : [],
            variableChanges,
            meant,
            refused,
            late,
            looks,
            bodies,
          };
        });
        const ready = yield* inTime(preparing, yield* left(PREPARED_BY_MS));
        if (ready === null)
          return yield* invalid(
            "Reading the draft, its shape or the assembly takes very long now. Nothing was saved. Try again.",
          );
        const { operations, held, variableChanges, meant, refused, late, looks, bodies } = ready;
        // This edit may be the first tool call since Onshape rejected the preceding draft.
        const batches = yield* CadBatches.CadBatches;
        const caller = (yield* McpInvocationContext.McpInvocationContext).thread;
        const verdict = yield* currentVerdict(batches, caller);
        const local = yield* CadLocalRebuilds.CadLocalRebuilds;
        const previous = yield* local.current({ threadId: thread });
        const drawn = yield* inTime(
          mirror
            .updateDraft(
              {
                threadId: thread,
                revision,
                operations,
                ...(variableChanges && { variableChanges }),
                ...(looks && { partLooks: looks }),
              },
              "agent",
            )
            .pipe(Effect.catch(refusal), Effect.tap(scheduleCheck(thread))),
          yield* left(ANSWERED_BY_MS),
        );
        if (drawn === null)
          return yield* invalid(
            "Saving takes very long on this computer, and nobody knows yet whether this edit is saved. Use cad_read before you send it again.",
          );
        // The edit is saved, so nothing after this may look like a failed edit, not even a defect.
        const localBy = Math.min(
          ANSWERED_BY_MS,
          (yield* Clock.currentTimeMillis) -
            startedAt +
            (ready.sizes.length ? SIZE_RESULT_MS : LOCAL_RESULT_MS),
        );
        const notices = previewNotice(
          caller,
          (yield* currentVerdict(batches, caller, revision)) ?? verdict,
          revision,
        );
        notices.push(...sketchNotice(caller, previous.result, ready.draft, true));
        let savedRevision = drawn.revision;
        // Timeouts and interrupted builds have no evidence for a handwritten pick.
        let unverified = ready.handwritten;
        const customWarning = ready.customEdit
          ? "Weaver can’t check whether this custom feature removes parts."
          : undefined;
        let pending = false;
        const pickWarning = ready.handwritten.some(({ kind }) => kind === "handwritten")
          ? "A later size change can change which part is deleted."
          : undefined;
        return yield* Effect.gen(function* () {
          // The preceding build can finish during this save. Sample it again before
          // naming or rebuilding starts work on the new revision.
          const prior =
            previous.rebuilding === null && previous.result?.draftRevision === ready.draft.revision
              ? previous
              : yield* local.current({ threadId: thread });
          const finished = prior.rebuilding === null ? prior.result : null;
          const named =
            looks !== null || meant.length === 0
              ? { ...drawn, refused: [], bodies: looks === null ? [] : bodies, isUnsure: false }
              : yield* nameAfter(thread, drawn.revision, operations, meant, {
                  forShape: yield* left(localBy),
                  forAll: yield* left(ANSWERED_BY_MS),
                });
          savedRevision = named.revision;
          const allRefused = [...refused, ...named.refused];
          const notNamed = bounded(notNamedLines(allRefused));
          const after = yield* inTime(
            readDraft.pipe(Effect.orElseSucceed(() => null)),
            Math.max(100, yield* left(localBy)),
          );
          if (named.isUnsure)
            return {
              // The last one that is sure. A later one may hold somebody else's edits.
              revision: named.revision,
              changes: [],
              problems: [],
              ...(notNamed.length > 0 && { notNamed }),
              warning:
                "The features are saved. Saving the names takes very long, and nobody knows yet whether they are set.",
            };
          if (after?.revision !== named.revision)
            return {
              revision: named.revision,
              changes: bounded(ready.deletionNotes),
              problems: [],
              ...(notNamed.length > 0 && { notNamed }),
              warning: `Saved, but ${
                after === null
                  ? "the draft could not be read again"
                  : "the draft changed again right after"
              }.`,
            };
          notices.push(
            ...(yield* changedParts(
              caller,
              local,
              finished,
              ready.draft,
              Math.min(250, yield* left(localBy)),
              true,
            )),
          );
          trackEdit(caller, local, finished, ready.draft, after);
          const checkSaved = (files?: string | null) => {
            const checked = checkDraft(after, ready.shared);
            const warning = [
              late?.words,
              ...checked.warnings,
              ...bounded(pairedDimensions(after, operations)),
              files,
            ]
              .filter(Boolean)
              .join(" ");
            return { problems: boundedProblems(checked.problems), warning };
          };
          // An assembly revision without a named part can only set shared sizes. The panel
          // follows the saved revision and builds its preview independently.
          if (tables && selected) {
            const { problems, warning } = checkSaved(after.workingFilesProblem);
            return {
              revision: after.revision,
              changes: bounded(sizeChangeLines(after, selected.variableChanges)),
              problems,
              rebuilt: [
                "Saved in the draft. The panel previews separately.",
                ...(!warning && problems.length === 0 && notices.length === 0
                  ? [
                      "Answer now without further reads or views. Give the old and new values without variable names.",
                    ]
                  : []),
              ],
              ...(warning && { warning }),
            };
          }
          const {
            lines: rebuilt,
            result,
            timedOut,
          } = yield* rebuildDraft(thread, after, yield* left(localBy));
          pending = !!timedOut;
          if (result)
            unverified = unverified.filter(({ feature, kind }) => {
              if (kind !== "maker") return true;
              const { featureId } = feature;
              const row = result.coverage?.features.find((f) => f.featureId === featureId);
              return row
                ? !row.drawn || row.unchecked
                : !!result.stop ||
                    !result.features.some((f) => f.featureId === featureId && f.status === "OK");
            });
          const drawing = yield* CadPlacedDrawing.CadPlacedDrawing;
          const made =
            result &&
            (yield* inTime(
              drawing.bodiesIn({ threadId: thread, result }).pipe(Effect.orElseSucceed(() => null)),
              yield* left(localBy),
            ));
          const changed = yield* changedParts(caller, local, result, after, yield* left(localBy));
          const isOnlyNames = looks !== null;
          // Names alone can be for parts as Onshape had them, which are not what came of this edit.
          const cameOut = made ?? (isOnlyNames ? [] : named.bodies);
          const seen = isOnlyNames ? named.bodies : cameOut;
          const { parts, lost } = partLines(after, cameOut, made !== null);
          const changes = bounded([
            ...ready.deletionNotes,
            ...lookLines(after, seen),
            ...changeLines(after),
          ]);
          told.set(yield* session, { revision: named.revision, changes });
          const sketches = [
            heldSketches(held, after.workingFeatures),
            looseSketches(operations, after.workingFeatures),
          ].flatMap((line) => (line === null ? [] : [clip(line)]));
          const stillNotNamed = allRefused.filter((one) => !isSetAlready(after, seen, one));
          notices.push(...sketchNotice(caller, result, after));
          const { problems, warning } = checkSaved();
          return {
            revision: named.revision,
            changes,
            problems,
            rebuilt: bounded([
              ...(result && named.revision === result.draftRevision
                ? drawingNotice(caller, result, "edit")
                : []),
              // There is a shape, so nobody may take an empty list for a draft without parts.
              ...(result !== null && result.modelId !== null && !made?.length
                ? ["Which parts came out could not be seen now."]
                : []),
              ...rebuilt.slice(0, 1),
              // Keep the first copy of a warning. Its later occurrence
              // can fall beyond the limit after a long feature list.
              ...changed.filter((line) => line !== rebuilt[0]),
              ...(timedOut && ready.sizes.length ? sizeUsers(after, ready.sizes) : []),
              ...(timedOut && !ready.sizeOnly ? pendingDrawing(after, operations) : []),
              ...rebuilt.slice(1).filter((line) => !changed.includes(line)),
            ]),
            parts: bounded([
              // Without any, nobody knows where the names go.
              ...(cameOut.length === 0 ? [] : lost),
              ...parts.slice(0, MAX_PARTS_TOLD),
              ...(parts.length > MAX_PARTS_TOLD
                ? [`${parts.length - MAX_PARTS_TOLD} more parts.`]
                : []),
            ]),
            ...(stillNotNamed.length > 0 && { notNamed: bounded(notNamedLines(stillNotNamed)) }),
            ...(sketches.length > 0 && { sketches: sketches.join(" ") }),
            ...(warning && { warning }),
          };
        }).pipe(
          Effect.catchDefect((defect) =>
            Effect.logWarning("Could not tell what an edit came to.", { defect }).pipe(
              Effect.as({
                revision: savedRevision,
                changes: bounded(ready.deletionNotes),
                problems: [],
                warning:
                  "Saved, but this computer could not look at what came of it, and names of parts may not be set.",
              }),
            ),
          ),
          Effect.map((answer) => ({
            ...answer,
            ...(drawn.restore !== undefined && { restore: drawn.restore }),
            ...(notices.length && { preview: notices }),
            ...((ready.deletionWarning || pickWarning || customWarning || unverified.length) && {
              warning: [
                ready.deletionWarning,
                pickWarning,
                customWarning,
                unverified.length
                  ? `Saved ${firstFew(
                      unverified.map(({ feature: f }) => "“" + clip(shownName(f)) + "”"),
                      3,
                    )}. ${pending ? "Deletion not checked yet." : "The deletion couldn’t be checked. The wrong part may be gone. Tell the user."}`
                  : undefined,
                answer.warning,
              ]
                .filter(Boolean)
                .join(" "),
            }),
          })),
        );
      }).pipe(withUserWords),
    // From the first moment, because agents ask for the result in the same one.
    (call) =>
      Effect.gen(function* () {
        const mirror = yield* CadMirror.CadMirror;
        return yield* mirror.inSteps(yield* threadId, call);
      }),
  ),
  cad_check: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const id = yield* threadId;
      const { early, lag } = yield* settled.pipe(
        Effect.timeoutOrElse({
          duration: 200,
          orElse: () =>
            Effect.succeed({
              early:
                "An edit or assembly update may still be in progress. This snapshot can predate it.",
              lag: null,
            }),
        }),
      );
      const draft = yield* inTime(readDraft, 250);
      if (!draft) return yield* invalid("The local draft is busy. No snapshot is available.");
      const { problems, withoutRules, untraceable } = checkDraft(draft);
      const { lines: rebuilt, result } = yield* rebuildDraft(id, draft);
      const drawing = yield* CadPlacedDrawing.CadPlacedDrawing;
      const modelId = result?.partly?.modelId ?? result?.modelId ?? null;
      const includeSynced =
        !draft.operations.length && !draft.variableChanges.length && !draft.partLooks?.length;
      const bodies =
        result === null
          ? []
          : ((yield* inTime(
              drawing
                .bodiesIn({
                  threadId: id,
                  result: { draftRevision: result.draftRevision, stop: result.stop, modelId },
                  includeSynced,
                })
                .pipe(Effect.orElseSucceed(() => [])),
              100,
            )) ?? []);
      const { parts, lost } = result?.partly
        ? { parts: partialPartLines(bodies, result.partly), lost: [] }
        : partLines(draft, bodies, modelId !== null);
      const notChecked = [
        ...(result?.partly && bodies.length ? ["Sizes measure the local drawing only."] : []),
        ...(result?.partly?.missesParts
          ? [
              result.coverage?.sizes.some((size) => !size.drawn && size.uncertainParts?.length)
                ? "The drawing may be incomplete."
                : "Some parts are missing from the drawing.",
            ]
          : []),
        ...(early === null ? [] : [early]),
        ...(lag === null ? [] : [lag.words]),
        ...(problems.length > MAX_LINES
          ? [`${problems.length - MAX_LINES} more problems are not shown. Fix these first.`]
          : []),
        ...(draft.workingFilesProblem === null ? [] : [draft.workingFilesProblem]),
        ...(withoutRules.length === 0
          ? []
          : [
              `Required inputs of ${bounded(withoutRules.map(nameOf)).join(", ")}: no rules for this feature type. Make sure featureType is spelled as Onshape does.`,
            ]),
        ...(untraceable.length === 0
          ? []
          : [
              `Some picks in these do not say which feature they are of, so they could not be checked: ${bounded(untraceable.map(nameOf)).join(", ")}.`,
            ]),
      ];
      const changes = bounded([...lookLines(draft, bodies), ...changeLines(draft)]);
      const caller = (yield* McpInvocationContext.McpInvocationContext).thread;
      const asked = caller.providerSessionId;
      const isTold =
        changes.length > 0 &&
        Equal.equals<Told | undefined, Told>(told.get(asked), {
          revision: draft.revision,
          changes,
        });
      // Once, because later the agent may have lost the list.
      told.delete(asked);
      return {
        ...((yield* inTime(lastSend(id, draft), 100)) ?? {
          sent: ["Last Send status unknown. Do not send again."],
        }),
        revision: draft.revision,
        changes: isTold ? ["As cad_edit just listed them."] : changes,
        problems: boundedProblems(problems),
        rebuilt: bounded([...(result ? drawingNotice(caller, result, "check") : []), ...rebuilt]),
        // Without any, nobody knows where the names go.
        parts: bounded(bodies.length === 0 ? [] : [...lost, ...parts]),
        ...(notChecked.length > 0 && { notChecked }),
      };
    }).pipe(withUserWords),
  ),
  cad_milestone: McpToolAccess.actsAsCaller(({ revision, name }) =>
    Effect.gen(function* () {
      const mirror = yield* CadMirror.CadMirror;
      // Edits in the working file that the draft refused are not in the milestone either.
      const { workingFilesProblem } = yield* readDraft;
      const { featureCount } = yield* mirror
        .saveMilestone({ threadId: yield* threadId, revision, name }, "agent")
        .pipe(Effect.catch(refusal));
      return {
        saved: name,
        features: featureCount,
        ...(workingFilesProblem === null ? {} : { warning: workingFilesProblem }),
      };
    }),
  ),
});

export const layer = McpToolAccess.toLayer(
  CadToolkit,
  Effect.sync(() => handlersWith(new Map())),
);
