import { describe, expect, it } from "vite-plus/test";
import {
  featureListModule,
  functionName,
  sketchReferences,
  type FeatureJson,
  type FeatureListJson,
  type ParameterJson,
} from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { solidVolumes } from "./partStudio.ts";

/**
 * A small part written out the way Onshape's feature list would hold it, with its picks saved in
 * Onshape's compressed form, then replayed. Sizes are worked out by hand.
 *
 * Ways this goes wrong: a pick lands on another face, or on one of several that fit; touching
 * regions extrude as separate bodies; a circle's region is cut where OpenCascade starts the circle;
 * a sketch on a face lands turned or mirrored; a sketch forgets the geometry it's tied to; a pick of
 * a cutting tool takes the part it cut; a region is taken from the wrong side of curves lying on each
 * other; a loop drawn over a face's edge is lost; a pick takes what's left of several that fit; an
 * input that isn't what it should be breaks the other features, or runs as code; a pick follows a
 * fillet's face, a touching body or one half of a split to something that isn't what was picked; a
 * feature that stopped leaves things behind for the next.
 */

// ------------------------------------------------------------------ writing saved picks

type Saved = string | number | boolean | readonly Saved[] | { readonly [key: string]: Saved };
const hex = (n: number) => n.toString(16);
const text = (value: string) => `S${hex(value.length)}$${value}`;
/** A value in Onshape's saved form, written in full (without repeats). */
function save(value: Saved, key = ""): string {
  if (key === "entityType") return `Ba$EntityType${text(String(value))}`;
  if (key === "operationId") {
    const parts = String(value).split("/");
    return `B2$IdA1S${parts.map((part) => hex(part.length)).join(".")}$${parts.join("")}`;
  }
  if (typeof value === "string") return text(value);
  if (typeof value === "number") return `D${value}`;
  if (typeof value === "boolean") return value ? "T" : "F";
  if (Array.isArray(value))
    return `A${hex(value.length)}${value.map((item: Saved) => save(item)).join("")}`;
  const entries = Object.entries(value);
  const map = `M${hex(entries.length)}${entries.map(([k, item]) => text(k) + save(item, k)).join("")}`;
  return "queryType" in value ? `B5$Query${map}` : map;
}
const made = (queryType: string, entityType: string, operationId: string, more = {}) => ({
  ...more,
  entityType,
  historyType: "CREATION",
  operationId,
  queryType,
});
const curve = (sketch: string, id: string) =>
  made("SKETCH_ENTITY", "EDGE", `${sketch}/wireOp`, { sketchEntityId: id });
const from = (...originals: Saved[]) => ({
  disambiguationData: [{ disambiguationType: "ORIGINAL_DEPENDENCY", originals }],
});
/** The region on the left (1) or right (-1) of a sketch curve. */
const region = (sketch: string, id: string, side: 1 | -1) =>
  made("IMPRINT", "FACE", `${sketch}/imprint`, {
    disambiguationData: [
      {
        disambiguationType: "TOPOLOGY",
        entities: [
          [made("IMPRINT", "EDGE", `${sketch}/imprint`, { derivedFrom: curve(sketch, id) }), side],
        ],
      },
    ],
  });
const TOP = made("DUMMY", "FACE", "Top/planeOp");
const packed = (saved: Saved) => `qCompressed(1.0,"%${save(saved)}",id)`;

// ------------------------------------------------------------------ writing features

const picks = (parameterId: string, ...saved: Saved[]): ParameterJson => ({
  btType: "BTMParameterQueryList-148",
  parameterId,
  queries: saved.map((pick) => ({
    btType: "BTMIndividualQuery-138",
    queryString: `query=${packed(pick)};`,
  })),
});
const wholeSketch = (sketch: string): ParameterJson => ({
  btType: "BTMParameterQueryList-148",
  parameterId: "entities",
  queries: [
    {
      btType: "BTMIndividualSketchRegionQuery-140",
      queryString: `query = qSketchRegion(id + "${sketch}", true);`,
    },
  ],
});
const choice = (parameterId: string, enumName: string, value: string): ParameterJson => ({
  btType: "BTMParameterEnum-145",
  parameterId,
  enumName,
  value,
});
const flag = (parameterId: string, value: boolean): ParameterJson => ({
  btType: "BTMParameterBoolean-144",
  parameterId,
  value,
});
const amount = (parameterId: string, expression: string): ParameterJson => ({
  btType: "BTMParameterQuantity-147",
  parameterId,
  expression,
});
const feature = (
  featureId: string,
  featureType: string,
  parameters: readonly ParameterJson[],
  more: Partial<FeatureJson> = {},
): FeatureJson => ({
  btType: "BTMFeature-134",
  featureId,
  featureType,
  name: featureId,
  namespace: "",
  suppressed: false,
  parameters,
  ...more,
});
const sketch = (
  id: string,
  plane: Saved,
  entities: NonNullable<FeatureJson["entities"]>,
  constraints: NonNullable<FeatureJson["constraints"]> = [],
) =>
  feature(id, "newSketch", [picks("sketchPlane", plane)], {
    btType: "BTMSketch-151",
    entities,
    constraints,
  });
/** A line between two points and a circle, in millimeters. */
const line = (id: string, [x1, y1]: [number, number], [x2, y2]: [number, number]) => {
  const length = Math.hypot(x2 - x1, y2 - y1);
  return {
    btType: "BTMSketchCurveSegment-155",
    entityId: id,
    isConstruction: false,
    startParam: 0,
    endParam: length / 1000,
    geometry: {
      btType: "BTCurveGeometryLine-117",
      pntX: x1 / 1000,
      pntY: y1 / 1000,
      dirX: (x2 - x1) / length,
      dirY: (y2 - y1) / length,
    },
  };
};
const circle = (id: string, [x, y]: [number, number], radius: number) => ({
  btType: "BTMSketchCurve-4",
  entityId: id,
  isConstruction: false,
  geometry: {
    btType: "BTCurveGeometryCircle-115",
    radius: radius / 1000,
    xCenter: x / 1000,
    yCenter: y / 1000,
    xDir: 1,
    yDir: 0,
  },
});
const extrude = (
  id: string,
  entities: ParameterJson,
  depth: string,
  operation: "NEW" | "ADD" | "REMOVE",
  scope: readonly Saved[] = [],
) =>
  feature(id, "extrude", [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", operation),
    entities,
    choice("endBound", "BoundingType", "BLIND"),
    flag("oppositeDirection", operation === "REMOVE"),
    amount("depth", depth),
    flag("defaultScope", false),
    picks("booleanScope", ...scope),
  ]);

// ------------------------------------------------------------------ the part

/** A 60 x 40 plate from (-30, -20) with a 10 mm circle centered on its right edge. */
const plateSketch = sketch("Plate_1", TOP, [
  line("bottom", [-30, -20], [30, -20]),
  line("right", [30, -20], [30, 20]),
  line("top", [30, 20], [-30, 20]),
  line("left", [-30, 20], [-30, -20]),
  circle("round", [30, 0], 10),
]);
const outline = ["bottom", "right", "top", "left", "round"].map((id) => curve("Plate_1", id));
const plate = extrude("Plate_2", wholeSketch("Plate_1"), "(20/2) mm", "NEW");
const plateBody = made("SWEPT_BODY", "BODY", "Plate_2/opExtrude", from(...outline));
const plateTop = made("CAP_FACE", "FACE", "Plate_2/opExtrude", {
  ...from(...outline),
  isStart: false,
});
const PLATE = (60 * 40 + (Math.PI * 100) / 2) * 10;

const runtime = await FeatureScriptRuntime.withGeometry();
const std = runtime.load(
  "test/replayScope.fs",
  'FeatureScript 3095;\nimport(path : "onshape/std/geometry.fs", version : "3095.0");\n',
);
let modules = 0;
function replay(features: readonly FeatureJson[], representation?: unknown) {
  const list: FeatureListJson = { features };
  const { source, features: steps } = featureListModule(
    list,
    (name) => runtime.loader.lookup(std, name).some((found) => found.kind === "enum"),
    representation === undefined ? undefined : sketchReferences(representation),
  );
  const module = runtime.load(`test/replay${modules++}.fs`, source);
  const run = runtime.runFeatures(
    steps.map(({ featureId }) => ({ module, feature: functionName(featureId), id: featureId })),
  );
  return {
    run,
    last: run.features.at(-1)!,
    volumes: solidVolumes(run),
    faces: [...run.geometry!.entities.values()].filter(
      (entity) => entity.type === "FACE" && entity.bodyType === "SOLID",
    ).length,
  };
}
const why = ({ last }: ReturnType<typeof replay>) =>
  last.fault?.message ?? last.message ?? last.statusEnum ?? "";

describe("replaying a feature list", () => {
  it("joins touching regions into one body, with one side per sketch curve piece", () => {
    const result = replay([plateSketch, plate]);
    expect(result.last.status, why(result)).toBe("OK");
    expect(result.volumes).toHaveLength(1);
    expect(result.volumes[0]).toBeCloseTo(PLATE, 6);
    // Two caps, bottom, top, left, the outer half of the circle, and the right edge's two ends.
    expect(result.faces).toBe(8);
  });

  it("follows picks of a region, a body, a cap and the edge a cut left", () => {
    const pocket = sketch("Pocket_1", plateTop, [circle("bore", [-15, 5], 5)]);
    const cut = extrude("Pocket_2", wholeSketch("Pocket_1"), "4 mm", "REMOVE", [plateBody]);
    const rim = made("INTERSECT", "EDGE", "Pocket_2/boolean/opBoolean", {
      derivedFrom: [
        plateTop,
        made("SWEPT_FACE", "FACE", "Pocket_2/opExtrude", from(curve("Pocket_1", "bore"))),
      ],
    });
    const result = replay([
      plateSketch,
      plate,
      // Right of the right edge: the half disc outside the plate, raised another 10 mm.
      extrude("Boss_1", picks("entities", region("Plate_1", "right", -1)), "20 mm", "ADD", [
        plateBody,
      ]),
      pocket,
      cut,
      feature("Round_1", "fillet", [
        choice("filletType", "FilletType", "EDGE"),
        picks("entities", rim),
        flag("tangentPropagation", true),
        choice("blendControlType", "BlendControlType", "RADIUS"),
        choice("crossSection", "FilletCrossSection", "CIRCULAR"),
        amount("radius", "1 mm"),
      ]),
    ]);
    expect(result.last.status, why(result)).toBe("OK");
    // The rounded corner's section is a square less a quarter circle, turned about the bore.
    const corner = 1 - Math.PI / 4;
    const middle = 5 + (10 - 3 * Math.PI) / (3 * (4 - Math.PI));
    expect(result.volumes).toHaveLength(1);
    expect(result.volumes[0]).toBeCloseTo(
      PLATE + 50 * Math.PI * 10 - 25 * Math.PI * 4 - 2 * Math.PI * middle * corner,
      3,
    );
  });

  it("stops at a pick that fits two regions, or nothing, instead of taking one", () => {
    // Left of the circle are both halves of its disc.
    const both = extrude("Pick_1", picks("entities", region("Plate_1", "round", 1)), "5 mm", "NEW");
    expect(why(replay([plateSketch, both]))).toMatch(/fits 2 entities.*can't be resolved/);
    const gone = made("SWEPT_FACE", "FACE", "Plate_2/opExtrude", from(curve("Plate_1", "missing")));
    expect(why(replay([plateSketch, plate, sketch("Pick_2", gone, [])]))).toMatch(
      /refers to something that isn't there/,
    );
  });

  it("tells a pattern's copy from its seed, even once the seed is gone", () => {
    const copies = feature("Copies_1", "linearPattern", [
      choice("patternType", "PatternType", "PART"),
      choice("operationType", "NewBodyOperationType", "NEW"),
      picks("entities", plateBody),
      picks("directionOne", curve("Plate_1", "bottom")),
      amount("distance", "100 mm"),
      { ...amount("instanceCount", "2"), isInteger: true },
      flag("oppositeDirection", false),
      flag("isCentered", false),
      flag("hasSecondDir", false),
    ]);
    const without = feature("Delete_1", "deleteBodies", [picks("entities", plateBody)]);
    const dot = (id: string, plane: Saved) => sketch(id, plane, [circle("dot", [0, 0], 1)]);
    const copyTop = made("COPY", "FACE", "Copies_1/opPattern", {
      derivedFrom: plateTop,
      instanceName: "1",
    });
    const before = [plateSketch, plate, copies];
    // Seed and copy both there: each pick finds its own.
    for (const pick of [plateTop, copyTop]) {
      const result = replay([...before, dot("Dot_1", pick)]);
      expect(result.last.status, why(result)).toBe("OK");
      expect(result.volumes).toHaveLength(2);
    }
    // Without the seed, its pick must not land on the copy.
    const onCopy = replay([...before, without, dot("Dot_1", copyTop)]);
    expect(onCopy.last.status, why(onCopy)).toBe("OK");
    expect(onCopy.volumes).toHaveLength(1);
    expect(why(replay([...before, without, dot("Dot_1", plateTop)]))).toMatch(
      /fits nothing.*can't be resolved/,
    );
  });

  it("holds a sketch to outside geometry its representation names", () => {
    const pinned = sketch(
      "Pin_1",
      plateTop,
      [circle("pin", [4, 3], 2)],
      [
        {
          entityId: "pinned",
          constraintType: "CONCENTRIC",
          parameters: [
            { btType: "BTMParameterString-149", parameterId: "localFirst", value: "pin" },
            {
              btType: "BTMParameterQueryList-148",
              parameterId: "externalSecond",
              // Onshape's feature list only has the transient id here.
              queries: [{ btType: "BTMIndividualQuery-138", deterministicIds: ["JFB"] }],
            },
          ],
        },
      ],
    );
    // features.Pin_1 = ... { P_query = qCompressed(...); skConstraint(sketch, "pinned", {...}); }
    const name = (identifier: string) => ({ btType: "BTPIdentifier-8", identifier });
    const read = (identifier: string) => ({
      btType: "BTPExpressionVarReference-245",
      name: { btType: "BTPName-261", identifier: name(identifier) },
    });
    const quoted = (value: string) => ({ btType: "BTPLiteralString-259", text: `"${value}"` });
    const representation = {
      btType: "BTPStatementAssignment-1",
      lvalue: { btType: "BTPLValueAccess-1", base: read("features"), accessor: name("Pin_1") },
      rvalue: [
        {
          btType: "BTPStatementCompressedQuery-1237",
          query: `P_query=${packed(curve("Plate_1", "round"))};`,
        },
        {
          btType: "BTPExpressionCall-240",
          functionExpression: read("skConstraint"),
          arguments: [
            read("sketch"),
            quoted("pinned"),
            {
              btType: "BTPLiteralMap-256",
              entries: [
                {
                  btType: "BTPLiteralMapEntry-257",
                  key: quoted("externalSecond"),
                  value: read("P_query"),
                },
              ],
            },
          ],
        },
      ],
    };
    expect(why(replay([plateSketch, plate, pinned]))).toMatch(/saved only as a transient id/);
    const result = replay([plateSketch, plate, pinned], representation);
    expect(result.last.status, why(result)).toBe("OK");
    const pin = [...result.run.geometry!.entities.values()].find(
      (entity) => entity.type === "VERTEX" && entity.sketch?.entityId === "pin.center",
    )!;
    const oc = result.run.oc!;
    const at = oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(pin.shape));
    expect([at.X(), at.Y(), at.Z()].map((c) => c * 1000)).toEqual([
      expect.closeTo(30, 6),
      expect.closeTo(0, 6),
      expect.closeTo(10, 6),
    ]);
  });

  const cutter = sketch("Cutter_1", plateTop, [circle("bore", [-15, 5], 5)]);
  const cutting = extrude("Cutter_2", wholeSketch("Cutter_1"), "4 mm", "REMOVE", [plateBody]);

  it("doesn't take the part a tool cut for the tool", () => {
    const tool = made("SWEPT_BODY", "BODY", "Cutter_2/opExtrude", from(curve("Cutter_1", "bore")));
    const result = replay([
      plateSketch,
      plate,
      cutter,
      cutting,
      feature("Delete_1", "deleteBodies", [picks("entities", tool)]),
    ]);
    expect(why(result)).toMatch(/fits nothing.*can't be resolved/);
    expect(result.volumes).toHaveLength(1);
  });

  it("takes the region on the side each of two curves lying on each other was drawn for", () => {
    // Left and right of x = 0; the left loop's side there is drawn up, the right loop's down.
    const left = [
      line("a1", [-10, 0], [0, 0]),
      line("up", [0, 0], [0, 20]),
      line("a3", [0, 20], [-10, 20]),
      line("a4", [-10, 20], [-10, 0]),
    ];
    const right = [
      line("b1", [30, 0], [0, 0]),
      line("down", [0, 20], [0, 0]),
      line("b3", [0, 20], [30, 20]),
      line("b4", [30, 20], [30, 0]),
    ];
    for (const entities of [
      [...left, ...right],
      [...right, ...left],
    ])
      for (const [id, side, width] of [
        ["up", 1, 10],
        ["up", -1, 30],
        ["down", 1, 30],
        ["down", -1, 10],
      ] as const) {
        const result = replay([
          sketch("Sides_1", TOP, entities),
          extrude("Sides_2", picks("entities", region("Sides_1", id, side)), "5 mm", "NEW"),
        ]);
        expect(result.last.status, why(result)).toBe("OK");
        expect(result.volumes[0], `${id} ${side}`).toBeCloseTo(width * 20 * 5, 6);
      }
  });

  it("extrudes all of a loop drawn over its face's edge, and none of the face around it", () => {
    const over = sketch("Over_1", plateTop, [circle("loop", [-30, 0], 5)]);
    const result = replay([
      plateSketch,
      plate,
      over,
      extrude("Over_2", wholeSketch("Over_1"), "3 mm", "NEW"),
    ]);
    expect(result.last.status, why(result)).toBe("OK");
    expect(result.volumes).toHaveLength(2);
    expect(Math.min(...result.volumes)).toBeCloseTo(25 * Math.PI * 3, 6);
  });

  it("stops at a pick that fitted two faces, even when one of them is left", () => {
    // The plate's right side has a face on either side of the round; the pick names them alike.
    const side = made("SWEPT_FACE", "FACE", "Plate_2/opExtrude", from(curve("Plate_1", "right")));
    const notch = sketch("Notch_1", plateTop, [
      line("n1", [20, -25], [40, -25]),
      line("n2", [40, -25], [40, -5]),
      line("n3", [40, -5], [20, -5]),
      line("n4", [20, -5], [20, -25]),
    ]);
    const removed = extrude("Notch_2", wholeSketch("Notch_1"), "10 mm", "REMOVE", [plateBody]);
    const on = sketch("On_1", side, [circle("dot", [0, 0], 1)]);
    for (const before of [
      [plateSketch, plate],
      [plateSketch, plate, notch, removed],
    ])
      expect(why(replay([...before, on]))).toMatch(/fits 2 entities.*can't be resolved/);
  });

  it("stops at a pick that says more than it can read, or names something missing", () => {
    const cap = (more: object) => made("CAP_FACE", "FACE", "Plate_2/opExtrude", more);
    const on = (pick: Saved) => why(replay([plateSketch, plate, sketch("On_1", pick, [])]));
    const all = from(...outline);
    expect(on(cap({ ...all, isStart: false }))).toBe("");
    expect(on(cap({ ...all, isStart: false, derivedFromFaces: [plateTop] }))).toMatch(
      /told apart by derivedFromFaces/,
    );
    expect(on(cap(all))).toMatch(/doesn't say which end/);
    expect(on(cap({ ...from(...outline, curve("Plate_1", "missing")), isStart: false }))).toMatch(
      /isn't there/,
    );
    // Not even one of several picks may go missing.
    const some = feature("Delete_1", "deleteBodies", [
      picks("entities", curve("Plate_1", "left"), curve("Plate_1", "missing")),
    ]);
    expect(why(replay([plateSketch, some]))).toMatch(/isn't there/);
  });

  it("stops only the feature whose input it can't read, without running it as code", () => {
    const pick = (queryString: string): ParameterJson => ({
      btType: "BTMParameterQueryList-148",
      parameterId: "entities",
      queries: [{ btType: "BTMIndividualQuery-138", queryString }],
    });
    const deleting = 'opDeleteBodies(context, id + "gone", {"entities" : qEverything()})';
    const repeats = `%A20D1${Array.from({ length: 31 }, (_, i) => `A2R${hex(i)}R${hex(i)}`).join("")}`;
    for (const [entities, depth] of [
      [wholeSketch("Plate_1"), "5 mm)"],
      [pick("query=qNothing(;"), "5 mm"],
      [pick(`query=${deleting};`), "5 mm"],
      [pick(`query=qNothing()])}); ${deleting}; println({"a" : qUnion([qNothing();`), "5 mm"],
      [pick(`query=qCompressed(1.0,"${repeats}",id);`), "5 mm"],
      [pick('query=qCompressed(1.0,"%R-1",id);'), "5 mm"],
    ] as const) {
      const result = replay([plateSketch, plate, extrude("Bad_1", entities, depth, "NEW")]);
      expect(result.last.status).not.toBe("OK");
      expect(result.volumes).toHaveLength(1);
    }
  });

  const rectangle = (
    id: string,
    plane: Saved,
    [x1, y1]: readonly [number, number],
    [x2, y2]: readonly [number, number],
  ) =>
    sketch(id, plane, [
      line("s1", [x1, y1], [x2, y1]),
      line("s2", [x2, y1], [x2, y2]),
      line("s3", [x2, y2], [x1, y2]),
      line("s4", [x1, y2], [x1, y1]),
    ]);
  const sides = (id: string) => from(...["s1", "s2", "s3", "s4"].map((name) => curve(id, name)));
  const bodyOf = (id: string, sketchId: string) =>
    made("SWEPT_BODY", "BODY", `${id}/opExtrude`, sides(sketchId));

  it("keeps two touching blocks apart when one cut goes through both", () => {
    const low = [
      rectangle("Low_1", TOP, [0, 0], [20, 20]),
      extrude("Low_2", wholeSketch("Low_1"), "-5 mm", "NEW"),
    ];
    const high = [
      rectangle("High_1", TOP, [0, 0], [20, 20]),
      extrude("High_2", wholeSketch("High_1"), "7 mm", "NEW"),
    ];
    const [lowBody, highBody] = [bodyOf("Low_2", "Low_1"), bodyOf("High_2", "High_1")];
    const bore = extrude("Bore_2", wholeSketch("Bore_1"), "20 mm", "REMOVE", [highBody, lowBody]);
    const through = [
      sketch("Bore_1", TOP, [circle("bore", [10, 10], 3)]),
      { ...bore, parameters: [...bore.parameters, flag("symmetric", true)] },
    ];
    const gone = feature("Delete_1", "deleteBodies", [picks("entities", highBody)]);
    const again = feature("Delete_2", "deleteBodies", [picks("entities", highBody)]);
    for (const blocks of [
      [...low, ...high],
      [...high, ...low],
    ]) {
      // The face they share is each one's own: outward from the upper block's underside is down.
      const under = made("CAP_FACE", "FACE", "High_2/opExtrude", {
        ...sides("High_1"),
        isStart: true,
      });
      const pad = replay([
        ...blocks,
        ...through,
        rectangle("Pad_1", under, [2, 2], [4, 4]),
        extrude("Pad_2", wholeSketch("Pad_1"), "2 mm", "NEW"),
      ]);
      expect(pad.last.status, why(pad)).toBe("OK");
      const top = Math.max(
        ...[...pad.run.geometry!.entities.values()]
          .filter((entity) => entity.type === "VERTEX" && entity.createdBy[0] === "Pad_2")
          .map(({ shape }) => pad.run.oc!.BRep_Tool.Pnt(pad.run.oc!.TopoDS.Vertex(shape)).Z()),
      );
      expect(top).toBeCloseTo(0, 9);
      // A cut that takes all of the upper block leaves nothing the picks of it could mean.
      const all = rectangle("All_1", TOP, [-5, -5], [25, 25]);
      const away = extrude("All_2", wholeSketch("All_1"), "20 mm", "REMOVE", [highBody, lowBody]);
      const cleared = [
        all,
        {
          ...away,
          parameters: away.parameters.map((parameter) =>
            parameter.parameterId === "oppositeDirection"
              ? flag("oppositeDirection", false)
              : parameter,
          ),
        },
      ];
      for (const last of [gone, rectangle("On_1", under, [2, 2], [4, 4])]) {
        const result = replay([...blocks, ...cleared, last]);
        expect(why(result)).toMatch(/fits nothing/);
        expect(result.volumes).toEqual([expect.closeTo(2000, 6)]);
      }
      const twice = replay([...blocks, ...through, gone, again]);
      expect(why(twice)).toMatch(/fits nothing/);
      expect(twice.volumes).toHaveLength(1);
      expect(twice.volumes[0]).toBeCloseTo((400 - 9 * Math.PI) * 5, 4);
    }
  });

  it("stops at a pick of an edge that was rounded away, or a body cut in two", () => {
    const block = [
      rectangle("Block_1", TOP, [0, 0], [30, 40]),
      extrude("Block_2", wholeSketch("Block_1"), "10 mm", "NEW"),
    ];
    const corner = made(
      "SWEPT_EDGE",
      "EDGE",
      "Block_2/opExtrude",
      from(curve("Block_1", "s1"), curve("Block_1", "s2")),
    );
    const round = (id: string, radius: string) =>
      feature(id, "fillet", [
        choice("filletType", "FilletType", "EDGE"),
        picks("entities", corner),
        flag("tangentPropagation", true),
        choice("blendControlType", "BlendControlType", "RADIUS"),
        choice("crossSection", "FilletCrossSection", "CIRCULAR"),
        amount("radius", radius),
      ]);
    const cut = (from: readonly [number, number], to: readonly [number, number]) => [
      rectangle("Cut_1", TOP, from, to),
      extrude("Cut_2", wholeSketch("Cut_1"), "-4 mm", "REMOVE", [bodyOf("Block_2", "Block_1")]),
    ];
    // The cut leaves a new edge on the round, which isn't the edge that was there.
    const later = replay([
      ...block,
      round("Round_1", "5 mm"),
      ...cut([25, -5], [45, 20]),
      round("Round_2", "1 mm"),
    ]);
    expect(why(later)).toMatch(/fits nothing/);
    const [slot, halve] = cut([10, -5], [15, 45]);
    const halves = replay([
      ...block,
      slot!,
      { ...halve!, parameters: [...halve!.parameters, amount("depth", "-10 mm")] },
      feature("Delete_1", "deleteBodies", [picks("entities", bodyOf("Block_2", "Block_1"))]),
    ]);
    expect(why(halves)).toMatch(/fits 2 entities/);
    expect(halves.volumes).toHaveLength(2);
  });

  it("doesn't take a plate for the pad on it that a cut flush with the pad's side took away", () => {
    const base = [
      rectangle("Base_1", TOP, [0, 0], [30, 20]),
      extrude("Base_2", wholeSketch("Base_1"), "-5 mm", "NEW"),
    ];
    const pad = [
      rectangle("Pad_1", TOP, [20, 0], [30, 20]),
      extrude("Pad_2", wholeSketch("Pad_1"), "7 mm", "NEW"),
    ];
    const [baseBody, padBody] = [bodyOf("Base_2", "Base_1"), bodyOf("Pad_2", "Pad_1")];
    const cut = extrude("Off_2", wholeSketch("Off_1"), "40 mm", "REMOVE", [baseBody, padBody]);
    for (const parts of [
      [...base, ...pad],
      [...pad, ...base],
    ]) {
      const result = replay([
        ...parts,
        rectangle("Off_1", TOP, [20, -5], [40, 25]),
        { ...cut, parameters: [...cut.parameters, flag("symmetric", true)] },
        feature("Delete_1", "deleteBodies", [picks("entities", padBody)]),
      ]);
      expect(why(result)).toMatch(/fits nothing/);
      expect(result.volumes).toEqual([expect.closeTo(2000, 6)]);
    }
  });

  it("keeps a film a hundredth of a millimeter thick apart from the pocket that stops at it", () => {
    const base = [
      rectangle("Base_1", TOP, [0, 0], [30, 20]),
      extrude("Base_2", wholeSketch("Base_1"), "-5 mm", "NEW"),
    ];
    const film = [
      rectangle("Film_1", TOP, [0, 0], [30, 20]),
      extrude("Film_2", wholeSketch("Film_1"), "0.012 mm", "NEW"),
    ];
    const [baseBody, filmBody] = [bodyOf("Base_2", "Base_1"), bodyOf("Film_2", "Film_1")];
    // `REMOVE` goes down from the sketch, so the pocket's near end lies against the film.
    const pocket = [
      sketch("Pocket_1", TOP, [circle("pocket", [10, 10], 3)]),
      extrude("Pocket_2", wholeSketch("Pocket_1"), "10 mm", "REMOVE", [baseBody, filmBody]),
    ];
    const near = made("CAP_FACE", "FACE", "Pocket_2/opExtrude", {
      ...from(curve("Pocket_1", "pocket")),
      isStart: true,
    });
    for (const parts of [
      [...base, ...film],
      [...film, ...base],
    ]) {
      const onFilm = replay([...parts, ...pocket, sketch("On_1", near, [])]);
      expect(why(onFilm)).toMatch(/fits nothing/);
      const without = replay([
        ...parts,
        ...pocket,
        feature("Delete_1", "deleteBodies", [picks("entities", filmBody)]),
      ]);
      expect(without.last.status, why(without)).toBe("OK");
      expect(without.volumes).toEqual([expect.closeTo((600 - 9 * Math.PI) * 5, 4)]);
    }
  });

  it("tells a tool from what it cut, where they touched and where it was a half of something", () => {
    const post = [
      sketch("Stem_1", TOP, [circle("stem", [0, 0], 3)]),
      extrude("Stem_2", wholeSketch("Stem_1"), "10 mm", "NEW"),
    ];
    const stem = made("SWEPT_BODY", "BODY", "Stem_2/opExtrude", from(curve("Stem_1", "stem")));
    const stemTop = made("CAP_FACE", "FACE", "Stem_2/opExtrude", {
      ...from(curve("Stem_1", "stem")),
      isStart: false,
    });
    const head = [
      sketch("Head_1", stemTop, [circle("head", [0, 0], 8)]),
      extrude("Head_2", wholeSketch("Head_1"), "5 mm", "ADD", [stem]),
    ];
    const block = [
      rectangle("Block_1", TOP, [-20, -20], [20, 20]),
      extrude("Block_2", wholeSketch("Block_1"), "10 mm", "NEW"),
    ];
    const subtract = (tools: Saved, target: Saved) =>
      feature("Subtract_1", "booleanBodies", [
        choice("operationType", "BooleanOperationType", "SUBTRACTION"),
        picks("tools", tools),
        picks("targets", target),
        flag("keepTools", false),
      ]);
    // The head's underside lies on the block's top, which is still the block's once the head's gone.
    const under = made("CAP_FACE", "FACE", "Head_2/opExtrude", {
      ...from(curve("Head_1", "head")),
      isStart: true,
    });
    for (const parts of [
      [...post, ...head, ...block],
      [...block, ...post, ...head],
    ]) {
      const result = replay([
        ...parts,
        subtract(stem, bodyOf("Block_2", "Block_1")),
        rectangle("On_1", under, [0, 0], [1, 1]),
      ]);
      expect(why(result)).toMatch(/fits nothing/);
    }
    // Both halves of a plate touch its top, and neither is the other once it's used up.
    const slot = rectangle("Slot_1", plateTop, [-5, -30], [0, 30]);
    const halve = extrude("Slot_2", wholeSketch("Slot_1"), "10 mm", "REMOVE", [plateBody]);
    const half = (touched: Saved) =>
      made("SPLIT", "BODY", "Slot_2/boolean/opBoolean", {
        derivedFrom: plateBody,
        disambiguationData: [{ disambiguationType: "TOPOLOGY", entities: [touched] }],
      });
    const left = half(
      made("SWEPT_FACE", "FACE", "Plate_2/opExtrude", from(curve("Plate_1", "left"))),
    );
    const drop = (pick: Saved) => feature("Delete_1", "deleteBodies", [picks("entities", pick)]);
    const halves = [plateSketch, plate, slot, halve];
    expect(why(replay([...halves, drop(half(plateTop))]))).toMatch(/fits 2 entities/);
    expect(replay([...halves, drop(left)]).volumes).toHaveLength(1);
    const used = replay([
      ...halves,
      ...block,
      subtract(left, bodyOf("Block_2", "Block_1")),
      drop(made("COPY", "BODY", "Subtract_1/opBoolean", { derivedFrom: left })),
    ]);
    expect(why(used)).toMatch(/fits nothing/);
  });

  it("extrudes a loop larger than the face it's on, and joins halves without a seam", () => {
    const around = rectangle("Skim_1", plateTop, [-50, -50], [50, 50]);
    const skim = replay([
      plateSketch,
      plate,
      around,
      extrude("Skim_2", wholeSketch("Skim_1"), "1 mm", "REMOVE", [plateBody]),
    ]);
    expect(skim.last.status, why(skim)).toBe("OK");
    expect(skim.volumes).toHaveLength(1);
    expect(skim.volumes[0]).toBeCloseTo(PLATE * 0.9, 4);
    const outside = rectangle("Halves_1", TOP, [0, 0], [30, 40]);
    const halves = replay([
      { ...outside, entities: [...outside.entities!, line("across", [0, 20], [30, 20])] },
      extrude("Halves_2", wholeSketch("Halves_1"), "10 mm", "NEW"),
    ]);
    expect(halves.volumes).toEqual([expect.closeTo(12000, 6)]);
    expect(halves.faces).toBe(6);
  });

  it("leaves nothing of a feature that stopped to the ones after it", () => {
    const module = runtime.load(
      `test/replay${modules++}.fs`,
      `FeatureScript 3095;
import(path : "onshape/std/geometry.fs", version : "3095.0");
export const first = function(context is Context, id is Id) { setVariable(context, "size", 1); };
const stopping = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        setVariable(context, "size", 2);
        fCuboid(context, id + "cube", { "corner1" : vector(0, 0, 0) * meter, "corner2" : vector(1, 1, 1) * meter });
        opWrap(context, id + "wrap", {});
    });
export const second = function(context is Context, id is Id) { stopping(context, id + "Second", {}); };
export const third = function(context is Context, id is Id) { println(getVariable(context, "size")); };
`,
    );
    const run = runtime.runFeatures(
      ["first", "second", "third"].map((name) => ({ module, feature: name, id: name })),
      { skipFaults: true },
    );
    expect(run.features[1]!.fault?.message).toMatch(/not supported locally/);
    expect(run.features[2]!.console.join("").trim()).toBe("1");
    expect(solidVolumes(run)).toEqual([]);
  });
});
