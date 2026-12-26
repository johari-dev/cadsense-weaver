import { describe, expect, it } from "vite-plus/test";

import { surfaceKind, xyz } from "../src/geometry/occt.ts";
import type { FeatureJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import {
  amount,
  choice,
  circle,
  feature,
  flag,
  line,
  picks,
  region,
  regionsOf,
  written,
} from "./featureJson.ts";
import { solidVolumes } from "./partStudio.ts";
import recorded from "./recorded/holes-on-a-face.json" with { type: "json" };

/**
 * Sketches on a part's face, whose outline Onshape draws into them, and picks of "everything the
 * sketch made".
 *
 * Ways this goes wrong: holes at every point of the sketch miss the face's own corners, which Onshape
 * drills too; the outline counts for a sketch on a plane, with imprinting off, or for a pick of the
 * drawn points alone; round holes in the face get corners they don't have; a pick passes though it
 * isn't known what Onshape counts.
 */
const runtime = await FeatureScriptRuntime.withGeometry();
const rebuild = (features: readonly FeatureJson[]) => {
  const run = runtime.partStudio().rebuild({ features });
  const last = run.features.at(-1)!;
  return { run, why: last.fault?.message ?? last.statusEnum ?? "", volumes: solidVolumes(run) };
};

const TOP = 'qCreatedBy(makeId("Top"), EntityType.FACE)';
const blockTop = 'qCapEntity(makeId("Block"), CapType.END, EntityType.FACE)';
const sketch = (
  id: string,
  plane: string,
  entities: NonNullable<FeatureJson["entities"]>,
  ...more: FeatureJson["parameters"]
) =>
  feature(id, "newSketch", [written("sketchPlane", plane), ...more], {
    btType: "BTMSketch-151",
    entities,
    constraints: [],
  });
const point = (id: string, x: number, y: number) => ({
  btType: "BTMSketchPoint-158",
  entityId: id,
  isConstruction: false,
  isUserPoint: true,
  parameters: [],
  x: x / 1000,
  y: y / 1000,
});
const rectangle = (id: string, x: number, y: number, w: number, h: number) => [
  line(`${id}.front`, [x, y], [x + w, y]),
  line(`${id}.right`, [x + w, y], [x + w, y + h]),
  line(`${id}.back`, [x + w, y + h], [x, y + h]),
  line(`${id}.left`, [x, y + h], [x, y]),
];
const extrude = (id: string, operation: "NEW" | "REMOVE", picks = regionsOf(`${id}_sketch`)) =>
  feature(id, "extrude", [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", operation),
    picks,
    choice("endBound", "BoundingType", "BLIND"),
    flag("oppositeDirection", false),
    amount("depth", "6 mm"),
    ...(operation === "REMOVE" ? [flag("defaultScope", true)] : []),
  ]);
/** Holes of 4 mm right through the block, at what `locations` finds. */
const holes = (locations: string) =>
  feature("Holes", "hole", [
    choice("style", "HoleStyle", "SIMPLE"),
    choice("endStyle", "HoleEndStyle", "THROUGH"),
    choice("startStyle", "HoleStartStyle", "SKETCH"),
    flag("oppositeDirection", false),
    amount("holeDiameter", "4 mm"),
    written("locations", locations),
    written("scope", 'qCreatedBy(makeId("Block"), EntityType.BODY)'),
  ]);
const everyPoint = 'qCreatedBy(makeId("Points"), EntityType.VERTEX)';
const drawnPoints = `qBodyType(${everyPoint}, BodyType.POINT)`;

/** A block 60 x 40 x 6. */
const block = [sketch("Block_sketch", TOP, rectangle("r", 0, 0, 60, 40)), extrude("Block", "NEW")];
/** The same with a square pocket and a round one right through it. */
const pocketed = [
  ...block,
  sketch("Pockets_sketch", TOP, [...rectangle("p", 10, 10, 10, 10), circle("c", [40, 20], 5)]),
  extrude("Pockets", "REMOVE"),
];
const DISC = Math.PI * 4 * 6;

describe("sketches on a face", () => {
  it("drills where Onshape did at every point of a sketch on a plate's face", () => {
    // Points alone, drawn on the plate's top. Onshape drilled the plate's 12 corners too, and then,
    // with the next sketches, where those holes met its edges: 74 holes for 26 points.
    const { features, holes: theirs } = recorded as unknown as {
      readonly features: readonly FeatureJson[];
      /** Radius and place in millimeters, from the shape Onshape made. */
      readonly holes: readonly (readonly [number, number, number])[];
    };
    const { run, why } = rebuild(features);
    expect(why).toBe("");
    const oc = run.oc!;
    const walls = [...run.geometry!.entities.values()].flatMap(({ type, shape, body }) => {
      if (type !== "FACE" || run.geometry!.entities.get(body)?.bodyType !== "SOLID") return [];
      const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(shape), true);
      if (surfaceKind(surface) !== "Cylinder") return [];
      const [x, y] = xyz(surface.Cylinder().Axis().Location());
      return [[surface.Cylinder().Radius(), x, y].map((length) => length * 1000)];
    });
    const same = (a: readonly number[], b: readonly number[]) =>
      a.every((value, i) => Math.abs(value - b[i]!) < 0.15);
    expect(theirs.filter((hole) => !walls.some((wall) => same(hole, wall)))).toEqual([]);
    expect(walls.filter((wall) => !theirs.some((hole) => same(wall, hole)))).toEqual([]);
  });

  it("counts the face's corners, but only where its outline is drawn in", () => {
    const points = [point("a", 20, 20), point("b", 30, 20)];
    const drilled = (
      base: readonly FeatureJson[],
      locations: string,
      ...sketched: FeatureJson[]
    ) => {
      const { why, volumes } = rebuild([...base, ...sketched, holes(locations)]);
      expect(why).toBe("");
      return (rebuild(base).volumes[0]! - volumes[0]!) / DISC;
    };
    // At each of the four corners a quarter of a hole lies in the block.
    expect(drilled(block, everyPoint, sketch("Points", blockTop, points))).toBeCloseTo(3, 6);
    expect(drilled(block, drawnPoints, sketch("Points", blockTop, points))).toBeCloseTo(2, 6);
    const off = flag("disableImprinting", true);
    expect(drilled(block, everyPoint, sketch("Points", blockTop, points, off))).toBeCloseTo(2, 6);
    const above = feature("Above", "cPlane", [
      choice("cplaneType", "CPlaneType", "OFFSET"),
      written("entities", TOP),
      amount("offset", "6 mm"),
      flag("oppositeDirection", false),
    ]);
    const onPlane = sketch("Points", 'qCreatedBy(makeId("Above"), EntityType.FACE)', points);
    expect(drilled(block, everyPoint, above, onPlane)).toBeCloseTo(2, 6);
    // Three quarters more at each corner of the square pocket, and none at the round one.
    const inside = [point("a", 30, 5), point("b", 30, 30)];
    expect(drilled(pocketed, everyPoint, sketch("Points", blockTop, inside))).toBeCloseTo(6, 6);
  });

  it("says so at once when a hole feature would drill at every corner of a plate's pockets", () => {
    // 5 x 5 pockets of 10 mm, with the plate's own 4 corners.
    const pockets = [0, 1, 2, 3, 4].flatMap((i) =>
      [0, 1, 2, 3, 4].flatMap((j) => rectangle(`p${i}${j}`, 5 + 15 * i, 5 + 15 * j, 10, 10)),
    );
    const plate = [
      sketch("Block_sketch", TOP, rectangle("r", 0, 0, 80, 80)),
      extrude("Block", "NEW"),
      sketch("Pockets_sketch", TOP, pockets),
      extrude("Pockets", "REMOVE"),
      sketch("Points", blockTop, [point("a", 17.5, 17.5)]),
    ];
    expect(rebuild([...plate, holes(everyPoint)]).why).toMatch(/at 104 corners of the face/);
    expect(rebuild([...plate, holes(drawnPoints)]).why).toBe("");
  });

  it("gives the outline to other features, and stops where it isn't known what counts", () => {
    const points = sketch("Points", blockTop, [point("a", 30, 5)]);
    // The sketch drew no region of its own.
    const own = extrude("Boss", "NEW", written("entities", 'qSketchRegion(makeId("Points"))'));
    expect(rebuild([...block, points, own]).why).not.toBe("");
    const faces = extrude(
      "Boss",
      "NEW",
      written("entities", 'qCreatedBy(makeId("Points"), EntityType.FACE)'),
    );
    expect(rebuild([...block, points, faces]).volumes.at(-1)).toBeCloseTo(60 * 40 * 6, 4);
    // The face's holes are regions as well, as recorded, by whichever way they're picked.
    for (const pick of [
      'qCreatedBy(makeId("Points"), EntityType.FACE)',
      'qOwnedByBody(qCreatedBy(makeId("Points"), EntityType.BODY), EntityType.FACE)',
      'qAdjacent(qCreatedBy(makeId("Points"), EntityType.EDGE), AdjacencyType.EDGE, EntityType.FACE)',
    ]) {
      const filled = rebuild([
        ...pocketed,
        points,
        extrude("Boss", "NEW", written("entities", pick)),
      ]);
      expect(filled.why).toBe("");
      expect(filled.volumes.at(-1)).toBeCloseTo(60 * 40 * 6, 4);
    }
    // What the sketch drew itself is still its own.
    const drawnDisc = sketch("Points", blockTop, [circle("disc", [30, 5], 3)]);
    const disc = extrude("Boss", "NEW", written("entities", 'qSketchRegion(makeId("Points"))'));
    expect(rebuild([...pocketed, drawnDisc, disc]).volumes.at(-1)).toBeCloseTo(Math.PI * 9 * 6, 6);
    // A line across the face parts it in two, which are regions whatever its holes are.
    const parted = sketch("Points", blockTop, [line("across", [30, -5], [30, 45])]);
    const sides = ([1, -1] as const).map((side) =>
      extrude("Boss", "NEW", picks("entities", region("Points", "across", side))),
    );
    expect(
      sides.reduce((sum, side) => sum + rebuild([...pocketed, parted, side]).volumes.at(-1)!, 0),
    ).toBeCloseTo((60 * 40 - 10 * 10 - Math.PI * 25) * 6, 4);
    // A single line, but the pick takes the outline's edges along.
    const path = feature("Copies", "linearPattern", [
      choice("patternType", "PatternType", "PART"),
      written("entities", 'qCreatedBy(makeId("Block"), EntityType.BODY)'),
      written("directionOne", 'qCreatedBy(makeId("Points"), EntityType.EDGE)'),
      amount("distance", "80 mm"),
      amount("instanceCount", "2"),
    ]);
    const drawn = sketch("Points", blockTop, [line("way", [5, 5], [25, 5])]);
    expect(rebuild([...block, drawn, path]).why).toMatch(/finds \d+|several|exactly one/i);
    // One edge, but which way it runs isn't known, just as for the part's own.
    const triangle = [
      sketch("Block_sketch", TOP, [
        line("a", [0, 0], [60, 0]),
        line("b", [60, 0], [0, 40]),
        line("c", [0, 40], [0, 0]),
      ]),
      extrude("Block", "NEW"),
    ];
    const along = feature("Copies", "linearPattern", [
      choice("patternType", "PatternType", "PART"),
      written("entities", 'qCreatedBy(makeId("Block"), EntityType.BODY)'),
      written("directionOne", 'qLargest(qCreatedBy(makeId("Points"), EntityType.EDGE))'),
      amount("distance", "80 mm"),
      amount("instanceCount", "2"),
    ]);
    expect(rebuild([...triangle, points, along]).why).toMatch(/Which way Onshape takes/);
    // Nor through a sketch in between, whose region has the part's outline.
    const onHost = sketch("Points", 'qCreatedBy(makeId("Host"), EntityType.FACE)', [
      point("a", 10, 10),
    ]);
    const host = sketch("Host", blockTop, [point("b", 5, 5)]);
    expect(rebuild([...triangle, host, onHost, along]).why).toMatch(/Which way Onshape takes/);
    // Nor by way of a plane square to it, nor where a line drawn over it is what the region has.
    const side =
      'qLargest(qBodyType(qCreatedBy(makeId("Points"), EntityType.EDGE), BodyType.SHEET))';
    const square = (type: string, ...more: string[]) =>
      feature("Square", "cPlane", [
        choice("cplaneType", "CPlaneType", type),
        written("entities", side, ...more),
      ]);
    const end = 'sketchEntityQuery(makeId("Points"), EntityType.VERTEX, "a")';
    for (const plane of [square("MID_PLANE"), square("CURVE_POINT", end)])
      for (const taken of [[points], [host, onHost]])
        expect(rebuild([...triangle, ...taken, plane]).why).toMatch(/Which way Onshape takes/);
    // An edge from another sketch can't be picked at all: not for its start, nor under a line drawn
    // over it.
    const first = holes(`qEdgeVertex(${side}, true)`);
    const drawnOver = sketch("Points", 'qCreatedBy(makeId("Host"), EntityType.FACE)', [
      line("own", [0, 40], [60, 0]),
    ]);
    for (const taken of [onHost, drawnOver])
      expect(rebuild([...triangle, host, taken, first]).why).toMatch(
        /from another sketch's region/,
      );
    // Nor all of them by the sketch's body.
    const whole = feature("Curve", "compositeCurve", [
      written("edges", 'qOwnerBody(qCreatedBy(makeId("Points"), EntityType.FACE))'),
    ]);
    expect(rebuild([...triangle, host, onHost, whole]).why).toMatch(/from another sketch's region/);
    const over = sketch("Points", blockTop, [line("own", [0, 40], [60, 0])]);
    const alongIt = (way: string) =>
      rebuild([
        ...triangle,
        over,
        {
          ...along,
          parameters: along.parameters.map((one) =>
            one.parameterId === "directionOne" ? written("directionOne", way) : one,
          ),
        },
      ]);
    expect(alongIt(side).why).toMatch(/Which way Onshape takes/);
    expect(alongIt('sketchEntityQuery(makeId("Points"), EntityType.EDGE, "own")').why).toBe("");
    // A clockwise arc, whose way isn't known either, by the region it bounds.
    const bow = {
      ...circle("bow", [0, 0], 10),
      btType: "BTMSketchCurveSegment-155",
      startParam: 0,
      endParam: Math.PI,
    };
    const half = sketch("Host", TOP, [
      { ...bow, geometry: { ...bow.geometry, clockwise: true } },
      line("chord", [-10, 0], [10, 0]),
    ]);
    const around = feature("Copies", "circularPattern", [
      choice("patternType", "PatternType", "PART"),
      written("entities", 'qCreatedBy(makeId("Block"), EntityType.BODY)'),
      written("axis", side),
      amount("angle", "90 deg"),
      amount("instanceCount", "2"),
      flag("equalSpace", false),
    ]);
    const inside = sketch("Points", 'qCreatedBy(makeId("Host"), EntityType.FACE)', [
      point("a", 0, -5),
    ]);
    expect(rebuild([...block, half, inside, around]).why).toMatch(/Which way Onshape takes/);
    // A sketch on a region of another sketch.
    const nested = [
      sketch("Region", blockTop, rectangle("r", 10, 10, 40, 20)),
      sketch("Points", 'qSketchRegion(makeId("Region"))', [point("a", 30, 15)]),
    ];
    // Its outline is drawn in as well, as recorded: four corners and the point.
    const everywhere = rebuild([...block, ...nested, holes(everyPoint)]);
    expect(everywhere.why).toBe("");
    expect((rebuild(block).volumes[0]! - everywhere.volumes[0]!) / DISC).toBeCloseTo(5, 6);
    expect(rebuild([...block, ...nested, holes(drawnPoints)]).why).toBe("");
  });

  it("stops where only the local kernel ends an edge", () => {
    // Half an ellipse. OpenCascade cuts it where its parameter starts too, at the end of its axis.
    for (const xDir of [1, -1]) {
      const { geometry, ...rest } = circle("e", [0, 0], 30);
      const ellipse = {
        ...rest,
        geometry: { ...geometry, btType: "BTCurveGeometryEllipse-115", minorRadius: 0.02, xDir },
      };
      const whole = [sketch("Block_sketch", TOP, [ellipse]), extrude("Block", "NEW")];
      const half = [
        ...whole,
        sketch("Cut_sketch", TOP, rectangle("r", -40, -30, 40, 60)),
        extrude("Cut", "REMOVE"),
      ];
      const points = sketch("Points", blockTop, [point("a", 10, 0)]);
      const every = rebuild([...half, points, holes(everyPoint)]).why;
      // The same on a surface.
      const above = feature("Above", "offsetSurface", [
        written("surfacesAndFaces", blockTop),
        amount("offset", "2 mm"),
      ]);
      const onSurface = sketch("Points", 'qCreatedBy(makeId("Above"), EntityType.FACE)', [
        point("a", 10, 0),
      ]);
      expect(rebuild([...half, above, onSurface, holes(everyPoint)]).why).toBe(every);
      // A line across the whole one, on its face and beside it in a sketch of its own.
      const across = line("across", [0, -35], [0, 35]);
      for (const crossed of [
        sketch("Points", blockTop, [across]),
        sketch("Points", TOP, [ellipse, across]),
        sketch("Points", TOP, [ellipse, { ...ellipse, entityId: "same" }, across]),
      ])
        expect(rebuild([...whole, crossed, holes(everyPoint)]).why).toMatch(
          /where the local kernel/,
        );
      if (xDir === 1) expect(every).toMatch(/where the local kernel does/);
      else expect(every).toBe("");
      expect(rebuild([...half, points, holes(drawnPoints)]).why).toBe("");
    }
  });
});
