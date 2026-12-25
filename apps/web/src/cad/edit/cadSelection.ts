import {
  type CadAssembly,
  type CadContextRecord,
  type CadDraft,
  type CadLocalResult,
  OnshapeFeatureId,
} from "@t3tools/contracts";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import { randomUUID } from "~/lib/utils";

import { missingFeatures } from "../panel/cadStage";
import { groupOf, nameAmong, type PickedPart, studioOf } from "../panel/robotRows";
import type { CadEditFound } from "./cadEditing";

/** The most a record holds, from its schema in contracts. */
const MAX_FEATURES = 50;
const MAX_IDS = 100;
const MAX_ID_LENGTH = 64;
const MAX_PIECES = 20;
const MAX_PIECE_ID_LENGTH = 1_000;
/** One id outside the schema would cost the message its whole record. */
const fits = (id: string) => id !== "" && id.trim() === id && id.length <= MAX_ID_LENGTH;

/** What the user points at: faces, edges, or features chosen in the list. */
export interface CadSelected {
  readonly label: string;
  readonly found: ReadonlyArray<Pick<CadEditFound, "kind" | "id">>;
  readonly featureIds: ReadonlyArray<string>;
}

/**
 * The chat's record of a selection. It is the only way an agent learns what the user pointed at.
 * `local` is this computer's rebuild when that is on screen. Onshape does not know its faces and
 * edges, so their ids are left out and the record says which shape it was.
 */
export function cadContextRecord(
  { label, found: picked, featureIds }: CadSelected,
  draft: CadDraft,
  local: CadLocalResult | null,
): CadContextRecord {
  const found = local === null ? picked : [];
  const wanted = new Set(featureIds);
  // The draft's own name and order first. A feature it deletes still made faces on the old model.
  const known = [...draft.workingFeatures, ...draft.baseFeatures].filter(({ featureId }) =>
    wanted.delete(featureId),
  );
  const features = [
    ...known.map(({ featureId, name }) => ({ featureId, name })),
    ...[...wanted].map((id) => ({ featureId: OnshapeFeatureId.make(id), name: id })),
  ];
  // Without Onshape's model the ids are this computer's own, and mean nothing to an agent.
  const source = draft.manifest?.source ?? null;
  const named = source === null ? [] : found;
  const idsOf = (kind: CadEditFound["kind"]) => [
    ...new Set(named.flatMap((each) => (each.kind === kind ? each.id : []))),
  ];
  const [faceIds, edgeIds] = [idsOf("face"), idsOf("edge")];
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
    features: kept.features.map(({ featureId, name }) => ({
      featureId,
      name: sanitizeComposerContextLabel(name, "cad"),
    })),
    faceIds: kept.faceIds,
    edgeIds: kept.edgeIds,
    ...(local !== null && picked.length > 0
      ? {
          localShape: {
            draftRevision: local.draftRevision,
            isOlder: local.draftRevision < draft.revision,
            missing: missingFeatures(local).length,
          },
        }
      : {}),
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
