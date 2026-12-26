import { dialogOf } from "../src/replay/SinglePicks.ts";
import { describe, expect, it } from "vite-plus/test";
import {
  functionName,
  sketchReferences,
  type FeatureJson,
  type FeatureListJson,
  type ParameterJson,
} from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import {
  amount,
  choice,
  circle,
  feature,
  flag,
  line,
  regionsOf,
  written,
  TOP,
  curve,
  from,
  hex,
  made,
  packed,
  picks,
  region,
  type Saved,
} from "./featureJson.ts";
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
 * feature that stopped leaves things behind for the next; a part of a ring is
 * patterned the other way round; a pattern's repeat, a start offset or a clockwise arc lands where the
 * original, the sketch plane or the other half of the circle is.
 *
 * With features an agent wrote: a function in a size is refused, reads another way, or lets other
 * words through; a pick by direction finds edges the other way too; a region pick naming just its
 * sketch takes in a nested region it should leave out, or leaves out one it should take; an id is
 * read as the Part Studio's own geometry when it's something else; a pick filed under an
 * operation's own name finds nothing, or finds another operation's; a pick that finds nothing
 * leaves the feature to be built on the others; a face counts as made by a cut that only split it, or
 * by a boss that only stands on it; a pick the feature itself used up counts as one that
 * found nothing; a sketch only its alignments spoil is reported as Onshape failing.
 */

// ------------------------------------------------------------------ writing features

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
const extrude = (
  id: string,
  entities: ParameterJson,
  depth: string,
  operation: "NEW" | "ADD" | "REMOVE" | "INTERSECT",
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

/** A feature with some of its inputs changed or added. */
const set = (one: FeatureJson, ...changes: ParameterJson[]): FeatureJson => ({
  ...one,
  parameters: [
    ...one.parameters.filter(
      (old) => !changes.some((change) => change.parameterId === old.parameterId),
    ),
    ...changes,
  ],
});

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
let modules = 0;
function replay(features: readonly FeatureJson[], representation?: unknown) {
  const list: FeatureListJson = { features };
  const { source, features: steps } = runtime.readFeatureList(
    list,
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
      // It can be read, but Onshape would have written the second "same" as a repeat.
      [pick('query=qCompressed(1.0,"%A2S4$sameS4$same",id);'), "5 mm"],
    ] as const) {
      const result = replay([plateSketch, plate, extrude("Bad_1", entities, depth, "NEW")]);
      expect(result.last.status).not.toBe("OK");
      expect(result.volumes).toHaveLength(1);
    }
  });

  it("runs no custom feature as std's of the same name, on its own or inside another", () => {
    const custom = {
      ...extrude("Own_1", wholeSketch("Plate_1"), "5 mm", "NEW"),
      namespace: "d0::e0::m0",
    };
    for (const features of [[custom], [{ ...plate, subFeatures: [custom] }]]) {
      const { last, volumes } = replay([plateSketch, ...features]);
      expect(last.fault?.message).toMatch(/custom feature from another document/);
      expect(volumes).toEqual([]);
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

  // ---------------------------------------------------------------- placed by direction

  /** A disc turned about the z axis, 20 mm in radius and 10 mm high, with a hole 12 mm out along x. */
  const FRONT = made("DUMMY", "FACE", "Front/planeOp");
  const discSketch = sketch("Disc_1", FRONT, [
    line("axis", [0, 0], [0, 10]),
    line("over", [0, 10], [20, 10]),
    line("wall", [20, 10], [20, 0]),
    line("under", [20, 0], [0, 0]),
  ]);
  const disc = feature("Disc_2", "revolve", [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", "NEW"),
    wholeSketch("Disc_1"),
    picks("axis", curve("Disc_1", "axis")),
    flag("fullRevolve", true),
    flag("defaultScope", false),
  ]);
  const discBody = made(
    "SWEPT_BODY",
    "BODY",
    "Disc_2/opRevolve",
    from(...["axis", "over", "wall", "under"].map((id) => curve("Disc_1", id))),
  );
  const rim = made(
    "SWEPT_EDGE",
    "EDGE",
    "Disc_2/opRevolve",
    from(curve("Disc_1", "over"), curve("Disc_1", "wall")),
  );
  const DISC = Math.PI * 400 * 10;
  const holeSketch = sketch("Hole_1", TOP, [circle("hole", [12, 0], 3)]);
  const hole = extrude("Hole_2", wholeSketch("Hole_1"), "10 mm", "REMOVE", [discBody]);
  /** `hole` going up from the sketch, into the disc, from `offset` above it. */
  const holeFrom = (offset: string): FeatureJson => ({
    ...hole,
    parameters: [
      ...hole.parameters.filter(({ parameterId }) => parameterId !== "oppositeDirection"),
      flag("oppositeDirection", false),
      flag("startOffset", true),
      choice("startOffsetBound", "StartOffsetType", "BLIND"),
      amount("startOffsetDistance", offset),
      flag("startOffsetOppositeDirection", false),
    ],
  });
  const ring = (featureIds: readonly string[], more: readonly ParameterJson[]) =>
    feature("Ring_1", "circularPattern", [
      choice("patternType", "PatternType", "FEATURE"),
      { btType: "BTMParameterFeatureList-1749", parameterId: "instanceFunction", featureIds },
      picks("axis", rim),
      ...more,
    ]);
  /** The middle of all the solids together, in millimeters. */
  const middle = ({ run }: ReturnType<typeof replay>) => {
    const oc = run.oc!;
    const solids = [...run.geometry!.entities.values()]
      .filter(({ type, bodyType }) => type === "BODY" && bodyType === "SOLID")
      .map(({ shape }) => {
        const props = new oc.GProp_GProps();
        oc.BRepGProp.VolumeProperties(shape, props, 1e-9, false, false);
        const at = props.CentreOfMass();
        return { size: props.Mass(), at: [at.X(), at.Y(), at.Z()] };
      });
    const all = solids.reduce((sum, { size }) => sum + size, 0);
    return [0, 1, 2].map(
      (i) => (solids.reduce((sum, { size, at }) => sum + size * at[i]!, 0) / all) * 1000,
    );
  };

  it("patterns part of a ring the way Onshape turns about a turned edge: against its axis", () => {
    const one = Math.PI * 9 * 10;
    for (const opposite of [false, true]) {
      const result = replay([
        discSketch,
        disc,
        holeSketch,
        holeFrom("0 mm"),
        ring(
          ["Hole_2"],
          [
            amount("angle", "90 deg"),
            { ...amount("instanceCount", "2"), isInteger: true },
            flag("equalSpace", false),
            flag("oppositeDirection", opposite),
          ],
        ),
      ]);
      expect(result.last.status, why(result)).toBe("OK");
      expect(result.volumes[0]).toBeCloseTo(DISC - 2 * one, 4);
      // From x, a quarter turn about -z is at -y, so what's left leans to +y.
      const lean = (12 * one) / (DISC - 2 * one);
      const [x, y] = middle(result);
      expect(x).toBeCloseTo(-lean, 6);
      expect(y).toBeCloseTo(opposite ? -lean : lean, 6);
    }
  });

  it("repeats whole features round a ring, start offset included", () => {
    const result = replay([
      discSketch,
      disc,
      holeSketch,
      holeFrom("4 mm"),
      ring(
        ["Hole_1", "Hole_2"],
        [
          amount("angle", "360 deg"),
          { ...amount("instanceCount", "4"), isInteger: true },
          flag("equalSpace", true),
          flag("oppositeDirection", false),
          flag("fullFeaturePattern", true),
        ],
      ),
    ]);
    // std says so whenever a pattern repeats a sketch.
    expect(result.last.status, why(result)).toBe("INFO");
    // Each hole starts 4 mm up and leaves through the top.
    const holes = 4 * Math.PI * 9 * 6;
    expect(result.volumes[0]).toBeCloseTo(DISC - holes, 4);
    const [x, y, z] = middle(result);
    expect(x).toBeCloseTo(0, 6);
    expect(y).toBeCloseTo(0, 6);
    expect(z).toBeCloseTo((DISC * 5 - holes * 7) / (DISC - holes), 6);
  });

  it("extrudes up to the next face, and draws arcs that run clockwise", () => {
    /** Half a disc below the x axis: a clockwise arc from (10, 0) round to (-10, 0). */
    const half = sketch("Half_1", TOP, [
      {
        ...line("bow", [0, 0], [0, 0]),
        startParam: 0,
        endParam: Math.PI,
        geometry: { ...circle("bow", [0, 0], 10).geometry, clockwise: true },
      },
      line("chord", [-10, 0], [10, 0]),
    ]);
    const roof = extrude("Roof_1", wholeSketch("Plate_1"), "10 mm", "NEW");
    const raised = {
      ...roof,
      parameters: [
        ...roof.parameters,
        flag("startOffset", true),
        choice("startOffsetBound", "StartOffsetType", "BLIND"),
        amount("startOffsetDistance", "20 mm"),
        flag("startOffsetOppositeDirection", false),
      ],
    };
    const post = extrude("Post_1", wholeSketch("Half_1"), "1 mm", "NEW");
    const upTo = {
      ...post,
      parameters: post.parameters.map((parameter) =>
        parameter.parameterId === "endBound"
          ? choice("endBound", "BoundingType", "UP_TO_NEXT")
          : parameter,
      ),
    };
    const result = replay([half, plateSketch, raised, upTo]);
    expect(result.last.status, why(result)).toBe("OK");
    const HALF = 50 * Math.PI * 20;
    expect(result.volumes.toSorted((a, b) => a - b)[0]).toBeCloseTo(HALF, 4);
    // The half disc's middle is 4 r / 3 pi below its chord; the plate is even about the x axis.
    expect(middle(result)[1]).toBeCloseTo((-HALF * 40) / (3 * Math.PI) / (HALF + PLATE), 6);
  });

  it("chamfers a cylinder's rim by distance and angle, and finds the face a chamfer made", () => {
    const post = [
      sketch("Post_1", TOP, [circle("round", [0, 0], 10)]),
      extrude("Post_2", wholeSketch("Post_1"), "10 mm", "NEW"),
    ];
    const cap = (operation: string, id: string, sketchId: string) =>
      made("CAP_EDGE", "EDGE", operation, { ...from(curve(sketchId, id)), isStart: false });
    const chamfer = (edge: Saved, more: readonly ParameterJson[]) =>
      feature("Chamfer_1", "chamfer", [
        picks("entities", edge),
        choice("chamferMethod", "ChamferMethod", "FACE_OFFSET"),
        flag("tangentPropagation", true),
        amount("width", "2 mm"),
        ...more,
      ]);
    const across = 2 * Math.tan(Math.PI / 6);
    // The 2 mm go down the wall, or along the end when it's the other way round.
    for (const [opposite, down, inward] of [
      [false, 2, across],
      [true, across, 2],
    ] as const) {
      const result = replay([
        ...post,
        chamfer(cap("Post_2/opExtrude", "round", "Post_1"), [
          choice("chamferType", "ChamferType", "OFFSET_ANGLE"),
          amount("angle", "30 deg"),
          flag("oppositeDirection", opposite),
        ]),
      ]);
      expect(result.last.status, why(result)).toBe("OK");
      expect(result.volumes[0]).toBeCloseTo(
        1000 * Math.PI - Math.PI * down * inward * (10 - inward / 3),
        4,
      );
    }
    const edge = cap("Plate_2/opExtrude", "left", "Plate_1");
    const slope = made("BLEND_FACE", "FACE", "Chamfer_1/opChamfer", {
      ...from(curve("Plate_1", "left")),
    });
    const result = replay([
      plateSketch,
      plate,
      chamfer(edge, [choice("chamferType", "ChamferType", "EQUAL_OFFSETS")]),
      sketch("Peg_1", slope, [circle("peg", [0, 0], 0.5)]),
      extrude("Peg_2", wholeSketch("Peg_1"), "3 mm", "NEW"),
    ]);
    expect(result.last.status, why(result)).toBe("OK");
    const volumes = result.volumes.toSorted((a, b) => a - b);
    expect(volumes[0]).toBeCloseTo(0.25 * Math.PI * 3, 6);
    expect(volumes[1]).toBeCloseTo(PLATE - 2 * 40, 6);
  });

  it("rounds a bar's whole top up to the block it runs into", () => {
    const bar = bodyOf("Bar_2", "Bar_1");
    const wall = (id: string) =>
      made("SWEPT_FACE", "FACE", "Bar_2/opExtrude", from(curve("Bar_1", id)));
    const result = replay([
      rectangle("Bar_1", TOP, [0, -3], [40, 3]),
      extrude("Bar_2", wholeSketch("Bar_1"), "10 mm", "NEW"),
      rectangle("Block_1", TOP, [40, -10], [50, 10]),
      extrude("Block_2", wholeSketch("Block_1"), "20 mm", "ADD", [bar]),
      feature("Round_1", "fillet", [
        choice("filletType", "FilletType", "FULL_ROUND"),
        picks("side1Face", wall("s1")),
        picks("side2Face", wall("s3")),
        picks(
          "centerFaces",
          made("CAP_FACE", "FACE", "Bar_2/opExtrude", { ...sides("Bar_1"), isStart: false }),
        ),
        flag("tangentPropagation", true),
      ]),
    ]);
    expect(result.last.status, why(result)).toBe("OK");
    expect(result.volumes).toHaveLength(1);
    expect(result.volumes[0]).toBeCloseTo(40 * (6 * 7 + 4.5 * Math.PI) + 10 * 20 * 20, 4);
  });

  it("turns a repeated row about the ring's axis, after the row's own step", () => {
    const list = (featureIds: readonly string[]): ParameterJson => ({
      btType: "BTMParameterFeatureList-1749",
      parameterId: "instanceFunction",
      featureIds,
    });
    const twice = [
      { ...amount("instanceCount", "2"), isInteger: true },
      flag("oppositeDirection", false),
      flag("fullFeaturePattern", true),
    ];
    const result = replay([
      sketch("Ref_1", TOP, [circle("about", [0, 0], 1), line("along", [0, 50], [10, 50])]),
      sketch("Peg_1", TOP, [circle("peg", [20, 0], 2)]),
      extrude("Peg_2", wholeSketch("Peg_1"), "5 mm", "NEW"),
      feature("Row_1", "linearPattern", [
        choice("patternType", "PatternType", "FEATURE"),
        list(["Peg_1", "Peg_2"]),
        picks("directionOne", curve("Ref_1", "along")),
        amount("distance", "10 mm"),
        flag("isCentered", false),
        flag("hasSecondDir", false),
        ...twice,
      ]),
      feature("Ring_1", "circularPattern", [
        choice("patternType", "PatternType", "FEATURE"),
        list(["Peg_1", "Peg_2", "Row_1"]),
        picks("axis", curve("Ref_1", "about")),
        amount("angle", "90 deg"),
        flag("equalSpace", false),
        ...twice,
      ]),
    ]);
    expect(result.last.status, why(result)).toBe("INFO");
    expect(result.volumes).toHaveLength(4);
    // Pegs at (20, 0), (30, 0), (0, 20) and (0, 30).
    const [x, y] = middle(result);
    expect(x).toBeCloseTo(12.5, 6);
    expect(y).toBeCloseTo(12.5, 6);
  });

  it("chamfers a round hole's mouth in a cylinder by offsetting both faces", () => {
    // The cylinder lies along y, and the hole goes in along z.
    const log = [
      sketch("Log_1", FRONT, [circle("log", [0, 0], 16)]),
      feature("Log_2", "extrude", [
        ...extrude("Log_2", wholeSketch("Log_1"), "60 mm", "NEW").parameters,
        flag("symmetric", true),
      ]),
    ];
    const logBody = made("SWEPT_BODY", "BODY", "Log_2/opExtrude", from(curve("Log_1", "log")));
    const logWall = made("SWEPT_FACE", "FACE", "Log_2/opExtrude", from(curve("Log_1", "log")));
    const bore = extrude("Bore_2", wholeSketch("Bore_1"), "30 mm", "REMOVE", [logBody]);
    const parts = [
      ...log,
      sketch("Bore_1", TOP, [circle("bore", [0, 0], 2.666785)]),
      {
        ...bore,
        parameters: bore.parameters.map((parameter) =>
          parameter.parameterId === "oppositeDirection"
            ? flag("oppositeDirection", false)
            : parameter,
        ),
      },
    ];
    const mouth = made("INTERSECT", "EDGE", "Bore_2/boolean/opBoolean", {
      derivedFrom: [
        logWall,
        made("SWEPT_FACE", "FACE", "Bore_2/opExtrude", from(curve("Bore_1", "bore"))),
      ],
    });
    const plain = replay(parts);
    const result = replay([
      ...parts,
      feature("Chamfer_1", "chamfer", [
        picks("entities", mouth),
        choice("chamferMethod", "ChamferMethod", "FACE_OFFSET"),
        choice("chamferType", "ChamferType", "EQUAL_OFFSETS"),
        amount("width", "0.8 mm"),
        flag("tangentPropagation", true),
      ]),
    ]);
    expect(result.last.status, why(result)).toBe("OK");
    expect(result.faces).toBe(plain.faces + 1);
    // From the construction worked out apart from the engine, by summing over the angle round the
    // hole: the offset faces cross 0.8 mm in from both, and each foot is square below that.
    const oc = result.run.oc!;
    const volume = ({ run }: ReturnType<typeof replay>) => {
      const props = new oc.GProp_GProps();
      for (const { type, bodyType, shape } of run.geometry!.entities.values())
        if (type === "BODY" && bodyType === "SOLID")
          oc.BRepGProp.VolumeProperties(shape, props, 1e-9, false, false);
      return props.Mass() * 1e9;
    };
    expect(volume(plain) - volume(result)).toBeCloseTo(7.4425, 2);
    const slope = [...result.run.geometry!.entities.values()].find(
      (entity) => entity.type === "FACE" && entity.createdBy[0] === "Chamfer_1",
    )!;
    const area = new oc.GProp_GProps();
    oc.BRepGProp.SurfaceProperties(slope.shape, area, 1e-9, false);
    expect(area.Mass() * 1e6).toBeCloseTo(23.4311, 3);
    // Points on the new face are found on it again, all round.
    const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(slope.shape), true);
    const { UMin, UMax, VMin, VMax } = oc.BRepTools.UVBounds(oc.TopoDS.Face(slope.shape));
    for (let i = 0; i < 40; i++) {
      const on = surface.Value(UMin + ((UMax - UMin) * (i + 0.3)) / 40, (VMin + VMax) / 2);
      const back = new oc.BRepExtrema_DistShapeShape();
      back.LoadS1(new oc.BRepBuilderAPI_MakeVertex(on).Vertex());
      back.LoadS2(slope.shape);
      back.Perform(new oc.Message_ProgressRange());
      expect(back.Value(), `point ${i}`).toBeLessThan(1e-7);
      back.delete();
    }
  });

  it("stops at a hole mouth's chamfer wider than the wall, or one its cut would miss", () => {
    const wide = (width: string, angle: number) => {
      // A 2 mm wall leaning by `angle`, with a round hole straight through.
      const lean = Math.tan((angle * Math.PI) / 180);
      const wall = [
        sketch("Wall_1", FRONT, [
          line("w1", [-20, -20 * lean], [20, 20 * lean]),
          line("w2", [20, 20 * lean], [20, 20 * lean + 2]),
          line("w3", [20, 20 * lean + 2], [-20, -20 * lean + 2]),
          line("w4", [-20, -20 * lean + 2], [-20, -20 * lean]),
        ]),
        feature("Wall_2", "extrude", [
          ...extrude("Wall_2", wholeSketch("Wall_1"), "40 mm", "NEW").parameters,
          flag("symmetric", true),
        ]),
      ];
      const names = ["w1", "w2", "w3", "w4"].map((name) => curve("Wall_1", name));
      const wallBody = made("SWEPT_BODY", "BODY", "Wall_2/opExtrude", from(...names));
      const bore = extrude("Bore_2", wholeSketch("Bore_1"), "60 mm", "REMOVE", [wallBody]);
      const mouth = made("INTERSECT", "EDGE", "Bore_2/boolean/opBoolean", {
        derivedFrom: [
          made("SWEPT_FACE", "FACE", "Wall_2/opExtrude", from(curve("Wall_1", "w3"))),
          made("SWEPT_FACE", "FACE", "Bore_2/opExtrude", from(curve("Bore_1", "bore"))),
        ],
      });
      return replay([
        ...wall,
        sketch("Bore_1", TOP, [circle("bore", [0, 0], 3)]),
        { ...bore, parameters: [...bore.parameters, flag("symmetric", true)] },
        feature("Chamfer_1", "chamfer", [
          picks("entities", mouth),
          choice("chamferMethod", "ChamferMethod", "FACE_OFFSET"),
          choice("chamferType", "ChamferType", "EQUAL_OFFSETS"),
          amount("width", width),
          flag("tangentPropagation", true),
        ]),
      ]);
    };
    for (const [width, angle] of [
      ["3 mm", 10],
      ["0.2 mm", 10],
    ] as const)
      expect(why(wide(width, angle)), width).toMatch(/can't be done locally at this width/);
  });

  it("finds an edge split twice when only one of the first pieces was split again", () => {
    // A disc's rim, cut at 270 degrees and at 90, leaves two arcs; OpenCascade's own start at 0
    // cuts the right one once more. A third notch, from 156.4 to 162.5 degrees, cuts the left one.
    const notch = (name: string, a: readonly [number, number], b: readonly [number, number]) => [
      rectangle(`${name}_1`, TOP, a, b),
      extrude(`${name}_2`, wholeSketch(`${name}_1`), "10 mm", "REMOVE", [roundBody]),
    ];
    const roundBody = made(
      "SWEPT_BODY",
      "BODY",
      "Round_2/opExtrude",
      from(curve("Round_1", "rim")),
    );
    const round = [
      sketch("Round_1", TOP, [circle("rim", [0, 0], 20)]),
      extrude("Round_2", wholeSketch("Round_1"), "-10 mm", "NEW"),
      ...notch("South", [-2, -25], [2, -17]),
      ...notch("North", [-2, 17], [2, 25]),
    ];
    const pieceOf = (cutBy: string, derivedFrom: Saved, told: Saved) =>
      made("SPLIT", "EDGE", `${cutBy}_2/boolean/opBoolean`, {
        derivedFrom,
        disambiguationData: [told],
      });
    const rimEdge = made("CAP_EDGE", "EDGE", "Round_2/opExtrude", {
      ...from(curve("Round_1", "rim")),
      isStart: true,
    });
    const half = pieceOf("North", rimEdge, { disambiguationType: "ORDER", order: 1 });
    const northWall = made("COPY", "FACE", "North_2/boolean/opBoolean", {
      derivedFrom: made("SWEPT_FACE", "FACE", "North_2/opExtrude", from(curve("North_1", "s4"))),
    });
    const beside = { disambiguationType: "TOPOLOGY", entities: [northWall] };
    const bevel = (edge: Saved) =>
      feature("Chamfer_1", "chamfer", [
        picks("entities", edge),
        choice("chamferMethod", "ChamferMethod", "FACE_OFFSET"),
        choice("chamferType", "ChamferType", "EQUAL_OFFSETS"),
        amount("width", "0.1 mm"),
        flag("tangentPropagation", true),
      ]);
    const west = [...round, ...notch("West", [-25, 6], [-15, 8])];
    const plain = replay(west);
    const result = replay([...west, bevel(pieceOf("West", half, beside))]);
    expect(result.last.status, why(result)).toBe("OK");
    // The arc from the north notch to the west one: 95.74 to 156.42 degrees.
    const arc = Math.PI - Math.asin(8 / 20) - (Math.PI / 2 + Math.asin(2 / 20));
    const taken = plain.volumes[0]! - result.volumes[0]!;
    expect(taken / ((0.1 ** 2 / 2) * (20 - 0.1 / 3) * arc)).toBeCloseTo(1, 1);
    // A slot across both arcs leaves either to be piece number one.
    const across = [...round, ...notch("Across", [-25, 6], [25, 8])];
    expect(why(replay([...across, bevel(pieceOf("Across", half, beside))]))).toMatch(
      /only by its ORDER/,
    );
  });

  it("holds a sketch to a half circle's ends seen edge on, which are its outermost points too", () => {
    const rim = made("CAP_EDGE", "EDGE", "Half_2/opExtrude", {
      ...from(curve("Half_1", "bow")),
      isStart: false,
    });
    const held = (which: "start" | "end") => ({
      entityId: `held.${which}`,
      constraintType: "PROJECTED",
      parameters: [
        {
          btType: "BTMParameterString-149",
          parameterId: "localFirst",
          value: `span.${which}`,
        } satisfies ParameterJson,
        picks("externalSecond", rim),
      ],
    });
    const result = replay([
      sketch("Half_1", TOP, [
        {
          ...line("bow", [0, 0], [0, 0]),
          startParam: 0,
          endParam: Math.PI,
          geometry: circle("bow", [0, 0], 10).geometry,
        },
        line("chord", [-10, 0], [10, 0]),
      ]),
      extrude("Half_2", wholeSketch("Half_1"), "10 mm", "NEW"),
      sketch("Side_1", FRONT, [line("span", [-10, 10], [10, 10])], [held("start"), held("end")]),
    ]);
    expect(result.last.status, why(result)).toBe("OK");
  });

  it("holds a sketch to a circle seen edge on, and turns a plane about a line's middle", () => {
    const rim = made("CAP_EDGE", "EDGE", "Post_2/opExtrude", {
      ...from(curve("Post_1", "round")),
      isStart: false,
    });
    const reference = (parameterId: string, value: string): ParameterJson => ({
      btType: "BTMParameterString-149",
      parameterId,
      value,
    });
    const end = (which: "start" | "end") => ({
      entityId: `held.${which}`,
      constraintType: "PROJECTED",
      parameters: [reference("localFirst", `span.${which}`), picks("externalSecond", rim)],
    });
    // From the left of the rim to the right.
    const result = replay([
      sketch("Post_1", TOP, [circle("round", [0, 0], 10)]),
      extrude("Post_2", wholeSketch("Post_1"), "10 mm", "NEW"),
      sketch("Side_1", FRONT, [line("span", [-10, 10], [10, 10])], [end("start"), end("end")]),
      feature("Tilted_1", "cPlane", [
        picks("entities", curve("Side_1", "span")),
        choice("cplaneType", "CPlaneType", "LINE_ANGLE"),
        amount("angle", "30 deg"),
        amount("offset", "25 mm"),
        flag("oppositeDirection", false),
        flag("flipAlignment", false),
        flag("flipNormal", false),
        amount("width", "150 mm"),
        amount("height", "150 mm"),
      ]),
    ]);
    expect(["OK", "INFO"], why(result)).toContain(result.last.status);
    const oc = result.run.oc!;
    const entities = [...result.run.geometry!.entities.values()];
    const ends = entities
      .filter(
        ({ type, sketch: drawn }) => type === "VERTEX" && drawn?.entityId?.startsWith("span."),
      )
      .map(({ shape }) => oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(shape)))
      .map((point) => [point.X(), point.Y(), point.Z()].map((c) => c * 1000))
      .toSorted((a, b) => a[0]! - b[0]!);
    expect(ends).toEqual(
      [-10, 10].map((x) => [expect.closeTo(x, 6), expect.closeTo(0, 6), expect.closeTo(10, 6)]),
    );
    const plane = entities.find(
      ({ type, createdBy }) => type === "FACE" && createdBy[0] === "Tilted_1",
    )!;
    const props = new oc.GProp_GProps();
    oc.BRepGProp.SurfaceProperties(plane.shape, props, false, false);
    const middleOfPlane = props.CentreOfMass();
    expect(middleOfPlane.X() * 1000).toBeCloseTo(0, 6);
    expect(middleOfPlane.Z() * 1000).toBeCloseTo(10, 6);
  });

  it("stops where what Onshape does isn't known, instead of doing something like it", () => {
    const arc = (
      id: string,
      x: number,
      radius: number,
      [from, to]: [number, number],
      more = {},
    ) => ({
      ...line(id, [0, 0], [0, 0]),
      startParam: from,
      endParam: to,
      geometry: { ...circle(id, [x, 0], radius).geometry, ...more },
    });
    const about = (axis: Saved) =>
      feature("Ring_1", "circularPattern", [
        choice("patternType", "PatternType", "FEATURE"),
        {
          btType: "BTMParameterFeatureList-1749",
          parameterId: "instanceFunction",
          featureIds: ["Peg_2"],
        },
        picks("axis", axis),
        amount("angle", "90 deg"),
        { ...amount("instanceCount", "2"), isInteger: true },
        flag("equalSpace", false),
        flag("oppositeDirection", false),
      ]);
    const peg = [
      sketch("Peg_1", TOP, [circle("peg", [30, 0], 2)]),
      extrude("Peg_2", wholeSketch("Peg_1"), "5 mm", "NEW"),
    ];

    // A clockwise arc's own axis.
    const bow = sketch("Bow_1", TOP, [arc("bow", 0, 10, [0, Math.PI], { clockwise: true })]);
    expect(why(replay([bow, ...peg, about(curve("Bow_1", "bow"))]))).toMatch(
      /Which way Onshape takes/,
    );

    // A bore the profile already had, on a tube another extrude added to: that one is recorded
    // (turned.e2e.test.ts has its way).
    const tube = sketch("Tube_1", TOP, [circle("in", [0, 0], 5), circle("out", [0, 0], 8)]);
    const ringOnly = made("IMPRINT", "FACE", "Tube_1/imprint", {
      disambiguationData: [
        {
          disambiguationType: "TOPOLOGY",
          entities: (
            [
              ["out", 1],
              ["in", -1],
            ] as const
          ).map(([id, side]) => [
            made("IMPRINT", "EDGE", "Tube_1/imprint", { derivedFrom: curve("Tube_1", id) }),
            side,
          ]),
        },
      ],
    });
    const tubeBody = made(
      "SWEPT_BODY",
      "BODY",
      "Tube_2/opExtrude",
      from(curve("Tube_1", "in"), curve("Tube_1", "out")),
    );
    const bored = replay([
      tube,
      extrude("Tube_2", picks("entities", ringOnly), "20 mm", "NEW"),
      rectangle("Lug_1", TOP, [6, -2], [15, 2]),
      extrude("Lug_2", wholeSketch("Lug_1"), "5 mm", "ADD", [tubeBody]),
      ...peg,
      about(made("SWEPT_FACE", "FACE", "Tube_2/opExtrude", from(curve("Tube_1", "in")))),
    ]);
    expect(why(bored)).toBe("");

    // A bar whose own end is round: that isn't a boss for its full round to stop at.
    const turn = Math.asin(3 / 8);
    const end = 32 + 8 * Math.cos(turn);
    const wall = (id: string) =>
      made("SWEPT_FACE", "FACE", "Bar_2/opExtrude", from(curve("Bar_1", id)));
    const barTop = { ...sides("Bar_1"), isStart: false };
    const bar = replay([
      sketch("Bar_1", TOP, [
        line("s1", [0, -3], [end, -3]),
        arc("s2", 32, 8, [-turn, turn]),
        line("s3", [end, 3], [0, 3]),
        line("s4", [0, 3], [0, -3]),
      ]),
      extrude("Bar_2", wholeSketch("Bar_1"), "10 mm", "NEW"),
      feature("Round_1", "fillet", [
        choice("filletType", "FilletType", "FULL_ROUND"),
        picks("side1Face", wall("s1")),
        picks("side2Face", wall("s3")),
        picks("centerFaces", made("CAP_FACE", "FACE", "Bar_2/opExtrude", barTop)),
        flag("tangentPropagation", true),
      ]),
    ]);
    expect(why(bar)).toMatch(/Full round fillets that end on anything but/);

    // A surface at z = 10 on the way to a solid at z = 20.
    const low = [
      rectangle("Low_1", TOP, [-15, -15], [15, 15]),
      extrude("Low_2", wholeSketch("Low_1"), "10 mm", "NEW"),
    ];
    const lowTop = { ...sides("Low_1"), isStart: false };
    const past = replay([
      ...low,
      feature("Skin_1", "offsetSurface", [
        picks("surfacesAndFaces", made("CAP_FACE", "FACE", "Low_2/opExtrude", lowTop)),
        amount("offset", "0 mm"),
        flag("oppositeDirection", false),
      ]),
      feature("Delete_1", "deleteBodies", [picks("entities", bodyOf("Low_2", "Low_1"))]),
      rectangle("Roof_1", TOP, [-20, -20], [20, 20]),
      set(
        extrude("Roof_2", wholeSketch("Roof_1"), "10 mm", "NEW"),
        flag("startOffset", true),
        choice("startOffsetBound", "StartOffsetType", "BLIND"),
        amount("startOffsetDistance", "20 mm"),
        flag("startOffsetOppositeDirection", false),
      ),
      sketch("Post_1", TOP, [circle("post", [0, 0], 5)]),
      set(
        extrude("Post_2", wholeSketch("Post_1"), "1 mm", "NEW"),
        choice("endBound", "BoundingType", "UP_TO_NEXT"),
      ),
    ]);
    expect(why(past)).toMatch(/past a surface/);

    // Tops at two heights under a thick roof would land at different times.
    const tops = replay([
      rectangle("One_1", TOP, [-20, -5], [-10, 5]),
      extrude("One_2", wholeSketch("One_1"), "5 mm", "NEW"),
      rectangle("Two_1", TOP, [10, -5], [20, 5]),
      extrude("Two_2", wholeSketch("Two_1"), "10 mm", "NEW"),
      rectangle("Roof_1", TOP, [-30, -30], [30, 30]),
      set(
        extrude("Roof_2", wholeSketch("Roof_1"), "20 mm", "NEW"),
        flag("startOffset", true),
        choice("startOffsetBound", "StartOffsetType", "BLIND"),
        amount("startOffsetDistance", "20 mm"),
        flag("startOffsetOppositeDirection", false),
      ),
      set(
        extrude(
          "Both_1",
          picks(
            "entities",
            ...["One", "Two"].map((name) =>
              made("CAP_FACE", "FACE", `${name}_2/opExtrude`, {
                ...sides(`${name}_1`),
                isStart: false,
              }),
            ),
          ),
          "1 mm",
          "NEW",
        ),
        choice("endBound", "BoundingType", "UP_TO_NEXT"),
      ),
    ]);
    expect(why(tops)).toMatch(/at one height/);

    // Half a disc standing on the bar: past its flat side there is still bar to round.
    const straight = [
      rectangle("Rail_1", TOP, [0, -3], [40, 3]),
      extrude("Rail_2", wholeSketch("Rail_1"), "10 mm", "NEW"),
    ];
    const railSide = (id: string) =>
      made("SWEPT_FACE", "FACE", "Rail_2/opExtrude", from(curve("Rail_1", id)));
    const railTop = { ...sides("Rail_1"), isStart: false };
    const stood = replay([
      ...straight,
      sketch("Knob_1", TOP, [
        arc("bow", 20, 2, [Math.PI / 2, (3 * Math.PI) / 2]),
        line("flat", [20, -2], [20, 2]),
      ]),
      extrude("Knob_2", wholeSketch("Knob_1"), "15 mm", "ADD", [bodyOf("Rail_2", "Rail_1")]),
      feature("Round_1", "fillet", [
        choice("filletType", "FilletType", "FULL_ROUND"),
        picks("side1Face", railSide("s1")),
        picks("side2Face", railSide("s3")),
        picks("centerFaces", made("CAP_FACE", "FACE", "Rail_2/opExtrude", railTop)),
        flag("tangentPropagation", true),
      ]),
    ]);
    expect(why(stood)).toMatch(/narrower than the face/);

    // The floor of a hole: only rims seen from outside are recorded.
    const floor = replay([
      rectangle("Slab_1", TOP, [-20, -20], [20, 20]),
      extrude("Slab_2", wholeSketch("Slab_1"), "20 mm", "NEW"),
      sketch("Well_1", TOP, [circle("well", [0, 0], 5)]),
      set(
        extrude("Well_2", wholeSketch("Well_1"), "30 mm", "REMOVE", [bodyOf("Slab_2", "Slab_1")]),
        flag("oppositeDirection", false),
        flag("startOffset", true),
        choice("startOffsetBound", "StartOffsetType", "BLIND"),
        amount("startOffsetDistance", "8 mm"),
        flag("startOffsetOppositeDirection", false),
      ),
      feature("Chamfer_1", "chamfer", [
        picks(
          "entities",
          made("CAP_EDGE", "EDGE", "Well_2/opExtrude", {
            ...from(curve("Well_1", "well")),
            isStart: true,
          }),
        ),
        choice("chamferMethod", "ChamferMethod", "FACE_OFFSET"),
        choice("chamferType", "ChamferType", "OFFSET_ANGLE"),
        amount("width", "2 mm"),
        amount("angle", "30 deg"),
        flag("oppositeDirection", false),
        flag("tangentPropagation", true),
      ]),
    ]);
    expect(why(floor)).toMatch(/by distance and angle is not supported locally/);

    // Nor the corner a shaft steps out from.
    const shaft = replay([
      sketch("Shaft_1", FRONT, [
        line("middle", [0, 0], [0, 30]),
        line("top", [0, 30], [6, 30]),
        line("neck", [6, 30], [6, 10]),
        line("step", [6, 10], [12, 10]),
        line("side", [12, 10], [12, 0]),
        line("foot", [12, 0], [0, 0]),
      ]),
      feature("Shaft_2", "revolve", [
        ...disc.parameters.filter(
          ({ parameterId }) => parameterId !== "entities" && parameterId !== "axis",
        ),
        wholeSketch("Shaft_1"),
        picks("axis", curve("Shaft_1", "middle")),
      ]),
      feature("Chamfer_1", "chamfer", [
        picks(
          "entities",
          made(
            "SWEPT_EDGE",
            "EDGE",
            "Shaft_2/opRevolve",
            from(curve("Shaft_1", "neck"), curve("Shaft_1", "step")),
          ),
        ),
        choice("chamferMethod", "ChamferMethod", "FACE_OFFSET"),
        choice("chamferType", "ChamferType", "OFFSET_ANGLE"),
        amount("width", "2 mm"),
        amount("angle", "30 deg"),
        flag("oppositeDirection", false),
        flag("tangentPropagation", true),
      ]),
    ]);
    expect(why(shaft)).toMatch(/by distance and angle is not supported locally/);

    // A part of a turn about a solid's straight edge: which way that runs isn't recorded.
    const turned = replay([
      ...low,
      sketch("Rod_1", TOP, [circle("rod", [0, -30], 2)]),
      feature("Rod_2", "revolve", [
        choice("bodyType", "ExtendedToolBodyType", "SOLID"),
        choice("operationType", "NewBodyOperationType", "NEW"),
        wholeSketch("Rod_1"),
        picks(
          "axis",
          made("CAP_EDGE", "EDGE", "Low_2/opExtrude", {
            ...from(curve("Low_1", "s1")),
            isStart: true,
          }),
        ),
        flag("fullRevolve", false),
        choice("endBound", "RevolveBoundingType", "BLIND"),
        amount("angle", "60 deg"),
        flag("oppositeDirection", false),
        flag("symmetric", false),
        flag("defaultScope", false),
      ]),
    ]);
    expect(why(turned)).toMatch(/Which way Onshape takes/);
  });

  // ---------------------------------------------------------------- features an agent wrote

  const byId = (parameterId: string, ...deterministicIds: string[]): ParameterJson => ({
    btType: "BTMParameterQueryList-148",
    parameterId,
    queries: [{ btType: "BTMIndividualQuery-138", deterministicIds }],
  });
  const rounded = (id: string, radius: string, ...queries: string[]) =>
    feature(id, "fillet", [
      choice("filletType", "FilletType", "EDGE"),
      written("entities", ...queries),
      flag("tangentPropagation", false),
      choice("blendControlType", "BlendControlType", "RADIUS"),
      choice("crossSection", "FilletCrossSection", "CIRCULAR"),
      amount("radius", radius),
    ]);
  /** A 40 x 20 x 10 block, and what rounding one of its edges takes off per mm of edge. */
  const block = [
    rectangle("Block_1", TOP, [0, 0], [40, 20]),
    extrude("Block_2", regionsOf("Block_1"), "10 mm", "NEW"),
  ];
  const off = (radius: number) => (1 - Math.PI / 4) * radius ** 2;

  it("reads functions in sizes, and no other words", () => {
    const deep = (depth: string) =>
      replay([block[0]!, extrude("Block_2", regionsOf("Block_1"), depth, "NEW")]);
    for (const [depth, millimeters] of [
      ["20 mm * sin(30 deg)", 10],
      ["max(4 mm, 6 mm) + sqrt(4) mm", 8],
      ["floor(7.9) * 1 mm", 7],
      ["2 mm*(1+cos(60 deg))", 3],
    ] as const) {
      const result = deep(depth);
      expect(result.last.status, why(result)).toBe("OK");
      expect(result.volumes[0]).toBeCloseTo(800 * millimeters, 6);
    }
    for (const depth of [
      "sin",
      "3 sin(30 deg) mm",
      "print(3) mm",
      "evLength(3) mm",
      "1, 5 mm",
      "round(7.4 mm, 1 mm)",
      "max(1, 2, 3) mm",
    ]) {
      const result = deep(depth);
      expect(result.last.fault, depth).not.toBeNull();
      expect(result.volumes).toHaveLength(0);
    }
  });

  it("picks edges by their direction", () => {
    const edges = (direction: string) =>
      `qParallelEdges(qCreatedBy(makeId("Block_2"), EntityType.EDGE), ${direction})`;
    for (const [pick, length] of [
      [edges("vector(0, 0, -1)"), 4 * 10],
      // The top one on the left.
      [`qFarthestAlong(${edges("vector(0, 1, 0)")}, normalize(vector(-1, 0, 2)))`, 20],
    ] as const) {
      const result = replay([...block, rounded("Round_1", "3 mm", pick)]);
      expect(result.last.status, why(result)).toBe("OK");
      expect(result.volumes[0]).toBeCloseTo(8000 - length * off(3), 6);
    }
  });

  it("takes every region of a sketch named by a region pick, or only those not inside another", () => {
    const nested = sketch("Rings_1", TOP, [
      circle("outer", [0, 0], 20),
      circle("middle", [0, 0], 10),
      circle("inner", [0, 0], 5),
      circle("apart", [40, 0], 3),
    ]);
    const volumes = (filterInnerLoops?: boolean) => {
      const result = replay([
        nested,
        extrude("Rings_2", regionsOf("Rings_1", filterInnerLoops), "1 mm", "NEW"),
      ]);
      expect(result.last.status, why(result)).toBe("OK");
      return result.volumes.toSorted((a, b) => a - b).map((volume) => volume / Math.PI);
    };
    for (const all of [volumes(), volumes(false)]) {
      expect(all).toHaveLength(2);
      expect(all[0]).toBeCloseTo(9, 6);
      expect(all[1]).toBeCloseTo(400, 6);
    }
    const outer = volumes(true);
    expect(outer).toHaveLength(2);
    expect(outer[0]).toBeCloseTo(9, 6);
    expect(outer[1]).toBeCloseTo(300, 6);
  });

  it("knows the ids of the origin and the three planes, and of nothing else", () => {
    const on = (id: string) =>
      replay([
        feature("On_1", "newSketch", [byId("sketchPlane", id)], {
          btType: "BTMSketch-151",
          entities: [circle("dot", [10, 0], 2)],
          // Holds the circle over the origin, which moves it there.
          constraints: [
            {
              entityId: "tie",
              constraintType: "COINCIDENT",
              parameters: [
                {
                  btType: "BTMParameterString-149",
                  parameterId: "localFirst",
                  value: "dot.center",
                },
                byId("externalSecond", "IB"),
              ],
            },
          ],
        }),
        extrude("On_2", regionsOf("On_1"), "5 mm", "NEW"),
      ]);
    for (const [id, axis] of [
      ["JDC", [0, 0, 1]],
      ["JCC", [0, -1, 0]],
      ["JEC", [1, 0, 0]],
    ] as const) {
      const result = on(id);
      expect(result.last.status, why(result)).toBe("OK");
      const { oc, geometry } = result.run;
      const solid = [...geometry!.entities.values()].find(({ bodyType }) => bodyType === "SOLID")!;
      const mass = new oc!.GProp_GProps();
      oc!.BRepGProp.VolumeProperties(solid.shape, mass, false, false, false);
      const middle = mass.CentreOfMass();
      [middle.X(), middle.Y(), middle.Z()].forEach((at, i) =>
        expect(at * 1000).toBeCloseTo(axis[i]! * 2.5, 6),
      );
    }
    expect(on("JHC").run.features[0]!.fault?.message).toMatch(/only as a transient id/);
  });

  it("finds what an operation made under the operation's own name", () => {
    const pocket = (plane: string) => {
      const result = replay([
        ...block,
        feature("Pocket_1", "newSketch", [written("sketchPlane", plane)], {
          btType: "BTMSketch-151",
          entities: [circle("bore", [10, 10], 2)],
          constraints: [],
        }),
        extrude("Pocket_2", regionsOf("Pocket_1"), "4 mm", "REMOVE", [
          made("SWEPT_BODY", "BODY", "Block_2/opExtrude", sides("Block_1")),
        ]),
      ]);
      return result;
    };
    const top = (id: string) => `qCapEntity(${id}, CapType.END, EntityType.FACE)`;
    for (const id of ['makeId("Block_2")', 'makeId("Block_2") + "opExtrude"']) {
      const result = pocket(top(id));
      expect(result.last.status, why(result)).toBe("OK");
      expect(result.volumes[0]).toBeCloseTo(8000 - 16 * Math.PI, 6);
    }
    expect(why(pocket(top('makeId("Block_2") + "opRevolve"')))).toMatch(
      /Use the feature's id alone/,
    );

    // One that runs under its own name has it twice.
    const wires = replay([
      block[0]!,
      feature("Comp_1", "compositeCurve", [
        written(
          "edges",
          'qBodyType(qCreatedBy(makeId("Block_1"), EntityType.EDGE), BodyType.WIRE)',
        ),
      ]),
      feature("Delete_1", "deleteBodies", [
        picks("entities", made("DUMMY", "BODY", "Comp_1/opExtractWires/opExtractWires")),
      ]),
    ]);
    expect(wires.last.status, why(wires)).toBe("OK");

    // Once its feature ran a boolean too, whose edges are whose isn't known.
    const cut = [
      ...block,
      sketch("Cut_1", TOP, [circle("bore", [10, 10], 2)]),
      set(
        extrude("Cut_2", regionsOf("Cut_1"), "15 mm", "REMOVE", [
          made("SWEPT_BODY", "BODY", "Block_2/opExtrude", sides("Block_1")),
        ]),
        flag("oppositeDirection", false),
      ),
    ];
    const rims = (pick: string) => rounded("Round_1", "0.5 mm", pick);
    const both = replay([
      ...cut,
      rims('qGeometry(qCreatedBy(makeId("Cut_2"), EntityType.EDGE), GeometryType.CIRCLE)'),
    ]);
    expect(both.last.status, why(both)).toBe("OK");
    expect(both.faces).toBe(9);
    for (const part of ['"opExtrude"', '"boolean"', '"boolean" + "opBoolean"'])
      expect(
        why(replay([...cut, rims(`qCreatedBy(makeId("Cut_2") + ${part}, EntityType.EDGE)`)])),
      ).toMatch(/Use the feature's id alone/);
  });

  it("takes a feature's ends for its ends only where that's certain", () => {
    const boss = (z: string, depth: string) => [
      feature("Boss_1", "newSketch", [written("sketchPlane", z)], {
        btType: "BTMSketch-151",
        entities: [
          line("s1", [40, 5], [50, 5]),
          line("s2", [50, 5], [50, 15]),
          line("s3", [50, 15], [40, 15]),
          line("s4", [40, 15], [40, 5]),
        ],
        constraints: [],
      }),
      extrude("Boss_2", regionsOf("Boss_1"), depth, "ADD", [
        made("SWEPT_BODY", "BODY", "Block_2/opExtrude", sides("Block_1")),
      ]),
    ];
    const plane = 'qCreatedBy(makeId("Top"), EntityType.FACE)';
    const except = (id: string, type = "EDGE") =>
      `qNonCapEntity(makeId("${id}"), EntityType.${type})`;
    const uncertain = /What Onshape counts as the ends of \w+ isn't certain/;
    const sketched = (pick: string) => [
      feature("On_1", "newSketch", [written("sketchPlane", pick)], {
        btType: "BTMSketch-151",
        entities: [circle("dot", [45, 10], 1)],
        constraints: [],
      }),
      extrude("On_2", regionsOf("On_1"), "1 mm", "NEW"),
    ];
    const end = (id: string, which = "END", type = "FACE") =>
      `qCapEntity(makeId("${id}"), CapType.${which}, EntityType.${type})`;
    // The top of a boss that stands lower than the block is its own. Level with it, it's both's.
    const lower = replay([...block, ...boss(plane, "5 mm"), ...sketched(end("Boss_2"))]);
    expect(lower.last.status, why(lower)).toBe("OK");
    expect(lower.volumes[1]).toBeCloseTo(Math.PI, 6);
    expect(why(replay([...block, ...boss(plane, "10 mm"), ...sketched(end("Boss_2"))]))).toMatch(
      uncertain,
    );
    // The edges of an added part's ends may be its boolean's.
    for (const pick of [except("Boss_2"), end("Boss_2", "END", "EDGE")])
      expect(
        why(replay([...block, ...boss(plane, "5 mm"), rounded("R_1", "0.5 mm", pick)])),
      ).toMatch(uncertain);
    // A new part's are its own.
    const upright = replay([...block, rounded("R_1", "1 mm", except("Block_2"))]);
    expect(upright.last.status, why(upright)).toBe("OK");
    expect(upright.volumes[0]).toBeCloseTo(8000 - 4 * 10 * off(1), 6);

    // A cut has none, as recorded: what it made is all of it not its ends.
    const pocket = [
      ...block,
      sketch("Cut_1", TOP, [circle("bore", [10, 10], 2)]),
      set(
        extrude("Cut_2", regionsOf("Cut_1"), "4 mm", "REMOVE", [
          made("SWEPT_BODY", "BODY", "Block_2/opExtrude", sides("Block_1")),
        ]),
        flag("oppositeDirection", false),
      ),
    ];
    const onCut = (pick: string) => {
      const result = replay([...pocket, rounded("R_1", "0.5 mm", pick)]);
      return result.last.status === "OK" ? result.volumes[0]! : why(result);
    };
    expect(onCut(end("Cut_2", "END", "EDGE"))).toMatch(/finds nothing/);
    for (const type of ["EDGE", "FACE"]) {
      const everything = onCut(`qCreatedBy(makeId("Cut_2"), EntityType.${type})`);
      expect(everything).toBeTypeOf("number");
      expect(onCut(except("Cut_2", type))).toBe(everything);
    }
    // A loft's, and no feature's at all.
    expect(
      why(
        replay([
          block[0]!,
          feature("High_1", "cPlane", [
            choice("cplaneType", "CPlaneType", "OFFSET"),
            byId("entities", "JDC"),
            amount("offset", "10 mm"),
          ]),
          rectangle("High_2", made("DUMMY", "FACE", "High_1/planeOp"), [0, 0], [40, 20]),
          feature("Loft_1", "loft", [
            choice("bodyType", "ExtendedToolBodyType", "SOLID"),
            choice("operationType", "NewBodyOperationType", "NEW"),
            {
              btType: "BTMParameterArray-2025",
              parameterId: "sheetProfilesArray",
              items: ["Block_1", "High_2"].map((id) => ({
                parameters: [written("sheetProfileEntities", `qSketchRegion(makeId("${id}"))`)],
              })),
            },
          ]),
          rounded("R_1", "0.5 mm", except("Loft_1")),
        ]),
      ),
    ).toMatch(uncertain);
    const gone = `qSubtraction(qCreatedBy(makeId("Block_2"), EntityType.EDGE), ${end("Gone_1", "END", "EDGE")})`;
    expect(why(replay([...block, rounded("R_1", "0.5 mm", gone)]))).toMatch(
      /CAP_ENTITY of Gone_1" finds nothing/,
    );
    // Nor may a dot hide which operation is meant, or an empty id take everything.
    for (const id of ["Cut_2.boolean", ""])
      expect(
        why(
          replay([
            ...pocket,
            rounded("R_1", "0.5 mm", `qCreatedBy(makeId("${id}"), EntityType.EDGE)`),
          ]),
        ),
      ).toMatch(/empty id, or one with a dot/);
  });

  it("stops at a pick that finds nothing, instead of building on the others", () => {
    const upright =
      'qParallelEdges(qCreatedBy(makeId("Block_2"), EntityType.EDGE), vector(0, 0, 1))';
    const gone = 'qCreatedBy(makeId("Gone_1"), EntityType.EDGE)';
    const result = replay([...block, rounded("Round_1", "3 mm", upright, gone)]);
    expect(result.last.fault?.message).toMatch(/"entities 2, CREATED_BY of Gone_1" finds nothing/);
    expect(result.volumes[0]).toBeCloseTo(8000, 6);
    // Nor may one part of a pick go missing, wherever it is.
    for (const pick of [`qUnion([${upright}, ${gone}])`, `qSubtraction(${upright}, ${gone})`]) {
      const part = replay([...block, rounded("Round_1", "3 mm", pick)]);
      expect(part.last.fault?.message).toMatch(
        /"entities 1(, part 2)?, CREATED_BY of Gone_1" finds nothing/,
      );
    }
    const none = `qParallelEdges(qCreatedBy(makeId("Block_2"), EntityType.EDGE), vector(1, 1, 1))`;
    const parallel = replay([
      ...block,
      rounded("Round_1", "3 mm", `qUnion([${upright}, ${none}])`),
    ]);
    expect(parallel.last.fault?.message).toMatch(/"entities 1, part 2" finds nothing/);
    // One that was found doesn't stand for another like it further in.
    const along = (axis: string) =>
      `qParallelEdges(qCreatedBy(makeId("Block_2"), EntityType.EDGE), vector(${axis}))`;
    const inner = `qUnion([${along("0, 0, 1")}, ${along("1, 1, 1")}])`;
    expect(
      why(
        replay([
          ...block,
          rounded(
            "Round_1",
            "1 mm",
            `qUnion([${along("1, 0, 0")}, ${along("0, 1, 0")}, ${inner}])`,
          ),
        ]),
      ),
    ).toMatch(/"entities 1, part 3, part 2" finds nothing/);
    // What a pick leaves out may leave nothing of some members.
    const either = replay([
      ...block,
      rounded(
        "Round_1",
        "1 mm",
        `qSymmetricDifference(${along("0, 0, 1")}, qFarthestAlong(${along("0, 0, 1")}, vector(1, 1, 0)))`,
      ),
    ]);
    expect(either.last.status, why(either)).toBe("OK");
    expect(either.volumes[0]).toBeCloseTo(8000 - 3 * 10 * off(1), 6);
    // But not of a member that had nothing to begin with.
    const from = `qSubtraction(${along("1, 1, 1")}, ${upright})`;
    const cut = `qIntersection([${along("0, 0, 1")}, ${along("0, 1, 0")}])`;
    for (const member of [from, cut])
      expect(
        why(replay([...block, rounded("Round_1", "1 mm", `qUnion([${upright}, ${member}])`)])),
      ).toMatch(/"entities 1, part 2" finds nothing/);
    // Holes and copies are named by id too.
    const holes = replay([
      ...block,
      rounded("Round_1", "1 mm", `qSubtraction(${upright}, qOpHoleFace(makeId("Gone_1")))`),
    ]);
    expect(why(holes)).toMatch(/OP_HOLE_FACE of Gone_1" finds nothing/);
    // So does one in a list input, whose other items found theirs.
    const profiles = (...queries: string[]) =>
      replay([
        block[0]!,
        feature("High_1", "cPlane", [
          choice("cplaneType", "CPlaneType", "OFFSET"),
          byId("entities", "JDC"),
          amount("offset", "10 mm"),
        ]),
        sketch("High_2", made("DUMMY", "FACE", "High_1/planeOp"), [
          line("s1", [0, 0], [40, 0]),
          line("s2", [40, 0], [40, 20]),
          line("s3", [40, 20], [0, 20]),
          line("s4", [0, 20], [0, 0]),
        ]),
        feature("Loft_1", "loft", [
          choice("bodyType", "ExtendedToolBodyType", "SOLID"),
          choice("operationType", "NewBodyOperationType", "NEW"),
          {
            btType: "BTMParameterArray-2025",
            parameterId: "sheetProfilesArray",
            items: queries.map((query) => ({
              parameters: [written("sheetProfileEntities", query)],
            })),
          },
        ]),
      ]);
    const [low, high] = ['qSketchRegion(makeId("Block_1"))', 'qSketchRegion(makeId("High_2"))'];
    const lofted = profiles(low, high);
    expect(lofted.last.status, why(lofted)).toBe("OK");
    expect(lofted.volumes[0]).toBeCloseTo(8000, 6);
    expect(why(profiles(low, high, 'qSketchRegion(makeId("Gone_1"))'))).toMatch(
      /"sheetProfilesArray\/3\/sheetProfileEntities 1, SKETCH_REGION of Gone_1" finds nothing/,
    );
    // Deleting a body uses its pick up: what it found is gone by the time std looks again.
    const deleted = replay([
      ...block,
      feature("Delete_1", "deleteBodies", [
        written("entities", 'qCreatedBy(makeId("Block_2"), EntityType.BODY)'),
      ]),
    ]);
    expect(deleted.last.status, why(deleted)).toBe("OK");
    expect(deleted.volumes).toHaveLength(0);
  });

  it("stops at a sketch that only solves without its alignments, and says so", () => {
    const string = (parameterId: string, value: string): ParameterJson => ({
      btType: "BTMParameterString-149",
      parameterId,
      value,
    });
    const strip = (type: "DISTANCE" | "PARALLEL", alignment: string) =>
      replay([
        sketch(
          "Strip_1",
          TOP,
          // The two long sides are drawn opposite ways round.
          [line("s1", [0, 0], [30, 0]), line("s2", [30, 10], [0, 10])],
          [
            {
              entityId: "width",
              constraintType: type,
              parameters: [
                string("localFirst", "s1"),
                string("localSecond", "s2"),
                ...(type === "DISTANCE"
                  ? [choice("direction", "DimensionDirection", "MINIMUM"), amount("length", "8 mm")]
                  : []),
                choice("alignment", "DimensionAlignment", alignment),
              ],
            },
            ...["s1", "s2"].map((id) => ({
              entityId: `${id}.level`,
              constraintType: "HORIZONTAL",
              parameters: [string("localFirst", id)],
            })),
            ...["start", "end"].map((end) => ({
              entityId: `s1.${end}.held`,
              constraintType: "FIX",
              parameters: [string("localFirst", `s1.${end}`)],
            })),
            {
              entityId: "held",
              constraintType: "VERTICAL",
              parameters: [string("localFirst", "s1.start"), string("localSecond", "s2.end")],
            },
            {
              entityId: "across",
              constraintType: "VERTICAL",
              parameters: [string("localFirst", "s1.end"), string("localSecond", "s2.start")],
            },
          ],
        ),
      ]);
    expect(why(strip("PARALLEL", "ANTI_ALIGNED"))).toBe("");
    expect(why(strip("PARALLEL", "ALIGNED"))).toMatch(
      /only solves without a constraint's alignment/,
    );
    // A distance solves with either.
    for (const alignment of ["ALIGNED", "ANTI_ALIGNED"])
      expect(why(strip("DISTANCE", alignment))).toBe("");
  });

  it("keeps two lines on the side they're drawn on, whatever their distance's alignment", () => {
    // As recorded in Onshape: drawn 10 mm apart and asked for 12, the second line ends 12 mm above
    // the first with either alignment, whichever way the two run, and for -12 mm as well.
    const apart = (alignment: string, other: "same" | "opposite", length: string) => {
      const [from, to] = other === "same" ? [0, 20] : [20, 0];
      const string = (parameterId: string, value: string): ParameterJson => ({
        btType: "BTMParameterString-149",
        parameterId,
        value,
      });
      const result = replay([
        sketch(
          "Lines_1",
          TOP,
          [line("a", [0, 0], [20, 0]), line("b", [from!, 10], [to!, 10])],
          [
            {
              entityId: "d",
              constraintType: "DISTANCE",
              parameters: [
                string("localFirst", "a"),
                string("localSecond", "b"),
                choice("direction", "DimensionDirection", "MINIMUM"),
                amount("length", length),
                choice("alignment", "DimensionAlignment", alignment),
              ],
            },
          ],
        ),
      ]);
      expect(result.last.status, why(result)).toBe("OK");
      const { oc, geometry } = result.run;
      return ["a", "b"].map((name) => {
        const edge = [...geometry!.entities.values()].find(
          (entity) => entity.type === "EDGE" && entity.sketch?.entityId === name,
        )!;
        const curve = new oc!.BRepAdaptor_Curve(oc!.TopoDS.Edge(edge.shape));
        const ends = [curve.FirstParameter(), curve.LastParameter()].map(
          (t) => curve.Value(t).Y() * 1000,
        );
        expect(ends[0]).toBeCloseTo(ends[1]!, 9);
        return ends[0]!;
      }) as [number, number];
    };
    for (const [alignment, other, length] of [
      ["ALIGNED", "opposite", "12 mm"],
      ["ANTI_ALIGNED", "same", "12 mm"],
      ["ANTI_ALIGNED", "opposite", "12 mm"],
      ["ALIGNED", "same", "12 mm"],
      ["ANTI_ALIGNED", "opposite", "-12 mm"],
    ] as const) {
      const [a, b] = apart(alignment, other, length);
      expect(b - a, `${alignment} ${other} ${length}`).toBeCloseTo(12, 9);
    }
  });

  it("stops at a feature's edges once faces were edited, and at an end that is both", () => {
    const moved = [
      ...block,
      feature("Move_1", "moveFace", [
        choice("moveFaceType", "MoveFaceType", "OFFSET"),
        written(
          "moveFaces",
          'qContainsPoint(qNonCapEntity(makeId("Block_2"), EntityType.FACE), vector(40, 10, 5) * millimeter)',
        ),
        flag("limitOffset", false),
        amount("offsetDistance", "3 mm"),
        flag("oppositeDirection", false),
        flag("reFillet", false),
      ]),
    ];
    for (const pick of [
      'qCapEntity(makeId("Block_2"), CapType.END, EntityType.EDGE)',
      'qNonCapEntity(makeId("Block_2"), EntityType.EDGE)',
      'qCreatedBy(makeId("Block_2"), EntityType.EDGE)',
      'qCreatedBy(makeId("Move_1"), EntityType.EDGE)',
    ])
      expect(why(replay([...moved, rounded("Round_1", "1 mm", pick)]))).toMatch(
        /Which edges are still \w+'s isn't certain/,
      );
    // A shell's walls outside the block take its rim's edges over.
    const shelled = [
      ...block,
      feature("Shell_1", "shell", [
        written("entities", 'qCapEntity(makeId("Block_2"), CapType.END, EntityType.FACE)'),
        amount("thickness", "1 mm"),
        flag("oppositeDirection", true),
        flag("isHollow", false),
      ]),
    ];
    const outside = replay(shelled);
    expect(outside.last.status, why(outside)).toBe("OK");
    expect(outside.volumes[0]).toBeCloseTo(42 * 22 * 11 - 8000, 6);
    expect(
      why(
        replay([
          ...shelled,
          rounded(
            "Round_1",
            "0.3 mm",
            'qParallelEdges(qCreatedBy(makeId("Block_2"), EntityType.EDGE), vector(1, 0, 0))',
          ),
        ]),
      ),
    ).toMatch(/Which edges are still Block_2's isn't certain/);
    // An id that covers an edit and more: a pattern of a boss and a moved face.
    const repeated = [
      ...block,
      rectangle("Boss_1", TOP, [5, 5], [10, 15]),
      extrude("Boss_2", regionsOf("Boss_1"), "15 mm", "ADD", [
        made("SWEPT_BODY", "BODY", "Block_2/opExtrude", sides("Block_1")),
      ]),
      set(
        moved.at(-1)!,
        written(
          "moveFaces",
          'qFarthestAlong(qParallelPlanes(qCreatedBy(makeId("Block_2"), EntityType.FACE), vector(1, 0, 0), true), vector(1, 0, 0))',
        ),
      ),
      feature("Row_1", "linearPattern", [
        choice("patternType", "PatternType", "FEATURE"),
        {
          btType: "BTMParameterFeatureList-1749",
          parameterId: "instanceFunction",
          featureIds: ["Boss_2", "Move_1"],
        },
        picks("directionOne", curve("Block_1", "s1")),
        amount("distance", "8 mm"),
        { ...amount("instanceCount", "2"), isInteger: true },
        flag("oppositeDirection", false),
        flag("isCentered", false),
        flag("hasSecondDir", false),
        flag("fullFeaturePattern", true),
      ]),
    ];
    const row = replay(repeated);
    expect(row.last.status, why(row)).toBe("OK");
    expect(
      why(
        replay([
          ...repeated,
          rounded(
            "Round_1",
            "0.5 mm",
            'qParallelEdges(qCreatedBy(makeId("Row_1"), EntityType.EDGE), vector(0, 0, 1))',
          ),
        ]),
      ),
    ).toMatch(/Which edges are still Row_1's isn't certain/);
    // The origin has no edges to lose, and most sketches are tied to it.
    const tied = replay([
      ...moved,
      feature("On_1", "newSketch", [byId("sketchPlane", "JDC")], {
        btType: "BTMSketch-151",
        entities: [circle("dot", [60, 10], 2)],
        constraints: [
          {
            entityId: "tie",
            constraintType: "COINCIDENT",
            parameters: [
              { btType: "BTMParameterString-149", parameterId: "localFirst", value: "dot.center" },
              written("externalSecond", 'qCreatedBy(makeId("Origin"), EntityType.VERTEX)'),
            ],
          },
        ],
      }),
    ]);
    expect(tied.last.status, why(tied)).toBe("OK");
    // Its faces are, with their edges.
    const top = replay([
      ...moved,
      rounded(
        "Round_1",
        "1 mm",
        'qParallelEdges(qAdjacent(qNonCapEntity(makeId("Block_2"), EntityType.FACE), AdjacencyType.EDGE, EntityType.EDGE), vector(0, 0, 1))',
      ),
    ]);
    expect(top.last.status, why(top)).toBe("OK");
    expect(top.volumes[0]).toBeCloseTo(43 * 20 * 10 - 4 * 10 * off(1), 6);

    // A quarter of a cylinder: the edge on its axis is on both ends.
    const quarter = (cap: string) =>
      why(
        replay([
          sketch("Ax_1", made("DUMMY", "FACE", "Front/planeOp"), [line("axis", [0, -5], [0, 25])]),
          rectangle("Rev_1", made("DUMMY", "FACE", "Front/planeOp"), [0, 0], [20, 10]),
          feature("Rev_2", "revolve", [
            choice("bodyType", "ExtendedToolBodyType", "SOLID"),
            choice("operationType", "NewBodyOperationType", "NEW"),
            regionsOf("Rev_1"),
            written("axis", 'sketchEntityQuery(makeId("Ax_1"), EntityType.EDGE, "axis")'),
            flag("fullRevolve", false),
            choice("endBound", "RevolveBoundingType", "BLIND"),
            amount("angle", "90 deg"),
          ]),
          rounded(
            "Round_1",
            "1 mm",
            `qParallelEdges(qCapEntity(makeId("Rev_2"), CapType.${cap}, EntityType.EDGE), vector(0, 0, 1))`,
          ),
        ]),
      );
    for (const cap of ["START", "END"])
      expect(quarter(cap)).toMatch(/What Onshape counts as the ends of Rev_2 isn't certain/);

    // Half a ring whose two ends a block between them joins into one face.
    const FRONT = made("DUMMY", "FACE", "Front/planeOp");
    const ring = [
      sketch("Ax_1", FRONT, [line("axis", [0, -5], [0, 25])]),
      rectangle("Rev_1", FRONT, [5, 0], [20, 10]),
      feature("Rev_2", "revolve", [
        choice("bodyType", "ExtendedToolBodyType", "SOLID"),
        choice("operationType", "NewBodyOperationType", "NEW"),
        regionsOf("Rev_1"),
        written("axis", 'sketchEntityQuery(makeId("Ax_1"), EntityType.EDGE, "axis")'),
        flag("fullRevolve", false),
        choice("endBound", "RevolveBoundingType", "BLIND"),
        amount("angle", "180 deg"),
      ]),
      rectangle("Key_1", TOP, [-8, 0], [8, 10]),
      extrude("Key_2", regionsOf("Key_1"), "6 mm", "ADD", [
        made("SWEPT_BODY", "BODY", "Rev_2/opRevolve", sides("Rev_1")),
      ]),
    ];
    const joined = replay(ring);
    expect(joined.last.status, why(joined)).toBe("OK");
    for (const cap of ["START", "END"])
      expect(
        why(
          replay([
            ...ring,
            rounded(
              "Round_1",
              "1 mm",
              `qParallelEdges(qCapEntity(makeId("Rev_2"), CapType.${cap}, EntityType.EDGE), vector(0, 0, 1))`,
            ),
          ]),
        ),
      ).toMatch(/What Onshape counts as the ends of Rev_2 isn't certain/);
  });

  it("counts as a feature's own what Onshape does, once a cut split it or a boss stands on it", () => {
    // As recorded in Onshape: a block, a slot across it, and a block flush with its end.
    const slotted = [
      rectangle("A_1", TOP, [0, 0], [40, 20]),
      extrude("A_2", regionsOf("A_1"), "10 mm", "NEW"),
      feature("Up_1", "cPlane", [
        choice("cplaneType", "CPlaneType", "OFFSET"),
        byId("entities", "JDC"),
        amount("offset", "6 mm"),
      ]),
      rectangle("Slot_1", made("DUMMY", "FACE", "Up_1/planeOp"), [10, -1], [15, 21]),
      set(
        extrude("Slot_2", regionsOf("Slot_1"), "20 mm", "REMOVE", [
          made("SWEPT_BODY", "BODY", "A_2/opExtrude", sides("A_1")),
        ]),
        flag("oppositeDirection", false),
      ),
    ];
    const flush = [
      rectangle("B_1", TOP, [40, 0], [60, 20]),
      extrude("B_2", regionsOf("B_1"), "10 mm", "ADD", [
        made("SWEPT_BODY", "BODY", "A_2/opExtrude", sides("A_1")),
      ]),
    ];
    const boss = [
      sketch(
        "Boss_1",
        made("CAP_FACE", "FACE", "Block_2/opExtrude", { ...sides("Block_1"), isStart: false }),
        [circle("boss", [10, 10], 5)],
      ),
      extrude("Boss_2", regionsOf("Boss_1"), "3 mm", "ADD", [
        made("SWEPT_BODY", "BODY", "Block_2/opExtrude", sides("Block_1")),
      ]),
    ];
    const facesBy = (features: readonly FeatureJson[], id: string) => {
      const result = replay(features);
      expect(result.last.status, why(result)).toBe("OK");
      return [...result.run.geometry!.entities.values()].filter(
        ({ type, bodyType, createdBy, alsoCreatedBy }) =>
          type === "FACE" &&
          bodyType === "SOLID" &&
          [createdBy, ...(alsoCreatedBy ?? [])].some(([feature]) => feature === id),
      ).length;
    };
    // Two walls and a floor. The top's two pieces, and the sides, are still the block's.
    expect(facesBy(slotted, "Slot_2")).toBe(3);
    expect(facesBy(slotted, "A_2")).toBe(7);
    // Its own end, and the four faces that run on into the block's.
    expect(facesBy([...slotted, ...flush], "B_2")).toBe(5);
    // A boss sketched on the block's bottom plane and drawn through it: its bottom lies in the
    // block's, and is the block's alone. Made first, the boss keeps it too, as recorded.
    const pin = (id: string) => sketch(id, TOP, [circle("boss", [10, 10], 5)]);
    const through = [
      ...block,
      pin("Boss_1"),
      extrude("Boss_2", regionsOf("Boss_1"), "13 mm", "ADD", [
        made("SWEPT_BODY", "BODY", "Block_2/opExtrude", sides("Block_1")),
      ]),
    ];
    expect(facesBy(through, "Boss_2")).toBe(2);
    expect(facesBy(through, "Block_2")).toBe(6);
    const pinFirst = [
      pin("Boss_1"),
      extrude("Boss_2", regionsOf("Boss_1"), "13 mm", "NEW"),
      block[0]!,
      extrude("Block_2", regionsOf("Block_1"), "10 mm", "ADD", [
        made("SWEPT_BODY", "BODY", "Boss_2/opExtrude", from(curve("Boss_1", "boss"))),
      ]),
    ];
    expect(facesBy(pinFirst, "Boss_2")).toBe(3);
    expect(facesBy(pinFirst, "Block_2")).toBe(6);
    // Its side and its top, not the face it stands on.
    expect(facesBy([...block, ...boss], "Boss_2")).toBe(2);
    expect(facesBy([...block, ...boss], "Block_2")).toBe(6);

    // Whether the block's edges the slot split are the slot's too isn't recorded.
    expect(
      why(
        replay([
          ...slotted,
          rounded("Round_1", "0.5 mm", 'qCreatedBy(makeId("Slot_2"), EntityType.EDGE)'),
        ]),
      ),
    ).toMatch(/what Slot_2 split/);
  });

  it("finds what std says a query does, where it's easy to find less", () => {
    /** What the bodies left weigh in once `query`'s are deleted. */
    const without = (features: readonly FeatureJson[], query: string) => {
      const result = replay([
        ...features,
        feature("Drop_1", "deleteBodies", [written("entities", query)]),
      ]);
      expect(result.last.status, why(result)).toBe("OK");
      return result.volumes.map((volume) => Math.round(volume)).toSorted((a, b) => a - b);
    };
    const bodyOf = (id: string) => `qCreatedBy(makeId("${id}"), EntityType.BODY)`;
    const join = (id: string, ...parts: string[]) =>
      feature(id, "booleanBodies", [
        choice("operationType", "BooleanOperationType", "UNION"),
        written("tools", `qUnion([${parts.map(bodyOf).join(", ")}])`),
      ]);

    // The first of an intersection is the first of what it was given first.
    const two = [
      rectangle("A_1", TOP, [0, 0], [10, 10]),
      extrude("A_2", regionsOf("A_1"), "10 mm", "NEW"),
      rectangle("B_1", TOP, [20, 0], [40, 10]),
      extrude("B_2", regionsOf("B_1"), "10 mm", "NEW"),
    ];
    const first = (...ids: string[]) =>
      `qNthElement(qIntersection([qUnion([${ids.map(bodyOf).join(", ")}]), qAllSolidBodies()]), 0)`;
    expect(without(two, first("B_2", "A_2"))).toEqual([1000]);
    expect(without(two, first("A_2", "B_2"))).toEqual([2000]);

    // One small block inside a large one leaves nothing to see of itself, but was joined into it.
    const nested = [
      feature("Up_1", "cPlane", [
        choice("cplaneType", "CPlaneType", "OFFSET"),
        byId("entities", "JDC"),
        amount("offset", "2 mm"),
      ]),
      sketch("In_1", made("DUMMY", "FACE", "Up_1/planeOp"), [
        circle("hidden", [5, 5], 2),
        circle("out", [30, 5], 2),
      ]),
      extrude("In_2", regionsOf("In_1"), "20 mm", "NEW"),
      rectangle("Out_1", TOP, [0, 0], [10, 10]),
      extrude("Out_2", regionsOf("Out_1"), "30 mm", "NEW"),
      rectangle("Far_1", TOP, [25, 0], [35, 10]),
      extrude("Far_2", regionsOf("Far_1"), "10 mm", "NEW"),
      join("Join_1", "In_2", "Out_2", "Far_2"),
    ];
    for (const id of ["Join_1", "In_2"]) expect(without(nested, bodyOf(id))).toEqual([]);
    expect(without(nested, bodyOf("Out_2"))).toEqual([Math.round(1000 + Math.PI * 4 * 12)]);

    // A bar across a fork's two prongs, all inside a larger block: what the three share comes in two
    // pieces, and each is a part of all three.
    const corners = [
      [0, 0],
      [30, 0],
      [30, 30],
      [20, 30],
      [20, 10],
      [10, 10],
      [10, 30],
      [0, 30],
    ] as const;
    const fork = [
      feature("Up_1", "cPlane", [
        choice("cplaneType", "CPlaneType", "OFFSET"),
        byId("entities", "JDC"),
        amount("offset", "2 mm"),
      ]),
      sketch(
        "Fork_1",
        made("DUMMY", "FACE", "Up_1/planeOp"),
        corners.map((from, i) => line(`f${i}`, [...from], [...corners[(i + 1) % corners.length]!])),
      ),
      extrude("Fork_2", regionsOf("Fork_1"), "5 mm", "NEW"),
      rectangle("Bar_1", TOP, [-5, 15], [35, 25]),
      extrude("Bar_2", regionsOf("Bar_1"), "9 mm", "NEW"),
      rectangle("Case_1", TOP, [-10, -10], [40, 40]),
      extrude("Case_2", regionsOf("Case_1"), "12 mm", "NEW"),
    ];
    for (const order of [
      ["Fork_2", "Bar_2", "Case_2"],
      ["Case_2", "Fork_2", "Bar_2"],
    ]) {
      const met = feature("Meet_1", "booleanBodies", [
        choice("operationType", "BooleanOperationType", "INTERSECTION"),
        written("tools", `qUnion([${order.map(bodyOf).join(", ")}])`),
      ]);
      expect(replay([...fork, met]).volumes.map((volume) => Math.round(volume))).toEqual([
        500, 500,
      ]);
      for (const id of ["Meet_1", ...order])
        expect(without([...fork, met], bodyOf(id)), id).toEqual([]);
    }

    /** The volume once the flat faces `query` finds have moved out by a millimeter, or why not. */
    const grown = (features: readonly FeatureJson[], query: string) => {
      const result = replay([
        ...features,
        feature("Move_1", "moveFace", [
          choice("moveFaceType", "MoveFaceType", "OFFSET"),
          written("moveFaces", query),
          amount("offsetDistance", "1 mm"),
          flag("oppositeDirection", false),
        ]),
      ]);
      return result.last.status === "OK" ? result.volumes[0] : why(result);
    };
    const facesOfFeature = (id: string) => `qCreatedBy(makeId("${id}"), EntityType.FACE)`;
    const top = 'qCapEntity(makeId("Block_2"), CapType.END, EntityType.FACE)';
    const studded = [
      ...block,
      sketch(
        "Stud_1",
        made("CAP_FACE", "FACE", "Block_2/opExtrude", { ...sides("Block_1"), isStart: false }),
        [circle("stud", [20, 10], 4)],
      ),
      extrude("Stud_2", regionsOf("Stud_1"), "6 mm", "ADD", [
        made("SWEPT_BODY", "BODY", "Block_2/opExtrude", sides("Block_1")),
      ]),
    ];
    // A round edge has no corner, so nothing meets at one: next to the top there are its four sides.
    const cornered = `qGeometry(qAdjacent(qUnion([${top}, ${facesOfFeature("Stud_2")}]), AdjacencyType.VERTEX, EntityType.FACE), GeometryType.PLANE)`;
    expect(grown(studded, cornered)).toBeCloseTo(42 * 22 * 10 + Math.PI * 16 * 6, 6);
    const round = [
      sketch("Rod_1", TOP, [circle("rod", [0, 0], 5)]),
      extrude("Rod_2", regionsOf("Rod_1"), "10 mm", "NEW"),
    ];
    expect(
      grown(round, `qAdjacent(${facesOfFeature("Rod_2")}, AdjacencyType.VERTEX, EntityType.FACE)`),
    ).toMatch(/finds nothing/);

    // The first of what comes in no particular order, unless there's only one or it's a list.
    expect(grown(block, `qNthElement(${facesOfFeature("Block_2")}, 0)`)).toMatch(/order arbitrary/);
    expect(grown(block, `qNthElement(${top}, 0)`)).toBeCloseTo(40 * 20 * 11, 6);
    const bottom = top.replace("END", "START");
    expect(grown(block, `qNthElement(qUnion([${bottom}, ${top}]), 1)`)).toBeCloseTo(
      40 * 20 * 11,
      6,
    );

    // The edges around a face, with a hole in it and without.
    const around = (features: readonly FeatureJson[]) => {
      const result = replay([...features, rounded("Round_1", "1 mm", `qLoopEdges(${top})`)]);
      return result.last.status === "OK" ? result.volumes[0]! : why(result);
    };
    expect(around(block)).toBeLessThan(40 * 20 * 10);
    // As recorded: the hole's edge too.
    const outside = `qAdjacent(${top}, AdjacencyType.EDGE, EntityType.EDGE)`;
    const allRound = replay([...studded, rounded("Round_1", "1 mm", outside)]);
    expect(allRound.last.status, why(allRound)).toBe("OK");
    expect(around(studded)).toBeCloseTo(allRound.volumes[0]!, 6);
    // Not hidden by a part whose faces, all of them, leave no edge around them.
    const spare = [
      rectangle("Spare_1", TOP, [60, 0], [70, 10]),
      extrude("Spare_2", regionsOf("Spare_1"), "10 mm", "NEW"),
    ];
    const both = `qLoopEdges(qUnion([${top}, ${facesOfFeature("Spare_2")}]))`;
    expect(why(replay([...studded, ...spare, rounded("Round_1", "1 mm", both)]))).toMatch(
      /these holes' edges in qLoopEdges/,
    );
    // Nor by a second face that meets the first at a corner only: two steps of a cube at one height.
    const upward = (id: string, depth: string) =>
      set(
        extrude(id, regionsOf(id.replace("_2", "_1")), depth, "REMOVE", [
          made("SWEPT_BODY", "BODY", "Cube_2/opExtrude", sides("Cube_1")),
        ]),
        flag("oppositeDirection", false),
      );
    const lifted = (id: string, z: number) => [
      feature(`${id}_0`, "cPlane", [
        choice("cplaneType", "CPlaneType", "OFFSET"),
        byId("entities", "JDC"),
        amount("offset", `${z} mm`),
      ]),
    ];
    const step = (
      id: string,
      z: number,
      from: readonly [number, number],
      to: readonly [number, number],
    ) => [
      ...lifted(id, z),
      rectangle(`${id}_1`, made("DUMMY", "FACE", `${id}_0/planeOp`), from, to),
      upward(`${id}_2`, "20 mm"),
    ];
    const stairs = [
      rectangle("Cube_1", TOP, [0, 0], [20, 20]),
      extrude("Cube_2", regionsOf("Cube_1"), "20 mm", "NEW"),
      ...step("Right", 10, [10, 0], [20, 10]),
      ...step("Left", 10, [0, 10], [10, 20]),
      ...step("Low", 5, [0, 0], [10, 10]),
    ];
    const at = (x: number, y: number) =>
      `qContainsPoint(qOwnedByBody(qAllSolidBodies(), EntityType.FACE), vector(${x}, ${y}, 10) * millimeter)`;
    const outline = rounded(
      "Round_1",
      "0.5 mm",
      `qLoopEdges(qUnion([${at(11, 1)}, ${at(1, 19)}]))`,
    );
    const pierced = [
      ...stairs,
      sketch("Hole_1", TOP, [circle("hole", [15, 5], 2)]),
      upward("Hole_2", "30 mm"),
    ];
    expect(replay(pierced).last.status, why(replay(pierced))).toBe("OK");
    expect(replay(pierced).volumes[0]).toBeCloseTo(8000 - 1000 - 1000 - 1500 - Math.PI * 4 * 10, 6);
    expect(why(replay([...pierced, outline]))).toMatch(/these holes' edges in qLoopEdges/);
    expect(why(replay([...stairs, outline]))).not.toMatch(/these holes' edges in qLoopEdges/);

    // Nor by a round hole in a round face that touch where both circles start.
    const disc = (x: number) => [
      sketch("Disc_1", TOP, [circle("disc", [0, 0], 10)]),
      extrude("Disc_2", regionsOf("Disc_1"), "10 mm", "NEW"),
      sketch("Peg_1", TOP, [circle("peg", [x, 0], 5)]),
      extrude("Peg_2", regionsOf("Peg_1"), "15 mm", "ADD", [
        made("SWEPT_BODY", "BODY", "Disc_2/opExtrude", from(curve("Disc_1", "disc"))),
      ]),
    ];
    const discTop = 'qCapEntity(makeId("Disc_2"), CapType.END, EntityType.FACE)';
    const walls = `qGeometry(qAdjacent(qLoopEdges(${discTop}), AdjacencyType.EDGE, EntityType.FACE), GeometryType.CYLINDER)`;
    for (const x of [5, -5])
      expect(grown(disc(x), walls), `${x}`).toMatch(/these holes' edges in qLoopEdges/);
    expect(grown(disc(5).slice(0, 2), walls)).toBeCloseTo(Math.PI * 121 * 10, 6);
    // Apart from the outside it counts, as recorded: both walls grow.
    expect(grown(disc(4), walls)).toBeCloseTo(Math.PI * (121 * 10 + 36 * 5), 6);

    // Copies joined into one: a face that runs on from the first cube to the second is both's.
    const cubes = [
      rectangle("Cube_1", TOP, [0, 0], [10, 10]),
      extrude("Cube_2", regionsOf("Cube_1"), "10 mm", "NEW"),
      feature("Row_1", "linearPattern", [
        choice("patternType", "PatternType", "PART"),
        written("entities", bodyOf("Cube_2")),
        written("directionOne", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
        amount("distance", "6 mm"),
        { ...amount("instanceCount", "2"), isInteger: true },
        flag("oppositeDirection", false),
        flag("isCentered", false),
        flag("hasSecondDir", false),
        choice("operationType", "NewBodyOperationType", "NEW"),
      ]),
      join("Join_1", "Cube_2", "Row_1"),
    ];
    const copy = grown(cubes, 'qPatternInstances(makeId("Row_1"), "1", EntityType.FACE)');
    expect(copy).toBe(grown(cubes, facesOfFeature("Row_1")));
    // All but the first cube's own end move: 17 long, 12 wide and 12 high.
    expect(copy).toBeCloseTo(17 * 12 * 12, 6);

    // A flat tip that reaches past the block by a hundredth of a millimeter isn't inside its bottom.
    const tip = (reach: number) =>
      replay([
        ...block,
        sketch("Tip_1", TOP, [
          line("a", [40 + reach, 10], [25, 15]),
          line("b", [25, 15], [10, 10]),
          line("c", [10, 10], [25, 5]),
          line("d", [25, 5], [40 + reach, 10]),
        ]),
        extrude("Tip_2", regionsOf("Tip_1"), "5 mm", "ADD", [
          made("SWEPT_BODY", "BODY", "Block_2/opExtrude", sides("Block_1")),
        ]),
      ]);
    const bottoms = (result: ReturnType<typeof replay>) => {
      expect(result.last.status, why(result)).toBe("OK");
      return [...result.run.geometry!.entities.values()].filter(
        ({ type, bodyType, cap, createdBy, alsoCreatedBy }) =>
          type === "FACE" &&
          bodyType === "SOLID" &&
          cap === "START" &&
          [createdBy, ...(alsoCreatedBy ?? [])].some(([feature]) => feature === "Tip_2"),
      ).length;
    };
    expect(bottoms(tip(0.01))).toBe(1);
    expect(bottoms(tip(-1))).toBe(0);
  });

  it("stops where a pick finds several things and the feature takes the first", () => {
    // Ways this goes wrong: a sketch lands on another face, or a plane or pattern points the other
    // way; it stops for nothing where a pick finds just one, picks come in a list, or all that's
    // found gives the same; the message doesn't say which feature, input and pick to change.
    const facesOf = 'qCreatedBy(makeId("Block_2"), EntityType.FACE)';
    const across = (sense: string) => `qParallelPlanes(${facesOf}, vector(1, 0, 0), ${sense})`;
    const right = across("false");
    const left = right.replace("vector(1", "vector(-1");
    const top = made("CAP_FACE", "FACE", "Block_2/opExtrude", {
      ...sides("Block_1"),
      isStart: false,
    });
    const last = (...features: readonly FeatureJson[]) => {
      const result = replay([...block, ...features]);
      return result.last.status === "OK" ? "OK" : why(result);
    };
    const sketchOn = (...planes: string[]) => ({
      ...sketch("On_1", TOP, [circle("dot", [5, 5], 1)]),
      parameters: [written("sketchPlane", ...planes)],
    });
    expect(last(sketchOn(facesOf))).toMatch(
      /^Feature On_1, input "sketchPlane": pick 1 finds 6 faces where one is needed/,
    );
    expect(last(sketchOn(right))).toBe("OK");
    // It says which of two picks to change.
    expect(last(sketchOn(right, across("true")))).toMatch(/pick 2 finds 2 faces/);
    expect(last(sketchOn(right, left))).toMatch(
      /^Feature On_1, input "sketchPlane": its 2 picks find 2 faces where one is needed/,
    );
    // Two halves of a top lie in one plane, but their edges cut a sketch's regions.
    const groove = [
      rectangle("Groove_1", top, [10, -1], [15, 21]),
      set(
        extrude("Groove_2", regionsOf("Groove_1"), "4 mm", "REMOVE", [
          made("SWEPT_BODY", "BODY", "Block_2/opExtrude", sides("Block_1")),
        ]),
        flag("oppositeDirection", true),
      ),
    ];
    const upward = `qParallelPlanes(qOwnedByBody(qAllSolidBodies(), EntityType.FACE), vector(0, 0, 1), false)`;
    const tops = `qFarthestAlong(${upward}, vector(0, 0, 1))`;
    expect(last(...groove, sketchOn(tops))).toMatch(/pick 1 finds 2 faces/);
    const plain = {
      ...sketchOn(tops),
      parameters: [written("sketchPlane", tops), flag("disableImprinting", true)],
    };
    expect(last(...groove, plain)).toBe("OK");
    expect(last(...groove, sketchOn(upward))).toMatch(/pick 1 finds 3 faces/);

    const row = (direction: string) =>
      feature("Row_1", "linearPattern", [
        choice("patternType", "PatternType", "PART"),
        written("entities", 'qCreatedBy(makeId("Block_2"), EntityType.BODY)'),
        written("directionOne", direction),
        amount("distance", "50 mm"),
        { ...amount("instanceCount", "2"), isInteger: true },
        flag("oppositeDirection", false),
        flag("isCentered", false),
        flag("hasSecondDir", false),
        choice("operationType", "NewBodyOperationType", "NEW"),
      ]);
    expect(last(row(across("true")))).toMatch(
      /^Feature Row_1, input "directionOne": pick 1 finds 2 faces/,
    );
    expect(last(row(right))).toBe("OK");
    // For a direction only the way they face matters: the groove's floor is lower than the tops.
    expect(last(...groove, row(upward))).toBe("OK");

    // Moves that std reads one by one: along two corners, the way a face faces, about a point.
    const move = (type: string, ...inputs: ParameterJson[]) =>
      feature("Shift_1", "transform", [
        written("entities", 'qCreatedBy(makeId("Block_2"), EntityType.BODY)'),
        choice("transformType", "TransformType", type),
        amount("distance", "100 mm"),
        flag("oppositeDirectionEntity", false),
        flag("oppositeDirection", false),
        flag("makeCopy", false),
        ...inputs,
      ]);
    const vertices = `qAdjacent(${right}, AdjacencyType.VERTEX, EntityType.VERTEX)`;
    expect(last(move("TRANSLATION_ENTITY", written("transformLine", vertices)))).toMatch(
      /input "transformLine": pick 1 finds 4 vertices/,
    );
    expect(
      last(move("TRANSLATION_DISTANCE", written("transformDirection", across("true")))),
    ).toMatch(/input "transformDirection": pick 1 finds 2 faces/);
    expect(last(move("TRANSLATION_DISTANCE", written("transformDirection", right)))).toBe("OK");
    // std would go along two corners of a plane, if it found those as well.
    const bare = 'qCreatedBy(makeId("Right"))';
    expect(last(move("TRANSLATION_DISTANCE", written("transformDirection", bare)))).toMatch(
      /input "transformDirection": pick 1 finds 10 things/,
    );
    expect(last(move("TRANSLATION_ENTITY", written("transformLine", bare)))).toMatch(
      /input "transformLine": pick 1 finds 10 things/,
    );
    expect(
      last(
        move(
          "SCALE_UNIFORMLY",
          flag("uniform", true),
          amount("scale", "2"),
          written("scalePoint", vertices),
        ),
      ),
    ).toMatch(/input "scalePoint": pick 1 finds 4 vertices/);

    // A mate connector has a body and a point, which are one place.
    const connector = feature("Mate_1", "mateConnector", [
      choice("originType", "OriginCreationType", "ON_ENTITY"),
      written("originQuery", right),
      choice("entityInferenceType", "EntityInferenceType", "CENTROID"),
      flag("flipPrimary", false),
      choice("secondaryAxisType", "MateConnectorAxisType", "PLUS_X"),
      flag("realign", false),
      flag("transform", false),
      flag("requireOwnerPart", false),
      flag("specifyNormal", false),
      written("ownerPart", 'qCreatedBy(makeId("Block_2"), EntityType.BODY)'),
    ]);
    const mate = 'qCreatedBy(makeId("Mate_1"))';
    expect(last(connector, sketchOn(mate))).toBe("OK");
    expect(last(connector, row(mate))).toBe("OK");

    // By its feature's id alone, a plane is a body, a face and edges, and a point a body and a corner.
    const mirrorAcross = (plane: string) =>
      feature("Mirror_1", "mirror", [
        choice("patternType", "MirrorType", "PART"),
        written("entities", 'qCreatedBy(makeId("Block_2"), EntityType.BODY)'),
        written("mirrorPlane", plane),
        choice("operationType", "NewBodyOperationType", "NEW"),
      ]);
    expect(last(mirrorAcross('qCreatedBy(makeId("Right"))'))).toBe("OK");
    expect(last(...groove, mirrorAcross(tops))).toBe("OK");
    expect(last(mirrorAcross(across("true")))).toMatch(/input "mirrorPlane": pick 1 finds 2 faces/);
    const scaled = (query: string) =>
      last(
        move(
          "SCALE_UNIFORMLY",
          flag("uniform", true),
          amount("scale", "2"),
          written("scalePoint", query),
        ),
      );
    expect(scaled('qCreatedBy(makeId("Origin"))')).toBe("OK");

    // Extrude's inputs are in predicates. For a direction any height will do; to start from, it won't.
    const raised = (...inputs: ParameterJson[]) =>
      set(extrude("Up_1", regionsOf("Dot_1"), "3 mm", "NEW"), ...inputs);
    const dot = sketch("Dot_1", TOP, [circle("dot", [60, 10], 2)]);
    expect(
      last(
        ...groove,
        dot,
        raised(flag("hasExtrudeDirection", true), written("extrudeDirection", upward)),
      ),
    ).toBe("OK");
    expect(
      last(
        ...groove,
        dot,
        raised(
          flag("startOffset", true),
          choice("startOffsetBound", "StartOffsetType", "ENTITY"),
          written(
            "startOffsetEntity",
            `qAdjacent(${right}, AdjacencyType.VERTEX, EntityType.VERTEX)`,
          ),
        ),
      ),
    ).toMatch(/input "startOffsetEntity": pick 1 finds 4 vertices/);

    // A split cuts with faces, not with the plane they lie in.
    const posts = [
      rectangle("Post_1", TOP, [10, -10], [20, -5]),
      extrude("Post_2", regionsOf("Post_1"), "20 mm", "NEW"),
      rectangle("Pole_1", TOP, [10, 25], [20, 30]),
      extrude("Pole_2", regionsOf("Pole_1"), "20 mm", "NEW"),
    ];
    const ends = `qParallelPlanes(qUnion([qCreatedBy(makeId("Post_2"), EntityType.FACE), qCreatedBy(makeId("Pole_2"), EntityType.FACE)]), vector(1, 0, 0), false)`;
    const split = (...tools: string[]) =>
      feature("Split_1", "splitPart", [
        choice("splitType", "SplitType", "PART"),
        written("targets", 'qCreatedBy(makeId("Block_2"), EntityType.BODY)'),
        written("tool", ...tools),
        flag("keepTools", true),
        flag("keepBothSides", true),
      ]);
    expect(last(...posts, split(ends))).toMatch(/input "tool": pick 1 finds 2 faces/);
    expect(last(...posts, split('qCreatedBy(makeId("Right"), EntityType.FACE)'))).toBe("OK");

    // An axis takes one line, however the two are put.
    const lines = sketch("Lines_1", TOP, [
      line("x", [0, 30], [10, 30]),
      line("y", [0, 40], [0, 50]),
    ]);
    const drawnLine = (id: string) =>
      `sketchEntityQuery(makeId("Lines_1"), EntityType.EDGE, "${id}")`;
    expect(last(lines, row(drawnLine("x")))).toBe("OK");
    expect(last(lines, row(`qUnion([${drawnLine("x")}, ${drawnLine("y")}])`))).toMatch(
      /pick 1 finds 2 edges/,
    );

    const plane = (type: string, ...picked: string[]) =>
      feature("Mid_1", "cPlane", [
        choice("cplaneType", "CPlaneType", type),
        written("entities", ...picked),
        flag("flipAlignment", false),
        flag("flipNormal", false),
      ]);
    const middle = (...picked: string[]) => plane("MID_PLANE", ...picked);
    expect(last(middle(across("true")))).toMatch(
      /^Feature Mid_1, input "entities": pick 1 finds 2 faces/,
    );
    // Three corners give a plane that faces up or down by their order.
    const wedge = [
      sketch("Wedge_1", TOP, [
        line("a", [60, 0], [70, 0]),
        line("b", [70, 0], [60, 10]),
        line("c", [60, 10], [60, 0]),
      ]),
      extrude("Wedge_2", regionsOf("Wedge_1"), "5 mm", "NEW"),
    ];
    const corners =
      'qAdjacent(qCapEntity(makeId("Wedge_2"), CapType.END, EntityType.FACE), AdjacencyType.VERTEX, EntityType.VERTEX)';
    expect(last(...wedge, plane("THREE_POINT", corners))).toMatch(/pick 1 finds 3 vertices/);
    // One pick for each side says which way it faces: from it, the disc goes one way or the other.
    const discFrom = (...picked: string[]) => {
      const result = replay([
        ...block,
        middle(...picked),
        sketch("Disc_1", made("DUMMY", "FACE", "Mid_1/planeOp"), [circle("disc", [0, 0], 2)]),
        extrude("Disc_2", regionsOf("Disc_1"), "30 mm", "NEW"),
      ]);
      expect(result.last.status, why(result)).toBe("OK");
      return result.volumes;
    };
    expect(discFrom(right, left)).toHaveLength(2);
    expect(discFrom(left, right)).toHaveLength(2);
  });

  it("keeps two parts, profiles and rims apart that look alike", () => {
    /**
     * Ways this goes wrong: a part gets what belongs to the other (a draft's plane, an edge they
     * share, its maker); a rim is in pieces where the kernel starts its circle; one edge of several
     * doesn't get its own setting; an edge that runs almost along a direction counts as along it; a
     * pick of a feature finds what another kind of feature made in its place; profiles that touch
     * count as none; sizes that only differ by how they're measured, or pieces of one edge, are
     * compared; a wall split on purpose is split where the kernel starts it too.
     */
    const volumes = (features: readonly FeatureJson[]) => {
      const result = replay(features);
      expect(result.last.status, why(result)).toBe("OK");
      return result.volumes.toSorted((a, b) => a - b);
    };
    const lifted = (id: string, z: number) =>
      feature(id, "cPlane", [
        choice("cplaneType", "CPlaneType", "OFFSET"),
        byId("entities", "JDC"),
        amount("offset", `${z} mm`),
      ]);
    const upper = made("DUMMY", "FACE", "Up_1/planeOp");
    const sketchOnFace = (plane: string) => ({
      ...sketch("On_1", TOP, [circle("dot", [0, 0], 1)]),
      parameters: [written("sketchPlane", plane)],
    });
    const oneMillimeter = "1 mm";

    // Two squares at two heights, drafted in one extrude: each narrows from its own sketch up.
    const tan = Math.tan((10 * Math.PI) / 180);
    const end = (20 - 2 * 10 * tan) ** 2;
    const frustum = (10 / 3) * (400 + end + Math.sqrt(400 * end));
    const drafted = (...order: string[]) => [
      rectangle("Low_1", TOP, [0, 0], [20, 20]),
      lifted("Up_1", 5),
      rectangle("High_1", upper, [40, 0], [60, 20]),
      set(
        extrude("Draft_1", regionsOf("Low_1"), "10 mm", "NEW"),
        written("entities", ...order.map((id) => `qSketchRegion(makeId("${id}"))`)),
        flag("hasDraft", true),
        flag("draftPullDirection", true),
        amount("draftAngle", "10 deg"),
      ),
    ];
    for (const order of [
      ["Low_1", "High_1"],
      ["High_1", "Low_1"],
    ])
      expect(volumes(drafted(...order))).toEqual([
        expect.closeTo(frustum, 5),
        expect.closeTo(frustum, 5),
      ]);

    // Profiles that touch make one part: two squares side by side, and a disc in its ring.
    const together = (profiles: FeatureJson) =>
      volumes([
        profiles,
        ...drafted("Low_1")
          .slice(-1)
          .map((one) => set(one, regionsOf("Low_1"))),
      ]);
    const side = 2 * tan;
    expect(
      together(
        sketch("Low_1", TOP, [
          line("bottom", [0, 0], [40, 0]),
          line("right", [40, 0], [40, 20]),
          line("top", [40, 20], [0, 20]),
          line("left", [0, 20], [0, 0]),
          line("middle", [20, 0], [20, 20]),
        ]),
      ),
    ).toEqual([expect.closeTo(8000 - side * 60 * 50 + (side ** 2 * 1000) / 3, 5)]);
    const top = 10 - 10 * tan;
    expect(
      together(sketch("Low_1", TOP, [circle("in", [0, 0], 5), circle("out", [0, 0], 10)])),
    ).toEqual([expect.closeTo(((Math.PI * 10) / 3) * (100 + 10 * top + top ** 2), 5)]);

    // Extruded again from what they were made from, a disc in its ring is still whole.
    const again = set(
      extrude("Again_1", regionsOf("Low_1"), "2 mm", "NEW"),
      written("entities", 'qDependency(qCreatedBy(makeId("Draft_1"), EntityType.BODY))'),
    );
    expect(
      volumes([
        sketch("Low_1", TOP, [circle("in", [0, 0], 4), circle("out", [0, 0], 10)]),
        extrude("Draft_1", regionsOf("Low_1"), "10 mm", "NEW"),
        again,
      ]),
    ).toEqual([expect.closeTo(200 * Math.PI, 5), expect.closeTo(1000 * Math.PI, 5)]);

    // Two halves share the edges between them. The left one's top and the right one's bottom.
    const halved = (tool: string, features: readonly FeatureJson[], part: string) => [
      ...features,
      feature("Split_1", "splitPart", [
        choice("splitType", "SplitType", "PART"),
        written("targets", `qCreatedBy(makeId("${part}"), EntityType.BODY)`),
        written("tool", tool),
        flag("keepTools", true),
        flag("keepBothSides", true),
      ]),
    ];
    const RIGHT = 'qCreatedBy(makeId("Right"), EntityType.FACE)';
    const slab = [
      rectangle("Slab_1", TOP, [-15, 0], [15, 20]),
      extrude("Slab_2", regionsOf("Slab_1"), "10 mm", "NEW"),
    ];
    const at = (type: string, x: number, y: number, z: number) =>
      `qContainsPoint(qOwnedByBody(qAllSolidBodies(), EntityType.${type}), vector(${x}, ${y}, ${z}) * millimeter)`;
    const [topLeft, bottomRight] = [at("FACE", -5, 5, 10), at("FACE", 5, 5, 0)];
    const around = [topLeft, bottomRight].map(
      (face) => `qAdjacent(${face}, AdjacencyType.EDGE, EntityType.EDGE)`,
    );
    const halves = halved(RIGHT, slab, "Slab_2");
    const byFaces = volumes([...halves, rounded("Round_1", oneMillimeter, topLeft, bottomRight)]);
    const byEdges = volumes([...halves, rounded("Round_1", oneMillimeter, ...around)]);
    expect(byFaces).toEqual(byEdges.map((volume) => expect.closeTo(volume, 6)));

    // A part of which only what a tool inside it covers is left is still that part.
    const met = [
      sketch("Pair_1", TOP, [circle("a", [0, 0], 10), circle("b", [40, 0], 10)]),
      extrude("Pair_2", regionsOf("Pair_1"), "10 mm", "NEW"),
      lifted("Up_1", 2),
      sketch("Pins_1", upper, [circle("in", [0, 0], 3), circle("across", [50, 0], 3)]),
      set(extrude("Pins_2", regionsOf("Pins_1"), "4 mm", "INTERSECT"), flag("defaultScope", true)),
    ];
    expect(volumes(met)).toHaveLength(2);
    const drop = (query: string) => feature("Drop_1", "deleteBodies", [written("entities", query)]);
    expect(volumes([...met, drop('qCreatedBy(makeId("Pair_2"), EntityType.BODY)')])).toEqual([]);

    // A split through a cylinder's axis leaves four equal half circles, however it lies.
    const disc = [
      sketch("Disc_1", TOP, [circle("disc", [0, 0], 10)]),
      extrude("Disc_2", regionsOf("Disc_1"), "10 mm", "NEW"),
    ];
    const largestArcs =
      "qLargest(qGeometry(qOwnedByBody(qAllSolidBodies(), EntityType.EDGE), GeometryType.ARC))";
    const roundedHalves = (tool: string) =>
      volumes([...halved(tool, disc, "Disc_2"), rounded("Round_1", oneMillimeter, largestArcs)]);
    const [one, other] = roundedHalves(RIGHT) as [number, number];
    expect(one).toBeCloseTo(other, 5);
    expect(one).toBeLessThan((Math.PI * 1000) / 2 - 10);
    expect(roundedHalves('qCreatedBy(makeId("Front"), EntityType.FACE)')).toEqual([
      expect.closeTo(one, 5),
      expect.closeTo(one, 5),
    ]);

    // Cut at a slant, the halves measure a little differently, and a rim that isn't a circle can
    // stay in two pieces: which one is the largest isn't known.
    const slanted = (angle: number, ...axis: Parameters<typeof line>) => [
      ...halved(
        'qCreatedBy(makeId("Tilt_1"), EntityType.FACE)',
        [
          ...disc,
          lifted("Up_1", 5),
          sketch("Ax_1", upper, [line(...axis)]),
          feature("Tilt_1", "cPlane", [
            choice("cplaneType", "CPlaneType", "LINE_ANGLE"),
            written(
              "entities",
              'qCreatedBy(makeId("Ax_1"), EntityType.EDGE)',
              'qCreatedBy(makeId("Up_1"), EntityType.FACE)',
            ),
            amount("angle", `${angle} deg`),
          ]),
        ],
        "Disc_2",
      ),
    ];
    const largestPart = 'qLargest(qCreatedBy(makeId("Disc_2"), EntityType.BODY))';
    expect(why(replay([...slanted(15, "axis", [0, -20], [0, 20]), drop(largestPart)]))).toMatch(
      /too close in size/,
    );
    const diagonal = [Math.SQRT1_2, Math.SQRT1_2].map((part) => 20 * part) as [number, number];
    for (const size of ["qLargest", "qSmallest"])
      expect(
        why(
          replay([
            ...slanted(15, "axis", [-diagonal[0], -diagonal[1]], diagonal),
            drop(`${size}(qCreatedBy(makeId("Disc_2"), EntityType.BODY))`),
          ]),
        ),
      ).toMatch(/too close in size/);
    const largestSlant =
      "qLargest(qGeometry(qOwnedByBody(qAllSolidBodies(), EntityType.EDGE), GeometryType.OTHER_CURVE))";
    expect(
      why(
        replay([
          ...slanted(45, "axis", [-20, 0], [20, 0]),
          rounded("Round_1", oneMillimeter, largestSlant),
        ]),
      ),
    ).toMatch(/in two pieces here/);
    // So it is when only one of the two pieces is among those asked about.
    const oneHalf = slanted(45, "axis", [-20, 0], [20, 0]).map((one) =>
      one.featureId === "Split_1" ? set(one, flag("keepBothSides", false)) : one,
    );
    const nearestSlant =
      'qClosestTo(qGeometry(qOwnedByBody(qCreatedBy(makeId("Disc_2"), EntityType.BODY), EntityType.EDGE), GeometryType.OTHER_CURVE), vector(10, 2, 7) * millimeter)';
    expect(
      why(
        replay([
          ...oneHalf,
          rectangle("Cube_1", TOP, [35, 0], [45, 10]),
          extrude("Cube_2", regionsOf("Cube_1"), "10 mm", "NEW"),
          drop(
            `qOwnerBody(qLargest(qUnion([${nearestSlant}, qCreatedBy(makeId("Cube_2"), EntityType.EDGE)])))`,
          ),
        ]),
      ),
    ).toMatch(/in two pieces here/);

    // Flat parts are measured exactly, whatever else is in the studio.
    const blocks = (...sides: number[]) =>
      sides.flatMap((side, i) => [
        rectangle(`Side_${i}`, TOP, [2000 * i, 0], [2000 * i + side, 1]),
        extrude(`Block_${i}`, regionsOf(`Side_${i}`), "1 mm", "NEW"),
      ]);
    const smallest = "qSmallest(qAllSolidBodies())";
    expect(volumes([...blocks(1, 1.5), ...disc, drop(smallest)])).toEqual([
      expect.closeTo(1.5, 6),
      expect.closeTo(1000 * Math.PI, 5),
    ]);
    expect(volumes([...blocks(1000, 1000.005), drop("qLargest(qAllSolidBodies())")])).toEqual([
      expect.closeTo(1000, 6),
    ]);

    // Its wall split in two first, a cylinder cut in half has two walls and four half rims a part.
    const corner = 1 - Math.PI / 4;
    const rim = 2 * Math.PI * (10 * corner - (5 / 6 - Math.PI / 4));
    for (const tool of ["Right", "Front"]) {
      const marked = halved(
        'qCreatedBy(makeId("Up_1"), EntityType.FACE)',
        [
          ...disc,
          feature("Mark_1", "splitPart", [
            choice("splitType", "SplitType", "FACE"),
            written(
              "faceTargets",
              "qGeometry(qOwnedByBody(qAllSolidBodies(), EntityType.FACE), GeometryType.CYLINDER)",
            ),
            written("faceTools", `qCreatedBy(makeId("${tool}"), EntityType.FACE)`),
            flag("keepTools", true),
          ]),
          lifted("Up_1", 5),
        ],
        "Disc_2",
      );
      expect(volumes([...marked, rounded("Round_1", oneMillimeter, largestArcs)])).toEqual([
        expect.closeTo(500 * Math.PI - 2 * rim, 4),
        expect.closeTo(500 * Math.PI - 2 * rim, 4),
      ]);
    }

    // By distance and angle, one rim the other way round: 2 mm along the end, not down the wall.
    const across = 2 * Math.tan(Math.PI / 6);
    const ring = (radial: number, axial: number) =>
      2 * Math.PI * (10 - radial / 3) * ((radial * axial) / 2);
    const bevelled = (...more: ParameterJson[]) =>
      volumes([
        ...disc,
        feature("Bevel_1", "chamfer", [
          written("entities", 'qCreatedBy(makeId("Disc_2"), EntityType.EDGE)'),
          choice("chamferMethod", "ChamferMethod", "FACE_OFFSET"),
          choice("chamferType", "ChamferType", "OFFSET_ANGLE"),
          amount("width", "2 mm"),
          amount("angle", "30 deg"),
          flag("oppositeDirection", false),
          flag("tangentPropagation", false),
          ...more,
        ]),
      ])[0];
    expect(bevelled()).toBeCloseTo(Math.PI * 1000 - 2 * ring(across, 2), 5);
    expect(
      bevelled(
        written("directionOverrides", 'qCapEntity(makeId("Disc_2"), CapType.END, EntityType.EDGE)'),
      ),
    ).toBeCloseTo(Math.PI * 1000 - ring(across, 2) - ring(2, across), 5);

    // One side rises 0.03 mm over a meter, so only the other runs along x.
    const sloped = [
      sketch("Slope_1", TOP, [
        line("bottom", [0, 0], [1000, 0]),
        line("right", [1000, 0], [1000, 20.03]),
        line("top", [1000, 20.03], [0, 20]),
        line("left", [0, 20], [0, 0]),
      ]),
      extrude("Slope_2", regionsOf("Slope_1"), "10 mm", "NEW"),
    ];
    const alongX =
      'qParallelEdges(qCreatedBy(makeId("Slope_2"), EntityType.EDGE), vector(1, 0, 0))';
    const bar = (20 + 20.03) * 500 * 10;
    expect(volumes([...sloped, rounded("Round_1", oneMillimeter, alongX)])[0]).toBeCloseTo(
      bar - 2 * 1000 * (1 - Math.PI / 4),
      4,
    );

    // What lies next to a whole body isn't known, nor what a pick of an extrude means in a revolve.
    const nextToBody = `qAdjacent(qOwnerBody(${at("FACE", -5, 5, 10)}), AdjacencyType.EDGE, EntityType.FACE)`;
    expect(why(replay([...slab, sketchOnFace(nextToBody)]))).toMatch(/next to a whole body/);
    const revolved = [
      disc[0]!,
      sketch("Ax_1", TOP, [line("axis", [20, -5], [20, 5])]),
      feature("Disc_2", "revolve", [
        choice("bodyType", "ExtendedToolBodyType", "SOLID"),
        choice("operationType", "NewBodyOperationType", "NEW"),
        regionsOf("Disc_1"),
        written("axis", 'sketchEntityQuery(makeId("Ax_1"), EntityType.EDGE, "axis")'),
        flag("fullRevolve", false),
        choice("endBound", "RevolveBoundingType", "BLIND"),
        amount("angle", "90 deg"),
      ]),
    ];
    const cap = made("CAP_FACE", "FACE", "Disc_2/opExtrude", {
      ...from(curve("Disc_1", "disc")),
      isStart: false,
    });
    const onCap = sketch("On_1", cap, [circle("dot", [0, 0], 1)]);
    expect(replay([...disc, onCap]).last.status).toBe("OK");
    expect(why(replay([...revolved, onCap]))).toMatch(/names an operation that didn't run/);
  });

  it("stops at a choice written under another enum's name, as Onshape refuses it", () => {
    // Recorded: "Parameter secondDirectionBound in feature ... of type Extrude does not match its
    // feature spec". An input std has dropped, like a revolve's revolveType, stays unread.
    const bothWays = (enumName: string) =>
      replay([
        block[0]!,
        set(
          extrude("Block_2", regionsOf("Block_1"), "10 mm", "NEW"),
          flag("hasSecondDirection", true),
          choice("secondDirectionBound", enumName, "BLIND"),
          flag("secondDirectionOppositeDirection", true),
          amount("secondDirectionDepth", "5 mm"),
          choice("oldBound", "OldBoundingType", "BLIND"),
        ),
      ]);
    const right = bothWays("BoundingType");
    expect(right.last.status, why(right)).toBe("OK");
    expect(right.volumes[0]).toBeCloseTo(800 * 15, 6);
    // Declared by a predicate that's told which size it's for.
    const std = runtime.load(
      "test/dialogs.fs",
      'FeatureScript 3095;\nimport(path : "onshape/std/geometry.fs", version : "3095.0");\n',
    );
    const { types } = dialogOf(runtime.loader, std, "hole");
    expect([...types.get("cSinkAngleToleranceType")!]).toEqual(["ToleranceType"]);
    expect([...types.get("holeDiameterToleranceType")!]).toEqual(["ToleranceTypeExtended"]);
    const tolerated = (enumName: string) =>
      replay([
        ...block,
        feature("Hole_1", "hole", [choice("cSinkAngleToleranceType", enumName, "SYMMETRICAL")]),
      ]);
    expect(why(tolerated("WrongToleranceType"))).toMatch(/it's "ToleranceType"/);
    expect(why(tolerated("ToleranceType"))).not.toMatch(/enumName/);

    const wrong = bothWays("SecondDirectionBoundingType");
    expect(wrong.last.status).toBe("ERROR");
    expect(why(wrong)).toContain(
      'Input "secondDirectionBound" says its enumName is "SecondDirectionBoundingType", but it\'s "BoundingType". Onshape refuses the feature like this.',
    );
  });

  it("knows which inputs std's dialogs give to one pick", () => {
    const std = runtime.load(
      "test/dialogs.fs",
      'FeatureScript 3095;\nimport(path : "onshape/std/geometry.fs", version : "3095.0");\n',
    );
    const inputs = (featureType: string) =>
      Object.fromEntries(dialogOf(runtime.loader, std, featureType).singlePicks);
    expect(inputs("extrude")).toMatchObject({
      extrudeDirection: "DIRECTION",
      endBoundEntityFace: "PLANE",
      startOffsetEntity: "PLANE",
    });
    expect(inputs("extrude")).not.toHaveProperty("entities");
    expect(inputs("hole")).toMatchObject({ endBoundEntity: "PLANE" });
    expect(inputs("hole")).not.toHaveProperty("locations");
    expect(inputs("revolve")).toMatchObject({ axis: "ONE" });
    expect(inputs("linearPattern")).toMatchObject({
      directionOne: "DIRECTION",
      directionTwo: "DIRECTION",
    });
    expect(inputs("circularPattern")).toMatchObject({ axis: "ONE" });
    expect(inputs("mirror")).toEqual({ mirrorPlane: "PLANE" });
    expect(inputs("transform")).toMatchObject({ transformAxis: "ONE", scalePoint: "ONE" });
    expect(inputs("splitPart")).toMatchObject({ tool: "ONE", directionQuery: "DIRECTION" });
    expect(inputs("draft")).toMatchObject({
      neutralPlane: "PLANE",
      pullDirectionEntity: "DIRECTION",
    });
    expect(inputs("fillet")).not.toHaveProperty("entities");
    expect(inputs("shell")).toEqual({});
    expect(inputs("assignVariable")).toHaveProperty("diameterEntity");
  });

  it("keeps a face's maker through a turn, an intersection and a join as large as what it covers", () => {
    const body = (id: string, sketchId: string) =>
      made("SWEPT_BODY", "BODY", `${id}/opExtrude`, sides(sketchId));
    const cap = (id: string, sketchId: string) =>
      made("CAP_FACE", "FACE", `${id}/opExtrude`, { ...sides(sketchId), isStart: false });
    const facesOf = (result: ReturnType<typeof replay>, id: string) => {
      expect(result.last.status, why(result)).toBe("OK");
      return [...result.run.geometry!.entities.values()].filter(
        ({ type, bodyType, createdBy, alsoCreatedBy }) =>
          type === "FACE" &&
          bodyType === "SOLID" &&
          [createdBy, ...(alsoCreatedBy ?? [])].some(([feature]) => feature === id),
      ).length;
    };

    // Turned right over, about an edge.
    const turned = [
      ...block,
      feature("Turn_1", "transform", [
        written("entities", 'qCreatedBy(makeId("Block_2"), EntityType.BODY)'),
        choice("transformType", "TransformType", "ROTATION"),
        written("transformAxis", 'sketchEntityQuery(makeId("Block_1"), EntityType.EDGE, "s1")'),
        amount("angle", "180 deg"),
        flag("oppositeDirection", false),
        flag("makeCopy", false),
      ]),
    ];
    expect(facesOf(replay(turned), "Block_2")).toBe(6);
    expect(facesOf(replay(turned), "Turn_1")).toBe(0);
    const onTop = replay([
      ...turned,
      sketch("On_1", cap("Block_2", "Block_1"), [circle("dot", [10, 10], 2)]),
      extrude("On_2", regionsOf("On_1"), "5 mm", "NEW"),
    ]);
    expect(onTop.last.status, why(onTop)).toBe("OK");

    // What two blocks share: the second one's sides are its own.
    const shared = [
      ...block,
      rectangle("Both_1", TOP, [5, -5], [15, 25]),
      extrude("Both_2", regionsOf("Both_1"), "8 mm", "INTERSECT", [body("Block_2", "Block_1")]),
    ];
    const wall = made("SWEPT_FACE", "FACE", "Both_2/opExtrude", from(curve("Both_1", "s2")));
    const onWall = replay([...shared, sketch("On_1", wall, [circle("dot", [0, 4], 1)])]);
    expect(onWall.run.features.at(-2)!.status).toBe("OK");
    expect(onWall.last.status, why(onWall)).toBe("OK");

    // An arm covers 100 mm2 of a top that grows by 100 mm2 where the next block joins it.
    const spliced = replay([
      rectangle("B_1", TOP, [40, 0], [50, 20]),
      extrude("B_2", regionsOf("B_1"), "10 mm", "NEW"),
      rectangle("Arm_1", cap("B_2", "B_1"), [30, 5], [50, 15]),
      extrude("Arm_2", regionsOf("Arm_1"), "5 mm", "ADD", [body("B_2", "B_1")]),
      rectangle("A_1", TOP, [0, 0], [40, 20]),
      extrude("A_2", regionsOf("A_1"), "10 mm", "ADD", [body("B_2", "B_1")]),
    ]);
    // Its own end and the four faces that run on into the other block.
    expect(facesOf(spliced, "B_2")).toBe(5);
    expect(facesOf(spliced, "A_2")).toBe(5);

    // Whether a rib across a face counts as the maker of its two halves isn't recorded.
    const rib = [
      ...block,
      rectangle("Rib_1", cap("Block_2", "Block_1"), [10, 0], [15, 20]),
      extrude("Rib_2", regionsOf("Rib_1"), "5 mm", "ADD", [body("Block_2", "Block_1")]),
    ];
    expect(facesOf(replay(rib), "Block_2")).toBe(7);
    const adjacent = `qAdjacent(qCreatedBy(makeId("Rib_2"), EntityType.FACE), AdjacencyType.EDGE, EntityType.EDGE)`;
    expect(why(replay([...rib, rounded("Round_1", "0.5 mm", adjacent)]))).toMatch(
      /what Rib_2 split/,
    );
    // Nor is it once that block cuts another part.
    const level = (id: string) =>
      `qParallelPlanes(qCreatedBy(makeId("${id}"), EntityType.FACE), vector(0, 0, 1), true)`;
    const mold = [
      ...rib,
      rectangle("Mold_1", TOP, [-10, -10], [50, 30]),
      extrude("Mold_2", regionsOf("Mold_1"), "30 mm", "NEW"),
      feature("Cut_1", "booleanBodies", [
        choice("operationType", "BooleanOperationType", "SUBTRACTION"),
        written("tools", 'qCreatedBy(makeId("Block_2"), EntityType.BODY)'),
        written("targets", 'qCreatedBy(makeId("Mold_2"), EntityType.BODY)'),
      ]),
    ];
    expect(replay(mold).last.status, why(replay(mold))).toBe("OK");
    const inMold = feature("On_1", "deleteFace", [written("deleteFaces", level("Rib_2"))]);
    expect(why(replay([...mold, inMold]))).toMatch(/what Rib_2 split/);

    // A second cut that widens a pocket: the floor and two sides run on from the first one's.
    const pocket = (id: string, [x1, x2]: readonly [number, number]) => [
      rectangle(`${id}_1`, cap("Block_2", "Block_1"), [x1, 5], [x2, 15]),
      set(
        extrude(`${id}_2`, regionsOf(`${id}_1`), "4 mm", "REMOVE", [body("Block_2", "Block_1")]),
        flag("oppositeDirection", true),
      ),
    ];
    const plane = (id: string) =>
      feature("On_1", "deleteFace", [written("deleteFaces", level(id))]);
    const widened = replay([...block, ...pocket("Old_1", [5, 15]), ...pocket("Wide_1", [15, 25])]);
    expect(widened.last.status, why(widened)).toBe("OK");
    expect(widened.volumes[0]).toBeCloseTo(40 * 20 * 10 - 20 * 10 * 4, 6);
    const ofWide = [...block, ...pocket("Old_1", [5, 15]), ...pocket("Wide_1", [15, 25])];
    expect(why(replay([...ofWide, plane("Wide_1_2")]))).toMatch(/what Wide_1_2 split, ran on from/);
    // Two pockets apart from each other are each their own.
    const apart = [...block, ...pocket("Old_1", [5, 10]), ...pocket("Wide_1", [15, 25])];
    expect(facesOf(replay(apart), "Wide_1_2")).toBe(5);
    expect(why(replay([...apart, plane("Wide_1_2")]))).not.toMatch(/isn't known/);

    // So it is when a Boolean feature cuts with a part that stays.
    const bars = (id: string, [x1, x2]: readonly [number, number]) => [
      ...pocket("Old_1", [5, 15]),
      feature("Up_2", "cPlane", [
        choice("cplaneType", "CPlaneType", "OFFSET"),
        byId("entities", "JDC"),
        amount("offset", "6 mm"),
      ]),
      rectangle(`${id}_1`, made("DUMMY", "FACE", "Up_2/planeOp"), [x1, 5], [x2, 15]),
      extrude(`${id}_2`, regionsOf(`${id}_1`), "20 mm", "NEW"),
      feature("Cut_1", "booleanBodies", [
        choice("operationType", "BooleanOperationType", "SUBTRACTION"),
        written("tools", `qCreatedBy(makeId("${id}_2"), EntityType.BODY)`),
        written("targets", 'qCreatedBy(makeId("Block_2"), EntityType.BODY)'),
        flag("keepTools", true),
      ]),
    ];
    const kept = replay([...block, ...bars("Bar_1", [15, 25])]);
    expect(kept.last.status, why(kept)).toBe("OK");
    expect(kept.volumes.toSorted((a, b) => a - b)).toEqual([
      expect.closeTo(2000, 6),
      expect.closeTo(8000 - 800, 6),
    ]);
    for (const id of ["Cut_1", "Bar_1_2"])
      expect(why(replay([...block, ...bars("Bar_1", [15, 25]), plane(id)]))).toMatch(
        new RegExp(`what ${id} split, ran on from`),
      );

    // Two blocks joined into a third while they stay: that body may count as theirs.
    const besides = [
      ...block,
      rectangle("Side_1", TOP, [30, 5], [60, 15]),
      extrude("Side_2", regionsOf("Side_1"), "10 mm", "NEW"),
      feature("Join_1", "booleanBodies", [
        choice("operationType", "BooleanOperationType", "UNION"),
        written(
          "tools",
          'qUnion([qCreatedBy(makeId("Block_2"), EntityType.BODY), qCreatedBy(makeId("Side_2"), EntityType.BODY)])',
        ),
        flag("keepTools", true),
      ]),
    ];
    expect(replay(besides).last.status, why(replay(besides))).toBe("OK");
    const dropping = (query: string) =>
      feature("Drop_1", "deleteBodies", [written("entities", query)]);
    expect(
      why(replay([...besides, dropping('qCreatedBy(makeId("Side_2"), EntityType.BODY)')])),
    ).toMatch(/what Side_2 split/);

    // A pocket up to the end of a block, where another block stands: only the first one is cut.
    const beside = replay([
      ...block,
      rectangle("Next_1", TOP, [40, 0], [60, 20]),
      extrude("Next_2", regionsOf("Next_1"), "10 mm", "NEW"),
      rectangle("Slot_1", cap("Block_2", "Block_1"), [30, 5], [40, 15]),
      feature("Slot_2", "extrude", [
        choice("bodyType", "ExtendedToolBodyType", "SOLID"),
        choice("operationType", "NewBodyOperationType", "REMOVE"),
        regionsOf("Slot_1"),
        choice("endBound", "BoundingType", "BLIND"),
        flag("oppositeDirection", true),
        amount("depth", "4 mm"),
        flag("defaultScope", true),
      ]),
    ]);
    expect(facesOf(beside, "Slot_2")).toBe(4);
    const solids = [...beside.run.geometry!.entities.values()].filter(
      ({ bodyType }) => bodyType === "SOLID",
    );
    for (const [type, count] of [
      ["FACE", 6],
      ["EDGE", 12],
      ["VERTEX", 8],
    ] as const)
      expect(
        solids.filter((entity) => entity.type === type && entity.createdBy[0] === "Next_2"),
      ).toHaveLength(count);
    // The face it runs up to isn't the slot's, and neither is it a doubtful one.
    expect(
      solids.some(
        ({ createdBy, maybeCreatedBy }) =>
          createdBy[0] === "Next_2" && maybeCreatedBy !== undefined,
      ),
    ).toBe(false);

    // A bar right through a block splits its own sides and edges, which are its own either way.
    const barred = replay([
      ...block,
      feature("Up_1", "cPlane", [
        choice("cplaneType", "CPlaneType", "OFFSET"),
        byId("entities", "JDC"),
        amount("offset", "3 mm"),
      ]),
      rectangle("Bar_1", made("DUMMY", "FACE", "Up_1/planeOp"), [15, -10], [25, 30]),
      extrude("Bar_2", regionsOf("Bar_1"), "3 mm", "ADD", [body("Block_2", "Block_1")]),
      rounded(
        "Round_1",
        "0.5 mm",
        'qParallelEdges(qCreatedBy(makeId("Bar_2"), EntityType.EDGE), vector(0, 0, 1))',
      ),
    ]);
    expect(barred.last.status, why(barred)).toBe("OK");
  });
});
