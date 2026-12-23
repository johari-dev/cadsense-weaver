import { beforeAll, describe, expect, it } from "vite-plus/test";
import { untag, type FsValue } from "../src/runtime/Value.ts";
import { numberVariable, partStudio, solidVolumes, variable } from "./partStudio.ts";

/**
 * Query evaluation details that std's docs settle.
 *
 * `qContainsPoint` (std: "all entities ... containing a specified point"). Onshape's FeatureScript
 * lead on the forum: a body query matches "if the point is inside (or on the boundary of) the
 * body". Faces, edges and vertices match only points on them. Ways it can fail:
 * - A solid's interior point misses the body, or matches its faces; near a face OpenCascade doesn't
 *   notice it's inside, and it takes the distance to the face, for `evDistance` too.
 * - A point on an edge or at a vertex misses some of the faces or edges that meet there.
 * - A point just outside matches.
 *
 * Ids. Onshape treats an `Id` as its components joined by dots, so std writes the same operation
 * as `sketchId + "wireOp"` and `id + "sketch.wireOp"`. Ways it can fail:
 * - `qCreatedBy` or `sketchEntityQuery` compares components, so one spelling finds nothing (std's
 *   fCone evaluates its axis this way and then can't revolve).
 * - A sketch entity query on the sketch's wire operation misses the wire, or also matches the
 *   region sheet's copy of the edge.
 *
 * Order. std: "The order of entities returned by [evaluateQuery] is arbitrary ... except in the
 * case of a `qUnion` query", which "is guaranteed to preserve order". Ways it can fail:
 * - qUnion sorts its results (by creation) instead of keeping its subqueries' order.
 * - An entity in two subqueries appears twice, or at its later position.
 *
 * `qEdgeTopologyFilter` keeps edges by how many faces they join (std's EdgeTopology: WIRE none,
 * ONE_SIDED one, TWO_SIDED two; LAMINAR is internal, taken here as one face). Ways it can fail:
 * - A sheet's boundary edges count as two-sided, or a sketch's wire edges as one-sided.
 * - Faces of another body sharing the edge's position are counted.
 *
 * `qTangentConnectedEdges` grows a seed through vertices where edges continue tangentially. Ways
 * it can fail:
 * - The chain stops at the first tangent vertex, or crosses a sharp one.
 * - Edges that only touch the chain at a corner join it.
 *
 * `qCapEntity(id, cap)` (std: "start/end cap vertex, edge, and face entities") and `qNonCapEntity`,
 * the rest of them. Ways they can fail:
 * - Without an entity type only the cap's face matches, so its edges can't be filleted.
 * - The cap's edges and corners then count as non-cap ones.
 *
 * `qSketchRegion(id, true)` drops regions fully inside another region. Ways it can fail:
 * - The flag is ignored, or it drops regions that only sit beside others.
 */
let studio: Awaited<ReturnType<typeof partStudio>>;
beforeAll(async () => {
  studio = await partStudio();
});

describe("qContainsPoint", () => {
  const points = {
    interior: [5, 5, 5],
    face: [5, 5, 10],
    edge: [5, 0, 10],
    vertex: [10, 10, 10],
    outside: [5, 5, 10.001],
  } as const;
  const types = ["BODY", "FACE", "EDGE", "VERTEX"] as const;

  it("matches a solid's interior and boundary, and faces, edges and vertices only on them", () => {
    const run = studio.run([
      {
        body: `
        fCuboid(context, id + "cube", { "corner1" : vector(0, 0, 0) * millimeter, "corner2" : vector(10, 10, 10) * millimeter });
        setVariable(context, "counts", [${Object.values(points)
          .map(
            (p) =>
              `[${types.map((type) => `size(evaluateQuery(context, qContainsPoint(qCreatedBy(id, EntityType.${type}), vector(${p.join(", ")}) * millimeter)))`).join(", ")}]`,
          )
          .join(", ")}]);`,
      },
    ]);
    expect(run.features[0]?.status).toBe("OK");
    const counts = (untag(variable(run, "counts")) as readonly FsValue[]).map((row) =>
      (untag(row) as readonly FsValue[]).map((count) => untag(count)),
    );
    const byPoint = Object.fromEntries(Object.keys(points).map((name, i) => [name, counts[i]]));
    // [bodies, faces, edges, vertices]
    expect(byPoint).toEqual({
      interior: [1, 0, 0, 0],
      face: [1, 1, 0, 0],
      edge: [1, 2, 1, 0],
      vertex: [1, 3, 3, 1],
      outside: [0, 0, 0, 0],
    });
  });
});

describe("points inside a solid", () => {
  // OpenCascade only notices a point is inside from 1 mm down.
  it("counts points near faces, in thin parts and beside a hole, and none in the hole", () => {
    const points = {
      deep: [4, 6, 5],
      offMiddle: [3, 4, 2],
      nearTop: [4, 6, 9.9],
      nearSide: [0.05, 6, 5],
      nearCorner: [0.3, 0.3, 0.3],
      besideHole: [12.95, 10, 5],
      inHole: [13.05, 10, 5],
      holeMiddle: [15, 10, 5],
      justOutside: [4, 6, 10.05],
    } as const;
    const at = (p: readonly number[]) => `vector(${p.join(", ")}) * millimeter`;
    const run = studio.run([
      {
        body: `
        fCuboid(context, id + "block", { "corner1" : vector(0, 0, 0) * millimeter, "corner2" : vector(30, 20, 10) * millimeter });
        fCylinder(context, id + "hole", { "bottomCenter" : vector(15, 10, -1) * millimeter, "topCenter" : vector(15, 10, 11) * millimeter, "radius" : 2 * millimeter });
        opBoolean(context, id + "cut", { "tools" : qCreatedBy(id + "hole", EntityType.BODY), "targets" : qCreatedBy(id + "block", EntityType.BODY), "operationType" : BooleanOperationType.SUBTRACTION });
        const block = qCreatedBy(id + "block", EntityType.BODY);
        const inside = function(p) { return size(evaluateQuery(context, qContainsPoint(block, p))); };
        const within = function(p) { return size(evaluateQuery(context, qWithinRadius(block, p, 0.02 * millimeter))); };
        const gap = function(p) { return evDistance(context, { "side0" : block, "side1" : p }).distance / millimeter; };
        setVariable(context, "points", [${Object.values(points)
          .map((p) => `[inside(${at(p)}), within(${at(p)}), gap(${at(p)})]`)
          .join(", ")}]);
        fCuboid(context, id + "thin", { "corner1" : vector(50, 0, 0) * millimeter, "corner2" : vector(60, 10, 0.5) * millimeter });
        setVariable(context, "thin", size(evaluateQuery(context, qContainsPoint(qCreatedBy(id + "thin", EntityType.BODY), vector(53, 2, 0.1) * millimeter))));
        fCuboid(context, id + "pin", { "corner1" : vector(1, 1, 9) * millimeter, "corner2" : vector(2, 2, 9.8) * millimeter });
        setVariable(context, "pin", evDistance(context, { "side0" : block, "side1" : qCreatedBy(id + "pin", EntityType.BODY) }).distance / millimeter);`,
      },
    ]);
    expect(run.features[0]?.status, run.features[0]?.fault?.message).toBe("OK");
    const rows = (untag(variable(run, "points")) as readonly FsValue[]).map((row) =>
      (untag(row) as readonly FsValue[]).map((value) => Number(untag(value))),
    );
    expect(Object.fromEntries(Object.keys(points).map((name, i) => [name, rows[i]]))).toEqual({
      deep: [1, 1, 0],
      offMiddle: [1, 1, 0],
      nearTop: [1, 1, 0],
      nearSide: [1, 1, 0],
      nearCorner: [1, 1, 0],
      besideHole: [1, 1, 0],
      inHole: [0, 0, expect.closeTo(0.05, 9)],
      holeMiddle: [0, 0, expect.closeTo(2, 9)],
      justOutside: [0, 0, expect.closeTo(0.05, 9)],
    });
    expect(numberVariable(run, "thin")).toBe(1);
    // A whole body inside another, nowhere 1 mm from its faces.
    expect(numberVariable(run, "pin")).toBe(0);
  });
});

describe("ids compare as dot-joined strings", () => {
  it("lets std's fCone find its sketch's axis line and revolve", () => {
    const run = studio.run([
      {
        body: 'fCone(context, id + "cone", { "bottomCenter" : vector(0, 0, 0) * millimeter, "topCenter" : vector(0, 0, 10) * millimeter, "bottomRadius" : 5 * millimeter, "topRadius" : 2 * millimeter });',
      },
    ]);
    expect(run.features[0]?.fault?.message ?? run.features[0]?.status).toBe("OK");
    // A frustum: PI h / 3 (R^2 + R r + r^2) = PI 10 / 3 (25 + 10 + 4) = 130 PI.
    expect(solidVolumes(run)).toHaveLength(1);
    expect(solidVolumes(run)[0]).toBeCloseTo(130 * Math.PI, 6);
  });

  it("matches qCreatedBy with either spelling of an id", () => {
    const run = studio.run([
      {
        body: `
        fCuboid(context, id + "a.b", { "corner1" : vector(0, 0, 0) * millimeter, "corner2" : vector(1, 1, 1) * millimeter });
        fCuboid(context, id + "c" + "d", { "corner1" : vector(5, 0, 0) * millimeter, "corner2" : vector(6, 1, 1) * millimeter });
        setVariable(context, "split", size(evaluateQuery(context, qCreatedBy(id + "a" + "b", EntityType.BODY))));
        setVariable(context, "joined", size(evaluateQuery(context, qCreatedBy(id + "c.d", EntityType.BODY))));
        setVariable(context, "partial", size(evaluateQuery(context, qCreatedBy(id + "c.", EntityType.BODY))));`,
      },
    ]);
    expect(run.features[0]?.fault?.message ?? run.features[0]?.status).toBe("OK");
    expect(numberVariable(run, "split")).toBe(1);
    expect(numberVariable(run, "joined")).toBe(1);
    // "c." is not a whole component of "c.d".
    expect(numberVariable(run, "partial")).toBe(0);
  });

  it("finds a sketch entity by the sketch id or its wire operation, once", () => {
    const run = studio.run([
      {
        body: `
        const sketch = newSketchOnPlane(context, id + "sketch", { "sketchPlane" : XY_PLANE });
        skRectangle(sketch, "box", { "firstCorner" : vector(0, 0) * millimeter, "secondCorner" : vector(10, 5) * millimeter });
        skSolve(sketch);
        setVariable(context, "plain", size(evaluateQuery(context, sketchEntityQuery(id + "sketch", EntityType.EDGE, "box.bottom"))));
        setVariable(context, "wireOp", size(evaluateQuery(context, sketchEntityQuery(id + "sketch" + "wireOp", EntityType.EDGE, "box.bottom"))));
        setVariable(context, "dotted", size(evaluateQuery(context, sketchEntityQuery(id + "sketch.wireOp", EntityType.EDGE, "box.bottom"))));`,
      },
    ]);
    expect(run.features[0]?.fault?.message ?? run.features[0]?.status).toBe("OK");
    expect(numberVariable(run, "plain")).toBe(1);
    expect(numberVariable(run, "wireOp")).toBe(1);
    expect(numberVariable(run, "dotted")).toBe(1);
  });
});

describe("qSketchRegion", () => {
  it("drops regions inside another region when filtering inner loops", () => {
    const run = studio.run([
      {
        body: `
        const sketch = newSketchOnPlane(context, id + "sketch", { "sketchPlane" : XY_PLANE });
        skRectangle(sketch, "outer", { "firstCorner" : vector(0, 0) * millimeter, "secondCorner" : vector(20, 20) * millimeter });
        skCircle(sketch, "hole", { "center" : vector(10, 10) * millimeter, "radius" : 3 * millimeter });
        skRectangle(sketch, "beside", { "firstCorner" : vector(30, 0) * millimeter, "secondCorner" : vector(40, 10) * millimeter });
        skSolve(sketch);
        setVariable(context, "all", size(evaluateQuery(context, qSketchRegion(id + "sketch"))));
        const outer = qSketchRegion(id + "sketch", true);
        setVariable(context, "outer", size(evaluateQuery(context, outer)));
        setVariable(context, "outerAreaMm2", evArea(context, { "entities" : outer }) / millimeter ^ 2);`,
      },
    ]);
    expect(run.features[0]?.fault?.message ?? run.features[0]?.status).toBe("OK");
    expect(numberVariable(run, "all")).toBe(3);
    expect(numberVariable(run, "outer")).toBe(2);
    // The ring around the hole (400 - 9 PI) and the separate 10 x 10 square.
    expect(numberVariable(run, "outerAreaMm2")).toBeCloseTo(400 - 9 * Math.PI + 100, 6);
  });
});

describe("qUnion", () => {
  it("keeps its subqueries' order, each entity once at its first place", () => {
    const run = studio.run([
      {
        body: `
        fCuboid(context, id + "cube", { "corner1" : vector(0, 0, 0) * millimeter, "corner2" : vector(10, 10, 10) * millimeter });
        const face = function(z) { return qContainsPoint(qCreatedBy(id, EntityType.FACE), vector(5, 5, z) * millimeter); };
        const zOf = function(query) { return mapArray(evaluateQuery(context, query), f => evPlane(context, { "face" : f }).origin[2] / millimeter); };
        setVariable(context, "topFirst", zOf(qUnion([face(10), face(0)])));
        setVariable(context, "bottomFirst", zOf(qUnion([face(0), face(10)])));
        setVariable(context, "repeated", zOf(qUnion([face(10), face(0), face(10)])));
        setVariable(context, "nested", zOf(qUnion([qUnion([face(10)]), face(0)])));`,
      },
    ]);
    expect(run.features[0]?.fault?.message ?? run.features[0]?.status).toBe("OK");
    const zs = (name: string) =>
      (untag(variable(run, name)) as readonly FsValue[]).map((z) => Math.round(untag(z) as number));
    expect(zs("topFirst")).toEqual([10, 0]);
    expect(zs("bottomFirst")).toEqual([0, 10]);
    expect(zs("repeated")).toEqual([10, 0]);
    expect(zs("nested")).toEqual([10, 0]);
  });
});

describe("qEdgeTopologyFilter", () => {
  it("sorts edges by how many faces they join", () => {
    const run = studio.run([
      {
        body: `
        fCuboid(context, id + "cube", { "corner1" : vector(0, 0, 0) * millimeter, "corner2" : vector(10, 10, 10) * millimeter });
        const sketch = newSketchOnPlane(context, id + "sketch", { "sketchPlane" : plane(vector(0, 0, 20) * millimeter, Z_DIRECTION) });
        skRectangle(sketch, "box", { "firstCorner" : vector(0, 0) * millimeter, "secondCorner" : vector(10, 5) * millimeter });
        skSolve(sketch);
        const count = function(query, topology) { return size(evaluateQuery(context, qEdgeTopologyFilter(query, topology))); };
        const cubeEdges = qCreatedBy(id + "cube", EntityType.EDGE);
        const sketchEntities = qCreatedBy(id + "sketch");
        setVariable(context, "cube", mapArray([EdgeTopology.WIRE, EdgeTopology.ONE_SIDED, EdgeTopology.TWO_SIDED, EdgeTopology.LAMINAR], t => count(cubeEdges, t)));
        setVariable(context, "sketch", mapArray([EdgeTopology.WIRE, EdgeTopology.ONE_SIDED, EdgeTopology.TWO_SIDED, EdgeTopology.LAMINAR], t => count(sketchEntities, t)));`,
      },
    ]);
    expect(run.features[0]?.fault?.message ?? run.features[0]?.status).toBe("OK");
    const counts = (name: string) =>
      (untag(variable(run, name)) as readonly FsValue[]).map((c) => untag(c));
    // [WIRE, ONE_SIDED, TWO_SIDED, LAMINAR]
    expect(counts("cube")).toEqual([0, 0, 12, 0]);
    // The sketch's wire has 4 edges; its region sheet's 4 boundary edges have one face each, and
    // the sketch's faces and bodies are filtered out.
    expect(counts("sketch")).toEqual([4, 4, 0, 4]);
  });
});

describe("qTangentConnectedEdges", () => {
  it("follows a filleted box's top loop around its rounded corners", () => {
    const run = studio.run([
      {
        body: `
        fCuboid(context, id + "box", { "corner1" : vector(0, 0, 0) * millimeter, "corner2" : vector(20, 20, 10) * millimeter });
        fillet(context, id + "fillet", { "entities" : qParallelEdges(qCreatedBy(id + "box", EntityType.EDGE), Z_DIRECTION), "radius" : 3 * millimeter });
        const edges = qOwnedByBody(qCreatedBy(id + "box", EntityType.BODY), EntityType.EDGE);
        const chain = qTangentConnectedEdges(qContainsPoint(edges, vector(10, 0, 10) * millimeter));
        setVariable(context, "count", size(evaluateQuery(context, chain)));
        setVariable(context, "lengthMm", evLength(context, { "entities" : chain }) / millimeter);
        setVariable(context, "allTop", size(evaluateQuery(context, qCoincidesWithPlane(chain, plane(vector(0, 0, 10) * millimeter, Z_DIRECTION)))));
        fCuboid(context, id + "cube", { "corner1" : vector(40, 0, 0) * millimeter, "corner2" : vector(50, 10, 10) * millimeter });
        setVariable(context, "sharp", size(evaluateQuery(context, qTangentConnectedEdges(qContainsPoint(qCreatedBy(id + "cube", EntityType.EDGE), vector(45, 0, 10) * millimeter)))));`,
      },
    ]);
    expect(run.features[0]?.fault?.message ?? run.features[0]?.status).toBe("OK");
    // Four 14 mm sides and four quarter circles of radius 3 mm.
    expect(numberVariable(run, "count")).toBe(8);
    expect(numberVariable(run, "lengthMm")).toBeCloseTo(56 + 6 * Math.PI, 6);
    expect(numberVariable(run, "allTop")).toBe(8);
    // A sharp cube edge chains to nothing else.
    expect(numberVariable(run, "sharp")).toBe(1);
  });
});

describe("qCapEntity", () => {
  it("finds a cap's edges and corners too, and leaves them out of the rest", () => {
    const queries = {
      start: "qCapEntity(ex, CapType.START)",
      either: "qCapEntity(ex, CapType.EITHER)",
      endFaces: "qCapEntity(ex, CapType.END, EntityType.FACE)",
      endEdges: "qCapEntity(ex, CapType.END, EntityType.EDGE)",
      endVertices: "qCapEntity(ex, CapType.END, EntityType.VERTEX)",
      untypedEdges: "qEntityFilter(qCapEntity(ex, CapType.END), EntityType.EDGE)",
      sideEdges: "qNonCapEntity(ex, EntityType.EDGE)",
      sides: "qNonCapEntity(ex)",
    };
    const run = studio.run([
      {
        body: `
        const sketch = newSketchOnPlane(context, id + "sketch", { "sketchPlane" : XY_PLANE });
        skRectangle(sketch, "box", { "firstCorner" : vector(0, 0) * millimeter, "secondCorner" : vector(10, 10) * millimeter });
        skSolve(sketch);
        const ex = id + "extrude";
        opExtrude(context, ex, { "entities" : qSketchRegion(id + "sketch"), "direction" : Z_DIRECTION, "endBound" : BoundingType.BLIND, "endDepth" : 10 * millimeter });
        ${Object.entries(queries)
          .map(
            ([name, query]) =>
              `setVariable(context, "${name}", size(evaluateQuery(context, ${query})));`,
          )
          .join("\n")}
        opChamfer(context, id + "chamfer", { "entities" : qEntityFilter(qCapEntity(ex, CapType.END), EntityType.EDGE), "chamferType" : ChamferType.EQUAL_OFFSETS, "width" : 1 * millimeter });`,
      },
    ]);
    expect(run.features[0]?.status, run.features[0]?.fault?.message).toBe("OK");
    const counts = Object.fromEntries(
      Object.keys(queries).map((name) => [name, numberVariable(run, name)]),
    );
    expect(counts).toEqual({
      start: 1 + 4 + 4,
      either: 2 * (1 + 4 + 4),
      endFaces: 1,
      endEdges: 4,
      endVertices: 4,
      untypedEdges: 4,
      sideEdges: 4,
      sides: 4 + 4,
    });
    // The top millimeter tapers from 10 x 10 to 8 x 8.
    expect(solidVolumes(run)).toEqual([
      expect.closeTo(900 + (100 + 64 + Math.sqrt(100 * 64)) / 3, 6),
    ]);
  });

  it("leaves out edges something cut into the cap since", () => {
    const run = studio.run([
      {
        body: `
        fCuboid(context, id + "block", { "corner1" : vector(0, 0, 0) * millimeter, "corner2" : vector(20, 20, 10) * millimeter });
        fCuboid(context, id + "tool", { "corner1" : vector(5, 5, 5) * millimeter, "corner2" : vector(15, 15, 30) * millimeter });
        opBoolean(context, id + "cut", { "tools" : qCreatedBy(id + "tool", EntityType.BODY), "targets" : qCreatedBy(id + "block", EntityType.BODY), "operationType" : BooleanOperationType.SUBTRACTION });
        const caps = qCapEntity(id + "block", CapType.EITHER, EntityType.EDGE);
        setVariable(context, "caps", size(evaluateQuery(context, caps)));
        setVariable(context, "cut", size(evaluateQuery(context, qIntersection([caps, qCreatedBy(id + "cut")]))));`,
      },
    ]);
    expect(run.features[0]?.status, run.features[0]?.fault?.message).toBe("OK");
    expect(numberVariable(run, "caps")).toBe(8);
    expect(numberVariable(run, "cut")).toBe(0);
  });

  it("keeps a cap's edge that merged with an older body's", () => {
    const run = studio.run([
      {
        body: `
        // The post's side leans in from 6 mm up, where the ledge's top meets it: one edge of both.
        const side = newSketchOnPlane(context, id + "side", { "sketchPlane" : plane(vector(0, 10, 0) * millimeter, -Y_DIRECTION, X_DIRECTION) });
        const corners = [vector(0, 0), vector(10, 0), vector(10, 6), vector(5, 12), vector(0, 12)];
        for (var i = 0; i < 5; i += 1)
            skLineSegment(side, "l" ~ i, { "start" : corners[i] * millimeter, "end" : corners[(i + 1) % 5] * millimeter });
        skSolve(side);
        opExtrude(context, id + "post", { "entities" : qSketchRegion(id + "side"), "direction" : -Y_DIRECTION, "endBound" : BoundingType.BLIND, "endDepth" : 10 * millimeter });
        const base = newSketchOnPlane(context, id + "base", { "sketchPlane" : XY_PLANE });
        skRectangle(base, "r", { "firstCorner" : vector(10, 0) * millimeter, "secondCorner" : vector(20, 10) * millimeter });
        skSolve(base);
        opExtrude(context, id + "ledge", { "entities" : qSketchRegion(id + "base"), "direction" : Z_DIRECTION, "endBound" : BoundingType.BLIND, "endDepth" : 6 * millimeter });
        opBoolean(context, id + "join", { "tools" : qBodyType(qUnion([qCreatedBy(id + "post", EntityType.BODY), qCreatedBy(id + "ledge", EntityType.BODY)]), BodyType.SOLID), "operationType" : BooleanOperationType.UNION });
        const top = qCapEntity(id + "ledge", CapType.END, EntityType.FACE);
        setVariable(context, "around", size(evaluateQuery(context, qAdjacent(top, AdjacencyType.EDGE, EntityType.EDGE))));
        setVariable(context, "caps", size(evaluateQuery(context, qCapEntity(id + "ledge", CapType.END, EntityType.EDGE))));`,
      },
    ]);
    expect(run.features[0]?.status, run.features[0]?.fault?.message).toBe("OK");
    expect(numberVariable(run, "around")).toBe(4);
    expect(numberVariable(run, "caps")).toBe(4);
  });

  it("keeps the first tool's value of an attribute that merged parts both have", () => {
    const cube = (id: string, from: number, to: number, value: number) =>
      `fCuboid(context, id + "${id}", { "corner1" : vector(${from}, ${from}, ${from}) * millimeter, "corner2" : vector(${to}, ${to}, ${to}) * millimeter });
       setAttribute(context, { "entities" : qCreatedBy(id + "${id}", EntityType.BODY), "name" : "tag", "attribute" : ${value} });
       setAttribute(context, { "entities" : qCreatedBy(id + "${id}", EntityType.BODY), "name" : "${id}", "attribute" : true });`;
    // One inside the other, the same block twice, and two that overlap.
    for (const [from, to] of [
      [2, 8],
      [0, 10],
      [5, 15],
    ] as const)
      for (const [first, second, value] of [
        ["one", "two", 1],
        ["two", "one", 2],
      ] as const) {
        const run = studio.run([
          {
            body: `${cube("two", 0, 10, 2)} ${cube("one", from, to, 1)}
            opBoolean(context, id + "join", { "tools" : qUnion([qCreatedBy(id + "${first}", EntityType.BODY), qCreatedBy(id + "${second}", EntityType.BODY)]), "operationType" : BooleanOperationType.UNION });
            setVariable(context, "value", size(evaluateQuery(context, qHasAttributeWithValue("tag", ${value}))));
            setVariable(context, "both", size(evaluateQuery(context, qIntersection([qHasAttribute("one"), qHasAttribute("two")]))));`,
          },
        ]);
        expect(run.features[0]?.status, run.features[0]?.fault?.message).toBe("OK");
        expect([numberVariable(run, "value"), numberVariable(run, "both")]).toEqual([1, 1]);
      }
  });

  it("finds neighbours in the seed's own part, where two parts hold the same edge", () => {
    const cube = (id: string, [x1, y1, z1]: number[], [x2, y2, z2]: number[]) =>
      `fCuboid(context, id + "${id}", { "corner1" : vector(${x1}, ${y1}, ${z1}) * millimeter, "corner2" : vector(${x2}, ${y2}, ${z2}) * millimeter });`;
    const run = studio.run([
      {
        body: `${cube("a", [0, 0, 0], [20, 20, 10])} ${cube("b", [2, 2, 0], [22, 22, 12])} ${cube("tool", [5, 5, 2], [10, 10, 30])}
        const parts = qUnion([qCreatedBy(id + "a", EntityType.BODY), qCreatedBy(id + "b", EntityType.BODY)]);
        opBoolean(context, id + "cut", { "tools" : qCreatedBy(id + "tool", EntityType.BODY), "targets" : parts, "operationType" : BooleanOperationType.SUBTRACTION });
        // The pocket's lower edge, one in each part.
        const seeds = qContainsPoint(qOwnedByBody(parts, EntityType.EDGE), vector(7, 5, 2) * millimeter);
        const next = qAdjacent(seeds, AdjacencyType.VERTEX, EntityType.EDGE);
        setVariable(context, "seeds", size(evaluateQuery(context, seeds)));
        setVariable(context, "next", size(evaluateQuery(context, next)));
        setVariable(context, "seedsAgain", size(evaluateQuery(context, qIntersection([next, seeds]))));`,
      },
    ]);
    expect(run.features[0]?.status, run.features[0]?.fault?.message).toBe("OK");
    expect(numberVariable(run, "seeds")).toBe(2);
    // Two along the floor and two upright ones, in each part.
    expect(numberVariable(run, "next")).toBe(8);
    expect(numberVariable(run, "seedsAgain")).toBe(0);
  });

  it("counts a seed as adjacent when it lies against another seed", () => {
    const run = studio.run([
      {
        body: `fCuboid(context, id + "block", { "corner1" : vector(0, 0, 0) * millimeter, "corner2" : vector(20, 20, 10) * millimeter });
        const sides = qParallelPlanes(qCreatedBy(id + "block", EntityType.FACE), vector(0, 0, 1), true);
        const top = qFarthestAlong(sides, vector(0, 0, 1));
        const around = qSubtraction(qCreatedBy(id + "block", EntityType.FACE), sides);
        const count = function(q) { return size(evaluateQuery(context, q)); };
        setVariable(context, "one", count(qAdjacent(top, AdjacencyType.EDGE, EntityType.FACE)));
        setVariable(context, "ring", count(qAdjacent(around, AdjacencyType.EDGE, EntityType.FACE)));
        setVariable(context, "opposite", count(qAdjacent(sides, AdjacencyType.EDGE, EntityType.FACE)));
        setVariable(context, "edges", count(qAdjacent(qLoopEdges(top), AdjacencyType.VERTEX, EntityType.EDGE)));
        setVariable(context, "alone", count(qAdjacent(qNthElement(qLoopEdges(top), 0), AdjacencyType.VERTEX, EntityType.EDGE)));`,
      },
    ]);
    expect(run.features[0]?.status, run.features[0]?.fault?.message).toBe("OK");
    // Next to the top: the four sides. Next to the sides: each other, the top and the bottom.
    expect(numberVariable(run, "one")).toBe(4);
    expect(numberVariable(run, "ring")).toBe(6);
    // Top and bottom don't touch, so neither is next to the other.
    expect(numberVariable(run, "opposite")).toBe(4);
    // The top's four edges meet each other, and the four upright ones. One alone meets four.
    expect(numberVariable(run, "edges")).toBe(8);
    expect(numberVariable(run, "alone")).toBe(4);
  });
});
