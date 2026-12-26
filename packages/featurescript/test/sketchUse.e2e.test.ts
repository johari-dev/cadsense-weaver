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
const cubic = (id: string, poles: readonly Spot[]): Entity => ({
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
    knots: [0, 0, 0, 0, 1, 1, 1, 1],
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
