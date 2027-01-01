import type { CadBatch, OnshapeFeature } from "@t3tools/contracts";

import { deletionPicks } from "../local/deleteParts.ts";
import { deletionKind, previewBodies } from "../local/previewBodies.ts";
import { sameJson } from "../mirror/featureList.ts";
import { readShapeFile } from "../models/joinParts.ts";

/**
 * The deletions of the agent's tool whose very part Onshape still lists after them. `synced` is Onshape's shape before
 * the send. Only for parts of an import, which keep their ids, and only when the tool would pick the same part there
 * again. Of any other deletion this says nothing, so none here is no proof that they worked.
 */
export const partsLeft = (
  synced: Uint8Array,
  saved: {
    readonly baseFeatures: ReadonlyArray<OnshapeFeature>;
    readonly workingFeatures: ReadonlyArray<OnshapeFeature>;
    readonly batch: { readonly plan: Pick<CadBatch["plan"], "operations"> };
  },
  onBranch: { readonly has: (partId: string) => boolean },
): ReadonlyArray<OnshapeFeature> => {
  const { baseFeatures: base, workingFeatures: working } = saved;
  const edits = saved.batch.plan.operations.flatMap((op) =>
    op._tag === "add-feature" && deletionKind(base, op.feature) === "generated" ? [op.feature] : [],
  );
  if (edits.length === 0) return [];
  // Another edit could have moved another part to that place. A mirror and its cleanup at the end move none.
  const isMirrorGone =
    base.at(-2)?.featureType === "mirror" && base.at(-1)?.featureType === "deleteBodies";
  const kept = [base, ...(isMirrorGone ? [base.slice(0, -2)] : [])].find((features) =>
    sameJson(working, [...features, ...edits]),
  );
  const { bodyQueries } = readShapeFile(synced).header;
  const picked = kept && previewBodies(synced, edits, base)?.deletions;
  if (!kept || !bodyQueries || picked?.length !== edits.length) return [];
  const again = deletionPicks(
    synced,
    kept,
    picked.map(({ id }) => id),
  );
  return edits.filter((feature, at) => {
    const { id, maker, query, featureId } = picked[at]!;
    return (
      featureId === feature.featureId &&
      again[at]?.imported === true &&
      again[at].query === query &&
      bodyQueries.createdBy[maker]?.includes(id) === true &&
      onBranch.has(id)
    );
  });
};
