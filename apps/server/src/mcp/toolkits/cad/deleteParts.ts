import type { CadDraft, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as CadAssemblies from "../../../cad/assembly/CadAssemblies.ts";
import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import { deletionPicks } from "../../../cad/local/deleteParts.ts";
import { drawingParts } from "../../../cad/local/drawingParts.ts";
import { sameJson } from "../../../cad/mirror/featureList.ts";
import { invalid, toFailure } from "./failures.ts";
import { matchesDraft } from "./rebuilt.ts";
import { partialSize } from "./sizeNotes.ts";
import type { StepEdit } from "./steps.ts";

const refuse = (why: string) => invalid(`${why} Nothing was saved.`);

// Only the no-assembly case gives `part` a second meaning. Never redirect
// an assembly command to an unrelated open Part Studio.
export const studioOnly = Effect.fnUntraced(function* (threadId: ThreadId) {
  const assemblies = yield* CadAssemblies.CadAssemblies;
  const read = yield* Effect.result(assemblies.read({ threadId }));
  if (read._tag === "Success")
    return yield* refuse(
      "Use the Part Studio draft without an assembly part argument to delete a body.",
    );
  if (read.failure._tag !== "CadRequestError" || read.failure.reason !== "no-assembly")
    return yield* toFailure(read.failure);
});

const drawing = Effect.fnUntraced(function* (threadId: ThreadId, draft: CadDraft) {
  const local = yield* CadLocalRebuilds.CadLocalRebuilds;
  if (draft.workingFilesProblem || (draft.manifest && !draft.manifest.isRolledToEnd)) return null;
  // cad_view still uses the synced geometry and ids after a rename or color change.
  if (draft.manifest && !draft.operations.length && !draft.variableChanges.length) {
    const file = yield* local.drawingFile(threadId, draft.manifest.source);
    return file && { file, afterSize: undefined };
  }

  // A new worker result can replace a picture without advancing the revision.
  const current = Effect.gen(function* () {
    const state = yield* local.current({ threadId }, "picture");
    if (state.retained || state.pictureUnavailable) return null;
    const result = [state.partPicture?.result, state.result].find(
      (r) => r && matchesDraft(r, draft) && (r.modelId || r.partly?.modelId),
    );
    if (!result) return undefined;
    const { partly, coverage } = result;
    // Named size gaps can be checked against the entire pick group below.
    // An unexplained omission still disqualifies the drawing.
    const namedGaps = coverage?.sizes.some(partialSize);
    if (
      result.referencePending ||
      (partly?.leftOut ?? result.leftOut).length ||
      (draft.manifest && !coverage) ||
      coverage?.features.some((f) => !f.drawn || f.removed) ||
      coverage?.sizes.some((s) => s.removed) ||
      (partly ? local.isBlocked(partly) || (partly.missesParts && !namedGaps) : result.stop)
    )
      return null;
    if (partly && (partly.level === "probable" || namedGaps)) {
      if (
        !draft.manifest ||
        !coverage ||
        draft.operations.length ||
        draft.partLooks?.length ||
        draft.otherParts?.length ||
        !draft.variableChanges.length ||
        !draft.variableChanges.every(({ elementId, name }) =>
          coverage.sizes.some(
            (s) => s.elementId === elementId && s.name === name && (s.drawn || partialSize(s)),
          ),
        )
      )
        return null;
      return { partly, sizes: coverage.sizes, source: draft.manifest.source };
    }
    if (partly?.doubtful.length || coverage?.sizes.some((s) => !s.drawn)) return null;
    return result.modelId ?? partly?.modelId;
  });
  let model = yield* current;
  if (model === undefined) {
    yield* local.rebuild({ threadId }, "pick").pipe(Effect.mapError(toFailure));
    model = yield* current;
  }
  if (!model) return null;
  if (typeof model === "string") {
    const file = yield* local.drawingFile(threadId, model);
    return file && (yield* current) === model ? { file, afterSize: undefined } : null;
  }

  // Resolve the same pick as deleting on Main before applying the sizes.
  // The preview can rule out a pick, but never supplies its position.
  const file = yield* local.drawingFile(threadId, model.source);
  const shown = yield* local.partsOfDrawing(threadId, model.partly.modelId);
  if (!file || !shown || !sameJson(model, yield* current)) return null;
  const changed = new Set(model.partly.doubtful.map((p) => p.partId));
  for (const p of model.partly.made) {
    changed.add(p.partId);
    if (p.syncedPartId) changed.add(p.syncedPartId);
  }
  const gaps = model.sizes.flatMap((s) => [...(s.missingParts ?? []), ...(s.uncertainParts ?? [])]);
  const visible = new Map(shown.map((p) => [p.partId, p]));
  if (visible.size !== shown.length) return null;
  const synced = yield* Effect.try({
    try: () => drawingParts(file),
    catch: () => refuse("Cannot verify the synced parts for this size edit."),
  });
  const unchanged = new Set<string>();
  for (const { partId, name, shape } of synced) {
    const now = visible.get(partId);
    if (changed.has(partId) || now?.shape !== shape || now.name !== name) continue;
    if (gaps.some((label) => label === name || label.startsWith(name + " ("))) continue;
    unchanged.add(partId);
  }
  return { file, afterSize: { unchanged, shown, made: model.partly.made } };
});

export const resolveDeletions = Effect.fn("CadToolkit.resolveDeletions")(function* (
  threadId: ThreadId,
  draft: CadDraft,
  edits: readonly StepEdit[],
) {
  const names = edits.flatMap((e) => (e.action === "deletePart" ? [e.part] : []));
  if (!names.length)
    return { edits: edits.filter((e) => e.action !== "deletePart"), notes: [], warning: undefined };
  if (names.length !== edits.length || names.length > 50)
    return yield* refuse(
      "Delete up to 50 parts together, separately from other edits so the picks match the drawing.",
    );
  const picture = yield* drawing(threadId, draft);
  if (!picture)
    return yield* refuse(
      "Cannot verify a complete drawing of this revision. Use cad_view to check which parts are shown.",
    );
  const picks = yield* Effect.try({
    try: () =>
      deletionPicks(picture.file, draft.workingFeatures, names, draft.partLooks, picture.afterSize),
    catch: (error) =>
      refuse(error instanceof Error ? error.message : "Cannot verify the selected parts."),
  });
  const taken = new Set<string>(
    [...draft.baseFeatures, ...draft.workingFeatures].map((f) => f.featureId),
  );
  let next = 1;
  const additions = picks.map(({ part, query }) => {
    while (taken.has(`deletePart${next}`)) next++;
    const name = part.name.trim() || part.partId;
    return {
      action: "add" as const,
      feature: {
        btType: "BTMFeature-134",
        featureId: `deletePart${next++}`,
        featureType: "deleteBodies",
        name: `Delete ${name}`,
        parameters: [
          {
            btType: "BTMParameterQueryList-148",
            parameterId: "entities",
            queries: [{ btType: "BTMIndividualQuery-138", queryString: `query=${query};` }],
          },
        ],
      },
    };
  });
  return {
    edits: additions,
    notes: picks.map(
      ({ part, imported }) =>
        `Delete ${part.name} (${part.partId}).` +
        (imported ? " Other parts of the same import stay unless selected too." : ""),
    ),
    warning:
      (picture.afterSize
        ? "Picked by position on the synced model. The size change already in this draft, or a later one, can change which part is deleted."
        : "Picked by position. A later size change can change which part is deleted.") +
      " A new or restored part at that position can be deleted too.",
  };
});
