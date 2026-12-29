import { describe, expect, it } from "vite-plus/test";

import { ordered } from "../src/geometry/Model.ts";
import type { FeatureJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { amount, choice, circle, feature, flag, line, picks, TOP, written } from "./featureJson.ts";

/**
 * Sketch constraints Onshape's own tools write. Each sketch here is drawn at one size and tied at
 * another, so a constraint that's ignored or read wrongly leaves it at the drawn one. Ways they go
 * wrong: a middle is taken for the middle of a line; a dimension that only shows a size sets one; a
 * pattern's copies turn the wrong way, by a share of the wrong count, about the wrong center, or stay
 * behind; two offsets part; a distance to a circle is measured to its other side, or takes the first
 * curve's side for the second's; or something that isn't known is built all the same.
 */

type Entity = NonNullable<FeatureJson["entities"]>[number];
type Constraint = NonNullable<FeatureJson["constraints"]>[number];
type Spot = [number, number];
const runtime = await FeatureScriptRuntime.withGeometry();

const dot = (entityId: string, [x, y]: Spot): Entity => ({
  btType: "BTMSketchPoint-158",
  entityId,
  isConstruction: false,
  x: x / 1000,
  y: y / 1000,
});
/** A constraint with its fields as the feature list types them. */
const tie = (
  constraintType: string,
  fields: Readonly<Record<string, string | boolean>>,
  entityId = constraintType.toLowerCase(),
): Constraint => ({
  entityId,
  constraintType,
  parameters: Object.entries(fields).map(([name, value]) => {
    if (typeof value === "boolean") return flag(name, value);
    if (name.startsWith("local"))
      return { btType: "BTMParameterString-149", parameterId: name, value };
    if (name.startsWith("halfSpace")) return choice(name, "DimensionHalfSpace", value);
    if (name === "direction") return choice(name, "DimensionDirection", value);
    if (name === "alignment") return choice(name, "DimensionAlignment", value);
    return amount(name, value);
  }),
});
const fix = (name: string) => tie("FIX", { localFirst: name }, `fix ${name}`);
const distance = (length: string, localFirst: string, localSecond: string, more = {}) =>
  tie("DISTANCE", { localFirst, localSecond, length, direction: "MINIMUM", ...more }, "gap");

const solve = (entities: readonly Entity[], constraints: readonly Constraint[]) => {
  const drawn = feature("Drawn", "newSketch", [picks("sketchPlane", TOP)], {
    btType: "BTMSketch-151",
    entities: [...entities],
    constraints: [...constraints],
  });
  const run = runtime.partStudio().rebuild({ features: [drawn] });
  return { run, why: run.features[0]!.fault?.message ?? "" };
};
/** Where the sketch's lines and circles end up, in millimeters, in the order they're drawn. */
const solved = (entities: readonly Entity[], constraints: readonly Constraint[]) => {
  const curves = curvesOf(solve(entities, constraints));
  expect(curves).toHaveLength(entities.filter(({ geometry }) => geometry).length);
  return curves;
};
const curvesOf = ({ run, why }: ReturnType<typeof solve>) => {
  expect(run.complete, why).toBe(true);
  const oc = run.oc!;
  return ordered(
    run.geometry!,
    ({ type, bodyType, sketch }) => type === "EDGE" && bodyType === "WIRE" && sketch !== null,
  ).map(({ shape }) => {
    const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(shape));
    const spot = (at: number): Spot => {
      const p = curve.Value(at);
      return [p.X() * 1000, p.Y() * 1000];
    };
    const [start, end] = [spot(curve.FirstParameter()), spot(curve.LastParameter())];
    if (curve.GetType() !== oc.GeomAbs_CurveType.GeomAbs_Circle) return { start, end };
    const { circ, center } = { circ: curve.Circle(), center: curve.Circle().Location() };
    const at: Spot = [center.X() * 1000, center.Y() * 1000];
    return { start, end, center: at, radius: circ.Radius() * 1000 };
  });
};
const near = ([x, y]: Spot) => [expect.closeTo(x, 6), expect.closeTo(y, 6)];
const around = (reach: number, degrees: number): Spot => {
  const angle = (degrees * Math.PI) / 180;
  return [reach * Math.cos(angle), reach * Math.sin(angle)];
};

describe("points and dimensions", () => {
  it("keeps a point in the middle of two others", () => {
    // The line shows where the points are, and it isn't drawn in the middle yet.
    const [side, half] = solved(
      [line("side", [0, 0], [20, 10]), line("half", [11, 7], [10, 30])],
      [
        fix("side.start"),
        distance("40 mm", "side.start", "side.end", { direction: "HORIZONTAL" }),
        tie("MIDPOINT", {
          localMidpoint: "half.start",
          localEntity1: "side.start",
          localEntity2: "side.end",
        }),
      ],
    );
    const [x, y] = side!.end;
    expect(x).toBeCloseTo(40, 6);
    expect(half!.start).toEqual(near([20, y / 2]));
  });

  it("lets a dimension that only shows a size set none", () => {
    const shown = { driven: true };
    const [side, ring] = solved(
      [line("side", [0, 0], [20, 0]), circle("ring", [0, 0], 5)],
      [
        tie("LENGTH", { localFirst: "side", length: "99 mm", ...shown }),
        tie("DIAMETER", { localFirst: "ring", ...shown }),
        distance("99 mm", "side.start", "side.end", shown),
      ],
    );
    expect(side!.end).toEqual(near([20, 0]));
    expect(ring!.radius).toBeCloseTo(5, 6);
  });

  it("stops at a dimension that can't be read", () => {
    const ring = circle("ring", [0, 0], 5);
    const size = tie("DIAMETER", { localFirst: "ring", length: "30 mm" });
    const driven = { btType: "BTMParameterString-149", parameterId: "driven", value: "true" };
    expect(solve([ring], [{ ...size, parameters: [...size.parameters!, driven] }]).why).toMatch(
      /driven isn't true or false/,
    );
    const half = { btType: "BTMParameterString-149", parameterId: "halfSpace0", value: "left" };
    const gap = distance("12 mm", "ring", "at");
    expect(
      solve([ring, dot("at", [9, 0])], [{ ...gap, parameters: [...gap.parameters!, half] }]).why,
    ).toMatch(/halfSpace0 is neither LEFT nor RIGHT/);
  });

  it("holds what isn't a dimension, whatever it says about showing a size", () => {
    const [side] = solved(
      [line("side", [0, 0], [25, 7])],
      [fix("side.start"), tie("HORIZONTAL", { localFirst: "side", driven: true })],
    );
    expect(side!.end[1]).toBeCloseTo(0, 6);
  });

  it("measures the shortest way between two points the same with any alignment", () => {
    for (const alignment of ["ALIGNED", "ANTI_ALIGNED"])
      expect(
        solved(
          [line("side", [0, 0], [6, 8])],
          [fix("side.start"), distance("20 mm", "side.start", "side.end", { alignment })],
        )[0]!.end,
      ).toEqual(near([12, 16]));
  });

  // A signed expression can cross zero after an edit. Neither the drawn
  // side nor an absolute value may override the specified alignment.
  it("reverses the aligned direction for a negative point distance", () => {
    for (const direction of ["HORIZONTAL", "VERTICAL"]) {
      for (const alignment of ["ALIGNED", "ANTI_ALIGNED"]) {
        const signed = alignment === "ALIGNED" ? -7 : 7;
        const [side] = solved(
          [line("side", [0, 0], [3, 4])],
          [
            fix("side.start"),
            distance("3 mm - 10 mm", "side.start", "side.end", { direction, alignment }),
          ],
        );
        expect(side!.end).toEqual(near(direction === "HORIZONTAL" ? [signed, 4] : [3, signed]));
      }
    }
  });

  it("declines a negative point distance with no alignment to reverse", () => {
    const { why } = solve(
      [line("side", [0, 0], [3, 4])],
      [fix("side.start"), distance("-7 mm", "side.start", "side.end", { direction: "VERTICAL" })],
    );
    expect(why).toContain("negative VERTICAL");
  });

  it("takes a distance of zero along an axis with either alignment", () => {
    for (const alignment of ["ALIGNED", "ANTI_ALIGNED"])
      expect(
        solved(
          [line("side", [0, 0], [3, 4])],
          [
            fix("side.start"),
            distance("0 mm", "side.start", "side.end", { direction: "HORIZONTAL", alignment }),
          ],
        )[0]!.end,
      ).toEqual(near([0, 4]));
  });

  it("holds two points that are concentric in one place", () => {
    const [, second] = solved(
      [line("first", [0, 0], [20, 0]), line("second", [21, 1], [40, 9])],
      [fix("first"), tie("CONCENTRIC", { localFirst: "first.end", localSecond: "second.start" })],
    );
    expect(second!.start).toEqual(near([20, 0]));
  });
});

describe("ellipses", () => {
  it("puts a point at the end of the axis it's drawn nearest", () => {
    // 20 by 10 mm around, its long axis 30 degrees up.
    const { geometry, ...rest } = circle("oval", [0, 0], 20);
    const oval: Entity = {
      ...rest,
      geometry: {
        ...geometry,
        btType: "BTCurveGeometryEllipse-1189",
        minorRadius: 0.01,
        xDir: Math.cos(Math.PI / 6),
        yDir: 0.5,
      },
    };
    for (const [reach, angle] of [
      [20, 30],
      [10, 120],
      [20, 210],
      [10, 300],
    ] as const) {
      const [x, y] = around(reach + 1, angle + 4);
      const [side] = solved(
        [line("side", [x, y], [50, 50]), oval],
        [
          fix("oval"),
          fix("side.end"),
          tie("QUADRANT", { localFirst: "side.start", localSecond: "oval" }),
        ],
      );
      expect(side!.start).toEqual(near(around(reach, angle)));
    }
  });
});

describe("patterns", () => {
  /** A ring of circles and the pattern that ties them, with each center a thing of its own too. */
  const ring = (angles: readonly number[], open: boolean, reach = 20) => ({
    circles: angles.map((angle, i) => circle(`h${i}`, around(reach, angle), 2)),
    pattern: tie("CIRCULAR_PATTERN", {
      patterng: "2.0",
      patternc1: `${angles.length}.0`,
      openPattern: open,
      localPivot: "pivot",
      ...Object.fromEntries(
        angles.flatMap((_, i) => [
          [`localInstance0,${i}`, `h${i}`],
          [`localInstance1,${i}`, `h${i}.center`],
        ]),
      ),
    }),
  });

  it.each([1, -1])("turns copies by equal shares of a turn, counted %i way round", (way) => {
    const angles = [0, 1, 2, 3, 4].map((i) => 10 + way * 72 * i);
    const { circles, pattern } = ring(angles, false);
    const holes = solved(
      [...circles, dot("pivot", [0, 0])],
      [
        fix("pivot"),
        pattern,
        distance("30 mm", "pivot", "h0.center"),
        tie("DIAMETER", { localFirst: "h0", length: "6 mm" }),
      ],
    );
    expect(holes.map(({ center }) => center)).toEqual(angles.map((a) => near(around(30, a))));
    expect(holes.map(({ radius }) => radius)).toEqual(angles.map(() => expect.closeTo(3, 6)));
  });

  it("turns the copies of an open pattern by one angle", () => {
    const { circles, pattern } = ring([0, 20, 40, 60], true);
    // The last one comes to lie over the pivot, so three steps make a quarter turn.
    const upright = tie("VERTICAL", { localFirst: "pivot", localSecond: "h3.center" });
    const holes = solved(
      [...circles, dot("pivot", [0, 0])],
      [fix("pivot"), fix("h0"), pattern, upright],
    );
    expect(holes.map(({ center }) => center)).toEqual(
      [0, 30, 60, 90].map((a) => near(around(20, a))),
    );
  });

  it("turns lines that start at the pivot by where they end", () => {
    const [, second] = solved(
      [line("s0", [0, 0], [10, 0]), line("s1", [0, 0], around(10, 80)), dot("pivot", [0, 0])],
      [
        fix("pivot"),
        fix("s0"),
        tie("VERTICAL", { localFirst: "s1" }),
        tie("CIRCULAR_PATTERN", {
          patternc1: "2.0",
          openPattern: true,
          localPivot: "pivot",
          "localInstance0,0": "s0",
          "localInstance0,1": "s1",
        }),
      ],
    );
    expect(second!.end).toEqual(near([0, 10]));
  });

  /** Three circles 10 mm apart and the step between them, to be 15 mm. */
  const row = (instances: Readonly<Record<string, string>>, more: readonly Entity[]) =>
    [
      [...more, line("across", [0, 0], [10, 0])],
      [
        tie("HORIZONTAL", { localFirst: "across" }),
        tie("LENGTH", { localFirst: "across", length: "15 mm" }),
        tie("LINEAR_PATTERN", { localDirection1: "across", ...instances }),
      ],
    ] as const;

  it("turns arcs around the pivot by where they end", () => {
    const arc = (id: string, from: number): Entity => ({
      ...circle(id, [0, 0], 10),
      btType: "BTMSketchCurveSegment-155",
      startParam: (from * Math.PI) / 180,
      endParam: ((from + 45) * Math.PI) / 180,
    });
    const [, second] = solved(
      [arc("a0", 0), arc("a1", 80), dot("pivot", [0, 0])],
      [
        ...["pivot", "a0", "a0.start", "a0.end"].map(fix),
        tie("VERTICAL", { localFirst: "pivot", localSecond: "a1.start" }),
        tie("CIRCULAR_PATTERN", {
          patternc1: "2.0",
          openPattern: true,
          localPivot: "pivot",
          "localInstance0,0": "a0",
          "localInstance0,1": "a1",
        }),
      ],
    );
    expect(second!.start).toEqual(near([0, 10]));
    expect(second!.end).toEqual(near(around(10, 135)));
  });

  it("tells copies apart whose names run together", () => {
    const [entities, ties] = row(
      {
        "localInstance0,0,0": "a b",
        "localInstance0,1,0": "c",
        "localInstance1,0,0": "a.center",
        "localInstance1,1,0": "b c.center",
      },
      [
        circle("a b", [0, 0], 2),
        circle("c", [10, 0], 2),
        circle("a", [0, 20], 2),
        circle("b c", [10, 20], 2),
      ],
    );
    const holes = solved(entities, [fix("a b"), fix("a"), ...ties]);
    expect([holes[1]!.center, holes[3]!.center]).toEqual([near([15, 0]), near([15, 20])]);
  });

  it("stops at a pattern too big to move, and keeps one that's right as drawn", () => {
    const count = 3000;
    const points = Array.from({ length: count }, (_, i) => dot(`p${i}`, [i, 0]));
    const instances = Object.fromEntries(
      points.map(({ entityId }, i) => [`localInstance0,${i},0`, entityId]),
    );
    const pattern = tie("LINEAR_PATTERN", { localDirection1: "step", ...instances });
    const step = line("step", [0, 0], [1, 0]);
    expect(solve([...points, step], [pattern]).run.complete).toBe(true);
    const longer = tie("LENGTH", { localFirst: "step", length: "2 mm" });
    expect(solve([...points, step], [pattern, longer]).why).toMatch(/too big to search/);
  });

  it("moves a point whose curve isn't copied", () => {
    const [entities, ties] = row(
      {
        "localInstance0,0,0": "h0",
        "localInstance0,1,0": "h1",
        "localInstance0,2,0": "",
        "localInstance1,0,0": "h0.center",
        "localInstance1,1,0": "h1.center",
        "localInstance1,2,0": "h2.center",
      },
      [0, 1, 2].map((i) => circle(`h${i}`, [10 * i, 0], 2)),
    );
    const holes = solved(entities, [fix("h0"), ...ties]);
    expect(holes.slice(0, 3).map(({ center }) => center)).toEqual(
      [0, 15, 30].map((x) => near([x, 0])),
    );
  });

  it("copies an arc as that arc, and takes no full circle for one", () => {
    const arc = (id: string, x: number, [from, to]: Spot): Entity => ({
      ...circle(id, [x, 0], 5),
      btType: "BTMSketchCurveSegment-155",
      startParam: (from * Math.PI) / 180,
      endParam: (to * Math.PI) / 180,
    });
    const held = [fix("a0"), fix("a0.start"), fix("a0.end")];
    const instances = { "localInstance0,0,0": "a0", "localInstance0,1,0": "a1" };
    const [right, ties] = row(instances, [arc("a0", 0, [0, 90]), arc("a1", 10, [0, 90])]);
    const [, copy] = solved(right, [...held, ...ties]);
    expect([copy!.start, copy!.end]).toEqual([near([20, 0]), near([15, 5])]);
    // Drawn as the rest of the circle, with the same ends the other way round, it's still a copy.
    const [rest] = row(instances, [arc("a0", 0, [0, 90]), arc("a1", 10, [90, 360])]);
    const [, turned] = solved(rest, [...held, ...ties]);
    expect([turned!.start, turned!.end]).toEqual([near([20, 0]), near([15, 5])]);
    const [round] = row(instances, [arc("a0", 0, [0, 90]), circle("a1", [10, 0], 5)]);
    expect(solve(round, ties).why).toMatch(/isn't a point, line, circle or arc/);
  });

  it("keeps a polygon regular about the circle it's drawn on", () => {
    const corners = [0, 1, 2, 3, 4, 5].map((i) => around(15, 60 * i));
    const sides = corners.map((corner, i) => line(`s${i}`, corner, corners[(i + 1) % 6]!));
    const instances = sides.flatMap((_, i) =>
      ["", ".start", ".end"].map((part, thing) => [`localInstance${thing},${i}`, `s${i}${part}`]),
    );
    const built = solved(
      [...sides, circle("around", [0, 0], 15)],
      [
        fix("around.center"),
        ...sides.map((_, i) =>
          tie(
            "COINCIDENT",
            { localFirst: `s${i}.end`, localSecond: `s${(i + 1) % 6}.start` },
            `joined ${i}`,
          ),
        ),
        tie("COINCIDENT", { localFirst: "s0.start", localSecond: "around" }, "on"),
        tie("CIRCULAR_PATTERN", {
          patterng: "3.0",
          patternc1: "6.0",
          openPattern: false,
          localPivot: "around",
          ...Object.fromEntries(instances),
        }),
        tie("DIAMETER", { localFirst: "around", length: "40 mm" }),
      ],
    );
    expect(built.slice(0, 6).map(({ start }) => start)).toEqual(
      corners.map((_, i) => near(around(20, 60 * i))),
    );
  });

  it("moves copies by whole steps along two lines, one of them deleted", () => {
    const places = [0, 1, 2].flatMap((i) => [0, 1].map((j) => [i, j] as const));
    const kept = places.filter(([i, j]) => !(i === 1 && j === 1));
    const holes = solved(
      [
        ...kept.map(([i, j]) => circle(`h${i}${j}`, [10 * i, 8 * j], 2)),
        line("across", [0, 0], [10, 0]),
        line("up", [0, 0], [0, 8]),
      ],
      [
        fix("h00"),
        tie("HORIZONTAL", { localFirst: "across" }),
        tie("VERTICAL", { localFirst: "up" }),
        tie("LENGTH", { localFirst: "across", length: "15 mm" }, "wide"),
        tie("LENGTH", { localFirst: "up", length: "5 mm" }, "high"),
        tie("LINEAR_PATTERN", {
          patternc1: "3.0",
          patternc2: "2.0",
          localDirection1: "across",
          localDirection2: "up",
          ...Object.fromEntries(
            places.map(([i, j]) => [
              `localInstance0,${i},${j}`,
              i === 1 && j === 1 ? "" : `h${i}${j}`,
            ]),
          ),
        }),
      ],
    );
    expect(holes.slice(0, 5).map(({ center }) => center)).toEqual(
      kept.map(([i, j]) => near([15 * i, 5 * j])),
    );
  });

  it("stops where there would have to be other copies, and passes over a pattern of none", () => {
    const { circles, pattern } = ring([0, 90, 180, 270], false);
    const said = (constraint: Constraint) =>
      solve([...circles, dot("pivot", [0, 0])], [constraint]);
    const change = (field: string, value: string) => ({
      ...pattern,
      parameters: pattern.parameters!.map((parameter) =>
        parameter.parameterId !== field
          ? parameter
          : "expression" in parameter
            ? { ...parameter, expression: value }
            : { ...parameter, value },
      ),
    });
    expect(said(change("patternc1", "5.0")).why).toMatch(/another number of copies than are drawn/);
    expect(said(change("localInstance0,2", "gone")).why).toMatch(/a sketch pattern of gone/i);
    // Copies of something outside the sketch would stay behind when it moves.
    const [instance, ...others] = pattern.parameters!.filter(({ parameterId }) =>
      parameterId.startsWith("local"),
    );
    const away = { ...instance!, parameterId: "externalInstance0,0" };
    expect(said({ ...pattern, parameters: [away, ...others] }).why).toMatch(
      /field externalInstance0,0 is not supported/,
    );
    // Neither is told by a length, a second step or something that isn't a name.
    const wrong = (parameterId: string, parameter: object) => ({
      ...pattern,
      parameters: pattern.parameters!.map((own) =>
        own.parameterId === parameterId ? { ...own, ...parameter } : own,
      ),
    });
    expect(said(wrong("openPattern", { value: "true" })).why).toMatch(/neither true nor false/);
    expect(said(wrong("localInstance0,1", { value: 7 })).why).toMatch(/text input without text/);
    // A copy that isn't listed isn't one that was deleted.
    expect(said(wrong("localInstance0,1", { parameterId: "localInstance2,1" })).why).toMatch(
      /doesn't list every copy/,
    );
    expect(said(wrong("localInstance0,1", { parameterId: "localInstance0,01" })).why).toMatch(
      /localInstance0,01 is not supported/,
    );
    const along = { btType: "BTMParameterString-149", parameterId: "localDirection1", value: "h0" };
    expect(said({ ...pattern, parameters: [...pattern.parameters!, along] }).why).toMatch(
      /localDirection1 is not supported/,
    );
    expect(said(change("patternc1", "4 mm")).why).toMatch(/patternc1 has to be a plain number/);
    expect(said(wrong("localInstance0,1", { parameterId: "localInstance0,1,0" })).why).toMatch(
      /localInstance0,1,0 is not supported locally yet for a CIRCULAR_PATTERN/,
    );
    expect(said(wrong("localInstance0,1", flag("localInstance0,1", false))).why).toMatch(
      /localInstance0,1 has to be a name/,
    );
    const none = {
      ...pattern,
      parameters: pattern.parameters!.map((parameter) =>
        /^localInstance\d,[1-9]/.test(parameter.parameterId)
          ? { ...parameter, value: "" }
          : parameter,
      ),
    };
    expect(said(none).run.complete, said(none).why).toBe(true);
    // One more would still have to be drawn.
    const more = none.parameters.map((parameter) =>
      parameter.parameterId === "patternc1" ? { ...parameter, expression: "5.0" } : parameter,
    );
    expect(said({ ...none, parameters: more }).why).toMatch(/another number of copies/);
  });
});

describe("offsets of two curves at once", () => {
  const offset = (localSecond: string, localSecondOffset: string) =>
    tie("OFFSET", { localMaster: "base", localOffset: "wall", localSecond, localSecondOffset });
  const base = line("base", [0, 0], [20, 0]);
  const wall = line("wall", [0, 2], [20, 2]);

  it.each([
    ["outside", 7, 8],
    ["inside", 3, 2],
  ] as const)("keeps both at one distance, a circle %s", (_, drawn, expected) => {
    // Neither parallel nor around one center yet.
    const askew = line("wall", [0, 2], [20, 4]);
    const built = solved(
      [base, askew, circle("bend", [0, -20], 5), circle("round", [1, -20], drawn)],
      [fix("base"), fix("bend"), offset("bend", "round"), distance("3 mm", "wall.start", "base")],
    );
    expect(built[1]!.start[1]).toBeCloseTo(3, 6);
    expect(built[1]!.end[1]).toBeCloseTo(3, 6);
    expect(built[3]).toMatchObject({ center: near([0, -20]), radius: expect.closeTo(expected, 6) });
  });

  it("takes an original from outside the sketch", () => {
    const outside = feature("Given", "newSketch", [picks("sketchPlane", TOP)], {
      btType: "BTMSketch-151",
      entities: [line("master", [0, 0], [20, 0])],
      constraints: [],
    });
    const run = (name: string) => {
      const held = tie("OFFSET", { localOffset: name });
      const drawn = feature("Drawn", "newSketch", [picks("sketchPlane", TOP)], {
        btType: "BTMSketch-151",
        entities: [line(name, [0, 3], [30, 5])],
        constraints: [
          fix(`${name}.start`),
          {
            ...held,
            parameters: [
              ...held.parameters!,
              written(
                "externalMaster",
                'qBodyType(qCreatedBy(makeId("Given"), EntityType.EDGE), BodyType.WIRE)',
              ),
            ],
          },
        ],
      });
      const built = runtime.partStudio().rebuild({ features: [outside, drawn] });
      return { run: built, why: built.features.at(-1)!.fault?.message ?? "" };
    };
    const right = run("wall");
    expect(curvesOf(right).at(-1)!.end[1]).toBeCloseTo(3, 6);
    // The name the outside line goes by here.
    expect(run("external 0").why).toMatch(/Two things in a sketch have the name external 0/);
    // Or one of its ends does.
    expect(run("external 0.start").why).toMatch(/Two things in a sketch have the name external 0/);
  });

  it.each([
    ["onto its original", 10],
    ["across it", 6],
  ])("stops where a size would move an offset curve %s", (_, across) => {
    const { why } = solve(
      [base, wall, circle("bend", [0, -20], 5), circle("round", [0, -20], 7)],
      [
        fix("base"),
        fix("bend"),
        offset("bend", "round"),
        tie("DIAMETER", { localFirst: "round", length: `${across} mm` }),
      ],
    );
    expect(why).toMatch(/onto or across their originals/);
  });

  it("stops where one side of a constraint is said twice", () => {
    const drawn = [base, wall, line("third", [0, 9], [20, 9]), dot("m", [10, 5])];
    const said = (type: string, fields: Readonly<Record<string, string>>) =>
      solve(drawn, [tie(type, fields)]).why;
    expect(
      said("OFFSET", { localOffset: "wall", localMaster: "base", localEntity2: "third" }),
    ).toMatch(/both localEntity2 and localMaster/);
    expect(
      said("PARALLEL", { localFirst: "wall", localEntity1: "third", localSecond: "base" }),
    ).toMatch(/both localFirst and localEntity1/);
  });

  it("stops at offsets that say too little, or more than is known", () => {
    const drawn = [base, wall, circle("bend", [0, -20], 5), circle("round", [0, -20], 7)];
    const said = (fields: Readonly<Record<string, string>>) =>
      solve(drawn, [tie("OFFSET", { localMaster: "base", localOffset: "wall", ...fields })]).why;
    expect(said({ localSecond: "bend" })).toMatch(/both localSecond and localMaster/);
    expect(said({ localSecondOffset: "round" })).toMatch(/another number of originals/);
    expect(
      said({ localSecond: "bend", localSecondOffset: "round", alignment: "ANTI_ALIGNED" }),
    ).toMatch(/double offset with an alignment/);
  });

  it("stops at two that are drawn at different distances", () => {
    const { why } = solve(
      [base, wall, circle("bend", [0, -20], 5), circle("round", [0, -20], 8)],
      [offset("bend", "round")],
    );
    expect(why).toMatch(/Offsets drawn at two different distances/);
  });
});

/** LEFT is a circle's far side and RIGHT its near one; a line's says which side of it is measured. */
describe("distances to circles", () => {
  const halves = (halfSpace0: string, halfSpace1: string) => ({ halfSpace0, halfSpace1 });

  it.each([
    // The line runs along x, so its left is above it.
    ["near side", "LEFT", "RIGHT", 9, 3, 8],
    ["far side", "LEFT", "LEFT", 6, 12, 7],
    ["far side, below", "RIGHT", "LEFT", -6, 12, -7],
    ["far side over the line", "RIGHT", "LEFT", 1, 3, 2],
  ])("measures from a line to the %s", (_, side, rim, drawn, length, expected) => {
    const entities = [line("base", [0, 0], [20, 0]), circle("ring", [10, drawn], 5)];
    const size = tie("DIAMETER", { localFirst: "ring", length: "10 mm" });
    for (const gap of [
      distance(`${length} mm`, "base", "ring", halves(side, rim)),
      distance(`${length} mm`, "ring", "base", halves(rim, side)),
    ])
      expect(solved(entities, [fix("base"), size, gap])[1]!.center).toEqual(near([10, expected]));
  });

  it.each([
    // Circles of 5 and 3 mm around, the second one moved along x.
    ["RIGHT", "RIGHT", 20, 10, 18],
    ["LEFT", "LEFT", 20, 30, 22],
    ["RIGHT", "LEFT", 13, 10, 12],
    ["LEFT", "RIGHT", 9, 10, 8],
    ["LEFT", "RIGHT", 0.5, 1, 1],
  ])("measures between two circles, %s and %s, from %f mm", (first, second, drawn, length, x) => {
    const entities = [circle("one", [0, 0], 5), circle("two", [drawn, 0], 3)];
    const size = tie("DIAMETER", { localFirst: "two", length: "6 mm" });
    for (const gap of [
      distance(`${length} mm`, "one", "two", halves(first, second)),
      distance(`${length} mm`, "two", "one", halves(second, first)),
    ])
      expect(solved(entities, [fix("one"), size, gap])[1]!.center).toEqual(near([x, 0]));
  });

  it.each([
    ["LEFT", 2, 2, 3],
    ["LEFT", 6, 12, 7],
    ["RIGHT", 9, 3, 8],
    // Drawn inside, where the far side is 3 mm away.
    ["RIGHT", 2, 3, 8],
  ])("measures from a point to a circle's %s side, from %i mm", (rim, drawn, length, x) => {
    const [, side] = solved(
      [circle("ring", [0, 0], 5), line("side", [drawn, 0], [drawn, 20])],
      [fix("ring"), distance(`${length} mm`, "ring", "side.start", { halfSpace0: rim })],
    );
    expect(side!.start).toEqual(near([x, 0]));
  });

  it("measures a diameter from a centerline to the circle's far side", () => {
    // 24 mm across, so 12 mm from the centerline to the top of the circle.
    const [, ring] = solved(
      [line("base", [0, 0], [20, 0]), circle("ring", [10, 6], 5)],
      [
        fix("base"),
        tie("DIAMETER", { localFirst: "ring", length: "10 mm" }),
        tie("CENTERLINE_DIMENSION", {
          localFirst: "base",
          localSecond: "ring",
          length: "24 mm",
          ...halves("LEFT", "LEFT"),
        }),
      ],
    );
    expect(ring!.center).toEqual(near([10, 7]));
  });

  it("stops where only one of two sides is named", () => {
    const above = [line("base", [0, 0], [20, 0]), circle("ring", [10, 7], 5)];
    const twin = [circle("base", [0, 0], 5), circle("ring", [20, 0], 3)];
    for (const entities of [above, twin])
      for (const half of ["halfSpace0", "halfSpace1"])
        expect(
          solve(entities, [distance("12 mm", "base", "ring", { [half]: "LEFT" })]).why,
        ).toMatch(/names a side of only one of its two curves/);
  });

  it("measures a wall between two circles around one center", () => {
    const entities = [circle("bore", [0, 0], 5), circle("tube", [0, 0], 7)];
    const wall = (length: string, sides = halves("RIGHT", "LEFT")) =>
      distance(length, "bore", "tube", sides);
    const together = tie("CONCENTRIC", { localFirst: "bore", localSecond: "tube" });
    for (const ties of [[together], []])
      expect(solved(entities, [fix("bore"), wall("4 mm"), ...ties])[1]).toMatchObject({
        center: near([0, 0]),
        radius: expect.closeTo(9, 6),
      });
    // Held at 5 and 7 mm they'd have to part for a gap of 4, and which way isn't known.
    const { why } = solve(entities, [fix("bore"), fixedSize("tube", 14), wall("4 mm")]);
    expect(why).toMatch(/on the other side from where it's drawn/);
    expect(solve(entities, [wall("4 mm", {} as never)]).why).toMatch(/sides of its circles/);
  });
  const fixedSize = (name: string, across: number) =>
    tie("DIAMETER", { localFirst: name, length: `${across} mm` }, `size ${name}`);
});
