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
    // Each with the one before it, and not all with the first.
    expect(all.filter((one) => one.startsWith("COINCIDENT"))).toEqual([
      "COINCIDENT a.end b.start",
      "COINCIDENT b.start c.start",
      "COINCIDENT a.start whole.start",
      "COINCIDENT b.end whole.end",
    ]);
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

  it("joins an arc only where it ends exactly, because its center moves further than its ends", () => {
    const [x, y] = [0.01 * Math.cos(0.3), 0.01 * Math.sin(0.3)];
    const bow = (off: number) => [
      { ...arc("bow", [0, 0], 0.01), startParam: -0.3, endParam: 0.3 },
      line("low", [x - off, -y], [0.02, -0.01]),
      line("up", [x + off, y], [0.02, 0.01]),
    ];
    expect(shown(sketch(bow(7e-9)))).toEqual([]);
    expect(shown(sketch(bow(0)))).toEqual([
      "COINCIDENT bow.start low.start",
      "COINCIDENT bow.end up.start",
    ]);
    // Nor by a line that would pull its end level with one further off.
    const pulled = [
      ...bow(0),
      line("side", [0.02, 0.01], [0.03, 0.01]),
      line("flat", [-0.01, y + 5e-9], [x, y]),
    ];
    expect(shown(sketch(pulled)).filter((one) => one.startsWith("HORIZONTAL"))).toEqual([
      "HORIZONTAL side",
    ]);
  });

  it("leaves whole circles, points and curves with hardly a length as they are", () => {
    const bent = arc("bent", [0, 0.01], 0.01);
    const alone = [
      { ...arc("ring", [0, 0], 0.01), endParam: 2 * Math.PI },
      { ...arc("whole", [-0.02, 0], 0.01), btType: "BTMSketchCurve-4", endParam: 2 * Math.PI },
      // So flat that its center could be anywhere, and one whose rounded direction puts its ends off its circle.
      { ...arc("flat", [-0.99, 0], 1), endParam: 1e-4 },
      { ...bent, geometry: { ...bent.geometry, xDir: 1.0000001 } },
      { ...line("other", [0.01, 0.01], [0.02, 0.01]), btType: "BTMSketchCurve-4" },
      line("dot", [0.01, 0.01], [0.0100009, 0.01]),
      { btType: "BTMSketchPoint-158", entityId: "point", x: 0.01, y: 0.01 },
    ];
    // It meets each of them.
    const out = line("out", [0.01, 0], [0.01, 0.01]);
    const feature = withObviousConstraints(sketch([...alone, out]));
    expect(shown(sketch([...alone, out]))).toEqual(["VERTICAL out"]);
    expect(feature.entities).toEqual([
      ...alone,
      { ...out, startPointId: "out.start", endPointId: "out.end" },
    ]);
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
      sketch([...rectangle(), line("heldByWeaver1", [0.02, 0.03], [0.03, 0.03])]),
      sketch([...rectangle(), line("bottom", [0.02, 0.03], [0.03, 0.03])]),
      sketch([
        { ...arc("round", [0, 0], 0.01), centerId: "round.start" },
        line("a", [0.01, 0], [0.02, 0]),
      ]),
      sketch([...rectangle(), { btType: "BTMSketchCurveSegment-155" }]),
      sketch([...rectangle(), { entityId: { toString: null } }]),
      decode({ ...sketch(rectangle()), constraints: { entityId: "mine", constraintType: "FIX" } }),
    ])
      expect(withObviousConstraints(feature)).toBe(feature);
  });

  it("takes back only its own that the new drawing no longer shows", () => {
    const own = (entityId: string, constraintType: string) => ({
      btType: "BTMSketchConstraint-2",
      entityId,
      constraintType,
      parameters: [
        { btType: "BTMParameterString-149", parameterId: "localFirst", value: "bottom" },
      ],
    });
    const added = withObviousConstraints(sketch(rectangle())).constraints as ReadonlyArray<object>;
    // Two that somebody else wrote, one of them just like Weaver.
    const constraints = [...added, own("mine", "LENGTH"), own("held1", "HORIZONTAL")];
    const before = sketch(rectangle(), constraints);
    const change = (entities: ReadonlyArray<object>, next = constraints) => {
      const after = sketch(entities, next);
      const left = withoutOutdated(before, after);
      return left === after ? "all" : left.constraints;
    };
    expect(change(rectangle())).toBe("all");
    expect(
      change(rectangle().map((one) => ({ ...one, nodeId: "new", isConstruction: true }))),
    ).toBe("all");
    expect(change([...rectangle(), arc("round", [0.03, 0.02], 0.005)])).toBe("all");
    expect(change(rectangle(0.08))).toBe("all");
    expect(change(rectangle(0.08).toReversed())).toBe("all");
    // The bottom rises to the right, so it is neither level nor does it meet the right side.
    const [, ...rest] = rectangle();
    const [, startsAtLeft, isLevel] = [added[0], added[3], added[4]];
    expect(change([line("bottom", [0, 0], [0.06, 0.01]), ...rest])).toEqual(
      constraints.filter((one) => one !== added[0] && one !== isLevel),
    );
    expect(startsAtLeft).toMatchObject({ constraintType: "COINCIDENT" });
    // The bottom becomes an arc, whose ends are level because of a new line between them.
    const bow = arc("bottom", [0.03, 0], 0.03);
    const chord = line("chord", [0.06, 0], [0, 0]);
    expect(change([bow, ...rest, chord])).not.toContain(isLevel);
    // One that was changed belongs to who changed it.
    const changed = { ...isLevel, constraintType: "PARALLEL" };
    expect(change([line("bottom", [0, 0], [0.06, 0.01])], [changed])).toBe("all");
  });

  it("writes them as Onshape does, under ids that say who added them", () => {
    const feature = withObviousConstraints(
      sketch([line("a", [0, 0], [0.01, 0]), line("b", [0.01, 0], [0.01, 0.01])]),
    );
    expect(feature.constraints).toEqual([
      {
        btType: "BTMSketchConstraint-2",
        entityId: "heldByWeaver1",
        constraintType: "COINCIDENT",
        parameters: [
          { btType: "BTMParameterString-149", parameterId: "localFirst", value: "a.end" },
          { btType: "BTMParameterString-149", parameterId: "localSecond", value: "b.start" },
        ],
      },
      {
        btType: "BTMSketchConstraint-2",
        entityId: "heldByWeaver2",
        constraintType: "HORIZONTAL",
        parameters: [{ btType: "BTMParameterString-149", parameterId: "localFirst", value: "a" }],
      },
      {
        btType: "BTMSketchConstraint-2",
        entityId: "heldByWeaver3",
        constraintType: "VERTICAL",
        parameters: [{ btType: "BTMParameterString-149", parameterId: "localFirst", value: "b" }],
      },
    ]);
    expect(feature.entities).toMatchObject([
      { startPointId: "a.start", endPointId: "a.end" },
      { startPointId: "b.start", endPointId: "b.end" },
    ]);
  });
});
