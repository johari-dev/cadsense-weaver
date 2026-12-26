import { OnshapeFeature } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { obviousConstraints, withObviousConstraints } from "./obviousConstraints.ts";

// Failures these guard against: something moves, because a constraint is not quite true as drawn or many small
// errors add up; the sketch is over-determined, by a ring of joined ends, or a line that is level because of
// others already; a curve is joined to itself; a sketch with constraints of its own is touched; ids clash.

const decode = Schema.decodeUnknownSync(OnshapeFeature);
type Point = readonly [number, number];
const line = (entityId: string, [x, y]: Point, [toX, toY]: Point) => {
  const length = Math.hypot(toX - x, toY - y);
  return {
    btType: "BTMSketchCurveSegment-155",
    entityId,
    startParam: 0,
    endParam: length,
    geometry: {
      btType: "BTCurveGeometryLine-117",
      pntX: x,
      pntY: y,
      dirX: (toX - x) / length,
      dirY: (toY - y) / length,
    },
  };
};
/** Half a circle around a center, from its right to its left. */
const arc = (entityId: string, [xCenter, yCenter]: Point, radius: number) => ({
  btType: "BTMSketchCurveSegment-155",
  entityId,
  startParam: 0,
  endParam: Math.PI,
  geometry: { btType: "BTCurveGeometryCircle-115", xCenter, yCenter, radius, xDir: 1, yDir: 0 },
});
const sketch = (entities: ReadonlyArray<object>, constraints: ReadonlyArray<object> = []) =>
  decode({ featureId: "s", featureType: "newSketch", name: "Sketch", entities, constraints });
const shown = (feature: OnshapeFeature) =>
  obviousConstraints(feature).map(({ kind, of }) => `${kind} ${of.join(" ")}`);
const rectangle = (w = 0.06, h = 0.04) => [
  line("bottom", [0, 0], [w, 0]),
  line("right", [w, 0], [w, h]),
  line("top", [w, h], [0, h]),
  line("left", [0, h], [0, 0]),
];

/** Whether none of these follows from the others: as equations over the ends of all curves, their rank is full. */
const areIndependent = (feature: OnshapeFeature) => {
  const columns = new Map<string, number>();
  const at = (name: string) => {
    if (!columns.has(name)) columns.set(name, columns.size);
    return columns.get(name)!;
  };
  const equations = obviousConstraints(feature).flatMap(({ kind, of: [first = "", second = ""] }) =>
    kind === "COINCIDENT"
      ? ["x", "y"].map((axis) => [at(`${first} ${axis}`), at(`${second} ${axis}`)])
      : [["start", "end"].map((end) => at(`${first}.${end} ${kind === "HORIZONTAL" ? "y" : "x"}`))],
  );
  // Each says that two numbers are equal, so they are independent exactly when they form no ring.
  const parent = Array.from({ length: columns.size }, (_, index) => index);
  const root = (index: number): number => (parent[index] === index ? index : root(parent[index]!));
  return equations.every(([a = 0, b = 0]) => {
    const [one, other] = [root(a), root(b)];
    parent[one] = other;
    return one !== other;
  });
};

describe("constraints a sketch shows by itself", () => {
  it("holds a rectangle together, and leaves its place, width and height to change", () => {
    const feature = sketch(rectangle());
    expect(shown(feature)).toEqual([
      "COINCIDENT bottom.end right.start",
      "COINCIDENT right.end top.start",
      "COINCIDENT top.end left.start",
      "COINCIDENT bottom.start left.end",
      "HORIZONTAL bottom",
      "VERTICAL right",
      "HORIZONTAL top",
      "VERTICAL left",
    ]);
    expect(areIndependent(feature)).toBe(true);
  });

  it("joins an arc and a slanted line, and calls neither level", () => {
    const slot = [arc("round", [0, 0], 0.01), line("slant", [-0.01, 0], [0.01, 0.000001])];
    expect(shown(sketch(slot))).toEqual(["COINCIDENT round.end slant.start"]);
    const closed = sketch([arc("round", [0, 0], 0.01), line("flat", [-0.01, 0], [0.01, 0])]);
    expect(shown(closed)).toEqual([
      "COINCIDENT round.end flat.start",
      "COINCIDENT round.start flat.end",
      "HORIZONTAL flat",
    ]);
    expect(areIndependent(closed)).toBe(true);
  });

  it("joins three ends in a row, and a second line on top of the first is not level again", () => {
    const feature = sketch([
      line("a", [0, 0], [0.01, 0]),
      line("b", [0.01, 0], [0.02, 0]),
      line("c", [0.01, 0], [0.01, 0.01]),
      line("whole", [0, 0], [0.02, 0]),
    ]);
    const all = shown(feature);
    expect(all.filter((one) => one.startsWith("COINCIDENT"))).toHaveLength(4);
    expect(all.filter((one) => one.startsWith("HORIZONTAL"))).toEqual([
      "HORIZONTAL a",
      "HORIZONTAL b",
    ]);
    expect(areIndependent(feature)).toBe(true);
  });

  it("leaves alone what is only nearly so, also when small errors would add up", () => {
    const near = [line("a", [0, 0], [0.01, 2e-8]), line("b", [0.01, 5e-8], [0.02, 0.01])];
    expect(shown(sketch(near))).toEqual([]);
    // Each step is within the tolerance, all of them together are not.
    const stairs = Array.from({ length: 6 }, (_, at) =>
      line(`step${at}`, [at * 0.01, at * 4e-9], [(at + 1) * 0.01, (at + 1) * 4e-9]),
    );
    const level = shown(sketch(stairs)).filter((one) => one.startsWith("HORIZONTAL"));
    expect(level.length).toBeGreaterThan(0);
    expect(level.length).toBeLessThan(stairs.length);
  });

  it("never joins a curve to itself, and gives a point no direction", () => {
    const feature = sketch([
      { ...arc("ring", [0, 0], 0.01), endParam: 2 * Math.PI },
      line("dot", [0.05, 0], [0.050000001, 0]),
    ]);
    expect(shown(feature)).toEqual([]);
  });

  it("does not touch a sketch with constraints, with names of its own, or with none to add", () => {
    const own = { btType: "BTMSketchConstraint-2", entityId: "mine", constraintType: "HORIZONTAL" };
    const named = rectangle().map((one) => ({ ...one, startPointId: `${one.entityId}-a` }));
    for (const feature of [sketch(rectangle(), [own]), sketch(named), sketch([])])
      expect(withObviousConstraints(feature)).toBe(feature);
  });

  it("writes them as Onshape does, under ids that nothing else has", () => {
    const feature = withObviousConstraints(
      sketch([line("held1", [0, 0], [0.01, 0]), line("b", [0.01, 0], [0.01, 0.01])]),
    );
    expect(feature.constraints).toEqual([
      {
        btType: "BTMSketchConstraint-2",
        entityId: "held_1",
        constraintType: "COINCIDENT",
        parameters: [
          { btType: "BTMParameterString-149", parameterId: "localFirst", value: "held1.end" },
          { btType: "BTMParameterString-149", parameterId: "localSecond", value: "b.start" },
        ],
      },
      {
        btType: "BTMSketchConstraint-2",
        entityId: "held_2",
        constraintType: "HORIZONTAL",
        parameters: [
          { btType: "BTMParameterString-149", parameterId: "localFirst", value: "held1" },
        ],
      },
      {
        btType: "BTMSketchConstraint-2",
        entityId: "held_3",
        constraintType: "VERTICAL",
        parameters: [{ btType: "BTMParameterString-149", parameterId: "localFirst", value: "b" }],
      },
    ]);
    expect(feature.entities).toMatchObject([
      { startPointId: "held1.start", endPointId: "held1.end" },
      { startPointId: "b.start", endPointId: "b.end" },
    ]);
  });
});
