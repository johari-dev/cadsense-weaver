import type {
  CadDraft,
  CadDraftCause,
  CadDrawingCoverage,
  CadModelBase,
  CadDraftVerdict,
  CadLocalResult,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as CadBatches from "../../../cad/batch/CadBatches.ts";
import type * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import { warningLines } from "../../../cad/local/drawingWarnings.ts";
import type * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import type { McpThreadCaller } from "../../McpInvocationContext.ts";
import { sameJson } from "../../../cad/mirror/featureList.ts";
import { partChangeLines } from "./partChanges.ts";
import { inTime } from "./inTime.ts";
import { matchesDraft } from "./rebuilt.ts";

export const currentVerdict = (
  batches: CadBatches.CadBatches["Service"],
  caller: McpThreadCaller,
  draftRevision?: number,
) =>
  inTime(
    batches
      .currentVerdict({
        threadId: caller.threadId,
        ...(draftRevision === undefined ? {} : { draftRevision }),
      })
      .pipe(Effect.catchDefect(() => Effect.succeed(null))),
    100,
  );

/** Schedule inside the save fiber so a late disk write still gets checked. */
export const scheduleCheck =
  (threadId: ThreadId) =>
  ({ revision }: { readonly revision: number }) =>
    Effect.flatMap(CadBatches.CadBatches, (batches) =>
      batches.checkDraft({ threadId, draftRevision: revision }),
    ).pipe(
      Effect.catchDefect((defect) =>
        Effect.logWarning("Could not schedule the background draft check.", { defect }),
      ),
    );

// The registry keeps this caller for the lifetime of its credential, across all CAD tools.
const delivered = new WeakMap<McpThreadCaller, { revision: number; causes: Set<string> }>();

const seenFor = (caller: McpThreadCaller, revision: number) => {
  const seen = delivered.get(caller);
  if (seen && seen.revision > revision) return null;
  if (seen?.revision === revision) return seen.causes;
  const causes = new Set<string>();
  delivered.set(caller, { revision, causes });
  return causes;
};

/** A later view may add an overlap to a split already reported by the edit. */
export const drawingNotice = (
  caller: McpThreadCaller,
  result: CadLocalResult,
  mode: "edit" | "view" | "check",
) => {
  const seen = seenFor(caller, result.draftRevision);
  return seen ? warningLines(result, mode, seen) : [];
};

const mm = (value: number) => `${value > 0 ? "+" : ""}${Number((value * 1000).toPrecision(5))}`;

/** These are solved sketch coordinates, independent of any Onshape refusal. */
export const sketchNotice = (
  caller: McpThreadCaller,
  result: CadLocalResult | null,
  draft: CadDraft,
  beforeEdit = false,
) => {
  const moves = result?.partly?.sketchMoves;
  if (!result || !moves?.length || !matchesDraft(result, draft)) return [];
  const seen = seenFor(caller, draft.revision);
  if (!seen || seen.has("sketchMoves")) return [];
  const groups = new Map<string, { feature: string; points: Set<string>; change: string }>();
  const hints = new Set<string>();
  for (const { featureId, entityId, drawn, solved } of moves) {
    for (const axis of [0, 1] as const) {
      if (mm(drawn[axis]) === mm(solved[axis])) continue;
      const change = `${axis === 0 ? "x" : "y"} ${mm(drawn[axis])} to ${mm(solved[axis])} mm`;
      const key = `${featureId}/${change}`;
      const group = groups.get(key) ?? { feature: featureId, points: new Set<string>(), change };
      group.points.add(entityId);
      groups.set(key, group);
      // The fixed end can be another point, away from the origin.
      if (drawn[axis] * solved[axis] >= 0 || Math.abs(drawn[axis] + solved[axis]) > 1e-7) continue;
      const negative = drawn[axis] < 0;
      const side =
        axis === 0 ? (negative ? "on the left" : "on the right") : negative ? "below" : "above";
      const order = negative
        ? "the point first and the origin second"
        : "the origin first and the point second";
      hints.add(
        `To put the point ${side} with a positive ALIGNED distance from the origin, name ${order}.`,
      );
    }
  }
  if (!groups.size) return [];
  seen.add("sketchMoves");
  return [
    `Check the sketch dimensions in draft revision ${draft.revision}${beforeEdit ? " before this edit" : ""}.`,
    ...Array.from(groups.values())
      .slice(0, 12)
      .map(({ feature, points, change }) =>
        `In ${feature} the dimensions put ${[...points].join(", ")} on the opposite side from where you drew them (${change}).`.slice(
          0,
          500,
        ),
      ),
    ...(groups.size > 12 ? [`${groups.size - 12} more sketch movements.`] : []),
    ...hints,
    "Features that depend on these sketches are not drawn until the dimensions are corrected.",
  ];
};

type Drawing = {
  model: string | CadModelBase | null;
  made: NonNullable<CadLocalResult["partly"]>["made"];
  doubtful: NonNullable<CadLocalResult["partly"]>["doubtful"];
  sizes: CadDrawingCoverage["sizes"];
  incomplete: boolean;
  unchecked?: boolean;
};

const drawingOf = (
  draft: CadDraft,
  result: CadLocalResult | null,
  local: CadLocalRebuilds.CadLocalRebuilds["Service"],
): Drawing | null => {
  if (!result || !matchesDraft(result, draft) || result.referencePending) return null;
  const { partly, coverage } = result;
  if (partly ? local.isBlocked(partly) : result.stop) return null;
  return {
    model: partly?.modelId ?? result.modelId,
    made: partly?.made ?? [],
    doubtful: partly?.doubtful ?? [],
    sizes: coverage?.sizes ?? [],
    unchecked: !!coverage?.features.some((f) => f.unchecked),
    incomplete: !!(
      partly?.missesParts ||
      partly?.leftOut.length ||
      coverage?.features.some((f) => !f.drawn) ||
      coverage?.sizes.some((s) => !s.drawn) ||
      coverage?.looks?.some((l) => !l.drawn)
    ),
  };
};

const pending = new WeakMap<McpThreadCaller, { revision: number; before: Drawing }>();

export function trackEdit(
  caller: McpThreadCaller,
  local: CadLocalRebuilds.CadLocalRebuilds["Service"],
  previous: CadLocalResult | null,
  draft: CadDraft,
  after: CadDraft,
) {
  pending.delete(caller);
  if (
    draft.historySince !== after.historySince ||
    !sameJson(draft.manifest?.source, after.manifest?.source) ||
    draft.manifest?.accountId !== after.manifest?.accountId ||
    draft.manifest?.apiVersion !== after.manifest?.apiVersion
  )
    return;
  // Only an untouched copy has the sync as its preceding drawing.
  const before =
    drawingOf(draft, previous, local) ??
    (draft.manifest &&
    !draft.operations.length &&
    !draft.variableChanges.length &&
    !draft.partLooks?.length
      ? { model: draft.manifest.source, made: [], doubtful: [], sizes: [], incomplete: false }
      : null);
  if (before) pending.set(caller, { revision: after.revision, before });
}

export const changedParts = Effect.fnUntraced(function* (
  caller: McpThreadCaller,
  local: CadLocalRebuilds.CadLocalRebuilds["Service"],
  result: CadLocalResult | null,
  draft: CadDraft,
  budget: number,
  late = false,
) {
  const edit = pending.get(caller);
  if (!edit || edit.revision !== draft.revision || budget <= 0) return [];
  const after = drawingOf(draft, result, local);
  if (!after) return [];
  const read = ({ model }: Drawing) =>
    model === null ? Effect.succeed([]) : local.partsOfDrawing(caller.threadId, model);
  const pair = yield* inTime(
    Effect.all([read(edit.before), read(after)], { concurrency: 2 }),
    budget,
  );
  if (!pair || pending.get(caller) !== edit) return [];
  pending.delete(caller);
  const [beforeParts, afterParts] = pair;
  if (!beforeParts || !afterParts) return [];
  const { summary, notes } = partChangeLines(
    { ...edit.before, parts: beforeParts },
    { ...after, parts: afterParts },
  );
  return [
    ...(summary ? [(late ? `Draft revision ${edit.revision}: ` : "") + summary] : []),
    ...notes,
  ];
});

/** Sample a finished drawing only. Reopen the draft only to verify an unseen warning. */
export const lateDrawing = Effect.fnUntraced(function* (
  caller: McpThreadCaller,
  local: CadLocalRebuilds.CadLocalRebuilds["Service"],
  mirror: CadMirror.CadMirror["Service"],
  includeChanges: boolean,
) {
  const input = { threadId: caller.threadId };
  const { result, rebuilding } = yield* local.current(input);
  if (!result) return [];
  const seen = delivered.get(caller);
  const hasSketch =
    result.partly?.sketchMoves?.length &&
    !(seen?.revision === result.draftRevision && seen.causes.has("sketchMoves"));
  // An early body preview can already have this revision while the worker is running.
  const hasEdit =
    includeChanges && rebuilding === null && pending.get(caller)?.revision === result.draftRevision;
  if (!hasSketch && !hasEdit) return [];
  const draft = yield* inTime(mirror.readDraft(input).pipe(Effect.orElseSucceed(() => null)), 100);
  if (!draft) return [];
  const changes = hasEdit ? yield* changedParts(caller, local, result, draft, 250, true) : [];
  return [...changes, ...sketchNotice(caller, result, draft)];
});

const describe = (cause: CadDraftCause) => {
  switch (cause._tag) {
    case "failed": {
      const { name, featureId, parameterId, reason, status, brokenBefore } = cause.problem;
      if (brokenBefore || status !== "ERROR") return null;
      return `"${name || featureId}" (${featureId})${parameterId ? " input " + parameterId : ""}: ${reason ?? "Onshape could not build this feature."}`;
    }
    case "missing":
      return `"${cause.name}" is missing in Onshape.`;
    case "extra":
      return `"${cause.name}" is an extra part in Onshape.`;
    case "different":
      return `"${cause.name}" differs from the local shape by ${Number((cause.off * 1000).toPrecision(4))} mm.`;
  }
};

/** Claim each cause when returning a result, so racing tools cannot announce it twice. */
export const previewNotice = (
  caller: McpThreadCaller,
  verdict: CadDraftVerdict | null,
  beforeEdit?: number,
) => {
  if (!verdict || verdict._tag !== "disagrees") return [];
  const revision = verdict.draftRevision;
  if (beforeEdit !== undefined && revision !== beforeEdit) return [];
  const seen = seenFor(caller, revision);
  if (!seen) return [];
  const lines: string[] = [];
  for (const cause of verdict.causes) {
    const id = cause._tag === "failed" ? cause.problem.featureId : cause.partId;
    const key = `${cause._tag}/${id}`;
    if (seen.has(key)) continue;
    const line = describe(cause);
    if (line === null) continue;
    if (lines.length < 12) seen.add(key);
    lines.push(line.slice(0, 500));
  }
  if (!lines.length) return [];
  return [
    `Onshape found a problem with draft revision ${revision}${beforeEdit === undefined ? "" : " before this edit"}.`,
    ...lines.slice(0, 12),
    ...(lines.length > 12 ? [`${lines.length - 12} more problems.`] : []),
  ];
};
