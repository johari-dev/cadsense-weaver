import type { OnshapeFeature, OnshapeFeatureId } from "@t3tools/contracts";

type Vec3 = readonly [number, number, number];

const enumInput = (parameterId: string, enumName: string, value: string) => ({
  btType: "BTMParameterEnum-145",
  parameterId,
  enumName,
  value,
});
const flag = (parameterId: string, value: boolean) => ({
  btType: "BTMParameterBoolean-144",
  parameterId,
  value,
});
const size = (parameterId: string, expression: string) => ({
  btType: "BTMParameterQuantity-147",
  parameterId,
  expression,
});
/** A picked face or part: by Onshape's id, or by a query where only this computer knows the shape. */
export type Picked = { readonly id: string } | { readonly query: string };
const pickOf = (parameterId: string, picked: Picked) =>
  "id" in picked ? picks(parameterId, [picked.id]) : query(parameterId, picked.query);
/** Onshape turns picked ids into a lasting reference when the feature is added. */
const picks = (parameterId: string, ids: ReadonlyArray<string>) => ({
  btType: "BTMParameterQueryList-148",
  parameterId,
  queries: [{ btType: "BTMIndividualQuery-138", deterministicIds: [...ids] }],
});
const query = (parameterId: string, text: string) => ({
  btType: "BTMParameterQueryList-148",
  parameterId,
  queries: [{ btType: "BTMIndividualQuery-138", queryString: `query=${text};` }],
});

interface Named {
  /** A placeholder until Onshape chooses an id. */
  readonly featureId: OnshapeFeatureId;
  readonly name: string;
}

const feature = (
  { featureId, name }: Named,
  featureType: string,
  parameters: ReadonlyArray<
    ReturnType<
      | typeof size
      | typeof flag
      | typeof enumInput
      | typeof picks
      | typeof query
      | typeof holeStandard
    >
  >,
): OnshapeFeature => ({
  btType: "BTMFeature-134",
  featureId,
  featureType,
  name,
  suppressed: false,
  parameters,
});

export const newFillet = (
  named: Named,
  input: { readonly entityIds: ReadonlyArray<string>; readonly radius: string },
): OnshapeFeature =>
  feature(named, "fillet", [
    picks("entities", input.entityIds),
    flag("tangentPropagation", true),
    size("radius", input.radius),
  ]);

export const newChamfer = (
  named: Named,
  input: { readonly entityIds: ReadonlyArray<string>; readonly distance: string },
): OnshapeFeature =>
  feature(named, "chamfer", [
    picks("entities", input.entityIds),
    enumInput("chamferType", "ChamferType", "EQUAL_OFFSETS"),
    size("width", input.distance),
    flag("tangentPropagation", true),
  ]);

/** Extends the part from a flat face, or cuts into it. */
export const newExtrude = (
  named: Named,
  input: {
    readonly face: Picked;
    readonly part: Picked;
    readonly depth: string;
    readonly operation: "ADD" | "REMOVE";
  },
): OnshapeFeature =>
  feature(named, "extrude", [
    enumInput("bodyType", "ExtendedToolBodyType", "SOLID"),
    enumInput("operationType", "NewBodyOperationType", input.operation),
    pickOf("entities", input.face),
    enumInput("endBound", "BoundingType", "BLIND"),
    // A cut goes against the face's outward direction.
    flag("oppositeDirection", input.operation === "REMOVE"),
    size("depth", input.depth),
    flag("defaultScope", false),
    pickOf("booleanScope", input.part),
  ]);

export const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const LEVEL = 1e-6;

/**
 * The axes of a sketch on a face. Onshape turns its x axis level: along X on a horizontal face, and
 * around the vertical on an upright one. Null on a slanted face, where the rule is not known.
 */
const sketchAxes = (normal: Vec3) => {
  const horizontal = Math.abs(normal[2]) > 1 - LEVEL;
  if (!horizontal && Math.abs(normal[2]) > LEVEL) return null;
  const x: Vec3 = horizontal ? [1, 0, 0] : cross([0, 0, 1], normal);
  return { x, y: cross(normal, x) };
};

export interface SpotOnFace {
  readonly x: number;
  readonly y: number;
}

/** A clicked point in a sketch on its face, whose origin is where the world origin projects onto it. */
export const spotOnFace = (point: Vec3, normal: Vec3): SpotOnFace | null => {
  const axes = sketchAxes(normal);
  return axes && { x: dot(point, axes.x), y: dot(point, axes.y) };
};

/** Moves a point on a face to another spot on it. */
export const pointAtSpot = (point: Vec3, normal: Vec3, spot: SpotOnFace): Vec3 => {
  const axes = sketchAxes(normal);
  if (axes === null) return point;
  const depth = dot(point, normal);
  const along = (axis: 0 | 1 | 2) =>
    normal[axis] * depth + axes.x[axis] * spot.x + axes.y[axis] * spot.y;
  return [along(0), along(1), along(2)];
};

const holeStandard = (parameterId: string, value: Readonly<Record<string, string>>) => ({
  btType: "BTMParameterLookupTablePath-1419",
  parameterId,
  value,
});

/**
 * The entry for this diameter in Onshape's metric drill table, keyed by millimeters: every 0.1 to 10,
 * then every 0.5 to 38. Any other diameter still drills as typed, and Onshape notes the difference.
 */
const drillSize = (diameter: string) => {
  const size = Number(/^(\d+(?:\.\d)?)\s*\*?\s*mm$/.exec(diameter.trim())?.[1]);
  const listed = size >= 0.1 && (size <= 10 || (size <= 38 && Number.isInteger(size * 2)));
  return listed ? String(size) : "8";
};

/** A hole needs a sketch point, so this makes both features, in build order. */
export const newHole = (
  sketch: Named,
  hole: Named,
  input: {
    readonly face: Picked;
    readonly spot: SpotOnFace;
    readonly part: Picked;
    readonly diameter: string;
    /** Null goes through the part. */
    readonly depth: string | null;
  },
): readonly [OnshapeFeature, OnshapeFeature] => {
  const { spot, depth } = input;
  // A feature can make a sketch body too, and a hole goes into solids. If a later edit cuts the part in
  // pieces, it goes into each that it meets, as it went through all of it before.
  const scope =
    "id" in input.part ? input.part : { query: `qBodyType(${input.part.query}, BodyType.SOLID)` };
  return [
    {
      btType: "BTMSketch-151",
      featureId: sketch.featureId,
      featureType: "newSketch",
      name: sketch.name,
      suppressed: false,
      parameters: [pickOf("sketchPlane", input.face)],
      entities: [
        {
          btType: "BTMSketchPoint-158",
          entityId: "p",
          isConstruction: true,
          isUserPoint: true,
          x: spot.x,
          y: spot.y,
        },
      ],
      constraints: [],
    },
    // Onshape does not fill in what is missing here. It fails with no reason given.
    feature(hole, "hole", [
      flag("isV2", true),
      enumInput("holeVersion", "HoleVersion", "V3"),
      enumInput("unitsSystem", "UnitsSystem", "METRIC"),
      enumInput("styleV2", "HoleStyle", "SIMPLE"),
      enumInput("endStyleV2", "HoleEndStyleV2", depth === null ? "THROUGH" : "BLIND"),
      // The sketch faces out of the part, and a hole goes against it.
      enumInput("startStyle", "HoleStartStyle", "SKETCH"),
      flag("oppositeDirection", false),
      holeStandard("isoHoleTableEx", { size: drillSize(input.diameter), holeType: "Drilled" }),
      size("holeDiameterV3", input.diameter),
      size("tappedDepthV3", "10 mm"),
      ...(depth === null
        ? []
        : [size("holeDepthV3", depth), enumInput("tipAngleStyle", "TipAngleStyle", "DEGREE118")]),
      query(
        "locations",
        `qBodyType(qCreatedBy(makeId("${sketch.featureId}"), EntityType.VERTEX), BodyType.POINT)`,
      ),
      pickOf("scope", scope),
    ]),
  ];
};
