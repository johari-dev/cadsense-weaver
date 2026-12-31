import type { CadDraft, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as CadAssemblies from "../../../cad/assembly/CadAssemblies.ts";
import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import { deletionPicks } from "../../../cad/local/deleteParts.ts";
import { drawingParts } from "../../../cad/local/drawingParts.ts";
import { inversePlan, restoredBodies } from "../../../cad/local/inverseBodies.ts";
import { sameJson } from "../../../cad/mirror/featureList.ts";
import { variableChangesOn } from "../../../cad/mirror/variableChanges.ts";
import { readShapeFile } from "../../../cad/models/joinParts.ts";
import { withPartDetails } from "../../../cad/models/partLooks.ts";
import { firstFew } from "./describe.ts";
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

const deletionFeature = (
  featureId: string,
  { part, query }: ReturnType<typeof deletionPicks>[number],
) => ({
  btType: "BTMFeature-134",
  featureId,
  featureType: "deleteBodies",
  name: `Delete ${part.name.trim() || part.partId}`,
  parameters: [
    {
      btType: "BTMParameterQueryList-148",
      parameterId: "entities",
      queries: [{ btType: "BTMIndividualQuery-138", queryString: `query=${query};` }],
    },
  ],
});

const drawing = Effect.fnUntraced(function* (
  threadId: ThreadId,
  draft: CadDraft,
  proposed = false,
) {
  const local = yield* CadLocalRebuilds.CadLocalRebuilds;
  if (draft.workingFilesProblem || (draft.manifest && !draft.manifest.isRolledToEnd)) return null;
  // cad_view still uses the synced geometry and ids after a rename or color change.
  if (draft.manifest && !draft.operations.length && !draft.variableChanges.length) {
    const file = yield* local.drawingFile(threadId, draft.manifest.source);
    return file && { file, afterSize: undefined };
  }

  const trial = proposed ? yield* local.checkSizesForPick(threadId, draft) : null;
  if (proposed && !trial) return null;
  // A saved position pick can be checked again on the full pre-size
  // drawing. No other feature changes have that property.
  const inverse =
    draft.operations.filter((op) => op._tag === "delete-feature").length === 2
      ? inversePlan(draft)
      : null;
  const restored = inverse && !inverse.keptTail.length ? inverse : null;
  const pair = restored?.tail;
  const prefix = restored?.prefix ?? draft.baseFeatures;
  const saved = draft.operations.flatMap((op) =>
    op._tag === "add-feature" &&
    op.feature.featureType === "deleteBodies" &&
    /^deletePart[1-9]\d*$/.test(op.feature.featureId)
      ? [op.feature]
      : [],
  );
  const earlier = new Set(saved.map((f) => f.featureId));
  const mixed = draft.variableChanges.length > 0 && draft.operations.length > 0;
  const onlyPicks = () =>
    draft.operations.length === saved.length + (pair?.length ?? 0) &&
    sameJson([...prefix, ...saved], draft.workingFeatures);
  const needsComplete = mixed && (saved.length > 50 || !onlyPicks());
  // A new worker result can replace a picture without advancing the revision.
  const current = Effect.gen(function* () {
    const state = trial ? null : yield* local.current({ threadId }, "picture");
    if (state?.retained || state?.pictureUnavailable) return null;
    const result =
      trial?.result ??
      [state?.partPicture?.result, state?.result].find(
        (r) => r && matchesDraft(r, draft) && (r.modelId || r.partly?.modelId),
      );
    if (!result) return undefined;
    const { partly, coverage } = result;
    // A complete rebuild already shows the current sizes and all edits.
    if (partly && needsComplete) return null;
    const resized = partly && mixed;
    // Named size gaps can be checked against the entire pick group below.
    // An unexplained omission still disqualifies the drawing.
    const namedGaps = coverage?.sizes.some(partialSize);
    if (
      result.referencePending ||
      (partly?.leftOut ?? result.leftOut).length ||
      (draft.manifest && !coverage) ||
      coverage?.features.some(
        (f) => !f.drawn || f.removed || (f.unchecked && !(resized && earlier.has(f.featureId))),
      ) ||
      coverage?.sizes.some((s) => s.removed) ||
      (partly ? local.isBlocked(partly) || (partly.missesParts && !namedGaps) : result.stop)
    )
      return null;
    if (trial || resized || (partly && (partly.level === "probable" || namedGaps))) {
      if (
        !draft.manifest ||
        !coverage ||
        ![...(pair ?? []), ...saved].every((f) =>
          coverage.features.some((edit) => edit.featureId === f.featureId),
        ) ||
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
      // Even if a skipped feature seems unrelated to the size, a second
      // deletion needs a comparison. Only suggest resetting sizes when
      // the drawing otherwise covers the edits.
      if (resized && !CadLocalRebuilds.hasSizeComparison(partly))
        return yield* refuse(
          "Cannot verify which part this would delete after the size change. Save the requested expression for every size changed in this draft. If you know all their values in the synced design, restore all those sizes to their synced values, delete the part, then apply all the requested expressions again. Keep all other edits. If the pick fails, still restore every requested size. Tell the user if any size couldn’t be restored or the deletion couldn’t be checked.",
        );
      return { partly, sizes: coverage.sizes, source: draft.manifest.source };
    }
    if (partly?.doubtful.length || coverage?.sizes.some((s) => !s.drawn)) return null;
    const id = result.modelId ?? partly?.modelId;
    return id && { id, workerPartial: !!partly && !partly.bodyPreview && !result.modelId };
  });
  let model = yield* current;
  if (model === undefined) {
    yield* local.rebuild({ threadId }, "pick").pipe(Effect.mapError(toFailure));
    model = yield* current;
  }
  if (!model && needsComplete)
    return yield* refuse(
      saved.length > 50
        ? "Cannot verify more than 50 earlier part deletions after a size change."
        : "Cannot verify the pick because this draft changes features as well as sizes. Those features may change which part is deleted. Delete the part before making those edits, or after syncing the edited design.",
    );
  if (!model) return null;
  if ("id" in model) {
    const drawn = yield* local.drawingFile(threadId, model.id);
    if (!drawn) return null;
    let file = drawn;
    // The worker may replace the deletion preview with a drawing without
    // creator lists. Restore only pinned answers for identical survivors,
    // on the pick's private copy. Positions still come from the drawing.
    if (
      model.workerPartial &&
      draft.manifest &&
      !draft.variableChanges.length &&
      saved.length &&
      onlyPicks()
    ) {
      const synced = yield* local.drawingFile(threadId, draft.manifest.source);
      if (synced)
        file = yield* Effect.try({
          try: () => {
            if (readShapeFile(drawn).header.bodyQueries) return drawn;
            const source = pair ? restoredBodies(synced, pair)?.file : synced;
            if (!source) return drawn;
            const queries = readShapeFile(source).header.bodyQueries;
            if (!queries) return drawn;
            const originals = drawingParts(source);
            const original = new Map(originals.map((p) => [p.partId, p.shape]));
            const parts = drawingParts(drawn);
            if (
              original.size !== originals.length ||
              original.size !== parts.length + saved.length ||
              parts.some((p) => original.get(p.partId) !== p.shape)
            )
              return drawn;
            const visible = new Set(parts.map((p) => p.partId));
            const keep = (id: string) => visible.has(id);
            return withPartDetails(drawn, (p) => p, {
              solids: queries.solids.filter(keep),
              createdBy: Object.fromEntries(
                Object.entries(queries.createdBy).map(([id, ids]) => [id, ids.filter(keep)]),
              ),
            });
          },
          catch: () => refuse("Cannot verify the part creators in this drawing."),
        });
    }
    return sameJson(model, yield* current) ? { file, afterSize: undefined } : null;
  }

  // Resolve the pick before applying the sizes. Restoring the mirror sources
  // keeps creator groups only for features explicitly excluded by the mirror.
  // The preview can rule out a pick, but never supplies its position.
  const syncedFile = yield* local.drawingFile(threadId, model.source);
  const shown =
    trial?.parts ?? (model.partly && (yield* local.partsOfDrawing(threadId, model.partly.modelId)));
  if (!syncedFile || !shown || !sameJson(model, yield* current)) return null;
  const file = pair
    ? yield* Effect.try({
        try: () => restoredBodies(syncedFile, pair)?.file,
        catch: () => refuse("Cannot verify the parts after removing this mirror."),
      })
    : syncedFile;
  if (!file) return yield* refuse("Cannot verify the parts after removing this mirror.");
  const changed = new Set(model.partly?.doubtful.map((p) => p.partId));
  for (const p of model.partly?.made ?? []) {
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
  // Every missing source must have a mapped replacement or a saved pick.
  const replaced = new Set(model.partly?.made.map((p) => p.syncedPartId));
  const absent = new Set<string>();
  const unchanged = new Set<string>();
  for (const { partId, name, shape } of synced) {
    const now = visible.get(partId);
    if (!now && !replaced.has(partId) && (pair || saved.length)) absent.add(partId);
    if (changed.has(partId)) continue;
    if (!absent.has(partId) && (now?.shape !== shape || now.name !== name)) continue;
    if (gaps.some((label) => label === name || label.startsWith(name + " ("))) continue;
    unchanged.add(partId);
  }
  if (
    absent.size !== saved.length ||
    ((pair || saved.length) && shown.length + absent.size !== synced.length)
  )
    return null;
  const afterSize = { unchanged, shown, made: model.partly?.made ?? [], mirror: !!pair, absent };
  // Recreate each saved pick independently with all siblings present.
  // Only a matching single-body deletion can explain a missing sibling.
  const unverified = () =>
    refuse(
      "Cannot verify an earlier deletion after the size change. Its pick could not be reproduced with all the original parts present.",
    );
  for (const partId of absent) {
    const pick = yield* Effect.try({
      try: () => deletionPicks(file, prefix, [partId], undefined, afterSize)[0]!,
      catch: unverified,
    });
    if (!saved.some((f) => sameJson(f, deletionFeature(f.featureId, pick))))
      return yield* unverified();
  }
  return { file, afterSize };
});

export const resolveDeletions = Effect.fn("CadToolkit.resolveDeletions")(function* (
  threadId: ThreadId,
  draft: CadDraft,
  edits: readonly StepEdit[],
  variableChanges?: CadDraft["variableChanges"],
) {
  const names = edits.flatMap((e) => (e.action === "deletePart" ? [e.part] : []));
  if (!names.length)
    return { edits: edits.filter((e) => e.action !== "deletePart"), notes: [], warning: undefined };
  const sizes = edits.filter((e) => e.action === "set_variable");
  const removed = edits.filter((e) => e.action === "delete");
  // Only undo the final mirror and its cleanup on an unedited synced drawing.
  // The part must be picked after both removals, never between them.
  const inverse =
    edits.length === 3 &&
    removed.length === 2 &&
    edits[2]?.action === "deletePart" &&
    !draft.operations.length &&
    !draft.variableChanges.length &&
    !draft.partLooks?.length &&
    !draft.otherParts?.length
      ? inversePlan(draft)
      : null;
  const undo = inverse?.tail.every((f) => removed.some((e) => e.featureId === f.featureId))
    ? inverse
    : null;
  if ((!undo && names.length + sizes.length !== edits.length) || names.length > 50)
    return yield* refuse(
      removed.length
        ? "You can remove the final mirror and its cleanup together with one part outside the mirror on an unedited synced draft, with the part last. Otherwise remove features separately and check cad_view before deleting a part."
        : "Delete up to 50 parts together, optionally with set_variable. Make other edits separately.",
    );
  const proposed = variableChanges && variableChangesOn(draft.variableStudios, variableChanges);
  if (sizes.length && !proposed) return yield* refuse("Cannot verify the new sizes.");
  const check = proposed && !sameJson(proposed, draft.variableChanges);
  const picture = check
    ? yield* drawing(threadId, { ...draft, variableChanges: proposed }, true)
    : yield* drawing(threadId, draft);
  if (!picture)
    return yield* refuse(
      check
        ? "Cannot verify the pick with the proposed sizes. Resize separately and check the resulting parts with cad_view before deleting."
        : "Cannot verify a complete drawing of this revision. Use cad_view to check which parts are shown.",
    );
  if (picture.afterSize?.absent.size && names.length > 1)
    return yield* refuse("After a deletion and a size change, delete one more part at a time.");
  const { picks, mirrorNote } = yield* Effect.try({
    try: () => {
      const original = deletionPicks(
        picture.file,
        draft.workingFeatures,
        names,
        draft.partLooks,
        picture.afterSize,
      );
      if (original.some(({ part }) => picture.afterSize?.absent.has(part.partId)))
        throw new Error("Choose a part still shown in cad_view.");
      if (!undo) return { picks: original };
      const restored = restoredBodies(picture.file, undo.tail);
      if (!restored) throw new Error("Cannot verify the parts after removing this mirror.");
      const next = deletionPicks(restored.file, undo.prefix, names);
      // Restored sources get local ids. A matching name alone cannot establish
      // identity, and a changed group of siblings can change a position pick.
      if (
        original[0]!.part.partId !== next[0]!.part.partId ||
        original[0]!.query !== next[0]!.query
      )
        throw new Error(
          "Cannot confirm the same pick after removing the mirror. Remove it separately and check cad_view.",
        );
      const restoredNames = restored.made.map((p) => p.name.trim() || p.partId);
      const count = restoredNames.length;
      return {
        picks: next,
        mirrorNote: `Picked the part before removing the mirror. Restored ${count} ${count === 1 ? "part" : "parts"} (${firstFew(restoredNames, 3)}). If the user meant a position after un-mirroring, check cad_view.`,
      };
    },
    catch: (error) =>
      refuse(
        (error instanceof Error ? error.message : "Cannot verify the selected parts.") +
          (check && !picture.afterSize?.made.length
            ? " Resize separately and check the resulting parts with cad_view before deleting."
            : ""),
      ),
  });
  if (check && draft.variableChanges.length) {
    const before = yield* drawing(threadId, draft);
    const previous =
      before &&
      (yield* Effect.try({
        try: () =>
          deletionPicks(
            before.file,
            draft.workingFeatures,
            names,
            draft.partLooks,
            before.afterSize,
          ),
        catch: () => refuse("Cannot verify the original picks."),
      }));
    if (!previous || !sameJson(previous, picks))
      return yield* refuse("The size edit may change the selected parts.");
  }
  const taken = new Set<string>(
    [...draft.baseFeatures, ...draft.workingFeatures].map((f) => f.featureId),
  );
  let next = 1;
  const additions = picks.map((pick) => {
    while (taken.has(`deletePart${next}`)) next++;
    return {
      action: "add" as const,
      feature: deletionFeature(`deletePart${next++}`, pick),
    };
  });
  return {
    edits: [...removed, ...additions, ...sizes],
    notes: [
      ...picks.map(
        ({ part, imported }) =>
          `Delete ${part.name} (${part.partId}).` +
          (imported ? " Other parts of the same import stay unless selected too." : ""),
      ),
      ...(mirrorNote ? [mirrorNote] : []),
    ],
    warning:
      (picture.afterSize
        ? `Picked by position on the synced model${picture.afterSize.mirror ? " with the mirror removed" : ""}. The size change already in this draft, or a later one, can change which part is deleted.`
        : "Picked by position. A later size change can change which part is deleted.") +
      " A new or restored part at that position can be deleted too.",
  };
});
