import { describe, expect, it } from "vite-plus/test";
import type { FeatureJson, ParameterJson } from "../src/replay/FeatureList.ts";
import {
  amount,
  choice,
  circle,
  feature,
  flag,
  line,
  picks,
  regionsOf,
  TOP,
} from "./featureJson.ts";
import { ordered } from "../src/geometry/Model.ts";
import { FeatureScriptRuntime, type PartStudioRun } from "../src/Runtime.ts";

/**
 * Sketches with splines, written the way Onshape's sketcher keeps them, extruded by 1 mm so that a
 * volume says how the curve runs between its points. The volumes were worked out with SciPy from the
 * rule Onshape's own curves follow (cubic, parameters by the square root of each gap); spaced by
 * chord length the open one would come out as 234.57 and the closed one as 1089.9.
 *
 * Ways this goes wrong: the points are spaced another way; the end directions are dropped, swapped,
 * or taken for unit vectors; a closed spline has a corner where it starts; knots are read for another
 * degree, or a trimmed spline is drawn whole; the points and handles the sketcher draws along are
 * missing, or a constraint on one is reported as Onshape failing; a size that changed moves what
 * joins the spline and leaves the spline where it was, or parts what it's tangent to; a direction that contradicts its handle, or
 * isn't there, is made up; weights or directions at inner points are dropped; a spline said to be
 * closed that isn't, or the reverse, is closed by whatever draws it; a trim is rounded away; a part
 * starts the way the piece cut off ended; two things have one name, and a size holds for the other.
 */

/** The solids' volumes, in mm3, by the kernel's adaptive measure: the plain one is 0.7% off here. */
const solidVolumes = ({ geometry, oc }: Pick<PartStudioRun, "geometry" | "oc">) =>
  ordered(geometry!, ({ type, bodyType }) => type === "BODY" && bodyType === "SOLID").map(
    ({ shape }) => {
      const props = new oc!.GProp_GProps();
      oc!.BRepGProp.VolumePropertiesGK(shape, props, 1e-9, false, true, true, true, false);
      return props.Mass() * 1e9;
    },
  );

type Entity = NonNullable<FeatureJson["entities"]>[number];
type Constraint = NonNullable<FeatureJson["constraints"]>[number];
type Point = readonly [number, number];
const runtime = await FeatureScriptRuntime.withGeometry();

const sketch = (entities: readonly Entity[], constraints: readonly Constraint[] = []) =>
  feature("Drawn", "newSketch", [picks("sketchPlane", TOP)], {
    btType: "BTMSketch-151",
    entities,
    constraints,
  });
const raised = feature("Raised", "extrude", [
  choice("bodyType", "ExtendedToolBodyType", "SOLID"),
  choice("operationType", "NewBodyOperationType", "NEW"),
  regionsOf("Drawn"),
  choice("endBound", "BoundingType", "BLIND"),
  amount("depth", "1 mm"),
]);
const rebuilt = (entities: readonly Entity[], constraints?: readonly Constraint[]) =>
  runtime.partStudio().rebuild({ features: [sketch(entities, constraints), raised] });
/** The area the sketch bounds, in mm2. */
const area = (entities: readonly Entity[], constraints?: readonly Constraint[]) => {
  const built = rebuilt(entities, constraints);
  expect(built.complete, JSON.stringify(built.features.at(-1)?.fault?.message)).toBe(true);
  return solidVolumes(built);
};
const why = (entities: readonly Entity[], constraints?: readonly Constraint[]) => {
  const { features } = rebuilt(entities, constraints);
  expect(features).toHaveLength(1);
  return features[0]!.fault?.message;
};

const meters = (points: readonly Point[]) => points.flat().map((n) => n / 1000);
const segment = (
  geometry: NonNullable<Entity["geometry"]>,
  more: Partial<Entity> = {},
): Entity => ({
  btType: "BTMSketchCurveSegment-155",
  entityId: "wave",
  isConstruction: false,
  startParam: 0,
  endParam: 1,
  geometry,
  ...more,
});
/** Where a spline's handles end: on along its direction there, by a third of its first or last stretch. */
const handlesOf = (points: readonly Point[], start: Point, end: Point) => {
  const gaps = points
    .slice(1)
    .map(([x, y], i) => Math.sqrt(Math.hypot(x - points[i]![0], y - points[i]![1])));
  const all = gaps.reduce((sum, gap) => sum + gap, 0);
  const on = ([x, y]: Point, [dx, dy]: Point, gap: number) =>
    [x + (dx * gap) / all / 3, y + (dy * gap) / all / 3].map((n) => n / 1000);
  const [startHandleX, startHandleY] = on(points[0]!, start, gaps[0]!);
  const [endHandleX, endHandleY] = on(points.at(-1)!, end, -gaps.at(-1)!);
  return { startHandleX, startHandleY, endHandleX, endHandleY };
};
const through = (points: readonly Point[], start: Point, end: Point, more = {}) => ({
  btType: "BTCurveGeometryInterpolatedSpline-116",
  isPeriodic: false,
  interpolationPoints: meters(points),
  startDerivativeX: start[0] / 1000,
  startDerivativeY: start[1] / 1000,
  endDerivativeX: end[0] / 1000,
  endDerivativeY: end[1] / 1000,
  derivatives: {},
  ...more,
});
const WAVE: Point[] = [
  [0, 0],
  [12, 9],
  [31, 4],
  [40, 0],
];
const HANDLES = {
  startHandleX: 2.25624317e-3,
  startHandleY: 5.64060792e-3,
  endHandleX: 38.62882e-3,
  endHandleY: 4.11354001e-3,
};
/** The same with its handles, as the sketcher keeps it. */
const drawnThrough = (points: readonly Point[], start: Point, end: Point) =>
  through(points, start, end, handlesOf(points, start, end));
/** What the sketcher always writes beside the geometry of a spline through so many points. */
const sketched = (count: number): ParameterJson[] => [
  flag("geometryIsPeriodic", false),
  amount("splinePointCount", `${count}.0`),
];
const wave = (more = {}, { parameters = [], ...entity }: Partial<Entity> = {}) =>
  segment(through(WAVE, [20, 50], [15, -45], { ...HANDLES, ...more }), {
    ...entity,
    parameters: Array.isArray(parameters) ? [...sketched(WAVE.length), ...parameters] : parameters,
  });
const base = line("base", [40, 0], [0, 0]);
const WAVE_AREA = 234.92703936;

const local = (parameterId: string, value: string): ParameterJson => ({
  btType: "BTMParameterString-149",
  parameterId,
  value,
});
const holds = (
  entityId: string,
  constraintType: string,
  ...parameters: ParameterJson[]
): Constraint => ({ entityId, constraintType, parameters });
const joins = (entityId: string, first: string, second: string) =>
  holds(entityId, "COINCIDENT", local("localFirst", first), local("localSecond", second));
/** What the sketcher ties a spline together with, and to a line that closes it. */
const TIES = [
  joins("wave.startSnap", "wave.start", "wave.0.internal"),
  joins("wave.endSnap", "wave.end", "wave.3.internal"),
  joins("base.startSnap", "base.start", "wave.end"),
  joins("base.endSnap", "wave.3.internal", "base.start"),
];

const poles = (points: readonly Point[], degree: number, knots: readonly number[], more = {}) => ({
  btType: "BTCurveGeometrySpline-118",
  degree,
  controlPointCount: points.length,
  controlPoints: meters(points),
  knots,
  isPeriodic: false,
  isRational: false,
  ...more,
});
const HILLS: Point[] = [
  [0, 0],
  [4, 14],
  [15, 20],
  [27, -3],
  [36, 12],
  [40, 0],
];
const ONE_SPAN = [0, 0, 0, 0, 1, 1, 1, 1];
const HILLS_KNOTS = [0, 0, 0, 0, 0.3, 0.55, 1, 1, 1, 1];
/** Three lines from a curve's end down to y = -10 mm and back up to its start. */
const box = ([x0, y0]: Point, [x1, y1]: Point) => [
  line("right", [x1, y1], [x1, -10]),
  line("floor", [x1, -10], [x0, -10]),
  line("left", [x0, -10], [x0, y0]),
];

describe("splines through points", () => {
  it("runs between its points and leaves them as Onshape's does", () => {
    expect(area([wave(), base], TIES)).toEqual([expect.closeTo(WAVE_AREA, 5)]);
    // Without the ties that only repeat the rest.
    expect(area([wave(), base])).toEqual([expect.closeTo(WAVE_AREA, 5)]);
  });

  it("stops at one with less than the sketcher writes, which Onshape doesn't draw", () => {
    // As sent to Onshape: it kept the points, drew the straight line alone, and gave a warning.
    const bare = segment(through(WAVE, [20, 50], [15, -45]));
    const said = why([bare, base]);
    expect(said).toMatch(/Onshape may draw nothing for the sketch spline wave/);
    expect(said).toMatch(/splinePointCount.*"4".*geometryIsPeriodic.*startHandleX.*endHandleX/);
    // With what it asks for, at the places it names, it's drawn.
    const [start, end, ...others] = [
      ...said!.matchAll(/\((-?[\d.e-]+), (-?[\d.e-]+)\) meters/g),
    ].map(([, x, y]): Point => [Number(x), Number(y)]);
    expect(others).toEqual([]);
    const handles = {
      startHandleX: start![0],
      startHandleY: start![1],
      endHandleX: end![0],
      endHandleY: end![1],
    };
    const mended = segment(through(WAVE, [20, 50], [15, -45], handles), {
      parameters: [amount("splinePointCount", "4"), flag("geometryIsPeriodic", false)],
    });
    expect(area([mended, base])).toEqual([expect.closeTo(WAVE_AREA, 5)]);
    // Each part on its own.
    const [flagged, counted] = sketched(4);
    const geometry = wave().geometry!;
    expect(why([segment(geometry, { parameters: [flagged!] }), base])).toMatch(/splinePointCount/);
    expect(why([segment(geometry, { parameters: [counted!] }), base])).toMatch(/IsPeriodic/);
    expect(why([wave({ endHandleX: 0, endHandleY: 0 }), base])).toMatch(/endHandleX/);
    const saying = (...parameters: ParameterJson[]) =>
      rebuilt([segment(geometry, { parameters }), base]).features[0]!.fault?.message ?? "";
    const text = (parameterId: string, value: unknown) => ({
      btType: "BTMParameterString-149",
      parameterId,
      value: value as never,
    });
    for (const count of [
      amount("splinePointCount", "5"),
      { ...amount("splinePointCount", "5"), value: 4 },
      { ...amount("splinePointCount", "4"), value: 5 },
      { ...amount("splinePointCount", "xyz"), value: 4 },
      text("splinePointCount", "4"),
    ])
      expect(saying(flagged!, count)).toMatch(
        /needs the parameter splinePointCount, once, saying 4/,
      );
    expect(saying(flagged!, counted!, amount("splinePointCount", "5"))).toMatch(/written twice/);
    expect(saying(text("geometryIsPeriodic", false), counted!)).toMatch(/IsPeriodic, once/);
    // As the sketcher writes a count: in the value, or in the expression with a value of 0.
    for (const count of [
      { ...amount("splinePointCount", ""), value: 4 },
      { ...amount("splinePointCount", "4.0"), value: 0 },
    ])
      expect(area([segment(geometry, { parameters: [flagged!, count] }), base])).toEqual([
        expect.closeTo(WAVE_AREA, 5),
      ]);
    for (const counts of [
      ["0", "4"],
      ["4", "0"],
    ])
      expect(
        saying(flagged!, counted!, ...counts.map((n) => amount("splinePointParamCount", n))),
      ).toMatch(/splinePointParamCount written twice/);
    const { btType: _, ...typeless } = counted!;
    expect(saying(flagged!, typeless as never)).toMatch(/parameters written this way/);
    // Nor can two without a name hide one that comes twice.
    const { parameterId: _name, ...nameless } = counted!;
    const twice = ["0", "4"].map((n) => amount("splinePointParamCount", n));
    expect(saying(flagged!, counted!, nameless as never, nameless as never, ...twice)).toMatch(
      /parameters written this way/,
    );
    expect(why([wave({ startHandleX: "bad" }), base])).toMatch(/needs startHandleX/);
  });

  it("knows a handle at the sketch's origin from none", () => {
    const by: Point = [-HANDLES.startHandleX * 1000, -HANDLES.startHandleY * 1000];
    const moved = WAVE.map(([x, y]): Point => [x + by[0], y + by[1]]);
    const ends = handlesOf(moved, [20, 50], [15, -45]);
    const at = (handles: object) => [
      segment(through(moved, [20, 50], [15, -45], handles), { parameters: sketched(4) }),
      line("base", [...moved[3]!], [...moved[0]!]),
    ];
    const zero = { ...ends, startHandleX: 0, startHandleY: 0 };
    expect(area(at(zero))).toEqual([expect.closeTo(WAVE_AREA, 5)]);
    const { startHandleX: _x, startHandleY: _y, ...none } = zero;
    expect(why(at(none))).toMatch(/needs startHandleX and startHandleY/);
  });

  it("closes without a corner", () => {
    const points: Point[] = [
      [0, 0],
      [24, -6],
      [33, 14],
      [9, 27],
      [-8, 11],
    ];
    const loop: Entity = {
      btType: "BTMSketchCurve-4",
      entityId: "loop",
      isConstruction: false,
      geometry: {
        btType: "BTCurveGeometryInterpolatedSpline-116",
        isPeriodic: true,
        interpolationPoints: meters(points),
        derivatives: {},
      },
      parameters: [amount("splinePointCount", "5.0")],
    };
    const contrary = [...loop.parameters!, flag("geometryIsPeriodic", false)];
    expect(why([{ ...loop, parameters: contrary }])).toMatch(/geometryIsPeriodic doesn't say true/);
    const { parameters: _, ...uncounted } = loop;
    expect(why([uncounted])).toMatch(/Onshape may draw nothing.*splinePointCount/);
    const built = rebuilt([
      { ...loop, parameters: [...loop.parameters!, flag("geometryIsPeriodic", true)] },
    ]);
    expect(solidVolumes(rebuilt([loop]))).toEqual(solidVolumes(built));
    expect(solidVolumes(built)).toEqual([expect.closeTo(1073.40549575, 4)]);
    // Two flat faces and one all the way round, as recorded for an extruded closed spline.
    const solid = [...built.geometry!.entities.values()].filter(
      ({ createdBy, type }) => type === "FACE" && createdBy[0] === "Raised",
    );
    expect(solid).toHaveLength(3);
  });

  it("goes without curvature at an end that has no direction, in a custom feature's sketch", () => {
    // Onshape made 1700.5598 mm3 of this one, 6 mm high.
    const mm = (points: readonly Point[]) =>
      `[${points.map(([x, y]) => `vector(${x}, ${y}) * millimeter`).join(", ")}]`;
    const module = runtime.load(
      "test/natural.fs",
      `FeatureScript 3095;
import(path : "onshape/std/geometry.fs", version : "3095.0");
export const natural = defineFeature(function(context is Context, id is Id, definition is map)
precondition {}
{
    const sketch = newSketchOnPlane(context, id + "s", { "sketchPlane" : XY_PLANE });
    skFitSpline(sketch, "open", { "points" : ${mm([
      [0, 0],
      [10, 12],
      [25, 8],
      [35, 0],
    ])} });
    skLineSegment(sketch, "line", { "start" : vector(35, 0) * millimeter, "end" : vector(0, 0) * millimeter });
    skFitSpline(sketch, "closed", { "points" : ${mm([
      [100, 0],
      [120, -5],
      [130, 10],
      [110, 25],
      [95, 12],
      [100, 0],
    ])} });
    skSolve(sketch);
    opExtrude(context, id + "e", { "entities" : qSketchRegion(id + "s"), "direction" : Z_DIRECTION, "endBound" : BoundingType.BLIND, "endDepth" : 6 * millimeter });
});`,
    );
    const built = runtime.runFeatures([{ module, feature: "natural" }]);
    expect(built.features[0]!.status).toBe("OK");
    const volumes = solidVolumes(built).sort((a, b) => a - b);
    expect(volumes).toEqual([expect.closeTo(1700.55988, 3), expect.closeTo(4961.56393, 3)]);
  });
});

describe("splines by their control points", () => {
  it("draws a Bézier curve with its control points and polygon", () => {
    const points: Point[] = [
      [0, 0],
      [6, 22],
      [24, 26],
      [30, 0],
    ];
    const bezier = segment(
      {
        ...poles(points, 3, [0, 0, 0, 0, 1, 1, 1, 1]),
        btType: "BTCurveGeometryControlPointSpline-2197",
        isBezier: true,
      },
      { endParam: 0.9999999999999999 },
    );
    const floor = line("base", [30, 0], [0, 0]);
    const degree: ParameterJson = {
      btType: "BTMParameterQuantity-147",
      parameterId: "bezierDegree",
      expression: "",
      value: 3,
      units: "",
    };
    const ties = (count: ParameterJson) => [
      ...TIES,
      holds("wave.bezierDegree", "BEZIER_DEGREE", local("localFirst", "wave"), count),
    ];
    expect(area([bezier, floor], ties(degree))).toEqual([expect.closeTo(388.8, 6)]);
    expect(why([bezier, floor], ties({ ...degree, value: 4 }))).toMatch(/another degree/);
    const count = { ...degree, expression: 3 } as never;
    expect(why([bezier, floor], ties(count))).toMatch(/An expression that isn't text/);
    const empty = { ...degree, expression: null, units: undefined } as never;
    expect(why([bezier, floor], ties(empty))).toMatch(/The expression ""/);
    // Its polygon can be dimensioned, but not made to move.
    const level = (id: string) =>
      holds("level", "HORIZONTAL", local("localFirst", `wave.cppolygon.${id}`));
    expect(why([bezier, floor], [level("1")])).toMatch(/would have to move/);
  });

  it("draws a spline by its knots, and only the part of it that's there", () => {
    const whole = poles(HILLS, 3, HILLS_KNOTS);
    expect(area([segment(whole), ...box(HILLS[0]!, HILLS[5]!)])).toEqual([
      expect.closeTo(755.8840344, 5),
    ]);
    const ends = [
      [4.544107744107745, 10.616039179675544],
      [33.7870048430895, 6.203006634752667],
    ] as const;
    const part = segment(whole, { startParam: 0.1, endParam: 0.8 });
    expect(area([part, ...box(...ends)])).toEqual([expect.closeTo(592.1947771, 5)]);
  });

  it("draws a closed one with the knots Onshape gives a spline that follows another", () => {
    // Four spans round a square's corners. The outermost knots are where the next round's would be.
    const loop: Entity = {
      btType: "BTMSketchCurve-4",
      entityId: "loop",
      isConstruction: false,
      geometry: poles(
        [
          [10, 0],
          [10, 10],
          [-10, 10],
          [-10, -10],
          [10, -10],
          [10, 0],
        ],
        2,
        [-0.25, 0, 0, 0.25, 0.5, 0.75, 1, 1, 1.25],
        { isPeriodic: true },
      ),
    };
    expect(area([loop])).toEqual([expect.closeTo(333.33333333, 5)]);
  });
});

describe("what's tied to a spline", () => {
  const sized = (length: string) => [
    ...TIES,
    holds("size", "LENGTH", local("localFirst", "base"), amount("length", length), {
      btType: "BTMParameterEnum-145",
      parameterId: "direction",
      enumName: "DimensionDirection",
      value: "MINIMUM",
    }),
  ];
  it("holds as drawn, and stops where it would have to move the spline", () => {
    expect(area([wave(), base], sized("40 mm"))).toEqual([expect.closeTo(WAVE_AREA, 5)]);
    expect(why([wave(), base], sized("41 mm"))).toMatch(
      /would have to move to hold its constraints, and how wave \(a fit spline\) follows isn't known/,
    );
    // What isn't tied to the spline still moves.
    const free = line("free", [100, 0], [100, 50]);
    const longer = holds("far", "LENGTH", local("localFirst", "free"), amount("length", "60 mm"));
    expect(area([wave(), base, free], [...sized("40 mm"), longer])).toEqual([
      expect.closeTo(WAVE_AREA, 5),
    ]);
  });

  it("runs on from a line or an arc it's tangent to, as drawn", () => {
    const tangent = (second: string) =>
      holds("smooth", "TANGENT", local("localFirst", "wave"), local("localSecond", second));
    // Along (20, 50) at the origin.
    const before = line("before", [-4, -10], [0, 0]);
    const askew = line("before", [-4, -9], [0, 0]);
    const joined = [...TIES, joins("before.snap", "before.end", "wave.start"), tangent("before")];
    expect(area([wave(), base, before], joined)).toEqual([expect.closeTo(WAVE_AREA, 5)]);
    expect(why([wave(), base, askew], joined)).toMatch(/would have to move/);
    // A circle through the origin whose radius there is square to that.
    // An alignment says something more, which isn't known.
    const turned = {
      ...tangent("before"),
      parameters: [
        ...tangent("before").parameters,
        choice("alignment", "DimensionAlignment", "ANTI_ALIGNED"),
      ],
    };
    expect(why([wave(), base, before], [turned])).toMatch(/with an alignment is not supported/);
    const round = circle("round", [-5, 2], Math.hypot(5, 2));
    const rounded = [...TIES, tangent("round")];
    expect(rebuilt([wave(), base, round], rounded).complete).toBe(true);
    const small = holds("small", "RADIUS", local("localFirst", "round"), amount("length", "1 mm"));
    expect(why([wave(), base, round], [...rounded, small])).toMatch(/would have to move/);
    // The spline may stay for good: then the line comes to it, and stays there.
    const fixed = holds("still", "FIX", local("localFirst", "wave"));
    expect(area([wave(), base, askew], [...joined, fixed])).toEqual([expect.closeTo(WAVE_AREA, 5)]);
    expect(why([wave(), base, line("off", [0, -5], [40, -5])], [tangent("off")])).toMatch(
      /TANGENT on wave \(a fit spline\) is not supported/,
    );
  });

  it("takes the way a trimmed spline runs on its own side of a corner", () => {
    const corner: Point[] = [
      [0, 0],
      [10, 0],
      [20, 0],
      [20, 10],
      [10, 20],
    ];
    const up = segment(poles(corner, 2, [0, 0, 0, 0.5, 0.5, 1, 1, 1]), { startParam: 0.5 });
    const smooth = holds(
      "smooth",
      "TANGENT",
      local("localFirst", "wave"),
      local("localSecond", "before"),
    );
    const back = line("back", [10, 20], [20, 0]);
    const level = line("before", [0, 0], [20, 0]);
    expect(why([up, back, level], [smooth])).toMatch(/would have to move/);
    const upright = line("before", [20, -10], [20, 0]);
    expect(area([up, back, upright], [smooth])).toEqual([expect.closeTo(100 / 3, 6)]);
  });

  it("finds the points and handles the sketcher draws along", () => {
    const shown = [
      flag(".hasHandlesInSketch", true),
      flag(".0.hasInternalHandle", true),
      flag(".3.hasInternalHandle", false),
    ];
    const built = runtime.partStudio().rebuild({
      features: [sketch([wave({}, { parameters: shown }), base], TIES)],
    });
    const inner = [...built.geometry!.entities.values()].find(
      ({ type, sketch: of }) =>
        type === "VERTEX" && JSON.stringify(of)?.includes("wave.1.internal"),
    );
    expect(built.pick(inner!.id)).toHaveProperty(
      "query",
      expect.stringContaining("wave.1.internal"),
    );
    const drawn = [...built.geometry!.entities.values()].filter(
      ({ sketch: of, type }) => of !== undefined && type === "BODY",
    );
    // The spline, the line, four points and one handle.
    expect(drawn.length).toBeGreaterThanOrEqual(7);
    expect(why([wave(), base], [joins("odd", "wave.startHandle", "base.end")])).toMatch(
      /constraint on wave\.startHandle, which shapes wave/,
    );
  });
});

describe("splines that stop", () => {
  it("doesn't take one element of a sketch for another of the same name", () => {
    const again: Entity = {
      btType: "BTMSketchPoint-158",
      entityId: "wave.1.internal",
      isConstruction: false,
      x: 0.012,
      y: 0.009,
    };
    const named = /Two things in a sketch have the name/;
    expect(why([wave(), base, again])).toMatch(named);
    // Nor for one of its ends, whichever comes first.
    const start = { ...again, entityId: "wave.start", x: 0.04, y: 0 };
    expect(why([wave(), base, start])).toMatch(named);
    expect(why([start, wave(), base])).toMatch(named);
    // Also where the ends are only known once the spline is placed.
    expect(why([start, segment(poles(HILLS, 3, HILLS_KNOTS))])).toMatch(named);
  });

  it("stops at a spline that crosses itself, whose loop would go missing", () => {
    const ring = circle("ring", [100, 0], 5);
    const crossed: Point[] = [
      [0, 0],
      [40, 40],
      [-20, 40],
      [20, 0],
    ];
    const bezier = (construction: boolean) =>
      segment(poles(crossed, 3, ONE_SPAN, { isBezier: true }), { isConstruction: construction });
    expect(why([bezier(false), ring])).toMatch(/wave \(a Bézier curve\) crosses or touches itself/);
    expect(area([bezier(true), ring])).toEqual([expect.closeTo(25 * Math.PI, 5)]);
    // An eight through points: the two halves meet in the middle.
    const eight = drawnThrough(
      [
        [0, 0],
        [10, 10],
        [20, 0],
        [10, -10],
        [-10, 10],
        [-20, 0],
        [0, -3],
      ],
      [30, 60],
      [60, 10],
    );
    expect(why([segment(eight, { parameters: sketched(7) }), ring])).toMatch(
      /crosses or touches itself/,
    );
    // Its end just reaches over its first bend, at (47, 46.02).
    const reaching: Point[] = [
      [0, 0],
      [48, 94],
      [96, -4],
      [96, 96],
      [47, 46.01],
    ];
    const hook = (points: Point[]) => segment(poles(points, 2, [0, 0, 0, 0.5, 0.5, 1, 1, 1]));
    expect(why([hook(reaching), ring])).toMatch(/crosses or touches itself/);
    expect(rebuilt([hook([...reaching.slice(0, 4), [47, 46.03]]), ring]).complete).toBe(true);
    // One that would cross just before its start doesn't.
    const near: Point[] = [
      [0, 0],
      [30, 0],
      [0, 30],
      [-40.03, -60],
    ];
    const passing = segment(poles(near, 3, ONE_SPAN, { isBezier: true }));
    expect(rebuilt([passing, ring]).complete).toBe(true);
    // Two legs a hair apart that cross, with less than that between their ends.
    const hair: Point[] = [
      [0, 0],
      [100, 0],
      [100, -8e-7],
      [0, 2e-4],
    ];
    expect(why([segment(poles(hair, 1, [0, 0, 0.3, 0.7, 1, 1])), ring])).toMatch(
      /crosses or touches itself/,
    );
    // A loop that closes but for less than a hair, and crosses itself just before.
    const loop = (gap: number): Entity => ({
      btType: "BTMSketchCurve-4",
      entityId: "wave",
      isConstruction: false,
      geometry: poles(
        [
          [0, 0],
          [100, 0],
          [100, 20],
          [80, 1e-3],
          [0, gap],
        ],
        1,
        [0, 0, 0.2, 0.4, 0.6, 1, 1],
        { isPeriodic: true },
      ),
    });
    expect(why([loop(-8e-7), ring])).toMatch(/crosses or touches itself/);
    expect(rebuilt([loop(0), ring]).complete).toBe(true);
    // A trim a rounding error before a knot.
    const rising: Point[] = [
      [0, 0],
      [30, 0],
      [40, 20],
      [60, 20],
    ];
    const before = segment(poles(rising, 2, [0, 0, 0, 0.3, 1, 1, 1]), {
      startParam: 0.29999999999999993,
    });
    expect(rebuilt([before, ring]).complete).toBe(true);
    // A corner whose first leg has no length, and a slanted zigzag, long and close but never touching.
    const corner: Point[] = [
      [0, 0],
      [50, 0],
      [50, 0],
      [25, 15],
      [0, 30],
    ];
    expect(
      area([
        segment(poles(corner, 2, [0, 0, 0, 0.5, 0.5, 1, 1, 1])),
        line("back", [0, 30], [0, 0]),
      ]),
    ).toEqual([expect.closeTo(750, 5)]);
    const passes = Array.from({ length: 160 }, (_, i): Point => {
      const [x, y] = [i % 4 === 1 || i % 4 === 2 ? 100 : 0, Math.floor(i / 2) / 4];
      return [x - y, x + y];
    });
    const even = [0, ...passes.map((_, i) => i / 159), 1];
    expect(rebuilt([segment(poles(passes, 1, even)), ring]).complete).toBe(true);
    // Nor does one with a sharp bend, or a long one, straight up. In a cusp it does touch itself.
    const bent = (reach: number): Point[] => [
      [0, 0],
      [30 + reach, 20],
      [-reach, 20],
      [30, 0],
    ];
    const bend = (reach: number) => segment(poles(bent(reach), 3, ONE_SPAN, { isBezier: true }));
    expect(rebuilt([bend(-0.01), ring]).complete).toBe(true);
    expect(why([bend(0), ring])).toMatch(/crosses or touches itself/);
    expect(why([bend(0.5), ring])).toMatch(/crosses or touches itself/);
    const up = drawnThrough(
      Array.from({ length: 1000 }, (_, i): Point => [(i % 2) / 10, i]),
      [0, 999],
      [0, 999],
    );
    expect(rebuilt([segment(up, { parameters: sketched(1000) })]).features[0]!.fault).toBeNull();
  });

  it("keeps a trim, or stops where the kernel would round it away", () => {
    const steep: Point[] = [
      [0, 0],
      [10, 0],
      [10, 10],
    ];
    const cut = (knot: number, start: number) => [
      segment(poles(steep, 1, [0, 0, knot, 1, 1]), { startParam: start }),
      line("back", [10, 10], [4, 0]),
    ];
    // From (4, 0) round the corner to (10, 10).
    expect(area(cut(0.5, 0.2))).toEqual([expect.closeTo(30, 5)]);
    expect(why(cut(2e-9, 8e-10))).toMatch(/aren't written the way/);
    expect(why(cut(0.5, 2e-9))).toMatch(/aren't written the way/);
    const tiny = segment(poles(steep, 1, [0, 0, 5e-10, 1e-9, 1e-9]), {
      startParam: 2e-10,
      endParam: 1e-9,
    });
    expect(why([tiny, circle("ring", [50, 0], 5)])).toMatch(/aren't written the way/);
  });
  it.each([
    [
      "given a direction at a point between its ends",
      wave({ derivatives: { 1: [0.01, 0] } }),
      true,
    ],
    ["weights", segment(poles(HILLS, 3, HILLS_KNOTS, { isRational: true })), true],
    [
      "parameters of their own",
      wave({}, { parameters: [{ ...amount("splinePointParamCount", ""), value: 4 }] }),
      true,
    ],
    [
      "parameters of their own",
      wave({}, { parameters: [amount("splinePointParamCount", "4")] }),
      true,
    ],
    ["doesn't say how it runs at its start", wave({ startDerivativeX: 0, startDerivativeY: 0 })],
    ["doesn't say how it runs at its end", wave({ endDerivativeX: 0, endDerivativeY: 0 })],
    ["endHandle isn't where its endDerivative puts it", wave({ endHandleX: 0.0387 })],
    ["Part of a sketch spline through points", wave({}, { endParam: 0.5 })],
    ["A closed sketch spline with ends", wave({ isPeriodic: true })],
    ["half a point", wave({ interpolationPoints: [0, 0, 0.012, 0.009, 0.031] })],
    ["without interpolationPoints", wave({ interpolationPoints: undefined })],
    [
      "splinePointParamCount written this way",
      wave({}, { parameters: [{ ...amount("splinePointParamCount", "0"), value: 4 }] }),
    ],
    ["parameters written this way", wave({}, { parameters: [null] as never })],
    ["parameters written this way", wave({}, { parameters: {} as never })],
    [
      "ends where it starts",
      wave({ interpolationPoints: meters([...WAVE.slice(0, 3), WAVE[0]!]) }),
    ],
    [
      "ends aren't in one place",
      segment(poles(HILLS, 3, HILLS_KNOTS, { isPeriodic: true }), { btType: "BTMSketchCurve-4" }),
    ],
    [
      "open sketch spline without ends",
      segment(poles(HILLS, 3, HILLS_KNOTS), { btType: "BTMSketchCurve-4" }),
    ],
    [
      "leave it no length",
      segment(poles(HILLS.slice(0, 3), 2, [0, 0, 0, 0, 0, 0], { isBezier: true }), { endParam: 0 }),
    ],
    [
      "open spline that ends where it starts",
      segment(poles([...HILLS.slice(0, 5), HILLS[0]!], 3, HILLS_KNOTS)),
    ],
    [
      "A closed sketch Bézier curve",
      segment(poles([...HILLS.slice(0, 3), HILLS[0]!], 3, ONE_SPAN, { isBezier: true })),
    ],
    [
      "A closed sketch Bézier curve",
      segment(poles(WAVE, 3, ONE_SPAN, { isBezier: true, isPeriodic: true }), {
        btType: "BTMSketchCurve-4",
      }),
    ],
    ["An open sketch spline without ends", wave({}, { btType: "BTMSketchCurve-4" })],
    ["derivatives written this way", wave({ derivatives: { 0: [0.02, 0.05] } })],
    ["derivatives written this way", wave({ derivatives: { 1: null } })],
    ["derivatives written this way", wave({ derivatives: { 1: [] } })],
    ["derivatives written this way", wave({ derivatives: { 1: [0, 0] } })],
    ["derivatives written this way", wave({ derivatives: { 1: [0.1, 0, "mm"] } })],
    ["endParam isn't a number", wave({}, { endParam: "1/2" as never })],
    [
      "endParam isn't a number",
      segment(poles(HILLS, 3, HILLS_KNOTS), { startParam: null as never }),
    ],
    [
      "A closed sketch spline whose ends aren't in one place",
      segment(poles(HILLS, 3, HILLS_KNOTS, { isPeriodic: true })),
    ],
    [
      "splinePointParamCount written this way",
      wave({}, { parameters: [{ ...amount("splinePointParamCount", ""), value: 1.5 }] }),
    ],
    ["other knots than", segment(poles(HILLS, 3, HILLS_KNOTS.slice(1)))],
    ["aren't written the way", segment(poles(HILLS, 3, [0, 0, 0.1, 0.2, 0.3, 0.55, 1, 1, 1, 1]))],
  ])("says so: %s", (words, entity, isFinal = false) => {
    const { features } = rebuilt([entity, base]);
    expect(features).toHaveLength(1);
    expect(features[0]!.fault?.message).toContain(words);
    expect(features[0]!.isFinal).toBe(isFinal);
  });
});
