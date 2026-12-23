import type { CadDraft } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import type { CadEditViewer } from "./cadEditing";
import { setSize } from "./cadFeatures";
import type { FeatureTool } from "./featureTools";
import { hintForFeature, hintForTool, type HintModel, type SizeHint } from "./sizeHints";

/** The same answers, with each feature's box asked for only once for a version of the model. */
const rememberBoxes = (
  { boundsOf, crossings, outlineOf }: CadEditViewer,
  version: string,
): HintModel => {
  const boxes = new Map<string, ReturnType<HintModel["boundsOf"]>>();
  return {
    crossings,
    outlineOf,
    boundsOf: (featureId) => {
      const key = `${version} ${featureId}`;
      const known = boxes.get(key);
      if (known !== undefined) return known;
      const asked = boundsOf(featureId);
      boxes.set(key, asked);
      return asked;
    },
  };
};

/** A size as it stands in its field, before it is saved. */
export interface TypedSize {
  readonly featureId: string;
  readonly key: string;
  readonly expression: string;
}

/**
 * Draws what a size would cut away or add over the old shape, while a feature is open, and returns what
 * to say about it. `viewer` is null while it shows anything but the synced model.
 */
export function useSizeHint(input: {
  readonly viewer: CadEditViewer | null;
  readonly draft: CadDraft;
  /** The feature being added. It comes before anything selected. */
  readonly tool: FeatureTool | null;
  readonly featureId: string | null;
  readonly typed: TypedSize | null;
}): SizeHint | null {
  const { draft, tool, typed } = input;
  // A part that was started here has no synced shape to compare with.
  const version = draft.manifest?.source.microversionId ?? null;
  const viewer = version === null ? null : input.viewer;
  const featureId = typed?.featureId ?? input.featureId;
  const [hint, setHint] = useState<SizeHint | null>(null);
  const model = viewer && version && rememberBoxes(viewer, version);
  const isActive = viewer !== null && (tool !== null || featureId !== null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the viewer knows the model's shape, and it answers later
  useEffect(() => {
    if (viewer === null || !model || (tool === null && featureId === null)) return;
    let isLatest = true;
    const withTyped = {
      ...draft,
      workingFeatures: draft.workingFeatures.map((feature) =>
        feature.featureId === typed?.featureId
          ? setSize(feature, typed.key, typed.expression)
          : feature,
      ),
    };
    const working =
      tool === null
        ? hintForFeature({ draft: withTyped, featureId: featureId!, model })
        : hintForTool({ draft, tool, model });
    // The hint is an extra. Editing goes on without it when the viewer is lost.
    void working
      .catch(() => null)
      .then((next) => {
        if (!isLatest) return;
        viewer.setHint(next !== null && "volumes" in next ? next.volumes : null);
        setHint(next);
      });
    return () => {
      isLatest = false;
    };
  }, [viewer, model, draft, tool, featureId, typed]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- threads share one viewer, so a hint must not outlive what it was for
  useEffect(() => {
    if (!isActive) return;
    return () => {
      viewer.setHint(null);
      setHint(null);
    };
  }, [viewer, isActive]);

  return isActive ? hint : null;
}
