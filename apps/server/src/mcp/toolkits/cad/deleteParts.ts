import type { CadDraft, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as CadAssemblies from "../../../cad/assembly/CadAssemblies.ts";
import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import { deletionPicks } from "../../../cad/local/deleteParts.ts";
import { invalid, toFailure } from "./failures.ts";
import { matchesDraft } from "./rebuilt.ts";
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
  if (draft.manifest && !draft.operations.length && !draft.variableChanges.length)
    return yield* local.drawingFile(threadId, draft.manifest.source);

  // A new worker result can replace a picture without advancing the revision.
  const current = Effect.gen(function* () {
    const state = yield* local.current({ threadId }, "picture");
    if (state.retained || state.pictureUnavailable) return null;
    const result = [state.partPicture?.result, state.result].find(
      (r) => r && matchesDraft(r, draft) && (r.modelId || r.partly?.modelId),
    );
    if (!result) return undefined;
    const { partly, coverage } = result;
    if (
      result.referencePending ||
      (partly?.leftOut ?? result.leftOut).length ||
      (draft.manifest && !coverage) ||
      coverage?.features.some((f) => !f.drawn || f.removed) ||
      coverage?.sizes.some((s) => !s.drawn || s.removed) ||
      (partly
        ? local.isBlocked(partly) ||
          partly.doubtful.length ||
          partly.missesParts ||
          partly.level === "probable"
        : result.stop)
    )
      return null;
    return result.modelId ?? partly?.modelId;
  });
  let model = yield* current;
  if (model === undefined) {
    yield* local.rebuild({ threadId }).pipe(Effect.mapError(toFailure));
    model = yield* current;
  }
  if (!model) return null;
  const bytes = yield* local.drawingFile(threadId, model);
  return (yield* current) === model ? bytes : null;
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
  const file = yield* drawing(threadId, draft);
  if (!file)
    return yield* refuse(
      "Cannot verify a complete drawing of this revision. Use cad_view to check which parts are shown.",
    );
  const picks = yield* Effect.try({
    try: () => deletionPicks(file, draft.workingFeatures, names, draft.partLooks),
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
    warning: picks.some((p) => p.byPosition)
      ? "Picked by position. A later size change that moves a part can change which part is deleted."
      : undefined,
  };
});
