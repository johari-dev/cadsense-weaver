import type { CadDraft, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

import * as CadAssemblies from "../../../cad/assembly/CadAssemblies.ts";
import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import { deletionPicks } from "../../../cad/local/deleteParts.ts";
import { drawingParts } from "../../../cad/local/drawingParts.ts";
import { inversePlan, restoredBodies } from "../../../cad/local/inverseBodies.ts";
import { isJsonObject } from "../../../cad/batch/sameFeatureJson.ts";
import { sameJson } from "../../../cad/mirror/featureList.ts";
import { variableChangesOn } from "../../../cad/mirror/variableChanges.ts";
import { readShapeFile } from "../../../cad/models/joinParts.ts";
import { withPartDetails } from "../../../cad/models/partLooks.ts";
import { firstFew } from "./describe.ts";
import { invalid, toFailure } from "./failures.ts";
import { matchesDraft } from "./rebuilt.ts";
import { partialSize } from "./sizeNotes.ts";
import type { StepEdit } from "./steps.ts";

const syncFirst = "Send and sync these edits first, then delete the part.";
// A changed import can move a sibling under a saved pick. Even an
// unchanged cut can split the group when its sketch or a size changes.
function nextStep(draft: CadDraft) {
  const affectsBodies = (f: CadDraft["workingFeatures"][number]) =>
    f.namespace ||
    f.suppressionConfigured ||
    (f.featureType !== "newSketch" && f.featureType !== "cPlane");
  const bodies = draft.baseFeatures.filter(affectsBodies);
  return bodies.length > 0 &&
    bodies.every(
      (f) =>
        f.featureType === "importDerived" &&
        !f.namespace &&
        !f.suppressionConfigured &&
        !JSON.stringify(f.parameters ?? []).includes("#"),
    ) &&
    sameJson(bodies, draft.workingFeatures.filter(affectsBodies))
    ? "Save a copy of the edits. Restore all changed features and sizes to their synced values. Use deletePart, then reapply all the edits even if the pick fails. The deletion can’t be checked then. Tell the user."
    : syncFirst;
}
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
  allowReplay = false,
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
  const retry = nextStep(draft);
  const needsComplete = mixed && (saved.length > 50 || !onlyPicks());
  // Keep the original order and every creator. Changes to the import
  // itself, moves, copies and arbitrary removals need a complete drawing.
  const canReplay = () => {
    if (
      !allowReplay ||
      (!saved.length && !needsComplete) ||
      !prefix.some((f) => f.featureType === "importDerived") ||
      // Reject variable inputs even through another variable. A stale mesh
      // cannot prove that a configurable import stayed in place.
      prefix.some(
        (f) =>
          f.featureType === "importDerived" && JSON.stringify(f.parameters ?? []).includes("#"),
      ) ||
      // A skipped feature can read a size internally when it takes bodies.
      // A plane must not make that group eligible for a new position pick.
      (needsComplete &&
        prefix.some(
          (f) =>
            f.namespace &&
            !f.suppressed &&
            Array.isArray(f.parameters) &&
            f.parameters.some((p: Schema.Json) => isJsonObject(p) && "queries" in p),
        )) ||
      !mixed ||
      saved.length > 50 ||
      draft.partLooks?.length ||
      draft.otherParts?.length
    )
      return false;
    const originals = new Map(prefix.map((f) => [f.featureId, f]));
    const kept = draft.workingFeatures.filter((f) => originals.has(f.featureId));
    return (
      kept.length === prefix.length &&
      kept.every((f, i) => f.featureId === prefix[i]!.featureId) &&
      (!saved.length || sameJson(draft.workingFeatures.slice(-saved.length), saved)) &&
      draft.operations.every((op) => {
        if (op._tag === "delete-feature") return pair?.some((f) => f.featureId === op.featureId);
        const f = op.feature;
        if (op._tag === "add-feature")
          return (
            earlier.has(f.featureId) ||
            (f.featureType === "cPlane" &&
              !f.namespace &&
              !f.suppressionConfigured &&
              !f.suppressed)
          );
        return (
          ["cPlane", "newSketch", "extrude"].includes(f.featureType) &&
          !f.namespace &&
          !f.suppressionConfigured &&
          !f.suppressed &&
          originals.get(f.featureId)?.featureType === f.featureType
        );
      })
    );
  };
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
    // A skipped operation may leave the current drawing unverified. Only
    // replay fixed imports, with every earlier pick still drawn. Never take
    // coordinates from this picture or from a retained revision.
    if (
      partly &&
      draft.manifest &&
      coverage &&
      !result.referencePending &&
      (needsComplete || !CadLocalRebuilds.hasSizeComparison(partly)) &&
      canReplay() &&
      !local.isBlocked(partly) &&
      [...(pair ?? []), ...saved].every((f) =>
        coverage.features.some((e) => e.featureId === f.featureId && e.drawn && !e.removed),
      ) &&
      draft.variableChanges.every((v) =>
        coverage.sizes.some(
          (s) =>
            s.elementId === v.elementId &&
            s.name === v.name &&
            !s.removed &&
            (!needsComplete || s.drawn || partialSize(s)),
        ),
      )
    ) {
      if (saved.length && !CadLocalRebuilds.hasKnownDeletions(partly))
        return yield* refuse("Cannot verify an earlier deletion after the edits. " + retry);
      return {
        partly,
        sizes: coverage.sizes,
        source: draft.manifest.source,
        replayed: true as const,
        checkSizes: needsComplete,
      };
    }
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
      if (resized && !CadLocalRebuilds.hasSizeComparison(partly))
        return yield* refuse(
          "Cannot verify which part this would delete after the size change. " + retry,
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
        : "Cannot verify the pick because this draft changes features as well as sizes. Those features may change which part is deleted. " +
            retry,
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
      "Cannot verify an earlier deletion after the size change. Its pick could not be reproduced with all the original parts present." +
        (model.replayed ? " " + retry : ""),
    );
  for (const partId of absent) {
    const pick = yield* Effect.try({
      try: () => deletionPicks(file, prefix, [partId], undefined, afterSize)[0]!,
      catch: unverified,
    });
    if (!saved.some((f) => sameJson(f, deletionFeature(f.featureId, pick))))
      return yield* unverified();
  }
  return { file, afterSize, replayed: model.replayed, checkSizes: model.checkSizes };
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
    : yield* drawing(threadId, draft, false, names.length === 1 && !sizes.length);
  if (!picture)
    return yield* refuse(
      check
        ? "Cannot verify the pick with the proposed sizes. Resize separately and check the resulting parts with cad_view before deleting."
        : "Cannot verify a complete drawing of this revision. " +
            (draft.variableChanges.length
              ? nextStep(draft)
              : "Use cad_view to check which parts are shown."),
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
      if (picture.replayed && !original.every((p) => p.imported))
        throw new Error(
          "Cannot verify the part before these edits. Only a fixed import can be picked here.",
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
          (picture.afterSize && !check
            ? " " + nextStep(draft)
            : check && !picture.afterSize?.made.length
              ? " Resize separately and check the resulting parts with cad_view before deleting."
              : ""),
      ),
  });
  // A body edit can credit a size from an unrelated rebuilt part. Check
  // the sizes in isolation as well, with the same trial used by set_variable.
  if (picture.checkSizes) {
    const onlySizes = yield* drawing(
      threadId,
      {
        ...draft,
        workingFeatures: draft.baseFeatures,
        operations: [],
        partLooks: [],
      },
      true,
    );
    const why = "Cannot verify the same pick with just the size changes. " + nextStep(draft);
    if (!onlySizes) return yield* refuse(why);
    const [original] = yield* Effect.try({
      try: () =>
        deletionPicks(
          onlySizes.file,
          draft.baseFeatures,
          [picks[0]!.part.partId],
          undefined,
          onlySizes.afterSize,
        ),
      catch: () => refuse(why),
    });
    if (
      !original ||
      original.part.partId !== picks[0]!.part.partId ||
      original.query !== picks[0]!.query
    )
      return yield* refuse(why);
  }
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
          (imported && !picture.replayed
            ? " Other parts of the same import stay unless selected too."
            : ""),
      ),
      ...(mirrorNote ? [mirrorNote] : []),
    ],
    warning:
      (picture.replayed
        ? `Picked on the synced model${picture.afterSize?.mirror ? " with the mirror removed" : ""} before the edits. The deletion couldn’t be checked after those edits.`
        : picture.afterSize
          ? `Picked by position on the synced model${picture.afterSize.mirror ? " with the mirror removed" : ""}. The size change already in this draft, or a later one, can change which part is deleted.`
          : "Picked by position. A later size change can change which part is deleted.") +
      " A new or restored part at that position can be deleted too.",
  };
});
