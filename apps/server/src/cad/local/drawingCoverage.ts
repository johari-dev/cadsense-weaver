import type {
  CadDraft,
  CadLocalResult,
  OnshapeFeatureId,
  CadVariableChange,
  OnshapeFeature,
} from "@t3tools/contracts";

import { deletionKind } from "./previewBodies.ts";
import type { BuiltPartly } from "./buildDraft.ts";

/** A deletion that this drawing applies although nobody could check its pick. */
export const uncheckedDeletion = (name: string, kind: ReturnType<typeof deletionKind>) => ({
  unchecked: true as const,
  reason:
    kind === "generated"
      ? `“${name}” is applied here, but couldn't be checked.`
      : `The deletion “${name}” couldn't be checked. The wrong part may be gone.`,
});

/** A claim about the file this revision actually delivered. The strict
 * rebuild can stop before features that a body drawing still represents. */
export function drawingCoverage(
  draft: CadDraft,
  result?: CadLocalResult,
  reasons?: ReadonlyMap<OnshapeFeatureId, string>,
  worker?: Pick<
    BuiltPartly,
    | "uncheckedDeletions"
    | "drawnVariables"
    | "missingParts"
    | "estimatedParts"
    | "estimatedFeatures"
  > & {
    appliedLooks?: readonly number[];
    removed?: ReadonlySet<OnshapeFeatureId>;
    uncertainParts?: readonly string[];
  },
  estimate?: { change: CadVariableChange; edits: readonly OnshapeFeature[] },
) {
  if (
    !draft.manifest ||
    (!draft.operations.length && !draft.variableChanges.length && !draft.partLooks?.length)
  )
    return {};
  const part = result?.partly;
  // Estimates name only the size and trailing operations used for the picture.
  const picture = !result || !!part || !!result.modelId;
  const absent = new Set((part?.leftOut ?? result?.leftOut)?.map((f) => f.featureId));
  const estimated = estimate && new Set(estimate.edits.map((f) => f.featureId));
  const features = draft.operations.map((op) => {
    const featureId = op._tag === "delete-feature" ? op.featureId : op.feature.featureId;
    const name = (
      op._tag === "delete-feature"
        ? draft.baseFeatures.find((f) => f.featureId === featureId)
        : op.feature
    )?.name;
    const status = (part ?? result)?.features.find((f) => f.featureId === featureId);
    // Deletions have no status row. An omission can hide a missing solid
    // (missesParts is only sent when leftOut is empty).
    const uncertainRemoval =
      (op._tag === "delete-feature" || (op._tag === "update-feature" && op.feature.suppressed)) &&
      part &&
      !worker?.removed?.has(featureId) &&
      (part.doubtful.length > 0 || part.missesParts || part.leftOut.length > 0);
    const deletion =
      op._tag !== "delete-feature" ? deletionKind(draft.baseFeatures, op.feature) : undefined;
    // A complete rebuild can intentionally leave no solid to write.
    const empty =
      deletion &&
      deletion !== "generated" &&
      result?.stop === null &&
      !part &&
      status?.status === "OK";
    const drawn =
      (picture || !!empty) &&
      !uncertainRemoval &&
      !absent.has(featureId) &&
      (!estimated || estimated.has(featureId)) &&
      status?.status !== "ERROR" &&
      (status?.status !== "NOT_BUILT" ||
        !!(part && worker?.estimatedFeatures?.includes(featureId)));
    if (
      drawn &&
      (deletion === "handwritten" ||
        ((part || estimate) && worker?.uncheckedDeletions?.includes(featureId)))
    ) {
      const label = name || featureId;
      return {
        featureId,
        name: label,
        drawn,
        ...uncheckedDeletion(label, deletion),
      };
    }
    const reason =
      (uncertainRemoval
        ? "The partial drawing cannot confirm the effect of this removal."
        : undefined) ??
      reasons?.get(featureId) ??
      status?.message ??
      (estimated ? "This feature needs the local rebuild." : undefined) ??
      result?.stop?.message ??
      "The local drawing does not include this feature.";
    // Handwritten deletions go through the same worker and body-query
    // evaluator as generated picks. An omitted pick has no checked result.
    if (!drawn && deletion && deletion !== "generated") {
      const label = name || featureId;
      return {
        featureId,
        name: label,
        drawn,
        unchecked: true as const,
        reason: `The deletion “${label}” couldn't be checked. Its parts may still be shown. ${reason}`,
      };
    }
    return { featureId, ...(name && { name }), drawn, ...(!drawn && reason && { reason }) };
  });
  const sizes = draft.variableChanges.map((change) => {
    const { elementId, name } = change;
    const key = name + "_" + elementId;
    const missingParts = part && worker?.missingParts?.[key];
    const unchecked = part && worker?.estimatedParts?.[key];
    const uncertain =
      part && worker?.drawnVariables?.includes(key) ? worker.uncertainParts : undefined;
    // A known omission is more specific than the blanket warning for
    // restored parts. Keep the thickness caveat visible in short lists.
    const known = new Set(missingParts?.map((label) => label.replace(/ \(missing .+\)$/, "")));
    const uncertainParts = [
      ...(unchecked ? [unchecked.name + " (unchecked thickness)"] : []),
      ...(uncertain ?? []).filter(
        (partName) => unchecked?.name !== partName && !known.has(partName),
      ),
    ];
    const drawn =
      picture &&
      !uncertainParts?.length &&
      (estimate
        ? change === estimate.change
        : part
          ? !missingParts?.length && (worker?.drawnVariables?.includes(key) ?? !!part.level)
          : !result?.stop);
    return {
      elementId,
      name,
      drawn,
      ...(missingParts?.length && { missingParts }),
      ...(uncertainParts?.length && { uncertainParts }),
      ...(!drawn && {
        reason: unchecked
          ? `${unchecked.name} is shown at ${Number((unchecked.thickness / 0.0254).toFixed(5))} in. This thickness couldn’t be checked here.`
          : estimate
            ? "This size needs the local rebuild."
            : missingParts?.length
              ? "These parts do not show the size change: " + missingParts.join(", ")
              : uncertainParts?.length
                ? "Some parts may not show this size yet."
                : "The local rebuild could not establish which bodies this size changed.",
      }),
    };
  });
  const looks = draft.partLooks?.map(({ madeBy, nth, name, color }, index) => {
    const drawn = picture && !!worker?.appliedLooks?.includes(index);
    const maker = draft.workingFeatures.find((f) => f.featureId === madeBy)?.name || madeBy;
    const rgb = color?.map((c) => c.toString(16).padStart(2, "0")).join("");
    return {
      madeBy,
      nth,
      name: name ?? `${maker} (${nth + 1}) #${rgb}`,
      drawn,
      ...(!drawn && { reason: "This drawing could not identify the part for this name or color." }),
    };
  });
  return {
    coverage: { source: draft.manifest.source, features, sizes, ...(looks?.length && { looks }) },
  };
}
