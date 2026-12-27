import { type CadBatch, type CadDraft, canonicalJsonDigest } from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";

import type { CadBounds, CadEditPick, CadEditViewer } from "./cadEditing";
import { applyOperations } from "./cadFeatures";

/** The draft's own ids of the features an Apply added, by the id Onshape gave each of them. */
const placeholdersOf = (batch: Pick<CadBatch, "featureIds">) =>
  new Map(Object.entries(batch.featureIds).map(([placeholder, id]) => [String(id), placeholder]));

/**
 * A click on the rebuilt model names new features by Onshape's ids. The draft knows them by its own until
 * the next sync.
 */
export const inDraftIds = (
  pick: CadEditPick,
  batch: Pick<CadBatch, "featureIds"> | null,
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

/** What Onshape said of a feature that it could not build: at the check of a send, or before that at the sync. */
type FailedFeature =
  | { readonly at: "check"; /** Null when Onshape gave none. */ readonly reason: string | null }
  | { readonly at: "sync" };

/** The features that Onshape could not build as far as anybody knows, by the draft's own ids. */
export const failedFeatures = (
  batch: CadBatch | null,
  { manifest, operations, revision }: Pick<CadDraft, "manifest" | "operations" | "revision">,
): ReadonlyMap<string, FailedFeature> => {
  const failed = new Map<string, FailedFeature>();
  for (const [featureId, status] of Object.entries(manifest?.featureStatuses ?? {}))
    if (status === "ERROR") failed.set(featureId, { at: "sync" });
  // Of one that was changed since, nobody knows.
  for (const operation of operations)
    if (operation._tag === "update-feature") failed.delete(operation.feature.featureId);
  // After another edit nobody knows whether the problem is still there.
  if (batch === null || batch.plan.draftRevision !== revision) return failed;
  const { state } = batch;
  const problems =
    state._tag === "ready-to-merge"
      ? state.problems
      : state._tag === "failed" && state.failure._tag === "rebuild-failed"
        ? state.failure.problems
        : null;
  if (problems === null) return failed;
  const placeholders = placeholdersOf(batch);
  const idOf = ({ featureId }: (typeof problems)[number]) =>
    placeholders.get(featureId) ?? featureId;
  // Only this looked at every feature. A send can also fail before that.
  if (state._tag === "ready-to-merge") {
    const named = new Set<string>(problems.map(idOf));
    for (const featureId of failed.keys()) if (!named.has(featureId)) failed.delete(featureId);
  }
  for (const problem of problems)
    if (problem.status === "ERROR")
      failed.set(idOf(problem), { at: "check", reason: problem.reason });
  return failed;
};

type HoleSpot = Pick<CadEditPick, "point"> & {
  readonly normal: CadEditPick["point"];
  /**
   * For a face of this computer's own shape, which other changes can move or cut away: a digest of the draft
   * that it was picked on. Only while nothing but the hole was added to that, the face is where it was.
   */
  readonly pickedOn?: string;
  /** The face, where the hole was saved with its name although it was clicked on Onshape's shape. */
  readonly savedOn?: { readonly id: string; readonly name: string };
};

const STORAGE_KEY = "t3code:cad-hole-spots";
/** Of all drafts in this browser. One takes about a hundred bytes. */
const KEPT_SPOTS = 1_000;

const readSpots = (): Readonly<Record<string, HoleSpot>> => {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, HoleSpot>;
  } catch {
    return {};
  }
};

const digestOf = (
  operations: CadDraft["operations"],
  variableChanges: CadDraft["variableChanges"] = [],
) => canonicalJsonDigest([operations, variableChanges]);

/**
 * Remembers where the user clicked for a hole, until Apply has built it. Onshape's own feature has no
 * place for this. A hole added in another browser is not checked.
 */
export const rememberHole = (
  featureId: string,
  pick: CadEditPick,
  draft: Pick<CadDraft, "operations" | "variableChanges">,
  /** The name that the hole was saved with, for a face picked by Onshape's id. */
  savedName?: string,
) => {
  if (!pick.normal) return;
  const { id, point, normal, named } = pick;
  const face =
    named === undefined
      ? savedName !== undefined && { savedOn: { id, name: savedName } }
      : { pickedOn: digestOf(draft.operations, draft.variableChanges) };
  const spots = { ...readSpots(), [featureId]: { point, normal, ...face } };
  try {
    const kept = Object.fromEntries(Object.entries(spots).slice(-KEPT_SPOTS));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(kept));
  } catch {
    // The check is an extra. The hole is saved without it.
  }
};

/** The names that these holes, added in this browser, were saved with for this face of Onshape's shape. */
export const savedNamesOf = (faceId: string, holes: ReadonlyArray<string>) => {
  const spots = readSpots();
  return holes.flatMap((featureId) => {
    const face = spots[featureId]?.savedOn;
    return face?.id === faceId ? [face.name] : [];
  });
};

/** Boxes around curved faces come from triangles, which cut the corners off a circle. */
const TOLERANCE = 0.0005;

/**
 * Whether a hole's box opens at the clicked spot on the face and is centered on it. The face itself
 * may have moved when the same Apply changed other features, so then `faceMoved` skips the opening.
 */
export const isHoleAt = (box: CadBounds, spot: HoleSpot, faceMoved = false): boolean => {
  const { point, normal } = spot;
  const isTurned = normal.some((part) => Math.abs(part) > 0.001 && Math.abs(part) < 0.999);
  // Then the opening moves along more than one axis at once.
  if (faceMoved && isTurned) return isInLine(box, spot);
  return ([0, 1, 2] as const).every((axis) => {
    const [min, max] = [box.min[axis], box.max[axis]];
    const across = Math.abs(normal[axis]);
    if (across > 0.999) {
      return faceMoved || Math.abs((normal[axis] > 0 ? max : min) - point[axis]) < TOLERANCE;
    }
    const slack = TOLERANCE + (max - min) * 0.05;
    if (across < 0.001) return Math.abs((min + max) / 2 - point[axis]) < slack;
    return point[axis] > min - slack && point[axis] < max + slack;
  });
};

/** Whether the middle of a hole's box is straight above or below the clicked spot, as seen from its face. */
const isInLine = ({ min, max }: CadBounds, { point, normal }: HoleSpot) => {
  const axes = [0, 1, 2] as const;
  const offset = axes.map((axis) => (min[axis] + max[axis]) / 2 - point[axis]);
  const along = axes.reduce<number>((sum, axis) => sum + offset[axis]! * normal[axis], 0);
  const aside = axes.map((axis) => offset[axis]! - along * normal[axis]);
  const smallest = Math.min(...axes.map((axis) => max[axis] - min[axis]));
  return Math.hypot(...aside) < TOLERANCE + smallest * 0.05;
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
  const { operations, variableChanges } = batch.plan;
  // Main can have moved on between the sync and Apply, and brings its own changes.
  const isSameMain = batch.checkedAgainst === batch.plan.source.microversionId;
  const isOnlyAdded = operations.every(({ _tag }) => _tag === "add-feature");
  const holes = operations.flatMap((operation, index) => {
    if (operation._tag !== "add-feature") return [];
    const { featureId, suppressed } = operation.feature;
    const name = shownName(operation.feature);
    const spot = spots[featureId];
    const builtId = batch.featureIds[featureId];
    if (suppressed === true || spot === undefined || builtId === undefined) return [];
    // The sketch with its point comes right before it.
    const others = operations.filter((_, at) => at !== index && at !== index - 1);
    const isSame = isSameMain && spot.pickedOn === digestOf(others, variableChanges);
    const faceMoved = spot.pickedOn === undefined ? !isOnlyAdded : !isSame;
    return [{ name, spot, builtId, faceMoved }];
  });
  const built = await Promise.all(
    holes.map(async (hole) => ({ ...hole, box: await viewer.boundsOf(hole.builtId) })),
  );
  if (built.length > 0 && built.every(({ box }) => box === null)) return null;
  return built
    .filter(({ box, spot, faceMoved }) => box === null || !isHoleAt(box, spot, faceMoved))
    .map(({ name }) => name);
};
