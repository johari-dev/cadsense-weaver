import type { CadDraft, CadLocalResult, OnshapeFeatureId } from "@t3tools/contracts";

/** A claim about the file this revision actually delivered. The strict
 * rebuild can stop before features that a body drawing still represents. */
export function drawingCoverage(
  draft: CadDraft,
  result?: CadLocalResult,
  reasons?: ReadonlyMap<OnshapeFeatureId, string>,
  resized = !!result?.partly?.level,
) {
  if (!draft.manifest || (!draft.operations.length && !draft.variableChanges.length)) return {};
  const part = result?.partly;
  // Only a complete temporary estimate calls this without a result.
  const picture = !result || !!part || !!result.modelId;
  const absent = new Set((part?.leftOut ?? result?.leftOut)?.map((f) => f.featureId));
  const changedSize = picture && (!result || (part ? resized : !result.stop));
  const features = draft.operations.map((op) => {
    const featureId = op._tag === "delete-feature" ? op.featureId : op.feature.featureId;
    const name = (
      op._tag === "delete-feature"
        ? draft.baseFeatures.find((f) => f.featureId === featureId)
        : op.feature
    )?.name;
    const status = (part ?? result)?.features.find((f) => f.featureId === featureId);
    const drawn =
      picture &&
      !absent.has(featureId) &&
      status?.status !== "ERROR" &&
      status?.status !== "NOT_BUILT";
    const reason =
      reasons?.get(featureId) ??
      status?.message ??
      result?.stop?.message ??
      "The local drawing does not include this feature.";
    return { featureId, ...(name && { name }), drawn, ...(!drawn && reason && { reason }) };
  });
  const sizes = draft.variableChanges.map(({ elementId, name }) => ({
    elementId,
    name,
    drawn: changedSize,
    ...(!changedSize && {
      reason: "The local rebuild could not establish which bodies this size changed.",
    }),
  }));
  return { coverage: { source: draft.manifest.source, features, sizes } };
}
