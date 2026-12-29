import { describe, expect, it, vi } from "vite-plus/test";
import { ShapeSet, type Shape } from "../src/geometry/occt.ts";
import { partStudio, solidVolumes, type Step } from "./partStudio.ts";

/**
 * One cut through several parts at once, as `opBoolean` and `opHole` do it. Sizes are worked out by
 * hand.
 *
 * Ways this goes wrong: parts that share space (a pin modelled into a block with no hole) cut each
 * other too; parts that only touch are joined, or share a face afterwards; a part the tool doesn't
 * reach changes; a part comes out as another one, or with its attributes; a part the tool takes away
 * whole stays; the faces the tool left are found in only one of the parts, where they were trimmed or where they're
 * the tool's own as they were; a part that a tool only touches gets new edges, made by the cut, or
 * counts as cut; a pick doesn't stop where the cut runs on from what was there; a part cuts itself; what the targets' order
 * is changes the result; two parts that both hold the whole tool come out as one; a face two parts
 * share is lost, or counts as made by the cut, where only one of them changed or both did.
 */

const studio = await partStudio();
const block = (id: string, [x1, y1, z1]: number[], [x2, y2, z2]: number[]) =>
  `fCuboid(context, id + "${id}", { "corner1" : vector(${x1}, ${y1}, ${z1}) * millimeter, "corner2" : vector(${x2}, ${y2}, ${z2}) * millimeter });
   setAttribute(context, { "entities" : qCreatedBy(id + "${id}", EntityType.BODY), "name" : "${id}", "attribute" : 1 });`;
const pin = (id: string, [x, y]: number[], radius: number, [z1, z2]: number[]) =>
  `fCylinder(context, id + "${id}", { "bottomCenter" : vector(${x}, ${y}, ${z1}) * millimeter, "topCenter" : vector(${x}, ${y}, ${z2}) * millimeter, "radius" : ${radius} * millimeter });
   setAttribute(context, { "entities" : qCreatedBy(id + "${id}", EntityType.BODY), "name" : "${id}", "attribute" : 1 });`;
const targets = (ids: readonly string[]) =>
  `qUnion([${ids.map((id) => `qCreatedBy(id + "${id}", EntityType.BODY)`).join(", ")}])`;
const cut = (ids: readonly string[], operation = "SUBTRACTION") =>
  `opBoolean(context, id + "cut", { "tools" : qCreatedBy(id + "tool", EntityType.BODY), "targets" : ${targets(ids)}, "operationType" : BooleanOperationType.${operation} });`;
/** Prints each part's volume and face count by its own attribute, and the bodies its id finds. */
const report = (ids: readonly string[]) =>
  ids
    .map(
      (id) => `{
        const bodies = qHasAttribute("${id}");
        println("${id} " ~ size(evaluateQuery(context, bodies)) ~ " " ~ (isQueryEmpty(context, bodies) ? 0 : roundToPrecision(evVolume(context, { "entities" : bodies, "accuracy" : VolumeAccuracy.HIGH }) / millimeter ^ 3, 3)) ~ " " ~ size(evaluateQuery(context, qOwnedByBody(bodies, EntityType.FACE))) ~ " " ~ size(evaluateQuery(context, qCreatedBy(id + "${id}", EntityType.BODY))));
      }`,
    )
    .join("\n");

/** Runs the steps, and gives each part's bodies, volume, faces, and bodies found by its id. */
function run(ids: readonly string[], ...body: string[]) {
  const steps: Step[] = [{ body: [...body, report(ids)].join("\n") }];
  const result = studio.run(steps);
  const last = result.features.at(-1)!;
  expect(last.status, last.fault?.message ?? last.message ?? last.statusEnum ?? "").toBe("OK");
  const parts = Object.fromEntries(
    last.console.map((text) => {
      const [id, bodies, volume, faces, byId] = text.trim().split(" ");
      return [id!, [bodies, volume, faces, byId].map(Number)];
    }),
  );
  return { parts, volumes: solidVolumes(result), run: result };
}

/** A 30 x 20 x 10 block with a pin of radius 3 through it that stands 6 out. */
const PIN = Math.PI * 9;
const withPin = [block("block", [0, 0, 0], [30, 20, 10]), pin("pin", [15, 10], 3, [2, 16])];

// Each finished face already has an entry listing its result bodies.
// Extra membership tables used to index each face twice more.
it("uses one result index for the cut's new faces", () => {
  const index = vi.spyOn(ShapeSet.prototype, "set");
  try {
    const { run: result, volumes } = run(
      ["block"],
      block("block", [0, 0, 0], [30, 20, 10]),
      pin("tool", [15, 10], 3, [-1, 11]),
      cut(["block"]),
    );
    expect(volumes).toEqual([expect.closeTo(6000 - 10 * PIN, 5)]);
    const faces = [...result.geometry!.entities.values()].filter(
      (entity) => entity.type === "FACE" && entity.bodyType === "SOLID",
    );
    expect(faces).toHaveLength(7);
    for (const face of faces) {
      // One entry for subShapes to keep the first occurrence.
      const entries = index.mock.calls.filter(
        ([shape, value]) => shape === face.shape && value === true,
      );
      expect(entries).toHaveLength(1);
    }
  } finally {
    index.mockRestore();
  }
});

// A grid queried every preceding cutter for each wall. Indexing a wall
// just once must still find both targets when the drill passes through two.
it("finds a drill's history without probing every tool for the same shape", () => {
  const holes = 16;
  const ids = Array.from({ length: holes }, (_, i) => "bit" + i);
  const probes = vi.spyOn(ShapeSet.prototype, "has");
  try {
    const result = studio.run([
      {
        body: [
          block("bottom", [0, 0, 0], [80, 10, 2]),
          block("top", [0, 0, 3], [40, 10, 5]),
          ...ids.map((id, i) => pin(id, [2 + i * 5, 5], 1, [-1, 6])),
          `opBoolean(context, id + "cut", { "tools" : ${targets(ids)}, "targets" : ${targets(["bottom", "top"])}, "operationType" : BooleanOperationType.SUBTRACTION });`,
          ...ids.map(
            (id) =>
              `println(size(evaluateQuery(context, qGeometry(qCreatedBy(id + "${id}", EntityType.FACE), GeometryType.CYLINDER))));`,
          ),
        ].join("\n"),
      },
    ]);
    expect(result.features[0]!.status).toBe("OK");
    expect(result.features[0]!.console.map(Number)).toEqual(ids.map((_, i) => (i < 8 ? 2 : 1)));
    expect(solidVolumes(result)).toEqual([
      expect.closeTo(1600 - 32 * Math.PI, 5),
      expect.closeTo(800 - 16 * Math.PI, 5),
    ]);
    const counts = new Map<Shape, number>();
    for (const [part] of probes.mock.calls) counts.set(part, (counts.get(part) ?? 0) + 1);
    expect(Math.max(...counts.values())).toBeLessThan(holes);
  } finally {
    probes.mockRestore();
  }
});

// Merging spline edges from a radial cut can invalidate a cylinder that already has
// cross holes. The result must retain both holes, and the last drill must still own its face.
it("keeps a valid cut through a curved channel when joining the rim edges would break it", () => {
  const outer = Math.sqrt(60 ** 2 - 20 ** 2);
  const inner = Math.sqrt(58 ** 2 - 20 ** 2);
  const drill = (name: string, from: number[], to: number[], radius: number) => `
    fCylinder(context, id + "${name}", { "bottomCenter" : vector(${from}) * millimeter,
      "topCenter" : vector(${to}) * millimeter, "radius" : ${radius} * millimeter });
    opBoolean(context, id + "cut${name}", { "tools" : qCreatedBy(id + "${name}", EntityType.BODY),
      "targets" : qCreatedBy(id + "channel", EntityType.BODY),
      "operationType" : BooleanOperationType.SUBTRACTION });`;
  const channel = [
    {
      body: `
    const c = newSketchOnPlane(context, id + "profile", { "sketchPlane" :
      plane(vector(0, 0, 0) * meter, vector(0,0,-1), vector(1,0,0)) });
    skArc(c, "outer", { "start" : vector(${outer},-20) * millimeter,
      "mid" : vector(0,60) * millimeter, "end" : vector(${-outer},-20) * millimeter });
    skArc(c, "inner", { "start" : vector(${inner},-20) * millimeter,
      "mid" : vector(0,58) * millimeter, "end" : vector(${-inner},-20) * millimeter });
    skLineSegment(c, "a", { "start" : vector(${outer},-20) * millimeter, "end" : vector(${inner},-20) * millimeter });
    skLineSegment(c, "b", { "start" : vector(${-outer},-20) * millimeter, "end" : vector(${-inner},-20) * millimeter });
    skSolve(c);
    opExtrude(context, id + "channel", { "entities" : qSketchRegion(id + "profile"),
      "direction" : vector(0,0,1), "endBound" : BoundingType.BLIND, "endDepth" : 200 * millimeter });
    ${drill("left", [62, -10, 185], [-62, -10, 185], 3)}
    ${drill("right", [62, 10, 185], [-62, 10, 185], 3)}
    ${drill("bottom", [0, -60, 15], [0, -57, 15], 1.5)}
    const wall = qCreatedBy(id + "bottom", EntityType.FACE);
    println(size(evaluateQuery(context, wall)));
    println(size(evaluateQuery(context, qLoopEdges(wall))));
    println(size(evaluateQuery(context, qAdjacent(wall, AdjacencyType.VERTEX, EntityType.VERTEX))));
    println(size(evaluateQuery(context, qOwnedByBody(qCreatedBy(id + "channel", EntityType.BODY), EntityType.FACE))));
  `,
    },
  ];
  const result = studio.run(channel);
  const last = result.features.at(-1)!;
  expect(last.status, last.fault?.message).toBe("OK");
  // The raw rims retain their seven spline segments and the vertices between them.
  expect(last.console.map((text) => text.trim())).toEqual(["1", "7", "7", "11"]);
  expect(solidVolumes(result)).toHaveLength(1);
  // A recorded pick cannot assume these extra segments or their vertices exist in Onshape.
  const pick = (query: string, use = "selected") =>
    studio
      .run([
        ...channel,
        {
          body: `
    const wall = evaluateQuery(context, qCreatedBy(makeId("Feature1") + "bottom", EntityType.FACE))[0];
    const selected = mergeMaps(${query}, { "replayedPick" : "test/input 1" }) as Query;
    println(size(evaluateQuery(context, ${use})));
  `,
        },
      ])
      .features.at(-1)!;
  const rim = "qAdjacent(wall, AdjacencyType.EDGE, EntityType.EDGE)";
  const near = (edges: string) => `qClosestTo(${edges}, vector(0,-60,15) * millimeter)`;
  expect(pick(near(rim)).fault?.message).toMatch(/curved rim/i);
  expect(pick(rim, near("selected")).fault?.message).toMatch(/curved rim/i);
  const straight = pick(
    "qParallelEdges(qOwnedByBody(qOwnerBody(wall), EntityType.EDGE), vector(0,0,1))",
  );
  expect(
    straight.console.map((s) => s.trim()),
    straight.fault?.message,
  ).toEqual(["4"]);
  const wallPick = pick("wall");
  expect(
    wallPick.console.map((s) => s.trim()),
    wallPick.fault?.message ?? wallPick.statusEnum ?? "",
  ).toEqual(["1"]);
  expect(pick(rim).fault?.message).toMatch(/curved rim/i);
  expect(pick("qAdjacent(wall, AdjacencyType.VERTEX, EntityType.VERTEX)").fault?.message).toMatch(
    /curved rim/i,
  );
});

describe("cutting several parts at once", () => {
  it("cuts overlapping parts as if each were alone", () => {
    for (const order of [
      ["block", "pin"],
      ["pin", "block"],
    ]) {
      // Only the pin's end is cut off.
      const top = run(
        ["block", "pin"],
        ...withPin,
        block("tool", [-5, -5, 13], [40, 40, 30]),
        cut(order),
      );
      expect(top.volumes).toHaveLength(2);
      expect(top.parts["block"]).toEqual([1, 6000, 6, 1]);
      expect(top.parts["pin"]).toEqual([1, expect.closeTo(PIN * 11, 2), 3, 1]);

      // Both are cut along the middle.
      const half = run(
        ["block", "pin"],
        ...withPin,
        block("tool", [-5, 10, -5], [40, 40, 30]),
        cut(order),
      );
      expect(half.volumes).toHaveLength(2);
      expect(half.parts["block"]).toEqual([1, 3000, 6, 1]);
      expect(half.parts["pin"]).toEqual([1, expect.closeTo((PIN * 14) / 2, 2), 4, 1]);
    }
  });

  it("keeps what lies in the tool of each, and drops what doesn't", () => {
    const { parts, volumes } = run(
      ["block", "pin", "far"],
      ...withPin,
      block("far", [100, 0, 0], [110, 10, 10]),
      block("tool", [-5, 10, -5], [40, 40, 30]),
      cut(["block", "pin", "far"], "SUBTRACT_COMPLEMENT"),
    );
    expect(volumes).toHaveLength(2);
    expect(parts["block"]).toEqual([1, 3000, 6, 1]);
    expect(parts["pin"]).toEqual([1, expect.closeTo((PIN * 14) / 2, 2), 4, 1]);
    expect(parts["far"]).toEqual([0, 0, 0, 0]);
  });

  it("leaves parts it doesn't reach, takes away ones it covers, and keeps touching ones apart", () => {
    const ids = ["left", "right", "small", "far"];
    const {
      parts,
      volumes,
      run: result,
    } = run(
      ids,
      block("left", [0, 0, 0], [10, 10, 10]),
      block("right", [10, 0, 0], [20, 10, 10]),
      block("small", [8, 2, 2], [12, 4, 4]),
      block("far", [50, 0, 0], [60, 10, 10]),
      pin("tool", [10, 5], 4, [-1, 11]),
      cut(ids),
    );
    const side = 1000 - Math.PI * 80;
    expect(volumes).toHaveLength(3);
    expect(parts["left"]).toEqual([1, expect.closeTo(side, 2), 8, 1]);
    expect(parts["right"]).toEqual([1, expect.closeTo(side, 2), 8, 1]);
    expect(parts["small"]).toEqual([0, 0, 0, 0]);
    expect(parts["far"]).toEqual([1, 1000, 6, 1]);
    // No face belongs to two parts.
    const faces = [...result.geometry!.entities.values()].filter(
      ({ type, bodyType }) => type === "FACE" && bodyType === "SOLID",
    );
    expect(faces.some((a) => faces.some((b) => a !== b && a.shape.IsSame(b.shape)))).toBe(false);
  });

  it("finds the walls the tool left in every part", () => {
    const { run: result } = run(
      ["block", "pin"],
      ...withPin,
      pin("tool", [15, 10], 1, [-5, 30]),
      cut(["block", "pin"]),
      `println("walls " ~ size(evaluateQuery(context, qGeometry(qCreatedBy(id + "tool", EntityType.FACE), GeometryType.CYLINDER))) ~ " 0 0 0");`,
    );
    const walls = result.features.at(-1)!.console.find((text) => text.startsWith("walls"));
    expect(walls?.trim()).toBe("walls 2 0 0 0");
  });

  it("finds the floor of a blind pocket in every part, in either order", () => {
    // The floor and the lower edges of the walls come out of the tool unchanged, once for each part.
    const pocketed = 1000 * 2 - 4 * 4 * 6;
    const second = 20 * 10 * 12 - 4 * 4 * 8;
    // Rounding the 4 x 4 floor's edge by 0.5 adds this along its 16 mm, less what two sides share
    // in each corner.
    const added = 16 * (1 - Math.PI / 4) * 0.5 ** 2 - 4 * (5 / 3 - Math.PI / 2) * 0.5 ** 3;
    for (const order of [
      ["first", "second"],
      ["second", "first"],
    ]) {
      const { parts, run: result } = run(
        ["first", "second"],
        block("first", [0, 0, 0], [20, 10, 10]),
        block("second", [5, 0, 0], [25, 10, 12]),
        block("tool", [8, 2, 4], [12, 6, 30]),
        `const floor = qParallelPlanes(qCreatedBy(id + "tool", EntityType.FACE), vector(0, 0, 1), true);`,
        cut(order),
        `println("floors " ~ size(evaluateQuery(context, floor)) ~ " " ~ size(evaluateQuery(context, qCreatedBy(id + "tool", EntityType.FACE))) ~ " " ~ size(evaluateQuery(context, qCreatedBy(id + "cut", EntityType.FACE))) ~ " 0");
         opFillet(context, id + "round", { "entities" : qLoopEdges(floor), "radius" : 0.5 * millimeter });`,
      );
      const floors = result.features.at(-1)!.console.find((text) => text.startsWith("floors"));
      expect(floors?.trim()).toBe("floors 2 10 0 0");
      expect(parts["first"]![1]! - pocketed).toBeCloseTo(added, 2);
      expect(parts["second"]![1]! - second).toBeCloseTo(added, 2);
    }
  });

  it("keeps the makers of a space inside two parts", () => {
    const { parts, run: result } = run(
      ["first", "second"],
      block("first", [0, 0, 0], [20, 10, 10]),
      block("second", [5, 0, 0], [25, 10, 12]),
      block("tool", [8, 2, 2], [12, 6, 6]),
      cut(["first", "second"]),
      `println("inside " ~ size(evaluateQuery(context, qCreatedBy(id + "tool", EntityType.FACE))) ~ " " ~ size(evaluateQuery(context, qCreatedBy(id + "tool", EntityType.EDGE))) ~ " 0 0");`,
    );
    expect(parts["first"]).toEqual([1, 1936, 12, 1]);
    expect(parts["second"]).toEqual([1, 2336, 12, 1]);
    const inside = result.features.at(-1)!.console.find((text) => text.startsWith("inside"));
    expect(inside?.trim()).toBe("inside 12 24 0 0");
  });

  it("leaves a part it takes nothing from as it was, and says where it lies against it", () => {
    /** Faces, edges and vertices the cut may have made too, by the attribute of their body. */
    const doubtful = (result: ReturnType<typeof run>["run"], id: string) => {
      const all = [...result.geometry!.entities.values()];
      const own = all.find(
        ({ type, attributes }) => type === "BODY" && attributes.some(({ name }) => name === id),
      )!;
      return all.filter(
        ({ body, maybeCreatedBy = [] }) =>
          body === own.id && maybeCreatedBy.some((maker) => maker.at(-1) === "cut"),
      ).length;
    };
    const holed = (id: string, x: number) => `${block(id, [x, 0, 0], [x + 20, 20, 10])}
      ${block(`${id}Room`, [x + 5, 5, 4], [x + 15, 15, 20])}
      opBoolean(context, id + "${id}Hollow", { "tools" : qCreatedBy(id + "${id}Room", EntityType.BODY), "targets" : qCreatedBy(id + "${id}", EntityType.BODY), "operationType" : BooleanOperationType.SUBTRACTION });
      const ${id}Before = evaluateQuery(context, qOwnedByBody(qCreatedBy(id + "${id}", EntityType.BODY)));`;
    const still = (id: string) =>
      `println("${id}Still " ~ size(${id}Before) ~ " " ~ size(evaluateQuery(context, qUnion(${id}Before))) ~ " " ~ size(evaluateQuery(context, qOwnedByBody(qCreatedBy(id + "${id}", EntityType.BODY)))) ~ " 0");`;
    const against = (tool: string) => {
      const { run: result, parts } = run(
        ["first", "other"],
        holed("first", 0),
        block("other", [0, 20, 0], [20, 40, 10]),
        tool,
        cut(["first", "other"]),
        still("first"),
      );
      const says = result.features.at(-1)!.console.find((text) => text.startsWith("firstStill"));
      const [, before, found, after] = says!.trim().split(" ").map(Number);
      expect([found, after]).toEqual([before, before]);
      expect(parts["first"]![1]).toBeCloseTo(4000 - 600, 6);
      return { result, other: parts["other"]![1] };
    };
    // Flush with the side they share, cutting the other one: it only stands against the first.
    const beside = against(block("tool", [5, 20, 4], [15, 30, 20]));
    expect(beside.other).toBeCloseTo(4000 - 600, 6);
    expect(doubtful(beside.result, "first")).toBe(0);
    // One end of the tool fills the space the first already has, and the other cuts.
    const inside = against(`${block("toolA", [5, 5, 4], [15, 15, 20])}
      ${block("toolB", [5, 25, 4], [15, 35, 20])}
      ${block("bridge", [5, 5, 15], [15, 35, 20])}
      opBoolean(context, id + "tool", { "tools" : qUnion([qCreatedBy(id + "toolA", EntityType.BODY), qCreatedBy(id + "toolB", EntityType.BODY), qCreatedBy(id + "bridge", EntityType.BODY)]), "operationType" : BooleanOperationType.UNION });`);
    expect(inside.other).toBeCloseTo(4000 - 600, 6);
    expect(doubtful(inside.result, "first")).toBeGreaterThan(0);
  });

  it("marks what a hole runs on from, where an older one was", () => {
    const hole = (id: string, depth: number) => `opHole(context, id + "${id}", {
        "holeDefinition" : holeDefinition([
          holeProfile(HolePositionReference.AXIS_POINT, 0 * millimeter, 0 * millimeter),
          holeProfile(HolePositionReference.AXIS_POINT, 0 * millimeter, 2 * millimeter),
          holeProfile(HolePositionReference.AXIS_POINT, ${depth} * millimeter, 2 * millimeter),
          holeProfile(HolePositionReference.AXIS_POINT, ${depth} * millimeter, 0 * millimeter)
        ]),
        "axes" : [line(vector(10, 10, 10) * millimeter, vector(0, 0, -1))],
        "targets" : ${targets(["block"])}
      });`;
    const { volumes, run: result } = run(
      ["block"],
      block("block", [0, 0, 0], [20, 20, 10]),
      hole("old", 4),
      hole("deeper", 7),
    );
    expect(volumes).toEqual([expect.closeTo(4000 - Math.PI * 4 * 7, 2)]);
    const walls = [...result.geometry!.entities.values()].filter(
      ({ type, createdBy }) => type === "FACE" && createdBy.at(-1) === "old",
    );
    expect(walls.length).toBeGreaterThan(0);
    expect(
      walls.every(({ maybeCreatedBy = [] }) =>
        maybeCreatedBy.some((maker) => maker.at(-1) === "deeper"),
      ),
    ).toBe(true);
  });

  it("stops where a part would cut itself", () => {
    const result = studio.run([
      {
        body: [
          block("first", [0, 0, 0], [10, 10, 10]),
          block("tool", [5, 2, 2], [15, 5, 5]),
          cut(["first", "tool"], "SUBTRACT_COMPLEMENT"),
        ].join("\n"),
      },
    ]);
    expect(result.features.at(-1)!.fault?.message).toMatch(/part with itself/);
  });

  it("drills one hole through overlapping parts", () => {
    const { parts, volumes } = run(
      ["block", "pin"],
      ...withPin,
      `opHole(context, id + "hole", {
        "holeDefinition" : holeDefinition([
          holeProfile(HolePositionReference.TARGET_START, -1 * millimeter, 0 * millimeter),
          holeProfile(HolePositionReference.TARGET_START, -1 * millimeter, 1 * millimeter),
          holeProfile(HolePositionReference.LAST_TARGET_END, 1 * millimeter, 1 * millimeter),
          holeProfile(HolePositionReference.LAST_TARGET_END, 1 * millimeter, 0 * millimeter)
        ]),
        "axes" : [line(vector(15, 10, 20) * millimeter, vector(0, 0, -1))],
        "targets" : ${targets(["block", "pin"])}
      });`,
    );
    expect(volumes).toHaveLength(2);
    expect(parts["block"]).toEqual([1, expect.closeTo(6000 - Math.PI * 10, 2), 7, 1]);
    expect(parts["pin"]).toEqual([1, expect.closeTo(PIN * 14 - Math.PI * 14, 2), 4, 1]);
  });

  it("keeps the tool's own shape once for each part it lies in", () => {
    const { parts, volumes } = run(
      ["first", "second"],
      block("first", [0, 0, 0], [20, 10, 10]),
      block("second", [5, 0, 0], [25, 10, 10]),
      block("tool", [8, 2, 2], [12, 6, 6]),
      cut(["first", "second"], "SUBTRACT_COMPLEMENT"),
    );
    expect(volumes).toHaveLength(2);
    expect(parts["first"]!.slice(0, 3)).toEqual([1, 64, 6]);
    expect(parts["second"]!.slice(0, 3)).toEqual([1, 64, 6]);
  });

  it("keeps a face two halves share through a cut on one of them, and on both", () => {
    // Two halves of one block, whose cut faces are the same shape.
    const halves = `${block("whole", [0, 0, 0], [20, 10, 10])}
      opSplitPart(context, id + "split", { "targets" : qCreatedBy(id + "whole", EntityType.BODY), "tool" : plane(vector(10, 0, 0) * millimeter, vector(1, 0, 0)) });
      const between = evaluateQuery(context, qIntersection([qParallelPlanes(qAllModifiableSolidBodies()->qOwnedByBody(EntityType.FACE), vector(1, 0, 0), true), qContainsPoint(qEverything(EntityType.FACE), vector(10, 5, 1) * millimeter)]));`;
    const after = (tool: string) => {
      const { volumes, run: result } = run(
        ["whole"],
        halves,
        tool,
        `opBoolean(context, id + "cut", { "tools" : qCreatedBy(id + "tool", EntityType.BODY), "targets" : qSubtraction(qAllModifiableSolidBodies(), qCreatedBy(id + "tool", EntityType.BODY)), "operationType" : BooleanOperationType.SUBTRACTION });
         println("still " ~ size(between) ~ " " ~ size(evaluateQuery(context, qUnion(between))) ~ " " ~ size(evaluateQuery(context, qCreatedBy(id + "cut", EntityType.FACE))) ~ " 0");`,
      );
      const still = result.features.at(-1)!.console.find((text) => text.startsWith("still"));
      return { volumes, still: still?.trim() };
    };
    // Off the end of the first half, which is far from the face they share.
    expect(after(block("tool", [-1, -1, -1], [2, 11, 11]))).toEqual({
      volumes: [800, 1000].map((volume) => expect.closeTo(volume, 6)),
      still: "still 2 2 0 0",
    });
    // A notch across it, which changes it on both sides.
    expect(after(block("tool", [5, 4, 8], [15, 11, 11]))).toEqual({
      volumes: [940, 940].map((volume) => expect.closeTo(volume, 6)),
      still: "still 2 2 0 0",
    });
  });

  it("leaves a thickened part it doesn't reach as it was", () => {
    const { parts, run: result } = run(
      ["thick", "other"],
      block("block", [0, 0, 0], [10, 10, 10]),
      `fillet(context, id + "round", { "entities" : qContainsPoint(qCreatedBy(id + "block", EntityType.EDGE), vector(10, 5, 10) * millimeter), "radius" : 4 * millimeter });
       opExtractSurface(context, id + "sheet", { "faces" : qUnion([qCreatedBy(id + "round", EntityType.FACE), qContainsPoint(qCreatedBy(id + "block", EntityType.FACE), vector(3, 5, 10) * millimeter)]) });
       opDeleteBodies(context, id + "drop", { "entities" : qCreatedBy(id + "block", EntityType.BODY) });
       thicken(context, id + "thick", { "entities" : qCreatedBy(id + "sheet", EntityType.BODY), "thickness1" : 1 * millimeter, "thickness2" : 0 * millimeter });
       setAttribute(context, { "entities" : qCreatedBy(id + "thick", EntityType.BODY), "name" : "thick", "attribute" : 1 });
       const faces = evaluateQuery(context, qCreatedBy(id + "thick", EntityType.FACE));`,
      block("other", [100, 0, 0], [110, 10, 10]),
      block("tool", [102, 2, -1], [104, 4, 11]),
      cut(["thick", "other"]),
      `println("faces " ~ size(faces) ~ " " ~ size(evaluateQuery(context, qUnion(faces))) ~ " " ~ size(evaluateQuery(context, qCreatedBy(id + "cut", EntityType.BODY))) ~ " 0");`,
    );
    expect(parts["thick"]).toEqual([1, expect.closeTo(60 + (Math.PI / 4) * 9 * 10, 2), 8, 1]);
    expect(parts["other"]).toEqual([1, 960, 10, 1]);
    const faces = result.features.at(-1)!.console.find((text) => text.startsWith("faces"));
    expect(faces?.trim()).toBe("faces 8 8 0 0");
  });
});
