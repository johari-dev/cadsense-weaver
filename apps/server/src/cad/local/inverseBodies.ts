import type { CadDraft, OnshapeFeature, OnshapeFeatureId } from "@t3tools/contracts";
import { evaluateBodyQuery } from "@t3tools/featurescript";
import { diffFeatures, sameJson } from "../mirror/featureList.ts";
import { joinParts, readShapeFile } from "../models/joinParts.ts";
import { withPartDetails } from "../models/partLooks.ts";
import type { BuiltPartly } from "./buildDraft.ts";
import { mirrored, placed, syncedOperation } from "./previewBodies.ts";

// Reconstruct just the input to the drawing pass. The synced file has the
// copies, not the sources. Neither creator order nor mesh order identifies
// which source became which copy.
export function inversePlan(draft: CadDraft) {
  const { baseFeatures, workingFeatures, manifest } = draft;
  const mirror = baseFeatures.at(-2),
    deletion = baseFeatures.at(-1);
  if (
    !manifest?.isRolledToEnd ||
    mirror?.featureType !== "mirror" ||
    deletion?.featureType !== "deleteBodies"
  )
    return null;
  const tail = [mirror, deletion] as const;
  const removed = new Set<OnshapeFeatureId>(tail.map((f) => f.featureId));
  if (
    tail.some(
      (f) =>
        f.suppressed ||
        f.suppressionConfigured ||
        manifest.featureStatuses[f.featureId] === "ERROR",
    )
  )
    return null;
  const prefix = baseFeatures.slice(0, -2);
  // A disabled row does not act on the drawing. Keep the real list for
  // the strict rebuild and restore those status rows on the preview.
  const skipped = new Set<OnshapeFeatureId>();
  for (const op of draft.operations) {
    if (op._tag === "delete-feature" || !op.feature.suppressed || op.feature.suppressionConfigured)
      continue;
    if (op._tag === "add-feature" || removed.has(op.feature.featureId))
      skipped.add(op.feature.featureId);
  }
  const active = workingFeatures.filter((f) => !skipped.has(f.featureId));
  const keptTail = active.filter((f) => removed.has(f.featureId));
  // A remaining deletion may select different bodies without its mirror.
  if (!sameJson(keptTail, tail.slice(0, keptTail.length))) return null;
  for (const f of keptTail) removed.delete(f.featureId);
  const ids = new Set(prefix.map((f) => f.featureId));
  // If other removals cannot be attributed, still undo the proven pair.
  // Only replay the unchanged prefix and leave those removals undrawn.
  const onlyUndo =
    !keptTail.length &&
    !draft.variableChanges.length &&
    draft.operations.every(
      (op) => op._tag === "delete-feature" || skipped.has(op.feature.featureId),
    );
  const preview = onlyUndo ? prefix : active;
  const kept = preview.filter((f) => ids.has(f.featureId));
  if (
    kept.length !== prefix.length ||
    kept.some(
      (f, i) => f.featureId !== prefix[i]!.featureId || f.featureType !== prefix[i]!.featureType,
    )
  )
    return null;

  if (keptTail.length) {
    const start = preview.indexOf(keptTail[0]!);
    if (
      start < preview.findLastIndex((f) => ids.has(f.featureId)) ||
      (keptTail.length === 2 && preview[start + 1] !== keptTail[1])
    )
      return null;
  }
  return { tail, prefix, preview, keptTail, removed, skipped, kept };
}

export type MirrorPair = readonly [OnshapeFeature, OnshapeFeature];

// The estimate worker needs only the two saved rows. Prove their
// selections against the same mesh as the full preview before reflecting.
export function restoredBodies(bytes: Uint8Array, [mirror, deletion]: MirrorPair, keep = 0) {
  if (bytes.byteLength > 64 * 1024 ** 2) return null;
  const from = readShapeFile(bytes);
  const { parts, bodyQueries } = from.header;
  if (!bodyQueries) return null;
  const { createdBy, solids } = bodyQueries;
  const copyIds = createdBy[mirror.featureId];
  if (!copyIds?.length || createdBy[deletion.featureId]?.length !== 0) return null;
  const copies = new Set(copyIds);
  const current = new Set(solids);
  if (
    copies.size !== copyIds.length ||
    current.size !== solids.length ||
    new Set(parts.map((p) => p.partId)).size !== parts.length ||
    parts.filter((p) => p.isSolid).length !== current.size ||
    copyIds.some((id) => !current.has(id)) ||
    parts.some(
      (p) =>
        !p.partId ||
        p.isSolid !== current.has(p.partId) ||
        (copies.has(p.partId)
          ? !p.faceIds.length ||
            p.faceIds.length !== p.faceFeatureIds.length ||
            p.faceFeatureIds.some((m) => m.length !== 1 || m[0] !== mirror.featureId)
          : p.faceFeatureIds.some((m) => m.includes(mirror.featureId))),
    ) ||
    Object.entries(createdBy).some(
      ([id, keys]) => id !== mirror.featureId && keys.some((k) => copies.has(k)),
    )
  )
    return null;

  const first = syncedOperation(mirror),
    last = syncedOperation(deletion);
  const plane = first?.operation?.mirror;
  if (!first || !last || plane == null || last.operation !== null) return null;
  const seeds = new Set(first.ids);
  if (
    seeds.size !== copies.size ||
    first.ids.length !== seeds.size ||
    first.ids.some((id) => !id || current.has(id))
  )
    return null;
  // Re-evaluate both picks in their own body universe, including the
  // deleted originals. The two saved ID lists must agree with the text.
  const fixed = solids.filter((id) => !copies.has(id));
  const makers = new Map(
    Object.entries(createdBy).filter(
      ([id, bodies]) =>
        id !== mirror.featureId &&
        id !== deletion.featureId &&
        bodies.length &&
        bodies.every((b) => current.has(b)),
    ),
  );
  const proves = (step: typeof first, after: boolean) => {
    const all = new Set([...fixed, ...seeds, ...(after ? copies : [])]);
    const picked = evaluateBodyQuery(step.query, {
      ids: all,
      solids: all,
      createdBy: makers,
      deleted: new Set(),
      unsupported(message) {
        throw new Error(message);
      },
    });
    return (
      picked.size === seeds.size &&
      step.ids.length === seeds.size &&
      new Set(step.ids).size === seeds.size &&
      step.ids.every((id) => seeds.has(id) && picked.has(id))
    );
  };
  if (!proves(first, false)) return null;
  makers.set(mirror.featureId, copyIds);
  if (!proves(last, true)) return null;
  // A creator can have both surviving and removed bodies. Only a
  // direct exclusion proves none of its results was in the mirror.
  for (const id of makers.keys()) if (!first.excluded.has(id)) makers.delete(id);

  const replay = [first.replay, last.replay].slice(0, keep);
  if (replay.length) {
    if (!proves(first, false)) return null;
    makers.set(mirror.featureId, copyIds);
    if (!proves(last, true)) return null;
    makers.delete(mirror.featureId);
  }
  const reflected = mirrored(from);
  const made = [];
  const chosen = [];
  for (const part of parts) {
    if (!copies.has(part.partId)) {
      chosen.push({ from, part });
      continue;
    }
    const partId = "restored:" + part.partId;
    if (current.has(partId)) return null;
    const restored = placed(part, partId, mirror.featureId, plane, [0, 0, 0], false, null);
    made.push({ partId, name: part.name, copyId: part.partId });
    chosen.push({
      from: reflected,
      part: { ...restored, faceFeatureIds: part.faceIds.map(() => []) },
    });
  }
  const file = joinParts(chosen);
  if (!file) return null;
  return {
    replay,
    made,
    file: withPartDetails(file, (p) => p, {
      solids: [...fixed, ...made.map((p) => p.partId)],
      createdBy: Object.fromEntries(makers),
    }),
  };
}

export function inverseBodies(draft: CadDraft, bytes: Uint8Array) {
  const plan = inversePlan(draft);
  if (!plan) return null;
  const { tail, prefix, preview, keptTail, removed, skipped } = plan;
  const restored = restoredBodies(bytes, tail, keptTail.length);
  if (!restored) return null;
  const { replay } = restored;
  const working = preview.map((f) => replay.find((r) => r.featureId === f.featureId) ?? f);
  return {
    ...restored,
    removed,
    skipped,
    draft: {
      ...draft,
      baseFeatures: prefix,
      workingFeatures: working,
      operations: diffFeatures(prefix, working),
    },
  };
}
export type Inverse = NonNullable<ReturnType<typeof inverseBodies>>;

// Restoring a mesh cannot recover its original face makers. Any size
// reaching a rebuilt solid may also reach a doubtful or withheld source.
export function uncertainSources(
  restored: Inverse["made"],
  {
    made,
    doubtful,
    origins,
    omittedPartIds,
  }: Pick<BuiltPartly, "made" | "doubtful" | "origins" | "omittedPartIds">,
) {
  const synced = new Map(made.map((p) => [p.partId, p.syncedPartId]));
  const uncertain = new Set(omittedPartIds);
  for (const { partId } of doubtful)
    uncertain.add(origins?.[partId] ?? synced.get(partId) ?? partId);
  return [
    ...new Set(
      restored.filter((p) => uncertain.has(p.partId)).map((p) => p.name.trim() || p.partId),
    ),
  ];
}
