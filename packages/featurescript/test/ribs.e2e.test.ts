import { describe, expect, it, vi } from "vite-plus/test";
import type { FeatureJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { untag } from "../src/runtime/Value.ts";
import { amount, choice, circle, feature, flag, line, regionsOf, written } from "./featureJson.ts";
import { solidVolumes } from "./partStudio.ts";
import cover from "./recorded/ribbed-cover.json" with { type: "json" };

/**
 * Plates lightened with ribs and round bosses, and the rounded corners of their pockets.
 *
 * Ways this goes wrong: a corner between two round walls isn't built, though it fits; it's built, but
 * not as the exact round, because the kernel's tolerances are too loose for meters; a plate stops at
 * one corner among hundreds; rounds that can't fit pass, or stop without saying where.
 */
const runtime = await FeatureScriptRuntime.withGeometry();
const rebuild = (features: readonly FeatureJson[]) => {
  const run = runtime.partStudio().rebuild({ features });
  const last = run.features.at(-1)!;
  return { run, why: last.fault?.message ?? last.statusEnum ?? "", volumes: solidVolumes(run) };
};

type Point = readonly [number, number];
const TOP = 'qCreatedBy(makeId("Top"), EntityType.FACE)';
const sketch = (id: string, entities: NonNullable<FeatureJson["entities"]>) =>
  feature(id, "newSketch", [written("sketchPlane", TOP)], {
    btType: "BTMSketch-151",
    entities,
    constraints: [],
  });
const extrude = (id: string, operation: "NEW" | "REMOVE", depth: string) =>
  feature(id, "extrude", [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", operation),
    regionsOf(`${id}_sketch`),
    choice("endBound", "BoundingType", "BLIND"),
    flag("oppositeDirection", false),
    amount("depth", depth),
    ...(operation === "REMOVE" ? [flag("defaultScope", true)] : []),
  ]);
const outline = (corners: readonly Point[]) =>
  corners.map((corner, i) => line(`l${i}`, [...corner], [...corners[(i + 1) % corners.length]!]));
const rounded = (radius: string, edges: string) =>
  feature("Round", "fillet", [written("entities", edges), amount("radius", radius)]);
const upright =
  'qParallelEdges(qOwnedByBody(qCreatedBy(makeId("Block"), EntityType.BODY), EntityType.EDGE), vector(0, 0, 1))';

/**
 * The area a round of radius `r` takes off the corner between two circles that stand outside the
 * material: what lies between the corner, both circles and the round's own circle, which touches both.
 */
function between(a: Point, ra: number, b: Point, rb: number, r: number, corner: Point): number {
  const away = (p: Point, q: Point) => Math.hypot(p[0] - q[0], p[1] - q[1]);
  const d = away(a, b);
  const reach = (p: number, q: number) => (d * d + p * p - q * q) / (2 * d);
  const x = reach(ra + r, rb + r);
  const h = Math.sqrt((ra + r) ** 2 - x * x);
  const [ux, uy] = [(b[0] - a[0]) / d, (b[1] - a[1]) / d];
  // On the corner's side of the line between the centers.
  const side = Math.sign(ux * (corner[1] - a[1]) - uy * (corner[0] - a[0]));
  const middle: Point = [a[0] + ux * x - side * uy * h, a[1] + uy * x + side * ux * h];
  const angle = (at: Point, p: Point, q: Point) => {
    const turn = Math.atan2(p[1] - at[1], p[0] - at[0]) - Math.atan2(q[1] - at[1], q[0] - at[0]);
    return Math.abs(turn - 2 * Math.PI * Math.round(turn / (2 * Math.PI)));
  };
  const triangle = (p: Point) => (d * Math.abs(ux * (p[1] - a[1]) - uy * (p[0] - a[0]))) / 2;
  return (
    triangle(middle) -
    triangle(corner) -
    (angle(a, corner, middle) * ra ** 2) / 2 -
    (angle(b, corner, middle) * rb ** 2) / 2 -
    (angle(middle, a, b) * r ** 2) / 2
  );
}

let asked = 0;
/** What `body` gives for a rebuild's context, read as strictly as a feature's pick. */
const ask = (run: ReturnType<typeof rebuild>["run"], body: string) => {
  const module = runtime.load(
    `ribs/${asked++}.fs`,
    `FeatureScript 3095;\nimport(path : "onshape/std/geometry.fs", version : "3095.0");\nexport const it = function(context is Context) { return ${body}; };\n`,
  );
  const it = runtime.interpreter.topLevelValue(module, "it");
  return Number(untag(runtime.interpreter.callFunction(it, [run.context])));
};
const found = (run: ReturnType<typeof rebuild>["run"], query: string) =>
  ask(
    run,
    `size(evaluateQuery(context, mergeMaps(${query}, { "replayedPick" : "asked 1" }) as Query))`,
  );
const edgeLength = (run: ReturnType<typeof rebuild>["run"], edges: string) =>
  ask(run, `evLength(context, { "entities" : ${edges} }) / millimeter`);
const surfaceRadius = (run: ReturnType<typeof rebuild>["run"], face: string) =>
  ask(run, `evSurfaceDefinition(context, { "face" : ${face} }).radius / millimeter`);

describe("ribbed plates", () => {
  // A smooth join creates no round. A strict attempt that requires a round for
  // every pick wastes a build, but rejecting the entire selection would also
  // lose the two real corners. The ordinary fallback must still round those.
  it("builds only the fallback for a mix of smooth joins and sharp corners", () => {
    const block = [
      sketch("Block_sketch", [
        line("bottom", [0, 0], [20, 0]),
        {
          ...circle("end", [20, 5], 5),
          btType: "BTMSketchCurveSegment-155",
          startParam: -Math.PI / 2,
          endParam: Math.PI / 2,
        },
        line("top", [20, 10], [0, 10]),
        line("left", [0, 10], [0, 0]),
      ]),
      extrude("Block", "NEW", "6 mm"),
    ];
    const { run } = rebuild(block);
    expect(found(run, upright)).toBe(4);
    const build = vi.spyOn(run.oc!.BRepFilletAPI_MakeFillet.prototype, "Shape");
    try {
      const result = rebuild([...block, rounded("2 mm", upright)]);
      expect(result.why).toBe("");
      expect(found(result.run, 'qCreatedBy(makeId("Round"), EntityType.FACE)')).toBe(2);
      expect(result.volumes[0]).toBeCloseTo((200 + 12.5 * Math.PI - 2 * (4 - Math.PI)) * 6, 6);
      expect(build).toHaveBeenCalledTimes(1);
    } finally {
      build.mockRestore();
    }
  });

  it("rounds the corner between two bosses exactly", () => {
    // A block with two bosses standing in it, as in a pocket: one corner is left between them.
    const bosses: readonly (readonly [Point, number, Point, number])[] = [
      [[0, 0], 17, [14.2, -18.4], 12],
      [[0, 0], 17, [-2.57, 19.99], 6.39],
      [[0, 0], 29, [35.87, 9.84], 18.2],
      [[0, 0], 7.45, [-20.89, 20.61], 29.24],
      [[0, 0], 20.54, [2.36, 20.33], 9.85],
    ];
    for (const [a, ra, b, rb] of bosses)
      for (const r of [1, 1.6, 2.5]) {
        const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const x = (d * d + ra * ra - rb * rb) / (2 * d);
        const h = Math.sqrt(ra * ra - x * x);
        const [ux, uy] = [(b[0] - a[0]) / d, (b[1] - a[1]) / d];
        // The corner to the right of the way from one boss to the other, and a block just around it.
        const corner: Point = [a[0] + ux * x + uy * h, a[1] + uy * x - ux * h];
        const [ox, oy] = [uy, -ux];
        const reach = 6 * r;
        const at = (out: number, along: number): Point => [
          corner[0] + ox * out + ux * along,
          corner[1] + oy * out + uy * along,
        ];
        const features = [
          sketch(
            "Block_sketch",
            outline([at(-r, -reach), at(-r, reach), at(reach, reach), at(reach, -reach)]),
          ),
          extrude("Block", "NEW", "6 mm"),
          sketch("Bosses_sketch", [circle("a", [...a], ra), circle("b", [...b], rb)]),
          extrude("Bosses", "REMOVE", "6 mm"),
        ];
        const sharp = rebuild(features);
        expect(sharp.why).toBe("");
        const where = `${ra} and ${rb}, ${r}`;
        const edge = `qContainsPoint(${upright}, vector(${corner[0]}, ${corner[1]}, 3) * millimeter)`;
        const round = rebuild([...features, rounded(`${r} mm`, edge)]);
        expect(round.why, where).toBe("");
        // A pick by shape finds the round as the cylinder it is, by its axis's way and radius too.
        const made = 'qCreatedBy(makeId("Round"), EntityType.FACE)';
        for (const pick of [
          `qGeometry(${made}, GeometryType.CYLINDER)`,
          `qFacesParallelToDirection(${made}, vector(0, 0, 1))`,
        ])
          expect(found(round.run, pick), where).toBe(1);
        expect(surfaceRadius(round.run, made), where).toBeCloseTo(r, 9);
        const taken = sharp.volumes[0]! - round.volumes[0]!;
        expect(taken / 6, where).toBeCloseTo(between(a, ra, b, rb, r, corner), 7);
        // Its edges are what they'd be along any other wall: two lines and two arcs.
        const rim = `qAdjacent(${made}, AdjacencyType.EDGE, EntityType.EDGE)`;
        expect(found(round.run, `qGeometry(${rim}, GeometryType.ARC)`), where).toBe(2);
        expect(found(round.run, `qParallelEdges(${rim}, vector(0, 0, 1))`), where).toBe(2);
      }
  });

  it("rounds every corner of a cover's pockets, at the bosses too", () => {
    // Drawn by an agent. 20 pockets between ribs on a triangle grid and 19 bosses.
    const { features } = cover as unknown as { readonly features: readonly FeatureJson[] };
    const { run, why, volumes } = rebuild(features);
    expect(why).toBe("");
    expect(run.features).toHaveLength(features.length);
    const sharp = rebuild(features.slice(0, -1));
    const pockets = (of: typeof run) =>
      new Set(
        [...of.geometry!.entities.values()]
          .filter((e) => e.type === "BODY" && e.bodyType === "SOLID" && e.createdBy[0] !== "apC")
          .map((e) => e.id),
      );
    const inPockets = (of: typeof run, type: "EDGE" | "FACE") => {
      const ids = pockets(of);
      return [...of.geometry!.entities.values()].filter((e) => e.type === type && ids.has(e.body));
    };
    const corners = inPockets(sharp.run, "EDGE").filter(({ shape }) => {
      const curve = new sharp.run.oc!.BRepAdaptor_Curve(sharp.run.oc!.TopoDS.Edge(shape));
      const along = curve.EvalD1(curve.FirstParameter()).D1;
      return Math.abs(along.X()) > 0.999 * along.Magnitude();
    });
    // Every corner became one more wall, but for two inside corners, which the draft doesn't pick.
    expect(corners).toHaveLength(103);
    expect(inPockets(run, "FACE")).toHaveLength(inPockets(sharp.run, "FACE").length + 101);
    expect(volumes.length).toBe(sharp.volumes.length);
    volumes.forEach((volume, i) => expect(volume).toBeLessThanOrEqual(sharp.volumes[i]!));
  });

  it("rounds the corner between two bosses whatever else is there", () => {
    const made = 'qCreatedBy(makeId("Round"), EntityType.FACE)';
    const at = (x: number, y: number, z: number, type = "EDGE") =>
      `qContainsPoint(qEverything(EntityType.${type}), vector(${x}, ${y}, ${z}) * millimeter)`;
    const boss = (id: string, x: number, depth: string) => [
      sketch(`${id}_sketch`, [circle("c", [x, 0], 10)]),
      extrude(id, "NEW", depth),
    ];
    const joined = (depth: string) => [
      ...boss("Block", -8, "6 mm"),
      ...boss("Other", 8, depth),
      feature("Join", "booleanBodies", [
        choice("operationType", "BooleanOperationType", "UNION"),
        written(
          "tools",
          'qCreatedBy(makeId("Block"), EntityType.BODY)',
          'qCreatedBy(makeId("Other"), EntityType.BODY)',
        ),
      ]),
    ];
    // A lower boss: where its top meets the higher one is still the join's edge afterwards.
    const stepped = rebuild([...joined("4 mm"), rounded("1 mm", at(0, 6, 2))]);
    expect(stepped.why).toBe("");
    const joint = 'qCreatedBy(makeId("Join"), EntityType.EDGE)';
    expect(found(stepped.run, joint)).toBe(2);
    // It's as long whichever side is rounded: no seam of the higher boss ends it early. An arc of
    // 2 x asin(6 / 10) at 10 mm, less the 1 mm round's end, and the 4 mm corner that's left.
    const lengths = [6, -6].map((y) =>
      edgeLength(rebuild([...joined("4 mm"), rounded("1 mm", at(0, y, 2))]).run, joint),
    );
    expect(lengths[0]).toBeCloseTo(lengths[1]!, 6);
    // A corner cut off and one filled in the same fillet, and the rest of the edges still there.
    const notched = [
      ...joined("4 mm"),
      sketch("Notch_sketch", [circle("c", [17, 0], 4)]),
      extrude("Notch", "REMOVE", "6 mm"),
    ];
    const x = (9 ** 2 + 10 ** 2 - 4 ** 2) / 18;
    const edge = at(8 + x, Math.sqrt(100 - x ** 2), 2);
    const apart = rebuild([
      ...notched,
      rounded("0.5 mm", at(0, 6, 2)),
      { ...rounded("0.5 mm", edge), featureId: "Second", name: "Second" },
    ]);
    const together = rebuild([...notched, rounded("0.5 mm", `qUnion([${at(0, 6, 2)}, ${edge}])`)]);
    expect([apart.why, together.why]).toEqual(["", ""]);
    expect(together.volumes[0]).toBeCloseTo(apart.volumes[0]!, 6);
    expect(edgeLength(together.run, joint)).toBeCloseTo(edgeLength(apart.run, joint), 6);
    // A lower boss taken away instead: its rim would come in two pieces, so this one stops.
    const taken = [
      ...boss("Block", -8, "6 mm"),
      ...boss("Other", 8, "4 mm"),
      feature("Join", "booleanBodies", [
        choice("operationType", "BooleanOperationType", "SUBTRACTION"),
        written("tools", 'qCreatedBy(makeId("Other"), EntityType.BODY)'),
        written("targets", 'qCreatedBy(makeId("Block"), EntityType.BODY)'),
        flag("keepTools", false),
      ]),
    ];
    const both = `qUnion([${at(0, 6, 2)}, ${at(0, -6, 2)}])`;
    expect(rebuild(taken).why).toBe("");
    expect(rebuild([...taken, rounded("1 mm", both)]).why).not.toBe("");
    // A thin ring behind the corner: the bore is 1 mm from the wall.
    const bored = [
      ...joined("6 mm"),
      sketch("Bore_sketch", [circle("c", [-8, 0], 9)]),
      extrude("Bore", "REMOVE", "6 mm"),
    ];
    const ring = rebuild([...bored, rounded("2.5 mm", at(0, 6, 2))]);
    expect(ring.why).toBe("");
    expect(ring.volumes[0]! - rebuild(bored).volumes[0]!).toBeCloseTo(
      6 * between([-8, 0], 10, [8, 0], 10, 2.5, [0, 6]),
      6,
    );
    // With the rim of another hole in the same fillet.
    const plate = [
      sketch(
        "Block_sketch",
        outline([
          [-25, -25],
          [25, -25],
          [25, 25],
          [-25, 25],
        ]),
      ),
      extrude("Block", "NEW", "6 mm"),
      sketch("Holes_sketch", [circle("a", [-8, 0], 10), circle("b", [8, 0], 10)]),
      extrude("Holes", "REMOVE", "6 mm"),
      sketch("Far_sketch", [circle("c", [0, -18], 3)]),
      extrude("Far", "REMOVE", "6 mm"),
    ];
    const rim = 'qGeometry(qCreatedBy(makeId("Far"), EntityType.EDGE), GeometryType.CIRCLE)';
    const mixed = rebuild([...plate, rounded("1 mm", `qUnion([${at(0, 6, 3)}, ${rim}])`)]);
    expect(mixed.why).toBe("");
    expect(found(mixed.run, `qGeometry(${made}, GeometryType.CYLINDER)`)).toBe(1);
    // Two upright lines and two arcs of the corner's round, and two circles at each of the rims.
    expect(found(mixed.run, 'qCreatedBy(makeId("Round"), EntityType.EDGE)')).toBe(8);
  });

  it("still knows a pocket's round for a cylinder once it's cut out of a plate", () => {
    const x = (14.2 ** 2 + 18.4 ** 2 + 17 ** 2 - 12 ** 2) / (2 * Math.hypot(14.2, 18.4));
    const h = Math.sqrt(17 ** 2 - x ** 2);
    const [ux, uy] = [14.2, -18.4].map((c) => c / Math.hypot(14.2, 18.4)) as [number, number];
    const corner: Point = [ux * x - uy * h, uy * x + ux * h];
    const square = (by: number) =>
      outline([
        [corner[0] - 1, corner[1] - by],
        [corner[0] + by, corner[1] - by],
        [corner[0] + by, corner[1] + by],
        [corner[0] - 1, corner[1] + by],
      ]);
    const { run, why } = rebuild([
      sketch("Block_sketch", square(8)),
      extrude("Block", "NEW", "6 mm"),
      sketch("Bosses_sketch", [circle("a", [0, 0], 17), circle("b", [14.2, -18.4], 12)]),
      extrude("Bosses", "REMOVE", "6 mm"),
      rounded(
        "1.6 mm",
        `qContainsPoint(${upright}, vector(${corner[0]}, ${corner[1]}, 3) * millimeter)`,
      ),
      sketch("Plate_sketch", [circle("p", [0, 0], 60)]),
      extrude("Plate", "NEW", "4 mm"),
      feature("Cut", "booleanBodies", [
        choice("operationType", "BooleanOperationType", "SUBTRACTION"),
        written("tools", 'qCreatedBy(makeId("Block"), EntityType.BODY)'),
        written("targets", 'qCreatedBy(makeId("Plate"), EntityType.BODY)'),
        flag("keepTools", false),
      ]),
    ]);
    expect(why).toBe("");
    const faces = 'qOwnedByBody(qCreatedBy(makeId("Plate"), EntityType.BODY), EntityType.FACE)';
    // The plate's rim, the walls along the two bosses, and the round between them.
    expect(found(run, `qGeometry(${faces}, GeometryType.CYLINDER)`)).toBe(4);
  });

  it("doesn't round past something else in the corner", () => {
    // The corner between two bosses, with something narrow in what the round takes away, or in its way.
    const x = (13.2 ** 2 + 16 ** 2 - 4 ** 2) / (2 * 13.2);
    const corner: Point = [x, Math.sqrt(16 ** 2 - x ** 2)];
    const edge = `qContainsPoint(${upright}, vector(${corner[0]}, ${corner[1]}, 0.5) * millimeter)`;
    const block = [
      sketch(
        "Block_sketch",
        outline([
          [0, 0.5],
          [30, 0.5],
          [30, 18],
          [0, 18],
        ]),
      ),
      extrude("Block", "NEW", "6 mm"),
      sketch("Bosses_sketch", [circle("a", [0, 0], 16), circle("b", [13.2, 0], 4)]),
      extrude("Bosses", "REMOVE", "6 mm"),
    ];
    const inside = (entities: NonNullable<FeatureJson["entities"]>) => {
      const cut = extrude("Cut", "REMOVE", "4 mm");
      return [
        ...block,
        sketch("Cut_sketch", entities),
        {
          ...cut,
          parameters: [
            ...cut.parameters,
            flag("startOffset", true),
            choice("startOffsetBound", "StartOffsetType", "BLIND"),
            amount("startOffsetDistance", "1 mm"),
            flag("startOffsetOppositeDirection", false),
          ],
        },
      ];
    };
    const slot = (from: number) =>
      outline([
        [15.77, from],
        [15.82, from],
        [15.82, 19],
        [15.77, 19],
      ]);
    // Across the round (two), held in what it takes away, and clear of it by 0.04 mm and by far.
    for (const [cut, builds] of [
      [slot(3.13), false],
      [[circle("c", [15.79, 3.19], 0.08)], false],
      [[circle("c", [15.738, 3.157], 0.02)], false],
      [[circle("c", [15.75, 3.4], 0.02)], true],
      [[circle("c", [18, 8], 0.5)], true],
    ] as const) {
      const sharp = rebuild(inside(cut));
      expect(sharp.why).toBe("");
      const round = rebuild([...inside(cut), rounded("2.5 mm", edge)]);
      if (builds) expect(round.why).toBe("");
      else expect(round.why).not.toBe("");
      if (builds)
        expect(sharp.volumes[0]! - round.volumes[0]!).toBeCloseTo(
          6 * between([0, 0], 16, [13.2, 0], 4, 2.5, corner),
          3,
        );
      else expect(round.volumes).toEqual(sharp.volumes);
    }
  });

  it("stops where a round cuts a hollow ball, and leaves far holes alone", () => {
    // Between two bosses that go on past the corner, and back round behind it.
    const lens = [
      sketch(
        "Block_sketch",
        outline([
          [-25, -25],
          [25, -25],
          [25, 25],
          [-25, 25],
        ]),
      ),
      extrude("Block", "NEW", "6 mm"),
      sketch("Bosses_sketch", [circle("a", [-8, 0], 10), circle("b", [8, 0], 10)]),
      extrude("Bosses", "REMOVE", "6 mm"),
    ];
    const far = [
      sketch("Far_sketch", [circle("c", [0, -18], 1)]),
      extrude("Far", "REMOVE", "4 mm"),
    ];
    const top = `qContainsPoint(${upright}, vector(0, 6, 0.5) * millimeter)`;
    const [without, beside] = [lens, [...lens, ...far]].map((features) => {
      const round = rebuild([...features, rounded("1 mm", top)]);
      expect(round.why).toBe("");
      return rebuild(features).volumes[0]! - round.volumes[0]!;
    });
    expect(beside).toBeCloseTo(without!, 6);
    // Balls that bulge into the round by 0.016 and by 0.007 mm.
    const x = (13.2 ** 2 + 16 ** 2 - 4 ** 2) / (2 * 13.2);
    const hollow = (at: Point, radius: number) => [
      sketch(
        "Block_sketch",
        outline([
          [0, 0.5],
          [30, 0.5],
          [30, 18],
          [0, 18],
        ]),
      ),
      extrude("Block", "NEW", "6 mm"),
      sketch("Bosses_sketch", [circle("a", [0, 0], 16), circle("b", [13.2, 0], 4)]),
      extrude("Bosses", "REMOVE", "6 mm"),
      feature("Middle", "cPlane", [
        choice("cplaneType", "CPlaneType", "OFFSET"),
        written("entities", TOP),
        amount("offset", "3 mm"),
        flag("oppositeDirection", false),
      ]),
      feature(
        "Center",
        "newSketch",
        [written("sketchPlane", 'qCreatedBy(makeId("Middle"), EntityType.FACE)')],
        { btType: "BTMSketch-151", entities: [circle("c", [...at], 1)], constraints: [] },
      ),
      feature("Ball", "sphere", [
        written("center", 'sketchEntityQuery(makeId("Center"), EntityType.VERTEX, "c.center")'),
        amount("radius", `${radius} mm`),
      ]),
      feature("Hollow", "booleanBodies", [
        choice("operationType", "BooleanOperationType", "SUBTRACTION"),
        written("tools", 'qCreatedBy(makeId("Ball"), EntityType.BODY)'),
        written("targets", 'qCreatedBy(makeId("Block"), EntityType.BODY)'),
        flag("keepTools", false),
      ]),
    ];
    const corner = `qContainsPoint(${upright}, vector(${x}, ${Math.sqrt(16 ** 2 - x ** 2)}, 0.5) * millimeter)`;
    for (const ball of [hollow([15.81, 3.2], 0.04), hollow([15.711, 3.344], 0.01)]) {
      expect(rebuild(ball).why).toBe("");
      expect(rebuild([...ball, rounded("2.5 mm", corner)]).why).not.toBe("");
    }
  });

  it("says which wall is too narrow for its corners", () => {
    const step = [
      sketch(
        "Block_sketch",
        outline([
          [0, 0],
          [30, 0],
          [30, 20],
          [20, 20],
          [20, 23],
          [0, 23],
        ]),
      ),
      extrude("Block", "NEW", "6 mm"),
    ];
    expect(rebuild([...step, rounded("1.4 mm", upright)]).why).toBe("");
    const wide = rebuild([...step, rounded("1.6 mm", upright)]);
    expect(wide.why).toMatch(/only 3 mm apart, near \(.*\) mm, so rounds of 1\.6 mm run into/);
    expect(wide.volumes[0]).toBeCloseTo((30 * 20 + 20 * 3) * 6, 6);
    // A gap of 1 mm fits its rounds, which start away from each other; the 1.3 mm tab doesn't.
    const tab = [
      sketch(
        "Block_sketch",
        outline([
          [0, 0],
          [22, 0],
          [22, 20],
          [14.3, 20],
          [14.3, 25],
          [13, 25],
          [13, 20],
          [7, 20],
          [7, 15],
          [6, 15],
          [6, 20],
          [0, 20],
        ]),
      ),
      extrude("Block", "NEW", "6 mm"),
    ];
    const tops = [
      [6, 17],
      [7, 17],
      [13, 22],
      [14.3, 22],
    ].map(
      ([x, y]) =>
        `qContainsPoint(qCreatedBy(makeId("Block"), EntityType.EDGE), vector(${x}, ${y}, 6) * millimeter)`,
    );
    expect(rebuild([...tab, rounded("0.8 mm", `qUnion([${tops.join()}])`)]).why).toMatch(
      /only 1\.3 mm apart/,
    );
  });

  it("stops where a round meets something buried in the block", () => {
    // Beside a corner, across its round.
    const buried = (at: number, radius: number, through = false) => {
      const cut = extrude("Cut", "REMOVE", through ? "6 mm" : "4 mm");
      return [
        sketch(
          "Block_sketch",
          outline([
            [0, 0],
            [20, 0],
            [20, 20],
            [0, 20],
          ]),
        ),
        extrude("Block", "NEW", "6 mm"),
        sketch("Cut_sketch", [circle("c", [at, at], radius)]),
        {
          ...cut,
          parameters: [
            ...cut.parameters,
            flag("startOffset", true),
            choice("startOffsetBound", "StartOffsetType", "BLIND"),
            amount("startOffsetDistance", through ? "0 mm" : "1 mm"),
            flag("startOffsetOppositeDirection", false),
          ],
        },
        rounded("4 mm", `qContainsPoint(${upright}, vector(0, 0, 0.5) * millimeter)`),
      ];
    };
    const corner = (4 - Math.PI) * 4 * 6;
    expect(rebuild(buried(1.17, 0.4)).why).not.toBe("");
    // What lies wholly in what the round takes away goes with it.
    expect(rebuild(buried(0.6, 0.2)).volumes[0]).toBeCloseTo(2400 - corner, 6);
    // The kernel fills a hole the round cuts lengthwise, right through the block.
    expect(rebuild(buried(1.17, 0.4, true)).why).not.toBe("");
    const clear = rebuild(buried(2, 0.4));
    expect(clear.why).toBe("");
    expect(clear.volumes[0]).toBeCloseTo(2400 - corner - Math.PI * 0.16 * 4, 3);
  });
});
