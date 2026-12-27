import {
  type CadAssembly,
  type CadCircledSpot,
  type CadContextRecord,
  type CadDraft,
  type CadLocalResult,
  type CadPartStudioRef,
  type OnshapeFeature,
  OnshapeFeatureId,
} from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import { pieceId } from "@t3tools/shared/cadAssembly";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import { randomUUID } from "~/lib/utils";

import { missingFeatures } from "../panel/cadStage";
import { groupOf, nameAmong, type PickedPart, studioOf } from "../panel/robotRows";
import type { CadEditFound, CadEditSpot, CadReach, Vec3 } from "./cadEditing";

/** The most a record holds, from its schema in contracts. */
const MAX_FEATURES = 50;
const MAX_IDS = 100;
const MAX_ID_LENGTH = 64;
const MAX_PIECES = 20;
const MAX_PIECE_ID_LENGTH = 1_000;
const MAX_SPOTS = 5;
const MAX_DOUBTFUL = 5;
const MAX_COPIES = 3;
const MAX_MAKERS = 5;
/** One id outside the schema would cost the message its whole record. */
const fits = (id: string) => id !== "" && id.trim() === id && id.length <= MAX_ID_LENGTH;

/** What the user points at: faces, edges, or features chosen in the list. */
export interface CadSelected {
  readonly label: string;
  readonly found: ReadonlyArray<Pick<CadEditFound, "kind" | "id" | "featureIds">>;
  readonly featureIds: ReadonlyArray<string>;
  /** Where a circled area is, the largest surfaces first. */
  readonly spots?: ReadonlyArray<CadEditSpot>;
  /** Where a face or edge was clicked. */
  readonly clickedAt?: Vec3;
}

/** To a tenth, which is finer than anybody draws. Adding 0 turns -0 into 0. */
const inMillimeters = (meters: number) => Math.round(meters * 1e4) / 10 + 0;
const toMillimeters = ([x, y, z]: Vec3): Vec3 => [
  inMillimeters(x),
  inMillimeters(y),
  inMillimeters(z),
];
const reachInMillimeters = ([x, y, z]: CadReach): CadReach => [
  x === null ? null : inMillimeters(x),
  y === null ? null : inMillimeters(y),
  z === null ? null : inMillimeters(z),
];

/** `transform` goes column by column. */
const moved = (transform: ReadonlyArray<number>, [x, y, z]: Vec3): Vec3 => {
  const along = (row: number) =>
    transform[row]! * x + transform[4 + row]! * y + transform[8 + row]! * z + transform[12 + row]!;
  return [along(0), along(1), along(2)];
};

/** Where each copy of a part is on the robot. Of another configuration it has another shape, so not those. */
const copiesOf = (partId: string, source: CadPartStudioRef, robot: CadAssembly) =>
  robot.pieces.flatMap((piece) => {
    const { shape, state, transform, path } = piece;
    const studio = studioOf(robot, piece);
    const isCopy =
      shape?.partId === partId &&
      robot.sources[shape.source]?.configuration === "default" &&
      studio?.elementId === source.elementId &&
      studio.documentId === source.documentId &&
      studio.workspaceId === source.workspaceId;
    const isThere = state === "shown" || state === "hidden";
    return isCopy && isThere && transform !== null ? [{ id: pieceId(path), transform }] : [];
  });

const placeOf = ({ isSeeThrough, middle, isMiddleOnIt, min, max }: CadEditSpot) => ({
  isSeeThrough,
  middle: toMillimeters(middle),
  isMiddleOnIt,
  min: reachInMillimeters(min),
  max: reachInMillimeters(max),
});

const spotOnSynced = (
  spot: CadEditSpot,
  source: CadPartStudioRef,
  robot: CadAssembly | null,
): CadCircledSpot => {
  const { partId, faceId, middle } = spot;
  const copies = robot === null ? [] : copiesOf(partId, source, robot);
  const told = copies.filter(({ id }) => id.length <= MAX_PIECE_ID_LENGTH).slice(0, MAX_COPIES);
  return {
    partId,
    faceId,
    ...placeOf(spot),
    onRobot: told.map(({ id, transform }) => ({
      pieceId: id,
      middle: toMillimeters(moved(transform, middle)),
    })),
    moreOnRobot: copies.length - told.length,
  };
};

const labelled = (feature: OnshapeFeature) => ({
  featureId: feature.featureId,
  name: sanitizeComposerContextLabel(shownName(feature), "cad"),
});

/** The draft's own names of features, in its order. Those that have left it are not among them. */
const namedInDraft = ({ workingFeatures }: CadDraft, ids: ReadonlyArray<string>) =>
  workingFeatures.flatMap((feature) =>
    ids.includes(feature.featureId) ? [labelled(feature)] : [],
  );

/** On this computer's own rebuild, a face is told by the features that made it. */
const spotOnLocal = (
  spot: CadEditSpot,
  found: CadSelected["found"],
  draft: CadDraft,
): CadCircledSpot => {
  const face = found.find(({ kind, id }) => kind === "face" && id === spot.faceId);
  return {
    partId: null,
    faceId: null,
    ...(spot.faceId !== null && {
      madeBy: namedInDraft(draft, face?.featureIds ?? []).slice(0, MAX_MAKERS),
    }),
    ...placeOf(spot),
    onRobot: [],
    moreOnRobot: 0,
  };
};

/**
 * The chat's record of a selection. It is the only way an agent learns what the user pointed at.
 * `local` is this computer's rebuild when that is on screen. Onshape does not know its faces and
 * edges, so their ids are left out, and the record says which shape it was, who made them and where
 * they are. `robot` is what the part is open beside.
 */
export function cadContextRecord(
  { label, found, featureIds, spots: circled = [], clickedAt }: CadSelected,
  draft: CadDraft,
  local: CadLocalResult | null,
  robot: CadAssembly | null,
): CadContextRecord {
  const source = draft.manifest?.source ?? null;
  const wanted = new Set(featureIds);
  // The draft's own name and order first. A feature it deletes still made faces on the old model.
  const known = [...draft.workingFeatures, ...draft.baseFeatures].filter(({ featureId }) =>
    wanted.delete(featureId),
  );
  const features =
    local === null
      ? [
          ...known.map(labelled),
          ...[...wanted].map((id) => ({
            featureId: OnshapeFeatureId.make(id),
            name: sanitizeComposerContextLabel(id, "cad"),
          })),
        ]
      : namedInDraft(draft, featureIds);
  // Without Onshape's model the ids are this computer's own, and mean nothing to an agent.
  const named = source === null || local !== null ? [] : found;
  const idsOf = (kind: CadEditFound["kind"]) => [
    ...new Set(named.flatMap((each) => (each.kind === kind ? each.id : []))),
  ];
  const [faceIds, edgeIds] = [idsOf("face"), idsOf("edge")];
  const spots =
    local !== null
      ? circled.slice(0, MAX_SPOTS).map((spot) => spotOnLocal(spot, found, draft))
      : source === null
        ? []
        : circled
            .filter(({ partId, faceId }) => fits(partId) && (faceId === null || fits(faceId)))
            .slice(0, MAX_SPOTS)
            .map((spot) => spotOnSynced(spot, source, robot));
  const [clicked] = found;
  const kept = {
    features: features.slice(0, MAX_FEATURES),
    faceIds: faceIds.filter(fits).slice(0, MAX_IDS),
    edgeIds: edgeIds.filter(fits).slice(0, MAX_IDS),
  };
  return {
    version: 1,
    kind: "cad",
    contextId: toKindScopedComposerContextId("cad", randomUUID()),
    label: sanitizeComposerContextLabel(label, "cad"),
    source,
    ...kept,
    ...(spots.length > 0 && { spots }),
    ...(local !== null && found.length + spots.length > 0
      ? {
          localShape: {
            draftRevision: local.draftRevision,
            isOlder: local.draftRevision < draft.revision,
            missing: (local.partly?.leftOut ?? missingFeatures(local)).length,
            ...(local.partly && {
              inParts: {
                doubtful: local.partly.doubtful.length,
                names: local.partly.doubtful
                  .slice(0, MAX_DOUBTFUL)
                  .map(({ name }) => sanitizeComposerContextLabel(name, "cad").slice(0, 80)),
                missesParts: local.partly.missesParts === true,
              },
            }),
          },
        }
      : {}),
    ...(local !== null &&
      clickedAt !== undefined &&
      clicked !== undefined && {
        clicked: { kind: clicked.kind, at: toMillimeters(clickedAt) },
      }),
    leftOut:
      features.length -
      kept.features.length +
      (faceIds.length - kept.faceIds.length) +
      (edgeIds.length - kept.edgeIds.length),
  };
}

const robotRecord = (
  assembly: CadAssembly,
  label: string,
  ids: ReadonlyArray<string>,
  robotPart: Omit<NonNullable<CadContextRecord["robotPart"]>, "robot" | "count" | "pieceIds">,
): CadContextRecord => ({
  version: 1,
  kind: "cad",
  contextId: toKindScopedComposerContextId("cad", randomUUID()),
  label: sanitizeComposerContextLabel(label, "cad"),
  source: assembly.ref,
  features: [],
  faceIds: [],
  edgeIds: [],
  robotPart: {
    ...robotPart,
    robot: sanitizeComposerContextLabel(assembly.name, "cad"),
    count: ids.length,
    pieceIds: ids.filter((id) => id.length <= MAX_PIECE_ID_LENGTH).slice(0, MAX_PIECES),
  },
  leftOut: 0,
});

/** The same for parts that were put on the robot here. */
export const newPartContextRecord = (
  ids: ReadonlyArray<string>,
  assembly: CadAssembly,
  label: string,
) =>
  robotRecord(assembly, label, ids, {
    group: null,
    partStudio: null,
    isLinked: false,
    isNew: true,
  });

/** The same for a part of the robot, or several alike. `label` is what the panel calls them. */
export function robotContextRecord(
  { piece, ids, isTogether }: PickedPart,
  assembly: CadAssembly,
  label: string,
): CadContextRecord {
  const group = isTogether ? groupOf(assembly, piece) : undefined;
  const studio = studioOf(assembly, piece);
  return robotRecord(assembly, label, ids, {
    group:
      group === undefined
        ? null
        : sanitizeComposerContextLabel(nameAmong(assembly.pieces, group), "cad"),
    partStudio: studio?.elementId ?? null,
    isLinked: piece.shape !== null && studio === null,
  });
}
