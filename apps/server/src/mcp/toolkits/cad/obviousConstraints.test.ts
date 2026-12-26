import { OnshapeFeature } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  obviousConstraints,
  withObviousConstraints,
  withoutOutdated,
} from "./obviousConstraints.ts";

// Failures these guard against: something moves, also by small errors that add up; a constraint follows from others;
// a curve is joined to itself, or a whole circle is given ends; a sketch with constraints is touched; one name means
// two things; something malformed throws or is overwritten; a sketch drawn differently later is pulled back.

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

/** How far apart the two furthest ends are that are made one, or whose heights and widths are, in meters. */
const largestMove = (entities: ReadonlyArray<ReturnType<typeof line>>) => {
  const at = new Map(
    entities.flatMap(({ entityId, endParam, geometry: { pntX, pntY, dirX, dirY } }) => [
      [`${entityId}.start`, [pntX, pntY] as const],
      [`${entityId}.end`, [pntX + endParam * dirX, pntY + endParam * dirY] as const],
    ]),
  );
  const spans = [0, 1].map((axis) => {
    const groups = new Map([...at.keys()].map((name) => [name, new Set([name])]));
    for (const { kind, of } of obviousConstraints(sketch(entities))) {
      if (kind !== "COINCIDENT" && (kind === "HORIZONTAL") !== (axis === 1)) continue;
      const [one = "", other = ""] = of.length === 2 ? of : [`${of[0]}.start`, `${of[0]}.end`];
      const both = new Set([...groups.get(one)!, ...groups.get(other)!]);
      for (const name of both) groups.set(name, both);
    }
    return new Map(
      [...groups].map(([name, group]) => {
        const values = [...group].map((member) => at.get(member)![axis]!);
        return [name, Math.max(...values) - Math.min(...values)];
      }),
    );
  });
  return Math.max(
    ...[...at.keys()].map((name) => Math.hypot(...spans.map((one) => one.get(name)!))),
  );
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
    // Lines as Onshape writes them have no center, and say so.
    const written = rectangle().map((one) => ({ ...one, centerId: "" }));
    expect(shown(sketch(written))).toEqual(shown(feature));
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
    // Right and up at once: at a corner, and by a level and an upright line that share one.
    const off = 9.9e-9;
    const corner = [
      line("a", [0, 0], [0.01, 0.01]),
      ...[1, 2, 3].map((at) => line(`b${at}`, [off, off], [-0.01 * at, 0.01])),
    ];
    const cross = [
      line("h", [0, 0], [0.01, off]),
      line("v", [0, 0], [off, 0.01]),
      ...[1, 2, 3, 4, 5].flatMap((at) => [
        line(`h${at}`, [0.01, off], [0.02, at * 0.001]),
        line(`v${at}`, [off, 0.01], [at * 0.001, 0.02]),
      ]),
    ];
    for (const entities of [stairs, corner, cross])
      expect(largestMove(entities)).toBeLessThanOrEqual(1e-8);
  });

  it("never joins a curve to itself, and gives a point no direction", () => {
    const feature = sketch([
      { ...arc("ring", [0, 0], 0.01), endParam: 2 * Math.PI },
      // Nor does one that is whole by its kind have an end that the line could meet.
      {
        ...arc("whole", [-0.02, 0], 0.01),
        btType: "BTMSketchCurve-4",
        endParam: 2 * Math.PI,
      },
      line("out", [-0.01, 0], [0.01, 0.01]),
      { btType: "BTMSketchPoint-158", entityId: "point", x: 0.01, y: 0.01 },
      line("dot", [0.05, 0], [0.050000001, 0]),
    ]);
    expect(shown(feature)).toEqual([]);
  });

  it("does not touch a sketch with constraints, with names of its own, or with none to add", () => {
    const own = { btType: "BTMSketchConstraint-2", entityId: "mine", constraintType: "HORIZONTAL" };
    const named = rectangle().map((one) => ({ ...one, startPointId: `${one.entityId}-a` }));
    const endNamed = rectangle().map((one) => ({ ...one, endPointId: `${one.entityId}-b` }));
    for (const feature of [
      sketch(rectangle(), [own]),
      sketch(named),
      sketch(endNamed),
      sketch([]),
      // A name for two things, and things without a proper one.
      sketch([...rectangle(), line("bottom.end", [0.02, 0.03], [0.03, 0.03])]),
      sketch([...rectangle(), line("bottom", [0.02, 0.03], [0.03, 0.03])]),
      sketch([...rectangle(), { btType: "BTMSketchCurveSegment-155" }]),
      sketch([...rectangle(), { entityId: { toString: null } }]),
      decode({ ...sketch(rectangle()), constraints: { entityId: "mine", constraintType: "FIX" } }),
    ])
      expect(withObviousConstraints(feature)).toBe(feature);
  });

  it("takes back only its own when a sketch is drawn differently later", () => {
    const own = { btType: "BTMSketchConstraint-2", entityId: "mine", constraintType: "LENGTH" };
    const held = withObviousConstraints(sketch(rectangle()));
    const constraints = [...(held.constraints as ReadonlyArray<object>), own];
    const before = decode({ ...held, constraints });
    expect(withoutOutdated(before, decode({ ...before, name: "New" })).constraints).toEqual(
      constraints,
    );
    const redrawn = decode({ ...before, entities: [line("bottom", [0, 0], [0.06, 0.01])] });
    expect(withoutOutdated(before, redrawn).constraints).toEqual([own]);
  });

  it("writes them as Onshape does, under ids that nothing else has", () => {
    const feature = withObviousConstraints(
      sketch([
        line("held1", [0, 0], [0.01, 0]),
        line("b", [0.01, 0], [0.01, 0.01]),
        {
          btType: "BTMSketchCurve-4",
          entityId: "hole",
          centerId: "held_1",
          geometry: { ...arc("hole", [0.005, 0.005], 0.001).geometry },
        },
      ]),
    );
    expect(feature.constraints).toEqual([
      {
        btType: "BTMSketchConstraint-2",
        entityId: "held__1",
        constraintType: "COINCIDENT",
        parameters: [
          { btType: "BTMParameterString-149", parameterId: "localFirst", value: "held1.end" },
          { btType: "BTMParameterString-149", parameterId: "localSecond", value: "b.start" },
        ],
      },
      {
        btType: "BTMSketchConstraint-2",
        entityId: "held__2",
        constraintType: "HORIZONTAL",
        parameters: [
          { btType: "BTMParameterString-149", parameterId: "localFirst", value: "held1" },
        ],
      },
      {
        btType: "BTMSketchConstraint-2",
        entityId: "held__3",
        constraintType: "VERTICAL",
        parameters: [{ btType: "BTMParameterString-149", parameterId: "localFirst", value: "b" }],
      },
    ]);
    expect(feature.entities).toMatchObject([
      { startPointId: "held1.start", endPointId: "held1.end" },
      { startPointId: "b.start", endPointId: "b.end" },
      { entityId: "hole", centerId: "held_1" },
    ]);
  });
});
