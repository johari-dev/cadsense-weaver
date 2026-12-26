import { describe, expect, it } from "vite-plus/test";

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
  regionsOf,
  made,
  TOP,
  written,
} from "./featureJson.ts";
import { solidVolumes } from "./partStudio.ts";

/**
 * Sketches that take over a spline or an ellipse from outside with Onshape's Use, 25 mm above it.
 * Ways this goes wrong: the taken curve is drawn although its edge has moved, wholly or at one end; an
 * edge that is only near counts as the same; a part of a longer edge doesn't; the check is made in
 * space, where the two are never in one place; or a constraint moves the taken curve off its edge.
 */

const FRONT = made("DUMMY", "FACE", "Front/planeOp");
type Entity = NonNullable<FeatureJson["entities"]>[number];
type Constraint = NonNullable<FeatureJson["constraints"]>[number];
type Spot = [number, number];
const runtime = await FeatureScriptRuntime.withGeometry();

const sketch = (
  id: string,
  plane: ReturnType<typeof picks>,
  entities: readonly Entity[],
  constraints: readonly Constraint[] = [],
) =>
  feature(id, "newSketch", [plane], {
    btType: "BTMSketch-151",
    entities: [...entities],
    constraints: [...constraints],
  });
const above = feature("Above", "cPlane", [
  picks("entities", TOP),
  choice("cplaneType", "CPlaneType", "OFFSET"),
  amount("offset", "25 mm"),
  flag("oppositeDirection", false),
  amount("width", "150 mm"),
  amount("height", "150 mm"),
]);
const raised = feature("Raised", "extrude", [
  choice("bodyType", "ExtendedToolBodyType", "SOLID"),
  choice("operationType", "NewBodyOperationType", "NEW"),
  regionsOf("Taken"),
  choice("endBound", "BoundingType", "BLIND"),
  amount("depth", "1 mm"),
]);
const use = (more: readonly Constraint[] = []): Constraint[] => [
  {
    entityId: "taken.project",
    constraintType: "PROJECTED",
    parameters: [
      choice("projectionType", "SketchProjectionType", "USE"),
      { btType: "BTMParameterString-149", parameterId: "localFirst", value: "taken" },
      written(
        "externalSecond",
        'qBodyType(qCreatedBy(makeId("Given"), EntityType.EDGE), BodyType.WIRE)',
      ),
    ],
  },
  ...more,
];
/** One curve on the ground, and a sketch above that takes it over and closes it with straight lines. */
const built = (given: Entity, taken: readonly Entity[], more?: readonly Constraint[]) => {
  const run = runtime.partStudio().rebuild({
    features: [
      sketch("Given", picks("sketchPlane", TOP), [given]),
      above,
      sketch(
        "Taken",
        written("sketchPlane", 'qCreatedBy(makeId("Above"), EntityType.FACE)'),
        taken,
        use(more),
      ),
      raised,
    ],
  });
  return { run, why: run.features.at(-1)!.fault?.message ?? "" };
};

/** A cubic through control points in millimeters. */
const cubic = (id: string, poles: readonly Spot[], inner: readonly number[] = []): Entity => ({
  btType: "BTMSketchCurveSegment-155",
  entityId: id,
  isConstruction: false,
  startParam: 0,
  endParam: 1,
  geometry: {
    btType: "BTCurveGeometrySpline-118",
    degree: 3,
    isRational: false,
    isPeriodic: false,
    controlPointCount: poles.length,
    controlPoints: poles.flat().map((n) => n / 1000),
    knots: [0, 0, 0, 0, ...inner, 1, 1, 1, 1],
  },
});
const oval = (id: string, angles?: Spot): Entity => {
  const { geometry, ...rest } = circle(id, [0, 0], 20);
  const [startParam, endParam] = (angles ?? [0, 0]).map((angle) => (angle * Math.PI) / 180);
  return {
    ...rest,
    ...(angles && { btType: "BTMSketchCurveSegment-155", startParam, endParam }),
    geometry: { ...geometry, btType: "BTCurveGeometryEllipse-1189", minorRadius: 0.01 },
  };
};
const poles: Spot[] = [
  [0, 0],
  [0, 20],
  [30, 20],
  [30, 0],
];
const base = line("base", [30, 0], [0, 0]);
const size = (type: string, localFirst: string, length: string): Constraint => ({
  entityId: `${type} ${localFirst}`,
  constraintType: type,
  parameters: [
    { btType: "BTMParameterString-149", parameterId: "localFirst", value: localFirst },
    amount("length", length),
  ],
});

describe("curves taken over from outside", () => {
  it("keeps a spline that still lies on its edge", () => {
    const { run, why } = built(cubic("given", poles), [cubic("taken", poles), base]);
    expect(run.complete, why).toBe(true);
    // y = 60 t (1 - t) over x = 30 (3 t^2 - 2 t^3): the area is 60 * 180 / 30.
    expect(solidVolumes(run)).toEqual([expect.closeTo(360, 3)]);
  });

  it("ties the ends of what it takes over to the edge's", () => {
    const end = (part: string, x: number): Constraint => ({
      entityId: `taken.${part}.project`,
      constraintType: "PROJECTED",
      parameters: [
        { btType: "BTMParameterString-149", parameterId: "localFirst", value: `taken.${part}` },
        written(
          "externalVertex",
          `qClosestTo(qBodyType(qCreatedBy(makeId("Given"), EntityType.VERTEX), BodyType.WIRE), vector(${x}, 0, 0) * millimeter)`,
        ),
      ],
    });
    const taken = [cubic("taken", poles), base];
    const right = built(cubic("given", poles), taken, [end("start", 0), end("end", 30)]);
    expect(right.run.complete, right.why).toBe(true);
    const swapped = built(cubic("given", poles), taken, [end("start", 30), end("end", 0)]);
    expect(swapped.why).toMatch(/would have to move/);
  });

  it("stops where the edge has moved, however little", () => {
    const shifted = poles.map(([x, y]): Spot => [x, y + 0.001]);
    const bent = poles.map(([x, y], i): Spot => [x, i === 3 ? y - 0.001 : y]);
    for (const moved of [shifted, bent]) {
      const { run, why } = built(cubic("given", moved), [cubic("taken", poles), base]);
      expect(run.features.at(-1)!.featureId).toBe("Taken");
      expect(why).toMatch(/takes over as taken \(a spline\) isn't where it was drawn/);
    }
  });

  /** Whether the sketch that takes over is built; nothing closes it. */
  const isTaken = (given: Entity, taken: Entity, more?: readonly Constraint[]) => {
    const { run } = built(given, [taken], more);
    const { status, fault } = run.features.find(({ featureId }) => featureId === "Taken")!;
    // Refused for this, and not because something else went wrong.
    if (status !== "OK") expect(fault?.message).toMatch(/isn't where it was drawn/);
    return status === "OK";
  };

  it("finds what changed on a short piece of a long edge", () => {
    const knots = [0.501, 0.505, 0.51, 0.515, 0.519];
    const flat = Array.from({ length: 9 }, (_, i): Spot => [i * 4, 0]);
    const bump = flat.map(([x], i): Spot => [x, i === 4 ? 2 : 0]);
    expect(isTaken(cubic("given", flat, knots), cubic("taken", flat, knots))).toBe(true);
    expect(isTaken(cubic("given", bump, knots), cubic("taken", bump, knots))).toBe(true);
    // Either way round: the bump is on the edge, or only in the drawing.
    expect(isTaken(cubic("given", bump, knots), cubic("taken", flat, knots))).toBe(false);
    expect(isTaken(cubic("given", flat, knots), cubic("taken", bump, knots))).toBe(false);
  });

  it("finds a bend that only the edge has knots for", () => {
    // Evenly along a line, each control point lies at the mean of the three knots around it.
    const straight = cubic("taken", [
      [0, 0],
      [10, 0],
      [20, 0],
      [30, 0],
    ]);
    const edge = (inner: readonly number[], height: number, at: number) => {
      const all = [0, 0, 0, 0, ...inner, 1, 1, 1, 1];
      const poles = Array.from({ length: inner.length + 4 }, (_, i): Spot => [
        10 * (all[i + 1]! + all[i + 2]! + all[i + 3]!),
        i === at ? height : 0,
      ]);
      return cubic("given", poles, inner);
    };
    const knots = [0.501, 0.505, 0.51, 0.515, 0.519];
    expect(isTaken(edge(knots, 0, 4), straight)).toBe(true);
    expect(isTaken(edge(knots, 2, 4), straight)).toBe(false);
    // However short the piece is.
    const short = [0.5, 0.5 + 2e-7, 0.5 + 4e-7, 0.5 + 6e-7, 0.5 + 8e-7];
    expect(isTaken(edge(short, 0, 4), straight)).toBe(true);
    expect(isTaken(edge(short, 2, 4), straight)).toBe(false);
  });

  it("takes a part of an edge, whichever way round it runs, and nothing past its end", () => {
    const knots = [0.3, 0.6];
    const wave: Spot[] = [
      [0, 0],
      [5, 9],
      [12, -4],
      [20, 8],
      [28, 0],
      [35, 3],
    ];
    const given = cubic("given", wave, knots);
    const part = { ...cubic("taken", wave, knots), startParam: 0.2, endParam: 0.7 };
    expect(isTaken(given, part)).toBe(true);
    const back = cubic("given", wave.toReversed(), [0.4, 0.7]);
    expect(isTaken(back, part)).toBe(true);
    expect(isTaken({ ...given, startParam: 0.25 }, part)).toBe(false);
    expect(isTaken({ ...given, endParam: 0.65 }, part)).toBe(false);
    // Across the place where an ellipse starts, and next to a small piece that's missing.
    expect(isTaken(oval("given"), oval("taken", [300, 420]))).toBe(true);
    expect(isTaken(oval("given", [6, 361]), oval("taken", [10, 350]))).toBe(true);
    expect(isTaken(oval("given", [6, 361]), oval("taken"))).toBe(false);
    expect(isTaken(oval("given", [6, 361]), oval("taken", [300, 380]))).toBe(false);
  });

  it("stops where the curve leaves the edge, or only its ends lie on it", () => {
    // The curve swings back past where the edge starts, in line with it to less than the eye sees.
    const swings = cubic("taken", [
      [0, 0],
      [-10, 0.00015],
      [20, 0],
      [30, 0],
    ]);
    const straight = cubic("given", [
      [0, 0],
      [10, 0],
      [20, 0],
      [30, 0],
    ]);
    expect(isTaken(straight, swings)).toBe(false);
    // The same by a few hundredths of a millimeter, right at the start.
    const nudged = cubic("taken", [
      [0, 0],
      [-1, 0.00015],
      [20, 0],
      [30, 0],
    ]);
    expect(isTaken(straight, nudged)).toBe(false);
    // Round the tip of a flat ellipse, whose edge ends just before it.
    const flat = (id: string, angles: Spot) => {
      const { geometry, ...rest } = oval(id, angles);
      return { ...rest, geometry: { ...geometry!, radius: 0.3, minorRadius: 5e-6 } };
    };
    expect(isTaken(flat("given", [300, 359.5]), flat("taken", [330, 360.5]))).toBe(false);
    // All but a hair of an ellipse, whose ends are as good as one place on half of it.
    expect(isTaken(oval("given", [0, 180]), oval("taken", [0.0005, 359.9995]))).toBe(false);
  });

  it("stops at an edge that the sketch sees run back on itself", () => {
    // Seen from the front, the closed curve on the ground is a line there and back.
    const poles: Spot[] = [
      [-20, 0],
      [-10, 0],
      [10, 0],
      [20, 0],
      [20, 20],
      [-20, 20],
      [-20, 0],
    ];
    const loop = (id: string, along = poles): Entity => {
      const { geometry } = cubic(id, along, [0.5, 0.5, 0.5]);
      return { ...circle(id, [0, 0], 1), geometry: { ...geometry!, isPeriodic: true } };
    };
    const onFront = (plane: typeof TOP, given = loop("given"), taken = loop("taken")) =>
      runtime
        .partStudio()
        .rebuild({
          features: [
            sketch("Given", picks("sketchPlane", plane), [given]),
            sketch("Taken", picks("sketchPlane", TOP), [taken], use()),
          ],
        })
        .features.at(-1)!;
    expect(onFront(TOP).status, onFront(TOP).fault?.message).toBe("OK");
    // The same loop drawn the other way round.
    expect(isTaken(loop("given"), loop("taken", poles.toReversed()))).toBe(true);
    expect(onFront(FRONT).fault?.message).toMatch(/isn't where it was drawn/);
    // From above this one runs a little past 30 mm, back past 0 and forward again, all on one line.
    const winding = cubic("given", [
      [0, 0],
      [90.3, 10],
      [-60.3, 20],
      [30, 30],
    ]);
    const straight = cubic("taken", [
      [0, 0],
      [10, 0],
      [20, 0],
      [30, 0],
    ]);
    expect(onFront(FRONT, winding, straight).fault?.message).toMatch(/isn't where it was drawn/);
    // One that's steeper in between, and seen from above is the straight one.
    const rising = cubic("given", [
      [0, 0],
      [10, 30],
      [20, -5],
      [30, 9],
    ]);
    expect(onFront(FRONT, rising, straight).status).toBe("OK");
  });

  it("looks at where an ellipse's part ends up, not at where it was drawn", () => {
    const end = (part: string, x: number): Constraint => ({
      entityId: `taken.${part}.project`,
      constraintType: "PROJECTED",
      parameters: [
        { btType: "BTMParameterString-149", parameterId: "localFirst", value: `taken.${part}` },
        written(
          "externalVertex",
          `qClosestTo(qBodyType(qCreatedBy(makeId("Given"), EntityType.VERTEX), BodyType.WIRE), vector(${x}, 0, 0) * millimeter)`,
        ),
      ],
    });
    const [given, taken] = [oval("given", [0, 180]), oval("taken", [0, 180])];
    expect(isTaken(given, taken, [end("start", 20), end("end", -20)])).toBe(true);
    // The other way round it would be the lower half.
    expect(isTaken(given, taken, [end("start", -20), end("end", 20)])).toBe(false);
  });

  it("keeps an ellipse, or the part of it that's left", () => {
    const whole = built(oval("given"), [oval("taken")]);
    expect(whole.run.complete, whole.why).toBe(true);
    expect(solidVolumes(whole.run)).toEqual([expect.closeTo(200 * Math.PI, 3)]);
    const half = built(oval("given"), [oval("taken", [0, 180]), line("base", [-20, 0], [20, 0])]);
    expect(half.run.complete, half.why).toBe(true);
    expect(solidVolumes(half.run)).toEqual([expect.closeTo(100 * Math.PI, 3)]);
    // The other way round there's nothing under the other half.
    const { why } = built(oval("given", [0, 180]), [oval("taken")]);
    expect(why).toMatch(/takes over as taken \(an ellipse\)/);
  });

  it("doesn't let another constraint pull an ellipse off its edge", () => {
    const { run, why } = built(
      oval("given"),
      [oval("taken")],
      [size("MAJOR_DIAMETER", "taken", "50 mm")],
    );
    expect(run.complete).toBe(false);
    expect(why).toMatch(/SKETCH_SOLVE_FAILED/);
  });
});
