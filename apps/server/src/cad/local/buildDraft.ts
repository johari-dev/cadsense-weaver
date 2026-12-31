import type {
  CadLocalFeature,
  CadMateCenter,
  CadNamedFace,
  CadLocalStop,
  CadPartLook,
  OnshapeFeature,
  OnshapeFeatureId,
} from "@t3tools/contracts";
import { VARIABLE_REFERENCE } from "@t3tools/shared/cadVariables";
import { shownName } from "@t3tools/shared/cadNames";
import {
  type CustomFeatureSource,
  type Changes,
  isPart,
  changesBetween,
  curveKind,
  FsMap,
  type FsValue,
  FsTagged,
  changesSince,
  movesWithoutDeletedFaces,
  prepareComparison,
  entitiesByBody,
  type BodyMesh,
  type Entity,
  type FeatureListJson,
  type FeatureScriptRuntime,
  type PartStudio,
  type Rebuild,
  type Rebuilt,
  type RebuiltFeature,
  type SketchReferences,
  tessellate,
} from "@t3tools/featurescript";

import { BUILT_IN } from "../mirror/featureList.ts";
import { resolveCenters } from "../mates/resolveCenters.ts";
import { isEdited, isJsonObject } from "../batch/sameFeatureJson.ts";
import { readShapeFile } from "../models/joinParts.ts";
import { withLooks } from "../models/partLooks.ts";
import type { TessellatedBody, TessellatedEdges } from "../models/readTessellation.ts";
import { type ModelDetails, writeModelFile } from "../models/writeModelFile.ts";
import {
  type SavedDeletion,
  type MirrorPlane,
  type Present,
  isReference,
  simplePlacement,
  previewBodies,
} from "./previewBodies.ts";
import {
  extrusionCounts,
  isShaping,
  knownParts,
  originalParts,
  partByPart,
  type PartByPart,
} from "./partByPart.ts";
import { plateDrawing } from "./plateDrawing.ts";
import { syncedMirrorPlane } from "./syncedMirrorPlane.ts";

export type TableVariable = { readonly name: string } & (
  | {
      /**
       * What Onshape worked out, such as `0.025 meter`, so whatever its formula needs is not needed here. Null
       * when nobody here knows it.
       */
      readonly value: string | null;
      /** It is not known because the draft's new values may reach it. */
      readonly mayChange?: true;
    }
  | {
      /** To be worked out here. It may refer to variables before it in the list. */
      readonly formula: string;
      /** Onshape's own word for what it may be, such as `LENGTH`. */
      readonly type: string;
      /** The name the user knows it by. */
      readonly shownAs: string;
    }
);

export interface DraftToBuild {
  /** A partial drawing of an edit must differ from the synced file. */
  readonly changesOnly?: boolean;
  /** Synced parts unchanged in the last drawing, before additional sizes. */
  readonly previouslySynced?: readonly string[];
  /** Apply to the result of the size pass, never to the original mesh. */
  readonly bodyEdits?: readonly OnshapeFeature[];
  readonly deletions?: readonly SavedDeletion[];
  /** Names the draft. Another draft than the last one is built from its first feature. */
  readonly draft: string;
  readonly customFeatures?: readonly CustomFeatureSource[];
  readonly features: ReadonlyArray<OnshapeFeature>;
  /** What the part's Variable Studios give it. Of two with one name, the last counts. */
  readonly variables: ReadonlyArray<TableVariable>;
  /** What a sketch refers to where the list has only Onshape's ids, by the engine's own key. */
  readonly references: ReadonlyArray<readonly [string, string]>;
  /** Features that fail in Onshape too, and are unchanged since. */
  readonly mayFail: ReadonlyArray<OnshapeFeatureId>;
  /** Names and colors of what comes out. A part without a name is called after the feature that made it. */
  readonly looks: ReadonlyArray<CadPartLook>;
  /** Move Face features explicitly reported OK in the synced feature list. */
  readonly okMoves?: ReadonlyArray<OnshapeFeatureId>;
  /** Circular edges picked by mates in the assembly of this draft. */
  readonly mateQueries?: ReadonlyArray<string>;
}

/** The part as it was synced, for one that this computer does not rebuild as Onshape has it. */
export interface Original extends Pick<
  DraftToBuild,
  "features" | "variables" | "references" | "mayFail" | "customFeatures" | "mateQueries" | "okMoves"
> {
  /** Onshape's shape of it, as a model file. */
  readonly onshape: Uint8Array;
}

/** A draft of such a part, shown part by part. See `partByPart`. */
export interface BuiltPartly extends Omit<PartByPart, "withheld"> {
  /** A sketch edit placed a point on the other side of its dimension. Sketch coordinates in metres. */
  readonly sketchMoves?: ReadonlyArray<{
    readonly featureId: OnshapeFeatureId;
    readonly entityId: string;
    readonly drawn: readonly [number, number];
    readonly solved: readonly [number, number];
  }>;
  readonly bodyPreview?: true;
  /** Original solid for each occurrence, including copies in a body drawing. */
  readonly origins?: Readonly<Record<string, string>>;
  readonly copies?: Readonly<Record<string, string>>;
  readonly sketchSigns?: Readonly<Record<string, readonly [number, number]>>;
  /** Synced sources selected by each successful body operation. */
  readonly deletions?: readonly SavedDeletion[];
  readonly uncheckedDeletions?: readonly OnshapeFeatureId[];
  /** A deletion removed a doubtful body from the list of visible parts. */
  readonly deletedDoubtful?: true;
  readonly targets?: Readonly<Record<string, readonly string[]>>;
  readonly variablesByBody?: Readonly<Record<string, readonly string[]>>;
  readonly drawnVariables?: readonly string[];
  readonly estimatedParts?: Readonly<
    Record<string, { readonly name: string; readonly thickness: number }>
  >;
  /** Drawn by the plate estimate only. Keep the actual run statuses for preview checks. */
  readonly estimatedFeatures?: readonly OnshapeFeatureId[];
  readonly missingParts?: Readonly<Record<string, readonly string[]>>;
  readonly centers?: ReadonlyArray<CadMateCenter>;
  readonly baseCenters?: ReadonlyArray<CadMateCenter>;
  /**
   * Every feature of the draft. `NOT_BUILT` is one that could not be built, or that made something which
   * may not be shown.
   */
  readonly features: ReadonlyArray<CadLocalFeature>;
}

export interface BuiltDraft {
  readonly extrusions?: Readonly<Record<string, number>>;
  readonly features: ReadonlyArray<CadLocalFeature>;
  readonly stop: CadLocalStop | null;
  /** The model file's bytes, null when no solid came out. */
  readonly model: Uint8Array | null;
  /** The faces of it that a new feature can name. */
  readonly namedFaces: ReadonlyArray<CadNamedFace>;
  /** How many leading features were kept from the last build. */
  readonly reused: number;
}

/** Drawn in the default gray, which is what white means to `writeModelFile`. */
const NO_COLOR = [255, 255, 255, 255] as const;

const makersOf = ({ createdBy, alsoCreatedBy = [] }: Entity) => {
  // An operation's id starts with its feature's.
  const features = [createdBy, ...alsoCreatedBy].flatMap(([feature]) => feature ?? []);
  return [...new Set(features)] as Array<OnshapeFeatureId>;
};

type Drawing = Map<
  Entity["shape"],
  { readonly mesh: BodyMesh; readonly owned: ReturnType<ReturnType<typeof entitiesByBody>> }
>;

/** The shape so far as a model file. Its face and edge ids are the engine's own. */
const modelOf = (
  { geometry, oc }: Rebuild,
  nameOf: (featureId: string) => string,
  bodyIds?: ReadonlySet<string>,
  previous?: Drawing,
) => {
  if (geometry === null || oc === null) return null;
  const entitiesOf = entitiesByBody(geometry);
  // The mesh indexes faces, edges and vertices by position. IDs can shift, so check
  // the exact oriented shapes in order and always write today's IDs and makers below.
  const meshed = (body: Entity) => {
    const prior = previous?.get(body.shape);
    if (!prior) return;
    const owned = entitiesOf(body.id);
    for (const kind of ["FACE", "EDGE", "VERTEX"] as const) {
      const was = prior.owned[kind];
      if (
        owned[kind].length !== was.length ||
        owned[kind].some((e, i) => e.shape !== was[i]!.shape)
      )
        return;
    }
    return { ...prior.mesh, bodyId: body.id, name: `${body.createdBy.join(".")} (${body.id})` };
  };
  const meshes = tessellate(oc, geometry, bodyIds && { bodyIds, meshed });
  previous?.clear();
  if (meshes.length === 0) return null;
  // Leaving one out would pass for a part that is not there.
  if (meshes.some(({ groups }) => groups.length === 0)) return "undrawable";
  const edges = new Map<string, TessellatedEdges>();
  const faceFeatureIds: Record<string, ReadonlyArray<OnshapeFeatureId>> = {};
  const solidParts: Record<string, boolean> = {};

  const bodies = meshes.map((mesh): TessellatedBody => {
    const { bodyId, groups, outline } = mesh;
    const owned = entitiesOf(bodyId);
    for (const face of owned.FACE) faceFeatureIds[face.id] = makersOf(face);
    // Nothing is highlighted, so there is one group, with the faces one after another.
    const [group] = groups;
    const { positions = [], normals = [], indices = [], faces: faceOf = [] } = group ?? {};
    const faceVertexEnds = owned.FACE.map(() => 0);
    const faceEnds = owned.FACE.map(() => 0);
    faceOf.forEach((face) => (faceVertexEnds[face]! += 1));
    for (let at = 0; at < indices.length; at += 3) faceEnds[faceOf[indices[at]!]!]! += 3;
    for (let face = 1; face < owned.FACE.length; face += 1) {
      faceVertexEnds[face]! += faceVertexEnds[face - 1]!;
      faceEnds[face]! += faceEnds[face - 1]!;
    }
    edges.set(bodyId, linesOf(owned.EDGE, outline));
    const body = geometry.entities.get(bodyId);
    if (body) previous?.set(body.shape, { mesh, owned });
    solidParts[bodyId] = body?.bodyType === "SOLID";
    const maker = body?.createdBy[0] ?? "";
    return {
      id: bodyId,
      name: nameOf(maker),
      faces: owned.FACE.map(({ id }) => ({ id, color: NO_COLOR })),
      positions: [...positions],
      normals: [...normals],
      faceVertexEnds,
      indices: [...indices],
      faceEnds,
    };
  });
  // Only publish complete BODY answers. A maker can have an undrawn
  // wire, or a split whose ownership the replay cannot establish.
  const creators = new Map<string, string[]>();
  if (!bodyIds) {
    const unknown = new Set<string>();
    for (const body of geometry.entities.values()) {
      if (body.type !== "BODY") continue;
      for (const [id] of body.maybeCreatedBy ?? []) if (id) unknown.add(id);
      for (const id of makersOf(body)) {
        if (body.ranOn || !Object.hasOwn(solidParts, body.id)) unknown.add(id);
        else {
          const ids = creators.get(id);
          if (ids) ids.push(body.id);
          else creators.set(id, [body.id]);
        }
      }
    }
    for (const id of unknown) creators.delete(id);
  }
  const details: ModelDetails = {
    partColors: {},
    solidParts,
    faceFeatureIds,
    ...(creators.size > 0 && {
      bodyQueries: {
        solids: Object.keys(solidParts).filter((id) => solidParts[id]),
        createdBy: Object.fromEntries(creators),
      },
    }),
  };
  return writeModelFile(bodies, edges, details);
};

/**
 * Asked for all of them at once, which takes milliseconds, because the shape is gone after the build. Only
 * faces of the feature that their part began with: a size changed later can part any other from it, and
 * then the two names are of different parts.
 */
const namedFacesOf = ({ geometry, pick }: Rebuild): Array<CadNamedFace> => {
  if (geometry === null) return [];
  const entitiesOf = entitiesByBody(geometry);
  return [...geometry.entities.values()].flatMap(({ id, type, bodyType }) => {
    if (type !== "BODY" || bodyType !== "SOLID") return [];
    const part = pick(id);
    if ("refused" in part) return [];
    return entitiesOf(id).FACE.flatMap((entity) => {
      const [maker] = entity.createdBy;
      const isOfFirst =
        part.query === `qCreatedBy(makeId(${JSON.stringify(maker)}), EntityType.BODY)`;
      const face = isOfFirst ? pick(entity.id) : null;
      return face === null || "refused" in face
        ? []
        : [{ faceId: entity.id, face: face.query, part: part.query }];
    });
  });
};

/** Joins each edge's segments, which follow each other, into one line. */
const linesOf = (
  entities: ReadonlyArray<Entity>,
  outline: ReturnType<typeof tessellate>[number]["outline"],
): TessellatedEdges => {
  const ids: Array<string> = [];
  const points: Array<number> = [];
  const ends: Array<number> = [];
  if (outline === undefined) return { ids, points, ends };
  let last = -1;
  for (let end = 0; end < outline.edgeOf.length; end += 2) {
    const edge = outline.edgeOf[end]!;
    if (edge !== last) {
      if (last !== -1) ends.push(points.length / 3);
      ids.push(entities[edge]!.id);
      points.push(...outline.edges.subarray(end * 3, end * 3 + 3));
      last = edge;
    }
    points.push(...outline.edges.subarray(end * 3 + 3, end * 3 + 6));
  }
  if (last !== -1) ends.push(points.length / 3);
  return { ids, points, ends };
};

/** A number, a length or an angle, as Onshape writes them. Others, such as lists, have no form an input takes. */
const isReadable = (name: string, value: string) =>
  /^[A-Za-z_]\w*$/.test(name) &&
  /^-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?(?: (?:meter|radian|degree))?$/.test(value) &&
  Number.isFinite(Number.parseFloat(value));

/** Null for a value that cannot be read. */
const inputOf = (variable: TableVariable) =>
  "formula" in variable
    ? variable.formula
    : variable.value !== null && isReadable(variable.name, variable.value)
      ? variable.value
      : null;

/**
 * Variable features that set the table's values. They go before the part's own, so a variable feature
 * with the same name still has the last word, as in Onshape.
 */
const rowsOf = (
  inputs: ReadonlyArray<{
    readonly name: string;
    readonly expression: string;
    readonly type?: string;
  }>,
  features: DraftToBuild["features"],
): FeatureListJson["features"] => {
  // The engine knows an id only by its letters, digits and underscores. None may be a feature's.
  let prefix = "VariableStudioRow";
  while (features.some(({ featureId }) => featureId.replace(/\W/g, "_").startsWith(prefix)))
    prefix += "_";
  return inputs.map(({ name, expression, type = "" }, index) => {
    // Without it, a length of 20 degrees would only be noticed by the feature that uses it.
    const kind = ["LENGTH", "ANGLE", "NUMBER"].includes(type) ? type : "ANY";
    return {
      btType: "BTMFeature-134",
      featureId: `${prefix}${index}`,
      featureType: "assignVariable",
      name: `#${name}`,
      namespace: "",
      suppressed: false,
      parameters: [
        { btType: "BTMParameterString-149", parameterId: "name", value: name },
        {
          btType: "BTMParameterEnum-145",
          parameterId: "variableType",
          enumName: "VariableType",
          value: kind,
        },
        {
          btType: "BTMParameterQuantity-147",
          parameterId: `${kind.toLowerCase()}Value`,
          expression,
        },
      ],
    };
  });
};

const readable = (code: string) => {
  const words = code.replaceAll("_", " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** What the engine is given for a draft, or for the part before it. */
const inputsOf = ({
  features,
  variables,
  references,
  mayFail,
}: Pick<DraftToBuild, "features" | "variables" | "references" | "mayFail">) => {
  // Of two with one name the last counts, whether it can be read or not.
  const table = [...new Map(variables.map((variable) => [variable.name, variable])).values()];
  const inputs = table.flatMap((variable) => {
    const expression = inputOf(variable);
    return expression === null ? [] : [{ ...variable, expression }];
  });
  const rows = rowsOf(inputs, features);
  // The engine checks what it reads, and stops at anything it does not know.
  const list: FeatureListJson = {
    features: [...rows, ...(features as unknown as FeatureListJson["features"])],
  };
  const sketchReferences: SketchReferences = new Map(references);
  return { table, inputs, rows, list, references: sketchReferences, mayFail };
};

/**
 * What to call someone's own feature whose name is only a `#value`: Onshape fills that in from what the feature
 * works out, which is not in any input here. Null when its name says something.
 */
const calledIn = (
  features: DraftToBuild["features"],
  { featureId }: Pick<RebuiltFeature, "featureId">,
) => {
  const feature = features.find((one) => one.featureId === featureId);
  return feature?.namespace && /^#\w+$/.test(feature.name) ? feature.featureType : null;
};

/** An offset acts on the bodies of the selected faces. Require all of them
 * to have a unique match in the original, including the parts not edited. */
function checkedMove(
  rebuild: Rebuild,
  feature: FeatureListJson["features"][number],
  known: ReadonlyMap<string, string>,
) {
  const at = rebuild.features.findIndex((f) => f.featureId === feature.featureId);
  const pick = feature.parameters.find((p) => p.parameterId === "moveFaces")?.queries?.[0];
  if (!pick?.queryString || rebuild.features[at]?.status !== "OK") return false;
  const faces = rebuild.find(at, pick.queryString.replace(/^query=|;$/g, ""));
  if (!faces?.length || faces.length !== pick.deterministicIds?.length) return false;
  const before = rebuild.models[at]!.geometry;
  const bodies = new Set<string>();
  for (const id of faces) {
    const face = before.entities.get(id);
    if (face?.type !== "FACE" || !known.has(face.body)) return false;
    bodies.add(face.body);
  }
  // A later split can leave one piece with the original id. Matching it
  // alone says nothing about its sibling.
  for (const [child, parents] of rebuild.geometry!.continued)
    if (parents.some((id) => bodies.has(id) && !before.continued.get(child)?.includes(id)))
      return false;
  return true;
}

/** Plain data only. The worker can keep this after the geometry kernel exits. */
export interface JudgedOriginal {
  readonly moves?: ReturnType<typeof movesWithoutDeletedFaces>;
  readonly arcNames: Rebuild["arcNames"];
  readonly base: ReturnType<typeof originalParts>;
  readonly comparison: ReturnType<typeof prepareComparison>;
  readonly known: ReadonlyMap<string, string>;
  readonly baseCenters: ReadonlyArray<CadMateCenter>;
}

// Table changes can legitimately move a synced point through the origin. Check
// only its own geometry and dimension, including a new sketch’s initial drawing.
function reversedDimensions(
  { features, models }: Rebuild,
  current: readonly OnshapeFeature[],
  prior: ReadonlyMap<OnshapeFeatureId, OnshapeFeature>,
) {
  const named = (
    items: OnshapeFeature["entities"] | undefined,
    id: string,
  ): OnshapeFeature["entities"] | undefined =>
    Array.isArray(items)
      ? items.find((item: OnshapeFeature["entities"]) => isJsonObject(item) && item.entityId === id)
      : undefined;
  const moves: Array<NonNullable<BuiltPartly["sketchMoves"]>[number]> = [];
  for (const [i, run] of features.entries()) {
    if (run.featureType !== "newSketch") continue;
    const sketch = current.find((f) => f.featureId === run.featureId);
    if (!sketch || sketch.namespace) continue;
    const { featureId } = sketch;
    const old = prior.get(featureId);
    for (const step of models[i + 1]!.sketches.slice(models[i]!.sketches.length)) {
      for (const { constraintId, entityId, drawn, solved } of step.moves) {
        if (
          old &&
          !isEdited(named(old.entities, entityId), named(sketch.entities, entityId)) &&
          !isEdited(named(old.constraints, constraintId), named(sketch.constraints, constraintId))
        )
          continue;
        moves.push({ featureId, entityId, drawn, solved });
      }
    }
  }
  return moves;
}

function vector(value: FsValue): MirrorPlane["normal"] | null {
  if (!(value instanceof FsTagged) || !Array.isArray(value.value) || value.value.length !== 3)
    return null;
  const [x, y, z] = value.value.map((v: FsValue) =>
    v instanceof FsTagged && v.value instanceof FsMap ? v.value.getField("value") : v,
  );
  return typeof x === "number" &&
    typeof y === "number" &&
    typeof z === "number" &&
    Number.isFinite(Math.hypot(x, y, z))
    ? [x, y, z]
    : null;
}

/** Resolve once against the worker's final prefix. Only pass the unique
 * entity to std, which otherwise may use the first of several matches. */
function placementGeometry(
  runtime: FeatureScriptRuntime,
  rebuild: Rebuild,
  available: (id: string) => boolean,
  synced: ReadonlyMap<string, string>,
  uses: Changes["uses"],
  list: FeatureListJson,
  input: DraftToBuild,
  doubtful: ReadonlySet<string>,
  original: Original | undefined,
  confirmed: Set<string>,
) {
  // A plane keeps the position it had when it was defined. Verify every
  // intermediate sketch/plane there, before a later move can change its support.
  const verified = new Set(BUILT_IN);
  const supports = new Map<string, string[]>();
  for (const body of rebuild.geometry!.entities.values()) {
    if (!isPart(body)) continue;
    for (const maker of makersOf(body)) {
      const parts = supports.get(maker) ?? [];
      parts.push(body.id);
      supports.set(maker, parts);
    }
  }
  const definitions = new Map(list.features.map((f) => [f.featureId, f]));
  const positions = new Map(rebuild.features.map((f, index) => [f.featureId, index]));
  const pending = new Set(input.bodyEdits?.map((f) => f.featureId));
  const uncertain = new Set<string>();
  const readsUnknown = (text: string) =>
    [...text.matchAll(VARIABLE_REFERENCE)].some(([, name]) => uncertain.has(name!));
  const unique =
    (index: number, parents?: ReadonlySet<string>) => (pick: string, saved: boolean) => {
      if (index < 0) return false;
      const found = rebuild.find(index, pick);
      if (found?.length !== 1) return false;
      if (!saved) return true;
      const entity = rebuild.models[index]!.geometry.entities.get(found[0]!);
      const sketch = entity?.sketch;
      return (
        (entity?.type === "VERTEX" || entity?.type === "EDGE") &&
        !!sketch?.entityId &&
        sketch.sketchId.length === 1 &&
        (!parents || parents.has(sketch.sketchId[0]!))
      );
    };
  const reference = (feature: OnshapeFeature, present: Present) => {
    const { featureId } = feature;
    const parents = uses.get(featureId);
    const definition = definitions.get(featureId);
    if (!definition?.parameters) return false;
    const { parameters, entities = [], constraints = [] } = definition;
    const inputs = [
      ...parameters,
      ...entities.flatMap((e) => e.parameters ?? []),
      ...constraints.flatMap((c) => c.parameters ?? []),
    ];
    // Resolve filters and saved picks where the guide was defined, before
    // a later operation can move or delete their support.
    const one = unique(positions.get(featureId) ?? -1, parents ?? undefined);
    const safe =
      available(featureId) &&
      parents &&
      !definition.subFeatures?.length &&
      inputs.every(
        (p) =>
          !p.items?.length &&
          (!p.expression || !readsUnknown(p.expression)) &&
          (p.queries ?? []).every((q) =>
            q.queryString
              ? simplePlacement(q.queryString, parents, one)
              : q.deterministicIds?.length &&
                q.deterministicIds.every((id) => ["IB", "JCC", "JDC", "JEC"].includes(id)),
          ),
      );
    // A measurement may have read bodies before the operation that moved
    // them. Do not use it, even through another variable or a sketch.
    if (feature.featureType === "assignVariable") {
      const name = parameters.find((p) => p.parameterId === "name")?.value;
      const mode = parameters.find((p) => p.parameterId === "mode")?.value;
      if (typeof name !== "string") return false;
      if (!safe || (mode !== undefined && mode !== "ASSIGNED") || parents.size) {
        uncertain.add(name);
        return false;
      }
      uncertain.delete(name);
    }
    if (!safe) return false;
    for (const id of parents) {
      if (verified.has(id)) continue;
      const parts = supports.get(id);
      if (
        !available(id) ||
        !parts?.length ||
        !parts.every((part) => {
          const mapped = synced.get(part);
          return mapped !== undefined && present(mapped);
        })
      )
        return false;
    }
    verified.add(featureId);
    return true;
  };
  for (const f of input.features)
    if (isReference(f) && !pending.has(f.featureId)) reference(f, (id) => !doubtful.has(id));
  const resolve = (query: string, present: Present) => {
    if (!simplePlacement(query, undefined, unique(rebuild.features.length))) return null;
    const found = rebuild.find(rebuild.features.length, query);
    const entity = found?.length === 1 ? rebuild.geometry?.entities.get(found[0]!) : undefined;
    if (!entity || !entity.createdBy[0] || !available(entity.createdBy[0])) return null;
    const body = rebuild.geometry?.entities.get(entity.body);
    if (!body) return null;
    if (body.construction || body.sketch) {
      if (!verified.has(entity.createdBy[0])) return null;
    } else {
      const id = synced.get(body.id);
      if (!id || !present(id)) return null;
    }
    const pick = runtime.callStd("query.fs", "qTransient", [entity.id]);
    return { entity, pick };
  };
  const plane = (query: string, present: Present): MirrorPlane | null => {
    try {
      const selected = resolve(query, present);
      if (!selected) {
        if (!original) return null;
        const result = syncedMirrorPlane(
          runtime,
          input,
          original,
          list.features,
          query,
          (q) => {
            const vertex = resolve(q, present);
            return vertex?.entity.type === "VERTEX"
              ? vector(
                  runtime.callStd("evaluate.fs", "evVertexPoint", [
                    rebuild.context,
                    FsMap.empty.set("vertex", vertex.pick),
                  ]),
                )
              : null;
          },
          (expr) => runtime.dialogQuantity(rebuild.context, expr, "distance"),
        );
        if (result) confirmed.add(list.features.at(-1)!.featureId);
        return result;
      }
      const plane = runtime.callStd("evaluate.fs", "evPlane", [
        rebuild.context,
        FsMap.empty.set("face", selected.pick),
      ]);
      if (!(plane instanceof FsTagged) || !(plane.value instanceof FsMap)) return null;
      const normal = vector(plane.value.getField("normal"));
      const origin = vector(plane.value.getField("origin"));
      return normal && origin && Math.abs(Math.hypot(...normal) - 1) < 1e-8
        ? { normal, origin }
        : null;
    } catch {
      return null;
    }
  };
  const line = (selected: NonNullable<ReturnType<typeof resolve>>) => {
    const { entity, pick } = selected;
    const oc = rebuild.oc;
    if (!oc || entity.type !== "EDGE" || !rebuild.models.at(-1)?.knowsWay(entity)) return null;
    const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(entity.shape));
    if (curveKind(curve) !== "Line") return null;
    const axis = runtime.callStd("evaluate.fs", "evAxis", [
      rebuild.context,
      FsMap.empty.set("axis", pick),
    ]);
    if (!(axis instanceof FsTagged) || !(axis.value instanceof FsMap)) return null;
    const origin = vector(axis.value.getField("origin"));
    const direction = vector(axis.value.getField("direction"));
    return origin && direction && Math.abs(Math.hypot(...direction) - 1) < 1e-8
      ? { origin, direction }
      : null;
  };
  return {
    plane,
    reference,
    quantity(text: string, kind: "distance" | "count" | "angle") {
      // A later variable assignment must never change an earlier pattern.
      if (
        text.includes("#") &&
        input.bodyEdits?.some(
          (f) => f.featureType === "assignVariable" && !verified.has(f.featureId),
        )
      )
        return null;
      return readsUnknown(text) ? null : runtime.dialogQuantity(rebuild.context, text, kind);
    },
    direction(query: string, present: Present) {
      try {
        const selected = resolve(query, present);
        if (!selected) return null;
        if (selected.entity.type === "FACE") return plane(query, present)?.normal ?? null;
        return line(selected)?.direction ?? null;
      } catch {
        return null;
      }
    },
    rotation(query: string, present: Present, radians: number) {
      try {
        const selected = resolve(query, present);
        const axis = selected && line(selected);
        const oc = rebuild.oc;
        if (!oc || !axis) return null;
        const turn = new oc.gp_Trsf();
        turn.SetRotation(
          new oc.gp_Ax1(new oc.gp_Pnt(...axis.origin), new oc.gp_Dir(...axis.direction)),
          radians,
        );
        return [1, 2, 3].map((i) => [1, 2, 3, 4].map((j) => turn.Value(i, j)));
      } catch {
        return null;
      }
    },
  };
}

export const yieldToEdit = Symbol();

/** Rebuilds one draft after another, keeping what the next one of the same draft can start from. */
export const makeBuilder = (
  runtime: FeatureScriptRuntime,
  on: {
    readonly onFeature: (featureId: OnshapeFeatureId) => void;
    /** After the last feature, before the model file is made. */
    readonly onDrawing: () => void;
  },
) => {
  const stateOf = (featureId: OnshapeFeatureId, run?: RebuiltFeature): CadLocalFeature => ({
    featureId,
    // Without a run it is suppressed, which is how it should be.
    status: run?.status ?? "OK",
    message: run?.message ?? (run?.statusEnum ? readable(run.statusEnum) : null),
    parameterId: run?.faultyParameters[0] ?? null,
  });
  let current: { readonly draft: string; readonly studio: PartStudio } | null = null;
  const studioOf = (draft: string) => {
    if (current?.draft !== draft) current = { draft, studio: runtime.partStudio() };
    return current.studio;
  };
  /** Of its own: the other one ends at the first stop, and would keep nothing after it for this one. */
  type Inputs = Pick<
    DraftToBuild,
    "features" | "variables" | "references" | "mayFail" | "customFeatures" | "okMoves"
  >;
  const keyOf = (
    { features, variables, references, mayFail, okMoves, customFeatures }: Inputs,
    moves: JudgedOriginal["moves"],
  ) =>
    JSON.stringify([
      features,
      variables,
      references,
      mayFail,
      okMoves,
      customFeatures,
      moves?.size ? [...moves] : [],
    ]);
  let inParts: {
    readonly draft: string | null;
    readonly studio: PartStudio;
    readonly key?: string;
  } | null = null;
  const nameIn = (features: DraftToBuild["features"]) => {
    const names = new Map<string, string>(features.map((one) => [one.featureId, shownName(one)]));
    return (featureId: string) => names.get(featureId) ?? "Part";
  };
  /** Goes on past what can't be built, and says so of nothing. */
  const rebuiltPast = (
    draft: string | null,
    base: Inputs,
    { list: before, references, rows, mayFail }: ReturnType<typeof inputsOf>,
    arcNames: "sync" | ReadonlyMap<string, string | null>,
    assembly = false,
    moves?: JudgedOriginal["moves"],
    keepGoing?: () => boolean,
  ): Rebuilt => {
    const list = moves?.size
      ? { features: before.features.map((f) => moves.get(f.featureId) ?? f) }
      : before;
    // The preparing chat can rebuild from its own history even if a trial
    // move was dropped. Only an exact, unedited base can cross chats.
    const warmed = inParts?.key !== undefined && inParts.key === keyOf(base, moves);
    const studio =
      inParts && (warmed || (!assembly && inParts.draft === draft))
        ? inParts.studio
        : runtime.partStudio();
    if (!assembly) inParts = { draft, studio };
    else if (!inParts) inParts = { draft, studio, key: keyOf(base, moves) };
    const rebuild = studio.rebuild(list, {
      ...(base.customFeatures && { customFeatures: base.customFeatures }),
      arcNames,
      references,
      mayFail: new Set<string>(mayFail),
      leaveOut: true,
      onFeature: (index, featureId) => {
        if (keepGoing && !keepGoing()) throw yieldToEdit;
        if (index >= rows.length) on.onFeature(featureId as OnshapeFeatureId);
      },
    });
    if (moves?.size && rebuild.leftOut.some((id) => moves.has(id))) {
      return {
        list: {
          features: list.features.map((f, i) =>
            rebuild.leftOut.includes(f.featureId) ? before.features[i]! : f,
          ),
        },
        references,
        rebuild,
      };
    }
    return { list, references, rebuild };
  };

  const prime = (
    inputs: Inputs,
    checked?: Pick<JudgedOriginal, "moves">,
    keepGoing?: () => boolean,
  ) => {
    if (keepGoing && !keepGoing()) return;
    const original = inputsOf(inputs);
    // Before the mesh arrives try exactly what prepare will check. A
    // restored judgment may already have rejected every trial move.
    const trials = () => movesWithoutDeletedFaces(original.list.features, inputs.okMoves ?? []);
    const moves = checked ? checked.moves : trials();
    if (inParts) {
      if (inParts.draft !== null) return;
      const key = keyOf(inputs, moves);
      if (inParts.key !== key) {
        // Only a matching judgment can replace the speculative list.
        // The studio replays from the first move that it ruled out.
        if (!checked || inParts.key !== keyOf(inputs, trials())) return;
        inParts = { ...inParts, key };
      }
    }
    try {
      rebuiltPast(null, inputs, original, "sync", true, moves, keepGoing);
    } catch (error) {
      // PartStudio keeps the completed prefix if onFeature stops the rebuild.
      if (error !== yieldToEdit) throw error;
    }
  };

  const prepare = (
    draft: string,
    original: Original,
    assembly = false,
    keepGoing?: () => boolean,
  ): JudgedOriginal => {
    const { onshape } = original;
    const inputs = inputsOf(original);
    const moves = movesWithoutDeletedFaces(inputs.list.features, original.okMoves ?? []);
    const base = rebuiltPast(draft, original, inputs, "sync", assembly, moves, keepGoing);
    if (keepGoing && !keepGoing()) throw yieldToEdit;
    const model = modelOf(base.rebuild, nameIn(original.features));
    if (keepGoing && !keepGoing()) throw yieldToEdit;
    const known =
      model === null || model === "undrawable"
        ? new Map<string, string>()
        : knownParts(model, onshape);
    // A different missing pick can still stop the move. Keep the strict
    // query in the comparison and the draft if the trial did no work.
    for (const [id, feature] of moves) {
      if (base.rebuild.leftOut.includes(id)) moves.delete(id);
      else if (!checkedMove(base.rebuild, feature, known))
        return prepare(draft, { ...original, okMoves: [] }, assembly, keepGoing);
    }
    const baseCenters = resolveCenters(base.rebuild, original.mateQueries ?? []).flatMap(
      (center) => {
        const partId = known.get(center.partId);
        return partId === undefined ? [] : [{ ...center, partId }];
      },
    );
    return {
      base: originalParts(base.rebuild),
      arcNames: base.rebuild.arcNames,
      ...(moves.size > 0 && { moves }),
      comparison: prepareComparison(base),
      known,
      baseCenters,
    };
  };

  // Feature edits need the untouched picks. Keep their comparison for as
  // long as the worker keeps the checked original, even across size edits.
  const strictOriginals = new WeakMap<JudgedOriginal, JudgedOriginal>();

  // Only the previous partial mesh is reusable. Coverage is still relative to the synced model.
  const previousDrawing: Drawing = new Map();
  /** Null when nothing of the change can be shown for certain: then there is only the original. */
  const buildPartly = (
    input: DraftToBuild,
    original: Original,
    judged = prepare(input.draft, original),
    restored?: ReadonlySet<string>,
  ): BuiltPartly | null => {
    const sameSelections =
      JSON.stringify(input.features) === JSON.stringify(original.features) &&
      JSON.stringify(input.references) === JSON.stringify(original.references);
    if (judged.moves && !sameSelections) {
      let strict = strictOriginals.get(judged);
      if (!strict) {
        strict = prepare(input.draft, { ...original, okMoves: [] });
        strictOriginals.set(judged, strict);
      }
      judged = strict;
    }
    const { base, comparison, known, baseCenters, arcNames, moves } = judged;
    if (known.size === 0) return null;
    const inputs = inputsOf(input);
    const draft = rebuiltPast(
      input.draft,
      original,
      inputs,
      sameSelections ? arcNames : new Map([...arcNames.keys()].map((name) => [name, null])),
      false,
      moves,
    );
    const changes =
      changesSince(comparison, draft) ??
      changesBetween(
        rebuiltPast(input.draft, original, inputsOf(original), "sync", false, moves),
        draft,
      );
    if (!sameSelections) {
      const prior = new Map(original.features.map((f) => [f.featureId, f]));
      const sketchMoves = reversedDimensions(draft.rebuild, input.features, prior);
      if (sketchMoves.length) {
        const omitted = new Set<string>(sketchMoves.map((m) => m.featureId));
        // Rebuild without the suspect edits. Keeping an entire synced plate
        // instead would also discard an independent change to its height.
        for (const { featureId, suppressed } of input.features)
          if (
            !suppressed &&
            [...(changes.shapedBy.get(featureId) ?? [])].some((id) => omitted.has(id))
          )
            omitted.add(featureId);
        const features = input.features.flatMap((f) =>
          omitted.has(f.featureId) ? (prior.get(f.featureId) ?? []) : f,
        );
        // The old sketch can support a retained body but cannot prove a
        // direction for new copies after the user edited its axis.
        const partial = buildPartly(
          { ...input, features },
          original,
          judged,
          new Set([...(restored ?? []), ...omitted]),
        );
        if (!partial) return null;
        const { level: _, ...picture } = partial;
        const byId = new Map(partial.features.map((f) => [f.featureId, f]));
        return {
          ...picture,
          sketchMoves: [...sketchMoves, ...(partial.sketchMoves ?? [])],
          features: [...input.features, ...(input.bodyEdits ?? [])].map(({ featureId }) =>
            omitted.has(featureId) || !byId.has(featureId)
              ? { featureId, status: "NOT_BUILT", message: null, parameterId: null }
              : byId.get(featureId)!,
          ),
        };
      }
    }
    on.onDrawing();
    // partByPart takes every unchanged mesh straight from the synced file.
    const drawn = modelOf(draft.rebuild, nameIn(input.features), changes.made, previousDrawing);
    if (drawn === "undrawable") return null;
    const tableChanged = JSON.stringify(input.variables) !== JSON.stringify(original.variables);
    const { withheld, unchanged, incomplete, ...shown } = partByPart({
      onshape: original.onshape,
      known,
      base,
      draft: draft.rebuild,
      drawn,
      original: original.features,
      features: input.features,
      sizeOnly:
        !input.mayFail.length &&
        !original.mayFail.length &&
        JSON.stringify(input.features) === JSON.stringify(original.features) &&
        JSON.stringify(input.references) === JSON.stringify(original.references) &&
        tableChanged &&
        [...original.variables, ...input.variables].every(
          (v) => inputOf(v) !== null && !("mayChange" in v && v.mayChange),
        ),
      changes,
      ...(input.changesOnly && { changesOnly: true }),
      ...(sameSelections &&
        input.previouslySynced && { previouslySynced: new Set(input.previouslySynced) }),
    });
    const leftOut = new Set(draft.rebuild.leftOut);
    const ran = new Map(draft.rebuild.features.map((one) => [one.featureId, one]));
    const states = input.features.map(({ featureId }): CadLocalFeature => {
      if (leftOut.has(featureId) || withheld.has(featureId))
        return { featureId, status: "NOT_BUILT", message: null, parameterId: null };
      return stateOf(featureId, ran.get(featureId));
    });
    // A solved sketch or construction plane can change placement without
    // changing a single source mesh. Never resurrect a removed solid.
    const file = shown.file ?? (unchanged ? original.onshape : null);
    const plates = restored
      ? undefined
      : plateDrawing(original, input, changes, { ...shown, file });
    const estimate = plates?.plate;
    if (plates?.file) {
      shown.file = plates.file;
      delete shown.level;
    }
    const source = shown.file ?? file;
    let coverage:
      | Pick<
          BuiltPartly,
          | "missingParts"
          | "variablesByBody"
          | "drawnVariables"
          | "estimatedParts"
          | "estimatedFeatures"
        >
      | undefined;
    if ((input.bodyEdits || incomplete.size || plates) && source) {
      // Only the maker and its input sketches describe this body's dimensions.
      // Following every upstream pick also counts unrelated sizes on other bodies.
      const byId = new Map<string, OnshapeFeature>(input.features.map((f) => [f.featureId, f]));
      const built = new Set<string>(
        states.filter((s) => s.status === "OK").map((s) => s.featureId),
      );
      const synced = new Map<string, OnshapeFeature>(
        original.features.map((f) => [f.featureId, f]),
      );
      const issues = new Map<OnshapeFeatureId, string>();
      const placed = new Map<string, string>();
      for (const [before, after] of changes.sameShape) {
        const id = known.get(before);
        if (id) placed.set(after, id);
      }
      for (const part of shown.made)
        if (part.syncedPartId) placed.set(part.partId, part.syncedPartId);
      const confirmed = new Set<string>();
      // A skipped union can connect a cut's target to a later import.
      // Neither scope nor feature order can clear an individual deletion.
      const unseen = new Set([...base.leftOut, ...leftOut, ...withheld]);
      // A skipped custom feature can read a variable inside its code even
      // when its parameters name only the body it works on.
      const variableChanged =
        tableChanged ||
        [...original.features, ...input.features].some(
          (f) => f.featureType === "assignVariable" && changes.features.has(f.featureId),
        );
      const riskyChange = input.features.some((feature) => {
        const id = feature.featureId;
        if (variableChanged && feature.namespace && unseen.has(id)) return true;
        return (
          (unseen.has(id) || feature.namespace || isShaping(feature)) &&
          (changes.changedInputs.has(id) ||
            (changes.features.has(id) && (unseen.has(id) || isEdited(synced.get(id), feature))))
        );
      });
      const combined = previewBodies(
        original.onshape,
        input.bodyEdits ?? [],
        original.features,
        {
          file: source,
          made: shown.made,
          ...(input.deletions && { deletions: input.deletions }),
          changedMakers: new Set([...changes.features, ...(restored ?? [])]),
          riskyChange: riskyChange || !!restored?.size,
          ...(shown.membership && { membership: shown.membership }),
          doubtful: shown.doubtful,
          ...(shown.omittedPartIds && { omittedPartIds: shown.omittedPartIds }),
          omitted: states
            // Only an unchanged skipped feature can rely on its synced body answers.
            .filter(
              ({ featureId }) =>
                !built.has(featureId) && isEdited(synced.get(featureId), byId.get(featureId)),
            )
            .map((f) => f.featureId),
        },
        (f, reason) => issues.set(f.featureId, reason),
        placementGeometry(
          runtime,
          draft.rebuild,
          (id) => built.has(id) && !byId.get(id)?.suppressed && !restored?.has(id),
          placed,
          changes.uses,
          draft.list,
          input,
          new Set(shown.doubtful.map((p) => p.partId)),
          unchanged && !restored ? original : undefined,
          confirmed,
        ),
      );
      const namesIn = (ids: Iterable<string>, origin?: string) => {
        const drawn = origin !== undefined;
        const used = new Set<string>();
        const read = (text: string) => {
          for (const [, name] of text.matchAll(VARIABLE_REFERENCE)) used.add(name!);
        };
        for (const id of new Set(ids)) {
          const f = byId.get(id);
          if (!f || f.suppressed || !changes.features.has(id) || (drawn && !built.has(id)))
            continue;
          if (f.parameters) read(JSON.stringify(f.parameters));
          // A pattern may pick a sketch line as an axis. Its length is unrelated to the copies.
          if (!f.namespace && f.featureType !== "extrude" && f.featureType !== "revolve") continue;
          for (const parent of changes.shapedBy.get(id) ?? []) {
            const sketch = byId.get(parent);
            if (
              sketch?.featureType === "newSketch" &&
              !sketch.suppressed &&
              (!drawn || built.has(parent))
            )
              read(JSON.stringify([sketch.parameters, sketch.constraints]));
          }
        }
        // A variable can affect only the pattern or rotation of a body.
        if (drawn && combined) {
          for (const f of input.bodyEdits ?? []) {
            if (
              (f.featureType !== "linearPattern" && f.featureType !== "transform") ||
              issues.has(f.featureId) ||
              !combined.targets[f.featureId]?.includes(origin) ||
              !Array.isArray(f.parameters)
            )
              continue;
            for (const p of f.parameters)
              if (
                isJsonObject(p) &&
                p.btType === "BTMParameterQuantity-147" &&
                typeof p.expression === "string"
              )
                read(p.expression);
          }
        }
        for (const v of inputs.table.toReversed())
          if (used.has(v.name) && "formula" in v) read(v.formula);
        return used;
      };
      const parts = readShapeFile(source).header.parts;
      const made = new Map(shown.made.map((p) => [p.partId, p.syncedPartId]));
      const variablesByBody = Object.fromEntries(
        parts.map((p) => {
          const origin = made.get(p.partId) ?? p.partId;
          const ids = made.has(p.partId) ? p.faceFeatureIds.flat() : [];
          return [origin, [...namesIn(ids, origin)]] as const;
        }),
      );
      const used = new Set(Object.values(variablesByBody).flat());
      const missing = new Map<string, Set<string>>();
      const doubtful = new Set(shown.doubtful.map((p) => p.partId));
      // A missing body has no mesh to read. Use the original faces to find
      // both its size inputs and the operations absent from the drawing.
      for (const p of readShapeFile(original.onshape).header.parts) {
        const operation = incomplete.get(p.partId);
        if ((operation === undefined && !doubtful.has(p.partId)) || !p.name.trim()) continue;
        // Repeated bodies carry the pattern's faces. Their dimensions come
        // from the original solids, not from the line chosen as the axis.
        const makers = new Set<string>(p.faceFeatureIds.flat());
        if (operation !== undefined)
          for (const id of makers)
            for (const seed of base.work.get(id)?.seeds ?? []) makers.add(seed);
        for (const name of namesIn(makers)) {
          if (!used.has(name) && operation === undefined) continue;
          const names = missing.get(name) ?? new Set<string>();
          names.add(operation ? `${p.name} (missing ${operation})` : p.name);
          missing.set(name, names);
        }
      }
      // A mirror can place an unchanged plate even though its pad and
      // mounting holes did not follow the new position. Attribute only a
      // dimension shared by the two affected sketches.
      for (const { keys, name } of plates?.pads ?? []) {
        for (const key of keys) {
          if (!name.trim()) continue;
          const names = missing.get(key) ?? new Set<string>();
          names.delete(name);
          missing.set(key, new Set([name + " (missing pad and holes update)", ...names]));
        }
      }
      const estimates = new Map<string, { name: string; thickness: number }>();
      const estimatedFeatures: OnshapeFeatureId[] = [];
      if (
        estimate &&
        plates.file &&
        (!combined || Object.values(combined.origins).includes(estimate.part.partId))
      ) {
        // plateDrawing checked every other parameter and matched the depth,
        // grid top and thickness to this mesh. Credit only the picture, and
        // only when a size can carry its unchecked-thickness warning.
        const rows = [estimate.blank, estimate.grid, estimate.cut];
        const { min, max } = estimate.mesh.header.meshes[0]!.bounds;
        const thickness = max[2] - min[2];
        for (const key of namesIn(rows)) {
          missing.get(key)?.delete(estimate.part.name);
          estimates.set(key, { name: estimate.part.name, thickness });
        }
        for (const id of rows) {
          // An unsupported operation can still be pictured. A feature
          // that ran and rejected its inputs must stay named.
          const run = ran.get(id);
          const row = byId.get(id);
          if (!row || !run || (run.status === "ERROR" && !run.fault)) continue;
          if (isEdited(synced.get(id), row)) estimatedFeatures.push(row.featureId);
        }
      }
      const estimated = estimates.size
        ? {
            estimatedParts: Object.fromEntries(estimates),
            estimatedFeatures,
            bodyPreview: true as const,
          }
        : {};
      const missingParts = Object.fromEntries(
        [...missing].map(([name, parts]) => [name, [...parts]]),
      );
      const drawnVariables = [...used];
      const features = [
        ...states.map((s) => (confirmed.has(s.featureId) ? stateOf(s.featureId) : s)),
        ...(input.bodyEdits ?? []).map(({ featureId }): CadLocalFeature => ({
          featureId,
          status: combined && !issues.has(featureId) ? "OK" : "NOT_BUILT",
          message: issues.get(featureId) ?? null,
          parameterId: null,
        })),
      ];
      if (combined)
        return {
          ...combined,
          ...estimated,
          ...(shown.splits && { splits: shown.splits }),
          ...(shown.omittedPartIds && { omittedPartIds: shown.omittedPartIds }),
          variablesByBody,
          drawnVariables,
          missingParts,
          features,
          bodyPreview: true,
          ...(shown.level && { level: shown.level }),
          missesParts: shown.missesParts,
        };
      if (input.bodyEdits)
        return { ...shown, ...estimated, variablesByBody, drawnVariables, missingParts, features };
      // Keep the sizes this drawing does show. A later deletion also
      // needs the per-body evidence to recompute them after trimming.
      coverage = { ...estimated, missingParts, variablesByBody, drawnVariables };
    }
    // Resolve while the kernel still has the draft. Never place an assembly on a
    // withheld body or on one whose original occurrence is ambiguous.
    const mapped = new Set(
      shown.made
        .filter((part) => part.syncedPartId && !incomplete.has(part.syncedPartId))
        .map((part) => part.partId),
    );
    const centers = resolveCenters(draft.rebuild, original.mateQueries ?? []).filter(({ partId }) =>
      mapped.has(partId),
    );
    return {
      ...shown,
      ...coverage,
      features: states,
      ...(centers.length > 0 && { centers, baseCenters }),
    };
  };

  const build = ({
    draft,
    features,
    variables,
    references,
    mayFail,
    looks,
    customFeatures,
  }: DraftToBuild): BuiltDraft => {
    const {
      table,
      inputs,
      rows,
      list,
      references: sketchReferences,
    } = inputsOf({ features, variables, references, mayFail });
    /** Says what is really missing when a feature stops for a value that was left out. */
    const explained = (message: string) => {
      const missing = table.find(
        (variable) =>
          inputOf(variable) === null && message.includes(`Variable "${variable.name}" not found`),
      );
      if (missing === undefined) return message;
      return "mayChange" in missing
        ? `#${missing.name} may change with the new values in a Variable Studio, and only Onshape can work it out. Send to see the shape.`
        : `This computer cannot read the value of #${missing.name}, which comes from a Variable Studio.`;
    };
    const rebuild = studioOf(draft).rebuild(list, {
      ...(customFeatures && { customFeatures }),
      references: sketchReferences,
      mayFail: new Set<string>(mayFail),
      onFeature: (index, featureId) => {
        if (index >= rows.length) on.onFeature(featureId as OnshapeFeatureId);
      },
    });
    const last = rebuild.complete ? undefined : rebuild.features.at(-1);
    const ran = new Map(rebuild.features.map((feature) => [feature.featureId, feature]));
    const reused = Math.max(0, rebuild.reused - rows.length);
    /** The row that ended it. Only one with a formula can. */
    const failed = last && inputs[rebuild.features.length - 1];
    let isPastStop = failed !== undefined;

    const states = features.map(({ featureId: id }): CadLocalFeature => {
      const featureId = id as OnshapeFeatureId;
      const run = ran.get(id);
      const isStop = last?.featureId === id;
      if (isPastStop || (isStop && run?.fault)) {
        isPastStop = true;
        return { featureId, status: "NOT_BUILT", message: null, parameterId: null };
      }
      isPastStop = isStop;
      return stateOf(featureId, run);
    });
    const names = new Map(features.map((one) => [one.featureId, shownName(one)]));
    const fault = last?.fault?.message.replace(/^Uncaught: /, "");
    const why = explained(
      fault ??
        last?.message ??
        (last?.statusEnum ? readable(last.statusEnum) : "This feature could not be built."),
    );
    const stop: CadLocalStop | null = failed
      ? {
          featureId: null,
          reason: "failed",
          message: `This computer cannot work out #${"shownAs" in failed ? failed.shownAs : failed.name}, which comes from a Variable Studio.`,
        }
      : last
        ? {
            featureId: last.featureId as OnshapeFeatureId,
            reason: last.fault ? "not-supported" : "failed",
            message: why,
            ...(why === fault && {
              unbuildable:
                calledIn(features, last) ??
                names.get(last.featureId as OnshapeFeatureId) ??
                last.name,
            }),
            ...(last.isFinal && { isFinal: true }),
          }
        : null;
    on.onDrawing();
    const model = modelOf(
      rebuild,
      (featureId) => names.get(featureId as OnshapeFeatureId) ?? "Part",
    );
    if (model === "undrawable") {
      const message = "This computer built the part, but could not draw all of it.";
      return {
        features: states,
        stop: stop ?? { featureId: null, reason: "crashed", message },
        model: null,
        namedFaces: [],
        reused,
      };
    }
    const order = features.map(({ featureId }) => featureId);
    return {
      features: states,
      stop,
      model: model && withLooks(model, looks, order),
      namedFaces: namedFacesOf(rebuild),
      ...(!stop && { extrusions: extrusionCounts(rebuild, features) }),
      reused,
    };
  };
  const withReferences = (input: DraftToBuild, original: Original, judged?: JudgedOriginal) => {
    const refs = input.bodyEdits?.filter(isReference);
    if (!refs?.length) return buildPartly(input, original, judged);
    const picture = buildPartly(
      { ...input, features: [...input.features, ...refs] },
      original,
      judged,
    );
    if (!picture) return null;
    // The body pass has the final word on references, in their original order.
    const states = new Map(picture.features.map((f) => [f.featureId, f]));
    return {
      ...picture,
      features: [...input.features, ...input.bodyEdits!].map(
        ({ featureId }) =>
          states.get(featureId) ?? {
            featureId,
            status: "NOT_BUILT" as const,
            message: null,
            parameterId: null,
          },
      ),
    };
  };
  return { build, buildPartly: withReferences, prepare, prime };
};
