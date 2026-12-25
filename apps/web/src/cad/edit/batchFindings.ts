import type { CadBatch, CadDraft, OnshapeFeatureId } from "@t3tools/contracts";

import type { CadBounds, CadEditPick, CadEditViewer } from "./cadEditing";
import { applyOperations } from "./cadFeatures";

/** The draft's own ids of the features an Apply added, by the id Onshape gave each of them. */
const placeholdersOf = (batch: CadBatch) =>
  new Map(Object.entries(batch.featureIds).map(([placeholder, id]) => [String(id), placeholder]));

/**
 * A click on the rebuilt model names new features by Onshape's ids. The draft knows them by its own until
 * the next sync.
 */
export const inDraftIds = (
  pick: CadEditPick,
  batch: CadBatch | null,
  { workingFeatures }: Pick<CadDraft, "workingFeatures">,
): CadEditPick => {
  if (batch === null || pick.featureIds === undefined) return pick;
  const known = new Set<string>(workingFeatures.map(({ featureId }) => featureId));
  const placeholders = placeholdersOf(batch);
  return {
    ...pick,
    featureIds: pick.featureIds.map((id) => (known.has(id) ? id : (placeholders.get(id) ?? id))),
  };
};

/** The features of the model on screen, by the draft's ids: as synced, or as the batch rebuilt it. */
export const featuresOnModel = (
  { baseFeatures, manifest }: Pick<CadDraft, "baseFeatures" | "manifest">,
  rebuiltBy: CadBatch | null,
) =>
  // After a sync the operations no longer belong on these features.
  rebuiltBy !== null && rebuiltBy.plan.source.microversionId === manifest?.source.microversionId
    ? applyOperations(baseFeatures, rebuiltBy.plan.operations)
    : baseFeatures;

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
  const placeholders = placeholdersOf(batch);
  return new Map(
    problems
      .filter(({ status, brokenBefore }) => status === "ERROR" && !brokenBefore)
      .map(({ featureId, reason }) => [placeholders.get(featureId) ?? featureId, reason]),
  );
};

type HoleSpot = Pick<CadEditPick, "point"> & {
  readonly normal: CadEditPick["point"];
  /** For a face with a name, which a size changed since can move: the feature that made it. */
  readonly faceMadeBy?: OnshapeFeatureId;
};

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
  const { point, normal, named } = pick;
  const spot: HoleSpot = {
    point,
    normal,
    ...(named !== undefined && { faceMadeBy: named.madeBy }),
  };
  const spots = { ...readSpots(), [featureId]: spot };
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

/** The spot where its face is now. It is an end of what the extrude made, so the box around that ends there. */
const onFaceOf = ({ min, max }: CadBounds, { point, normal }: HoleSpot): HoleSpot["point"] => {
  const along = (axis: 0 | 1 | 2) =>
    Math.abs(normal[axis]) > 0.999 ? (normal[axis] > 0 ? max : min)[axis] : point[axis];
  return [along(0), along(1), along(2)];
};

/**
 * Names the new holes that did not land where the user clicked. Onshape can report such a hole as fine, so
 * this looks at the rebuilt model. `viewer` must be showing that batch's model. Null when the model does
 * not know what any new hole made, because Onshape would not say.
 */
export const misplacedHoles = async (
  batch: CadBatch,
  viewer: Pick<CadEditViewer, "boundsOf">,
): Promise<ReadonlyArray<string> | null> => {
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
  const built = await Promise.all(
    holes.map(async ({ name, builtId, spot }) => {
      const { faceMadeBy } = spot;
      const [box, made] = await Promise.all([
        viewer.boundsOf(builtId),
        faceMadeBy === undefined
          ? null
          : viewer.boundsOf(batch.featureIds[faceMadeBy] ?? faceMadeBy),
      ]);
      const now = made === null ? spot : { ...spot, point: onFaceOf(made, spot) };
      const isUnknown = faceMadeBy === undefined ? faceMoved : made === null;
      return { name, box, isRight: box !== null && isHoleAt(box, now, isUnknown) };
    }),
  );
  if (built.length > 0 && built.every(({ box }) => box === null)) return null;
  return built.filter(({ isRight }) => !isRight).map(({ name }) => name);
};
