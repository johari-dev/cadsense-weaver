import * as NodeZlib from "node:zlib";

/**
 * A small part written for these tests in the form Onshape saves parts drawn by hand: picks packed
 * with zlib, sketch references saved only as geometry ids, a list input, and a feature with others
 * inside. Onshape has never built it.
 */
export const plateIds = {
  outline: "FPlateSketch001_0",
  plate: "FPlateExtrude01_0",
  slotSketch: "FPlateSlotSkt01_1",
  slot: "FPlateSlotCut01_1",
  edges: "FPlateFillets01_1",
  loft: "FPlateLoftNew01_1",
  group: "FPlateGroupOf01_1",
} as const;

/** A pick of what `featureId` made, packed the way Onshape packs one. */
export const packedPick = (featureId: string, operation: string) => {
  const lengths = `${featureId.length.toString(16)}.${operation.length.toString(16)}`;
  const text = `%B5$QueryM5Sa$entityTypeBa$EntityTypeS4$FACESb$operationIdB2$IdA1S${lengths}$${featureId}${operation}S9$queryType`;
  const packed = NodeZlib.deflateSync(text).toString("base64");
  return `qCompressed(1.0,"&${text.length.toString(16)}$${packed}",id)`;
};

const hidden = (nodeId: string) => ({ nodeId, libraryRelationType: "DEFAULT", parameterName: "" });
const filter = { btType: "BTEntityTypeFilter-124", entityType: "FACE" };

const choice = (parameterId: string, enumName: string, value: string) => ({
  btType: "BTMParameterEnum-145",
  namespace: "",
  ...hidden(`M${parameterId}`),
  enumName,
  value,
  parameterId,
});
const size = (parameterId: string, expression: string) => ({
  btType: "BTMParameterQuantity-147",
  ...hidden(`M${parameterId}`),
  isInteger: false,
  value: 0,
  units: "",
  expression,
  parameterId,
});
const text = (parameterId: string, value: string) => ({
  btType: "BTMParameterString-149",
  ...hidden(`M${parameterId}`),
  value,
  parameterId,
});
const pick = (parameterId: string, query: object) => ({
  btType: "BTMParameterQueryList-148",
  ...hidden(`M${parameterId}`),
  queries: [{ queryStatement: null, deterministicIds: ["JDC"], nodeId: "MPick", ...query }],
  filter,
  parameterId,
});
const picked = (parameterId: string, queryString: string) =>
  pick(parameterId, { btType: "BTMIndividualQuery-138", queryString: `query=${queryString};` });
const region = (sketchId: string) =>
  pick("entities", {
    btType: "BTMIndividualSketchRegionQuery-140",
    queryString: `query = qSketchRegion(id + "${sketchId}", true);`,
    filterInnerLoops: true,
    featureId: sketchId,
  });

const feature = (
  featureId: string,
  featureType: string,
  name: string,
  parameters: ReadonlyArray<object>,
) => ({
  btType: "BTMFeature-134",
  featureId,
  featureType,
  name,
  suppressed: false,
  namespace: "",
  nodeId: `M${name}`,
  suppressionState: null,
  subFeatures: [] as ReadonlyArray<object>,
  parameters,
});
const line = (entityId: string, pntX: number, pntY: number, dirX: number, dirY: number) => ({
  btType: "BTMSketchCurveSegment-155",
  entityId,
  nodeId: `M${entityId}`,
  name: "",
  startPointId: `${entityId}.start`,
  endPointId: `${entityId}.end`,
  startParam: 0,
  endParam: dirX === 0 ? 0.04 : 0.06,
  isConstruction: false,
  parameters: [],
  geometry: { btType: "BTCurveGeometryLine-117", pntX, pntY, dirX, dirY },
});
const constraint = (
  entityId: string,
  constraintType: string,
  parameters: ReadonlyArray<object>,
) => ({
  btType: "BTMSketchConstraint-2",
  entityId,
  nodeId: `M${entityId}`,
  name: "",
  constraintType,
  helpParameters: [],
  parameters,
});
const sketch = (
  featureId: string,
  name: string,
  plane: string,
  entities: ReadonlyArray<ReturnType<typeof line>>,
  constraints: ReadonlyArray<ReturnType<typeof constraint>>,
) => ({
  ...feature(featureId, "newSketch", name, [picked("sketchPlane", plane)]),
  btType: "BTMSketch-151",
  entities,
  constraints,
});
const profile = (index: number, query: string) => ({
  btType: "BTMArrayParameterItem-1843",
  nodeId: `MProfile${index}`,
  parameters: [picked("sheetProfileEntities", query)],
});

export const plateSketch = sketch(
  plateIds.outline,
  "Outline",
  'qCreatedBy(makeId("Top"), EntityType.FACE)',
  [
    line("bottom", 0, 0, 1, 0),
    line("right", 0.06, 0, 0, 1),
    line("top", 0, 0.04, 1, 0),
    line("left", 0, 0, 0, 1),
  ],
  [
    constraint("width", "LENGTH", [text("localFirst", "bottom"), size("length", "60 mm")]),
    constraint("height", "LENGTH", [text("localFirst", "left"), size("length", "40 mm")]),
  ],
);

/** A sketch of one block of 60 x 40 x 6 mm at each of these places along X, in meters, and what draws them. */
export const blocks = (
  id: string,
  name: string,
  places: ReadonlyArray<number>,
  operation: "NEW" | "ADD" = "NEW",
) => [
  sketch(
    `${id}Sketch`,
    `${name} sketch`,
    'qCreatedBy(makeId("Top"), EntityType.FACE)',
    places.flatMap((x, at) => [
      line(`bottom${at}`, x, 0, 1, 0),
      line(`right${at}`, x + 0.06, 0, 0, 1),
      line(`top${at}`, x, 0.04, 1, 0),
      line(`left${at}`, x, 0, 0, 1),
    ]),
    [],
  ),
  feature(id, "extrude", name, [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", operation),
    region(`${id}Sketch`),
    choice("endBound", "BoundingType", "BLIND"),
    size("depth", "6 mm"),
    {
      btType: "BTMParameterBoolean-144",
      ...hidden("MScope"),
      value: true,
      parameterId: "defaultScope",
    },
  ]),
];
/** One that this computer does not build. */
export const unbuilt = (id: string) => ({
  ...feature(id, "notBuiltHere", "Special", []),
  namespace: "custom",
});

export const plate = [
  plateSketch,
  feature(plateIds.plate, "extrude", "Plate", [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", "NEW"),
    region(plateIds.outline),
    choice("endBound", "BoundingType", "BLIND"),
    size("depth", "6 mm"),
  ]),
  sketch(
    plateIds.slotSketch,
    "Slot outline",
    packedPick(plateIds.plate, "opExtrude"),
    [line("slotLeft", 0.02, 0.01, 0, 1)],
    [
      constraint("slotOnEdge", "COINCIDENT", [
        text("localFirst", "slotLeft.start"),
        // Nothing here says which feature made the edge.
        pick("externalSecond", { btType: "BTMIndividualQuery-138", queryString: "" }),
      ]),
    ],
  ),
  feature(plateIds.slot, "extrude", "Slot", [
    choice("operationType", "NewBodyOperationType", "REMOVE"),
    region(plateIds.slotSketch),
    choice("endBound", "BoundingType", "THROUGH_ALL"),
    {
      btType: "BTMParameterBoolean-144",
      ...hidden("MScope"),
      value: true,
      parameterId: "defaultScope",
    },
  ]),
  feature(plateIds.edges, "fillet", "Slot edges", [
    picked("entities", packedPick(plateIds.slot, "opExtrude")),
    size("radius", "1 mm"),
  ]),
  feature(plateIds.loft, "loft", "Neck", [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", "NEW"),
    {
      btType: "BTMParameterArray-2025",
      ...hidden("MProfiles"),
      parameterId: "sheetProfilesArray",
      items: [
        profile(0, packedPick(plateIds.plate, "opExtrude")),
        profile(1, 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
      ],
    },
  ]),
  {
    ...feature(plateIds.group, "group", "Group", []),
    namespace: "custom",
    subFeatures: [
      feature("inner1", "fillet", "Inner 1", [size("radius", "2 mm")]),
      feature("inner2", "fillet", "Inner 2", [size("radius", "3 mm")]),
    ],
  },
];

// A three-point plane whose last point belongs to a sketch on a custom face.
const grooves = { ...unbuilt("FABCDEFGHIJKLMN_0"), name: "Pulley grooves" };
const pitch = sketch(
  "pitch",
  "Pitch sketch",
  packedPick(grooves.featureId, "grooves"),
  [line("shaft", 0.2, 0, 1, 0)],
  [],
);
export const pulley = [plateSketch, grooves, pitch];
export const guide = feature("guide", "cPlane", "Mirror guide", [
  choice("cplaneType", "CPlaneType", "THREE_POINT"),
  {
    ...picked("entities", ""),
    queries: [
      [plateIds.outline, "bottom.start"],
      [plateIds.outline, "bottom.end"],
      ["pitch", "shaft.start"],
    ].map(([id, point]) => ({
      btType: "BTMIndividualQuery-138",
      queryString: `query=sketchEntityQuery(makeId("${id}"), EntityType.VERTEX, "${point}");`,
    })),
  },
]);
