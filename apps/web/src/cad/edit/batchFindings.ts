import type { CadBatch, CadDraft } from "@t3tools/contracts";

import type { CadBounds, CadEditPick, CadEditViewer } from "./cadEditing";

/** What the last Apply found wrong, by the draft's own feature id. Null when Onshape gave no reason. */
export const problemsByFeature = (
  batch: CadBatch | null,
  draft: Pick<CadDraft, "revision">,
): ReadonlyMap<string, string | null> => {
  // After another edit nobody knows whether the problem is still there.
  if (batch === null || batch.plan.draftRevision !== draft.revision) return new Map();
  const { state } = batch;
  const problems =
    state._tag === "failed" && state.failure._tag === "rebuild-failed"
      ? state.failure.problems
      : [];
  const placeholders = new Map(
    Object.entries(batch.featureIds).map(([placeholder, id]) => [String(id), placeholder]),
  );
  return new Map(
    problems
      .filter(({ status, brokenBefore }) => status === "ERROR" && !brokenBefore)
      .map(({ featureId, reason }) => [placeholders.get(featureId) ?? featureId, reason]),
  );
};

type HoleSpot = Pick<CadEditPick, "point"> & { readonly normal: CadEditPick["point"] };

const STORAGE_KEY = "t3code:cad-hole-spots";
const KEPT_SPOTS = 200;

const readSpots = (): Readonly<Record<string, HoleSpot>> => {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, HoleSpot>;
  } catch {
    return {};
  }
};

/**
 * Remembers where the user clicked for a hole, until Apply has built it. Onshape's own feature has no
 * place for this. A hole added in another browser is not checked.
 */
export const rememberHole = (featureId: string, pick: CadEditPick) => {
  if (!pick.normal) return;
  const spots = { ...readSpots(), [featureId]: { point: pick.point, normal: pick.normal } };
  try {
    const kept = Object.fromEntries(Object.entries(spots).slice(-KEPT_SPOTS));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(kept));
  } catch {
    // The check is an extra. The hole is saved without it.
  }
};

/** Boxes around curved faces come from triangles, which cut the corners off a circle. */
const TOLERANCE = 0.0005;

/**
 * Whether a hole's box opens at the clicked spot on the face and is centered on it. The face itself
 * may have moved when the same Apply changed other features, so then `faceMoved` skips the opening.
 */
export const isHoleAt = (box: CadBounds, { point, normal }: HoleSpot, faceMoved = false): boolean =>
  ([0, 1, 2] as const).every((axis) => {
    const [min, max] = [box.min[axis], box.max[axis]];
    const across = Math.abs(normal[axis]);
    if (across > 0.999) {
      return faceMoved || Math.abs((normal[axis] > 0 ? max : min) - point[axis]) < TOLERANCE;
    }
    const slack = TOLERANCE + (max - min) * 0.05;
    if (across < 0.001) return Math.abs((min + max) / 2 - point[axis]) < slack;
    return point[axis] > min - slack && point[axis] < max + slack;
  });

/**
 * Names the new holes that did not land where the user clicked. Onshape can report such a hole as fine, so
 * this looks at the rebuilt model. `viewer` must be showing that batch's model.
 */
export const misplacedHoles = async (
  batch: CadBatch,
  viewer: Pick<CadEditViewer, "boundsOf">,
): Promise<ReadonlyArray<string>> => {
  const spots = readSpots();
  const holes = batch.plan.operations.flatMap((operation) => {
    if (operation._tag !== "add-feature") return [];
    const { featureId, name, suppressed } = operation.feature;
    const spot = spots[featureId];
    const builtId = batch.featureIds[featureId];
    return suppressed === true || spot === undefined || builtId === undefined
      ? []
      : [{ name, spot, builtId }];
  });
  const faceMoved = batch.plan.operations.some(({ _tag }) => _tag !== "add-feature");
  const found = await Promise.all(
    holes.map(async ({ name, spot, builtId }) => {
      const box = await viewer.boundsOf(builtId);
      return box !== null && isHoleAt(box, spot, faceMoved) ? [] : [name];
    }),
  );
  return found.flat();
};
