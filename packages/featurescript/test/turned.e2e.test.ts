import { describe, expect, it } from "vite-plus/test";

import { xyz } from "../src/geometry/occt.ts";
import type { FeatureJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { amount, choice, circle, feature, flag, line, regionsOf, written } from "./featureJson.ts";
import { solidVolumes } from "./partStudio.ts";

/**
 * A ball intake's roller rod and the curved ramp behind it, which is turned into place about the rod.
 *
 * Ways this goes wrong: the axis of a rod that never moved counts as unknown because the ramp did, and
 * everything after it is hidden; a part turns the wrong way, or about where a moved rod was; the ramp's
 * long edges aren't rounded because its sketch closes only to a billionth of a meter.
 */
const runtime = await FeatureScriptRuntime.withGeometry();
const rebuild = (features: readonly FeatureJson[]) => {
  const run = runtime.partStudio().rebuild({ features });
  const last = run.features.at(-1)!;
  return { run, why: last.fault?.message ?? last.statusEnum ?? "", volumes: solidVolumes(run) };
};
/** Where the middle of each solid is, in millimeters, in the order they were made. */
const middles = ({ run }: ReturnType<typeof rebuild>) =>
  [...run.geometry!.entities.values()]
    .filter(({ type, bodyType }) => type === "BODY" && bodyType === "SOLID")
    .toSorted((a, b) => a.order - b.order)
    .map(({ shape }) => {
      const properties = new run.oc!.GProp_GProps();
      run.oc!.BRepGProp.VolumeProperties(shape, properties, false, false, false);
      return xyz(properties.CentreOfMass()).map((c) => Math.round(c * 1e6) / 1000 || 0);
    });

const plane = (id: string) => `qCreatedBy(makeId("${id}"), EntityType.FACE)`;
const sketch = (id: string, on: string, entities: NonNullable<FeatureJson["entities"]>) =>
  feature(id, "newSketch", [written("sketchPlane", plane(on))], {
    btType: "BTMSketch-151",
    entities,
    constraints: [],
  });
const extrude = (id: string, depth: string) =>
  feature(id, "extrude", [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", "NEW"),
    regionsOf(`${id}_sketch`),
    choice("endBound", "BoundingType", "BLIND"),
    flag("oppositeDirection", false),
    amount("depth", depth),
  ]);
const turned = (id: string, part: string, axis: string, angle: string) =>
  feature(id, "transform", [
    written("entities", `qCreatedBy(makeId("${part}"), EntityType.BODY)`),
    choice("transformType", "TransformType", "ROTATION"),
    written("transformAxis", axis),
    amount("angle", angle),
    flag("oppositeDirection", false),
    flag("makeCopy", false),
  ]);

describe("parts turned about a rod", () => {
  const parts = [
    sketch("Rod_sketch", "Top", [circle("c", [0, 0], 5)]),
    extrude("Rod", "20 mm"),
    sketch("Ramp_sketch", "Top", [circle("c", [30, 0], 3)]),
    extrude("Ramp", "10 mm"),
    sketch("Axis_sketch", "Top", [line("l", [0, 40], [10, 40])]),
  ];
  const wall = 'qGeometry(qCreatedBy(makeId("Rod"), EntityType.FACE), GeometryType.CYLINDER)';
  const end = 'qCapEntity(makeId("Rod"), CapType.END, EntityType.FACE)';
  const drawnUp = 'sketchEntityQuery(makeId("Up_sketch"), EntityType.EDGE, "up")';
  const hinge = 'sketchEntityQuery(makeId("Hinge_sketch"), EntityType.EDGE, "l")';
  const drawn = 'sketchEntityQuery(makeId("Axis_sketch"), EntityType.EDGE, "l")';

  it("still knows the axis of a rod that stayed, once other parts have moved", () => {
    // An extruded wall's axis runs against the extrude, as recorded: seen from above, clockwise.
    const once = [...parts, turned("Once", "Ramp", wall, "90 deg")];
    expect(middles(rebuild(once))).toEqual([
      [0, 0, 10],
      [0, -30, 5],
    ]);
    // The rod about itself, and the ramp on from where it is.
    const twice = [...once, turned("Itself", "Rod", wall, "25 deg")];
    expect(rebuild(twice).why).toBe("");
    const ramp = rebuild([...once, turned("Twice", "Ramp", wall, "90 deg")]);
    expect(ramp.why).toBe("");
    expect(middles(ramp)[1]).toEqual([-30, 0, 5]);
  });

  it("stops at the axis of a rod that moved itself", () => {
    const over = [...parts, turned("Over", "Rod", drawn, "180 deg")];
    expect(middles(rebuild(over))[0]).toEqual([0, 80, -10]);
    const unknown = /Which way Onshape takes an edge or axis/;
    expect(rebuild([...over, turned("Once", "Ramp", wall, "90 deg")]).why).toMatch(unknown);
    // Turned over by a pattern that repeats the turn of another rod, for the rod next to it.
    const nearest = "qClosestTo(qAllSolidBodies(), vector(-20, 0, 20) * millimeter)";
    const { parameters, ...turn } = turned("Over", "First", hinge, "180 deg");
    const pattern = [
      sketch("First_sketch", "Top", [circle("c", [-20, 0], 5)]),
      extrude("First", "20 mm"),
      ...parts,
      sketch("Hinge_sketch", "Top", [line("l", [-20, 0], [0, 0])]),
      {
        ...turn,
        parameters: [
          written("entities", nearest),
          ...parameters.filter(({ parameterId }) => parameterId !== "entities"),
        ],
      },
      feature("Repeat", "linearPattern", [
        choice("patternType", "PatternType", "FEATURE"),
        {
          btType: "BTMParameterFeatureList-1749",
          parameterId: "instanceFunction",
          featureIds: ["Over"],
        },
        written("directionOne", hinge),
        amount("distance", "20 mm"),
        { ...amount("instanceCount", "2"), isInteger: true },
        flag("oppositeDirection", false),
        flag("isCentered", false),
        flag("hasSecondDir", false),
        flag("fullFeaturePattern", true),
      ]),
    ];
    expect(middles(rebuild(pattern)).slice(0, 2)).toEqual([
      [-20, 0, -10],
      [0, 0, -10],
    ]);
    expect(rebuild([...pattern, turned("Once", "Ramp", wall, "90 deg")]).why).toMatch(unknown);
    // A rod that a pattern made, bored afterwards: known, until something else turns it over.
    const bored = [
      ...parts,
      feature("Row", "linearPattern", [
        choice("patternType", "PatternType", "FEATURE"),
        {
          btType: "BTMParameterFeatureList-1749",
          parameterId: "instanceFunction",
          featureIds: ["Rod_sketch", "Rod"],
        },
        written("directionOne", drawn),
        amount("distance", "60 mm"),
        { ...amount("instanceCount", "2"), isInteger: true },
        flag("oppositeDirection", false),
        flag("isCentered", false),
        flag("hasSecondDir", false),
        flag("fullFeaturePattern", true),
      ]),
      sketch("Bore_sketch", "Top", [circle("c", [60, 0], 2)]),
      feature("Bore", "extrude", [
        choice("bodyType", "ExtendedToolBodyType", "SOLID"),
        choice("operationType", "NewBodyOperationType", "REMOVE"),
        regionsOf("Bore_sketch"),
        choice("endBound", "BoundingType", "BLIND"),
        flag("oppositeDirection", false),
        amount("depth", "20 mm"),
        flag("defaultScope", true),
      ]),
    ];
    const bore = 'qGeometry(qCreatedBy(makeId("Bore"), EntityType.FACE), GeometryType.CYLINDER)';
    const about = [turned("Once", "Ramp", bore, "90 deg")];
    expect(rebuild([...bored, ...about]).why).toBe("");
    const { parameters: given, ...flip } = turned("Flip", "Rod", drawn, "180 deg");
    const flipped = {
      ...flip,
      parameters: [
        written("entities", "qOwnerBody(" + bore + ")"),
        ...given.filter(({ parameterId }) => parameterId !== "entities"),
      ],
    };
    expect(rebuild([...bored, flipped]).why).toBe("");
    expect(rebuild([...bored, flipped, ...about]).why).toMatch(unknown);
    // The pattern's own rod, bored by a tool from outside and turned over in the pattern itself.
    const tools = [
      sketch("Tools_sketch", "Top", [circle("a", [0, 0], 2), circle("b", [60, 0], 2)]),
      extrude("Tools", "25 mm"),
    ];
    const row = bored.at(parts.length)!;
    const sleeve = (angle: string) => {
      const { parameters: turning, ...over } = turned("Flip", "Rod", hinge, angle);
      return [
        ...parts,
        // Through the rod, so that it stays where it is.
        sketch("Hinge_sketch", "Top", [line("l", [0, 0], [10, 0])]),
        ...tools,
        feature("Cut", "booleanBodies", [
          choice("operationType", "BooleanOperationType", "SUBTRACTION"),
          written(
            "tools",
            'qClosestTo(qCreatedBy(makeId("Tools"), EntityType.BODY), vector(0, 0, 0) * millimeter)',
          ),
          written("targets", "qLargest(qAllSolidBodies())"),
          flag("keepTools", false),
        ]),
        {
          ...over,
          parameters: [
            written("entities", "qLargest(qAllSolidBodies())"),
            ...turning.filter(({ parameterId }) => parameterId !== "entities"),
          ],
        },
        {
          ...row,
          parameters: row.parameters.map((one) =>
            one.parameterId === "instanceFunction"
              ? { ...one, featureIds: ["Rod_sketch", "Rod", "Cut", "Flip"] }
              : one,
          ),
        },
      ];
    };
    const inner =
      'qClosestTo(qGeometry(qCreatedBy(makeId("Tools"), EntityType.FACE), GeometryType.CYLINDER), vector(60, 0, 0) * millimeter)';
    const last = rebuild([...sleeve("180 deg"), turned("Once", "Ramp", inner, "90 deg")]);
    expect(last.why).toMatch(unknown);
  });

  it("knows the axis of a hole its sketch had, where it's extruded the way it's drawn", () => {
    // Along the extrude, as recorded: seen from above, counterclockwise.
    const tube = (down: boolean) => {
      const { parameters: given, ...rod } = extrude("Rod", "20 mm");
      return [
        sketch("Rod_sketch", "Top", [circle("c", [0, 0], 5), circle("d", [0, 0], 3)]),
        {
          ...rod,
          parameters: given.map((one) =>
            one.parameterId === "oppositeDirection"
              ? flag("oppositeDirection", down)
              : one.parameterId === "entities"
                ? written("entities", 'qLargest(qSketchRegion(makeId("Rod_sketch")))')
                : one,
          ),
        },
        ...parts.slice(2),
      ];
    };
    const wallOf = (radius: string) => `${radius}(${wall})`;
    const about = (down: boolean, which: "qSmallest" | "qLargest") =>
      rebuild([...tube(down), turned("Once", "Ramp", wallOf(which), "90 deg")]);
    const inner = about(false, "qSmallest");
    expect(inner.why).toBe("");
    expect(middles(inner)[1]).toEqual([0, 30, 5]);
    expect(middles(about(false, "qLargest"))[1]).toEqual([0, -30, 5]);
    // Not recorded.
    expect(about(true, "qSmallest").why).toMatch(/Which way Onshape takes an edge or axis/);
    // Nor for one bore of two tubes, end to end, that were extruded away from each other.
    const lower = extrude("Low", "10 mm");
    const joined = [
      ...tube(false),
      sketch("Low_sketch", "Top", [circle("c", [0, 0], 5), circle("d", [0, 0], 3)]),
      {
        ...lower,
        parameters: lower.parameters.flatMap((one) =>
          one.parameterId === "oppositeDirection"
            ? [flag("oppositeDirection", true)]
            : one.parameterId === "operationType"
              ? [choice("operationType", "NewBodyOperationType", "ADD"), flag("defaultScope", true)]
              : one.parameterId === "entities"
                ? [written("entities", 'qLargest(qSketchRegion(makeId("Low_sketch")))')]
                : [one],
        ),
      },
    ];
    for (const which of ["qSmallest", "qLargest"])
      expect(rebuild([...joined, turned("Once", "Ramp", wallOf(which), "90 deg")]).why).toMatch(
        /Which way Onshape takes an edge or axis/,
      );
  });

  it("still knows the axis of a rod made longer by its end", () => {
    const longer = feature("Longer", "moveFace", [
      choice("moveFaceType", "MoveFaceType", "TRANSLATE"),
      written("moveFaces", `qUnion([${end}, ${wall}])`),
      written("direction", drawnUp),
      amount("translationDistance", "3 mm"),
    ]);
    const long = [...parts, sketch("Up_sketch", "Front", [line("up", [90, 0], [90, 10])]), longer];
    expect(middles(rebuild(long))[0]).toEqual([0, 0, 11.5]);
    const once = rebuild([...long, turned("Once", "Ramp", wall, "90 deg")]);
    expect(once.why).toBe("");
    expect(middles(once)[1]).toEqual([0, -30, 5]);
  });
});

describe("a curved ramp", () => {
  it("rounds its long edges, drawn as an agent does with eight digits", () => {
    const [start, end] = [4.29350996, 5.06145483];
    const [inner, outer] = [0.1732, 0.17955];
    const digits = (n: number) => Math.round(n * 1e8) / 1e8;
    const at = (radius: number, angle: number): [number, number] => [
      digits(0.259 + radius * Math.cos(angle)) * 1000,
      digits(0.1732 + radius * Math.sin(angle)) * 1000,
    ];
    const arc = (id: string, radius: number) => {
      const { geometry } = circle(id, [259, 173.2], radius * 1000);
      return {
        btType: "BTMSketchCurveSegment-155",
        entityId: id,
        isConstruction: false,
        startParam: start,
        endParam: end,
        geometry,
      };
    };
    const ramp = [
      sketch("Ramp_sketch", "Right", [
        arc("i", inner),
        arc("o", outer),
        line("s", at(inner, start), at(outer, start)),
        line("e", at(inner, end), at(outer, end)),
      ]),
      extrude("Ramp", "578 mm"),
    ];
    const edges = 'qParallelEdges(qCreatedBy(makeId("Ramp"), EntityType.EDGE), vector(1, 0, 0))';
    const round = rebuild([
      ...ramp,
      feature("Round", "fillet", [written("entities", edges), amount("radius", "2.5 mm")]),
    ]);
    expect(round.why).toBe("");
    // Four corners that are square but for the bend of the ramp.
    const taken = rebuild(ramp).volumes[0]! - round.volumes[0]!;
    expect(taken / (4 * (1 - Math.PI / 4) * 2.5 ** 2 * 578)).toBeCloseTo(1, 2);
  });
});
