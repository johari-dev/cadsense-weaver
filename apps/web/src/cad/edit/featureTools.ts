import {
  type CadDraft,
  type CadLocalResult,
  type CadNamedFace,
  type CadOperation,
  type OnshapeFeature,
  OnshapeFeatureId,
} from "@t3tools/contracts";

import { randomUUID } from "~/lib/utils";

import type { CadEditPick } from "./cadEditing";
import {
  isReadable,
  type SizeLabel,
  sizesOf,
  typedExpression,
  undefinedVariable,
  type VariableSource,
} from "./cadFeatures";
import {
  newChamfer,
  newExtrude,
  newFillet,
  newHole,
  pointAtSpot,
  type SpotOnFace,
  spotOnFace,
} from "./newFeatures";

type Features = ReadonlyArray<OnshapeFeature>;

interface EdgeTool<Kind> {
  readonly kind: Kind;
  /** Faces and edges, in the order they were clicked. */
  readonly picks: ReadonlyArray<CadEditPick>;
  readonly size: string;
}

/** The feature being added. Nothing is in the draft until every input is there. */
export type FeatureTool =
  | EdgeTool<"fillet">
  | EdgeTool<"chamfer">
  | {
      readonly kind: "extrude";
      readonly pick: CadEditPick | null;
      readonly size: string;
      readonly operation: "ADD" | "REMOVE";
    }
  | {
      readonly kind: "hole";
      readonly pick: CadEditPick | null;
      readonly spot: SpotOnFace | null;
      /** A typed position that is not a plain length. The hole must not be saved at the old one. */
      readonly unread: Readonly<Partial<Record<"x" | "y", string>>>;
      readonly size: string;
      readonly through: boolean;
      readonly depth: string;
    };
export type FeatureToolKind = FeatureTool["kind"];

/** Why a click was not used, or what is still missing. The panel words each one. */
export type ToolProblem =
  | "pick-edge"
  | "edge-without-name"
  | "pick-flat-face"
  | "slanted-face"
  | "size"
  | "size-unit"
  | "comma"
  | "position"
  | "face-in-use"
  | "unnamed-face"
  | "draft-moved"
  | "variable-below"
  | "depth"
  | "depth-unit";

/** The size each kind of feature asks for first. */
export const SIZE_NAMES = {
  hole: "diameter",
  extrude: "depth",
  fillet: "radius",
  chamfer: "distance",
} as const satisfies Record<FeatureToolKind, SizeLabel>;

/** Starts from the size last used for this kind of feature. */
export const startTool = (kind: FeatureToolKind, features: Features): FeatureTool => {
  const like = features.findLast(({ featureType }) => featureType === kind);
  const size = like
    ? (sizesOf(like).sizes.find(({ label }) => label === SIZE_NAMES[kind])?.expression ?? "")
    : "";
  switch (kind) {
    case "fillet":
    case "chamfer":
      return { kind, picks: [], size };
    case "extrude":
      return { kind, pick: null, size, operation: "ADD" };
    case "hole":
      return { kind, pick: null, spot: null, unread: {}, size, through: true, depth: "" };
  }
};

/** Uses a click on the model, or says why it cannot. A second click on an edge takes it out again. */
export const pickWithTool = (
  tool: FeatureTool,
  pick: CadEditPick,
): FeatureTool | { readonly problem: ToolProblem } => {
  if (tool.kind === "fillet" || tool.kind === "chamfer") {
    if (pick.kind === "part") return { problem: "pick-edge" };
    // Saved in a feature, an empty id would name nothing in Onshape.
    if (pick.id === "") return { problem: "edge-without-name" };
    const others = tool.picks.filter(({ id }) => id !== pick.id);
    return {
      ...tool,
      picks: others.length < tool.picks.length ? others : [...tool.picks, pick],
    };
  }
  const { normal } = pick;
  if (pick.kind !== "face" || normal === null || normal === undefined) {
    return { problem: "pick-flat-face" };
  }
  if (tool.kind === "extrude") return { ...tool, pick };
  const spot = spotOnFace(pick.point, normal);
  return spot === null ? { problem: "slanted-face" } : { ...tool, pick, spot, unread: {} };
};

const METERS = { mm: 0.001, cm: 0.01, m: 1, in: 0.0254 } as const;
type LengthUnit = keyof typeof METERS;

/** The unit of a typed length, so a position reads in the same one. `#pin` ends in a name, not a unit. */
export const unitOf = (expression: string): LengthUnit =>
  /#[\p{L}_][\p{L}\p{N}_]*$/u.test(expression.trim()) ? "mm" : unitAtEnd(expression);
const unitAtEnd = (expression: string): LengthUnit =>
  (/(?:[\d.)]\s*\*?\s*|\s)(mm|cm|m|in)$/.exec(expression.trim())?.[1] as LengthUnit | undefined) ??
  "mm";

export const positionText = (meters: number, unit: LengthUnit) =>
  `${Number((meters / METERS[unit]).toFixed(4))} ${unit}`;

/** Moves the hole to a typed position. Anything but a plain length is kept for the user to finish. */
export const moveHole = (
  tool: Extract<FeatureTool, { kind: "hole" }>,
  axis: "x" | "y",
  text: string,
  unit: LengthUnit,
): FeatureTool => {
  const { pick } = tool;
  const [, number, typedUnit] =
    /^([-+]?(?:\d+\.?\d*|\.\d+))\s*(mm|cm|m|in)?$/.exec(text.trim()) ?? [];
  if (number === undefined || !pick?.normal || tool.spot === null) {
    return { ...tool, unread: { ...tool.unread, [axis]: text } };
  }
  const { [axis]: _read, ...unread } = tool.unread;
  const spot = { ...tool.spot, [axis]: Number(number) * METERS[(typedUnit as LengthUnit) ?? unit] };
  const point = pointAtSpot(pick.point, pick.normal, spot);
  return { ...tool, spot, unread, pick: { ...pick, point } };
};

/** The face and part a tool works on, as its feature names them. */
const pickedOn = ({ id, partId, named }: CadEditPick) =>
  named === undefined
    ? { face: { id }, part: { id: partId } }
    : { face: { query: named.face }, part: { query: named.part } };

/**
 * A hole on Onshape's shape by the name of its face, which this computer can build as well. Only while the
 * draft has no changes, because its faces can look otherwise after them, and with the names of this very draft.
 */
export const withSyncedName = (
  tool: FeatureTool,
  draft: Pick<CadDraft, "revision" | "operations" | "variableChanges">,
  built: Pick<CadLocalResult, "draftRevision" | "syncedFaces"> | null,
): FeatureTool => {
  if (tool.kind !== "hole" || tool.pick === null || built?.draftRevision !== draft.revision)
    return tool;
  if (draft.operations.length > 0 || draft.variableChanges.length > 0) return tool;
  const { pick } = tool;
  const known = built.syncedFaces?.find(({ faceId }) => faceId === pick.id);
  if (known === undefined) return tool;
  return { ...tool, pick: { ...pick, named: { face: known.face, part: known.part } } };
};

/** Whether a new feature that is not in Onshape yet would share this face with the tool's own. */
const isFaceInUse = (
  tool: FeatureTool,
  unsynced: Features,
  names: ReadonlyArray<CadNamedFace> | null,
): boolean => {
  if (tool.kind !== "extrude" && tool.kind !== "hole") return false;
  const id = JSON.stringify(tool.pick?.id);
  const known = names?.find(({ faceId }) => faceId === tool.pick?.id);
  // The other one can hold the face by its name. Until the names are here, it could be any that has one.
  const name =
    names === null ? '"query=qCapEntity(' : known && JSON.stringify(`query=${known.face};`);
  return unsynced.some(({ featureType, parameters }) => {
    // Holes share a face well. An extrude replaces it, and takes away what others start from.
    const conflicts =
      featureType === "extrude" ||
      (tool.kind === "extrude" && ["newSketch", "fillet", "chamfer"].includes(featureType));
    const text = JSON.stringify(parameters ?? null);
    return conflicts && [id, name].some((held) => held !== undefined && text.includes(held));
  });
};

const readSize = (text: string) =>
  typedExpression(text, { key: "", label: "length", parameterId: "", expression: "" });

/** The sizes of `tool` that do not read as sizes, as they would be saved. */
export const doubtfulSizes = (tool: FeatureTool): ReadonlyArray<string> =>
  [tool.size, ...(tool.kind === "hole" && !tool.through ? [tool.depth] : [])].flatMap((text) => {
    const read = readSize(text);
    return "expression" in read && !isReadable(read.expression) ? [read.expression] : [];
  });

const SIZE_PROBLEMS = { empty: "size", "needs-unit": "size-unit", comma: "comma" } as const;
const DEPTH_PROBLEMS = { empty: "depth", "needs-unit": "depth-unit", comma: "comma" } as const;

/**
 * The first input that is missing, or the operations that add the finished feature. Picked ids are the
 * synced model's, and new features change them, so what holds one goes right after the last synced feature.
 * A hole goes last, by its sketch, and so does what holds a `named` face, after the features that made it.
 * `names` are those of Onshape's faces, null while they are not known yet.
 */
export const finishTool = (
  tool: FeatureTool,
  draft: VariableSource,
  names: ReadonlyArray<CadNamedFace> | null = [],
): { readonly problem: ToolProblem } | { readonly operations: ReadonlyArray<CadOperation> } => {
  const features = draft.workingFeatures;
  const add = (feature: OnshapeFeature, afterFeatureId: OnshapeFeatureId | null): CadOperation => ({
    _tag: "add-feature",
    feature,
    afterFeatureId,
  });
  const synced = new Set(draft.baseFeatures.map(({ featureId }) => featureId));
  const lastSynced = features.findLastIndex(({ featureId }) => synced.has(featureId));
  const unsynced = features.slice(lastSynced + 1);
  // Neither of these changes any geometry, and a size may use such a variable.
  const next = unsynced.findIndex(
    ({ featureType }) => featureType !== "newSketch" && featureType !== "assignVariable",
  );
  // A face with a name keeps it, and the features that made it have to come first.
  const isNamed = "pick" in tool && tool.pick?.named !== undefined;
  const pickPlace = next === -1 || isNamed ? features.length : lastSynced + 1 + next;
  const beforePick = features[pickPlace - 1]?.featureId ?? null;

  const picked = tool.kind === "fillet" || tool.kind === "chamfer" ? tool.picks : tool.pick;
  if (picked === null) return { problem: "pick-flat-face" };
  if ("length" in picked && picked.length === 0) return { problem: "pick-edge" };
  const size = readSize(tool.size);
  if ("problem" in size) return { problem: SIZE_PROBLEMS[size.problem] };

  if (!isNamed && isFaceInUse(tool, unsynced, names)) return { problem: "face-in-use" };
  const above = tool.kind === "hole" ? features : features.slice(0, pickPlace);
  const depthText = tool.kind === "hole" && !tool.through ? tool.depth : "";
  const missing = undefinedVariable(draft, above, `${size.expression} ${depthText}`);
  // One that is defined nowhere is only a warning, because a configuration may define it.
  if (missing !== null && undefinedVariable(draft, features, `#${missing}`) === null) {
    return { problem: "variable-below" };
  }

  switch (tool.kind) {
    case "fillet":
    case "chamfer": {
      const entityIds = tool.picks.map(({ id }) => id);
      return {
        operations: [
          add(
            tool.kind === "fillet"
              ? newFillet(named(features, "Fillet"), { entityIds, radius: size.expression })
              : newChamfer(named(features, "Chamfer"), { entityIds, distance: size.expression }),
            beforePick,
          ),
        ],
      };
    }
    case "extrude":
      return {
        operations: [
          add(
            newExtrude(named(features, "Extrude"), {
              ...pickedOn(tool.pick!),
              depth: size.expression,
              operation: tool.operation,
            }),
            beforePick,
          ),
        ],
      };
    case "hole": {
      if (Object.keys(tool.unread).length > 0) return { problem: "position" };
      const depth = tool.through ? null : readSize(tool.depth);
      if (depth !== null && "problem" in depth) {
        return { problem: DEPTH_PROBLEMS[depth.problem] };
      }
      const holeName = named(features, "Hole");
      const [sketch, hole] = newHole(
        { featureId: newFeatureId(), name: `${holeName.name} point` },
        holeName,
        {
          ...pickedOn(tool.pick!),
          spot: tool.spot!,
          diameter: size.expression,
          depth: depth?.expression ?? null,
        },
      );
      const isLastSynced = lastSynced === features.length - 1;
      return {
        operations: [
          add(sketch, features[isNamed ? features.length - 1 : lastSynced]?.featureId ?? null),
          add(hole, isNamed || isLastSynced ? sketch.featureId : features.at(-1)!.featureId),
        ],
      };
    }
  }
};

/** Letters and digits only, because later features name it inside Onshape's query text. */
const newFeatureId = () => OnshapeFeatureId.make(`New${randomUUID().replaceAll("-", "")}`);

/** Named as Onshape would, so the draft and the document read the same. */
const named = (features: Features, base: string) => {
  const taken = new Set(features.map(({ name }) => name));
  let number = 1;
  while (taken.has(`${base} ${number}`)) number += 1;
  return { featureId: newFeatureId(), name: `${base} ${number}` };
};
