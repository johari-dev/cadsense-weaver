import { describe, expect, it } from "vite-plus/test";
import { sameSurface } from "../src/builtins/faceEdit.ts";
import { measureSolid } from "../src/builtins/edges.ts";
import { integrated } from "../src/geometry/Measure.ts";
import { ordered } from "../src/geometry/Model.ts";
import { wasmMemoryBytes } from "../src/geometry/occt.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { untag } from "../src/runtime/Value.ts";

/**
 * Volumes, areas, centers and moments of parts with a spline outline of many spans. The sizes were
 * worked out with SciPy from the outline's formula, span by span, and turned ones by Pappus's rule.
 *
 * Ways this goes wrong: a spline's knots are skipped, by up to threefold, or a good solid is said to
 * have no volume, or built inside out; the volume is right and the center or the moments aren't, most
 * of all in a small part or far from the origin; a wall that's cut is measured whole; the larger of two
 * is taken for the smaller; measuring takes seconds, or memory that isn't given back; something that
 * was measured well before isn't.
 */

const runtime = await FeatureScriptRuntime.withGeometry();
let count = 0;
const run = (body: string) => {
  const module = runtime.load(
    `test/splineSizes${count++}.fs`,
    `FeatureScript 3095;
import(path : "onshape/std/geometry.fs", version : "3095.0");
export const test = defineFeature(function(context is Context, id is Id, definition is map)
precondition {}
{
${body}
});`,
  );
  const result = runtime.runFeatures([{ module, feature: "test" }]);
  const [feature] = result.features;
  const read = (name: string) => untag(feature!.variables.getField(name));
  return {
    ...feature!,
    why:
      feature!.fault?.message ?? JSON.stringify(feature!.exceptions.map(({ message }) => message)),
    number: (name: string) => Number(read(name)),
    numbers: (name: string) => (read(name) as unknown[]).map((n) => Number(untag(n as never))),
    solids: ordered(
      result.geometry!,
      ({ type, bodyType }) => type === "BODY" && bodyType === "SOLID",
    ),
    oc: result.oc!,
  };
};

/** A closed quadratic spline over a star of `n` points, by turns 20 and 30 mm from its middle. */
const star = (name: string, n: number, x = 0, size = 1) => {
  const poles = Array.from({ length: n + 1 }, (_, i) => {
    const angle = (2 * Math.PI * (i % n)) / n;
    const reach = (i % n) % 2 === 0 ? 20 : 30;
    const round = (value: number) => Math.round(value * 1e6) / 1e6;
    return [(x + round(reach * Math.cos(angle))) / 1000, round(reach * Math.sin(angle)) / 1000].map(
      (n) => n * size,
    );
  });
  const inner = n - 2;
  const knots = [
    0,
    0,
    0,
    ...Array.from({ length: inner }, (_, i) => (i + 1) / (inner + 1)),
    1,
    1,
    1,
  ];
  return `const ${name} = newSketchOnPlane(context, id + "${name}", { "sketchPlane" : XY_PLANE });
    skSpline(${name}, "outline", {});
    skSetInitialGuess(${name}, { "outline" : [${[1, 0, 2, n + 1, ...poles.flat(), ...knots].join(", ")}] });
    skSolve(${name});
    opExtrude(context, id + "${name}Solid", { "entities" : qSketchRegion(id + "${name}"), "direction" : Z_DIRECTION, "endBound" : BoundingType.BLIND, "endDepth" : ${5 * size} * millimeter });
    const ${name}Body = qCreatedBy(id + "${name}Solid", EntityType.BODY);`;
};
const record = (name: string, value: string) => `setVariable(context, "${name}", ${value});`;
const STAR_40 = { area: 1890.00375214, x: -0.116291162, rim: 266.604901021, about: 581211.271144 };
const STAR_300 = { area: 1909.699583195, x: -0.01553341 };
const within = (value: number, truth: number, share = 1e-9) =>
  expect(Math.abs(value / truth - 1), `${value} for ${truth}`).toBeLessThan(share);

describe("sizes of parts with a spline outline", () => {
  it("finds the volume, the center, the moments and the areas", () => {
    const r = run(`${star("a", 40)}
      ${record("volume", 'evVolume(context, { "entities" : aBody }) / millimeter^3')}
      const mass = evApproximateMassProperties(context, { "entities" : aBody, "density" : 1 * kilogram / meter^3 });
      ${record("center", "mass.centroid / millimeter")}
      ${record("mass", "mass.mass / kilogram")}
      ${record("about", "(mass.inertia / (kilogram * meter^2))[2][2]")}
      ${record("all", 'evArea(context, { "entities" : qOwnedByBody(aBody, EntityType.FACE) }) / millimeter^2')}`);
    expect(r.status, r.why).toBe("OK");
    within(r.number("volume"), STAR_40.area * 5);
    within(r.number("mass"), STAR_40.area * 5e-9);
    within(r.number("about"), STAR_40.about * 5e-15);
    within(r.number("all"), 2 * STAR_40.area + 5 * STAR_40.rim);
    const [x, y, z] = r.numbers("center");
    expect(x).toBeCloseTo(STAR_40.x, 8);
    expect(y).toBeCloseTo(0, 8);
    expect(z).toBeCloseTo(2.5, 8);
    // What the app measures a part by.
    const measured = measureSolid(r.oc, r.solids[0]!.shape)!;
    within(measured.volume, STAR_40.area * 5e-9);
    expect(measured.center[0] * 1000).toBeCloseTo(STAR_40.x, 8);
  });

  it("measures the wall of a single span too", () => {
    // A quarter turn of an ellipse of 20 by 10 mm is 24.2211 mm long: a E(e) over the quarter.
    const r = run(`const s = newSketchOnPlane(context, id + "s", { "sketchPlane" : XY_PLANE });
      skEllipse(s, "outline", { "center" : vector(0, 0) * meter, "majorRadius" : 20 * millimeter, "minorRadius" : 10 * millimeter });
      skSolve(s);
      opExtrude(context, id + "e", { "entities" : qSketchRegion(id + "s"), "direction" : Z_DIRECTION, "endBound" : BoundingType.BLIND, "endDepth" : 1 * millimeter });
      ${record("wall", 'evArea(context, { "entities" : qNonCapEntity(id + "e", EntityType.FACE) }) / millimeter^2')}`);
    expect(r.status, r.why).toBe("OK");
    expect(r.number("wall")).toBeCloseTo(96.8844822055, 8);
  });

  it("builds and measures one of 300 spans, and tells the larger part", () => {
    // The quick measure is off by a third of the size and more here, or below zero.
    const r = run(`${star("a", 40)} ${star("b", 300, 100)}
      ${record("volume", 'evVolume(context, { "entities" : bBody }) / millimeter^3')}
      ${record("larger", "evaluateQuery(context, qLargest(qUnion([aBody, bBody]))) == evaluateQuery(context, bBody)")}`);
    expect(r.status, r.why).toBe("OK");
    within(r.number("volume"), STAR_300.area * 5);
    expect(untag(r.variables.getField("larger"))).toBe(true);
  });

  it("tells two parts of nearly one size apart", () => {
    // 9548.4979 and 9548.6 mm3.
    const r = run(`${star("a", 300)}
      fCuboid(context, id + "box", { "corner1" : vector(100, 0, 0) * millimeter, "corner2" : vector(120, 10, 47.743) * millimeter });
      const box = qCreatedBy(id + "box", EntityType.BODY);
      ${record("isBox", "evaluateQuery(context, qLargest(qUnion([aBody, box]))) == evaluateQuery(context, box)")}`);
    expect(r.status, r.why).toBe("OK");
    expect(untag(r.variables.getField("isBox"))).toBe(true);
  });

  it("keeps a small part's center and moments, and a far one's", () => {
    const r = run(`${star("a", 40, 0, 0.005)}
      const mass = evApproximateMassProperties(context, { "entities" : aBody, "density" : 1 * kilogram / meter^3 });
      ${record("center", "mass.centroid / millimeter")}
      ${record("about", "(mass.inertia / (kilogram * meter^2))[2][2]")}
      opTransform(context, id + "far", { "bodies" : aBody, "transform" : transform(vector(10, 0, 0) * meter) });
      const far = evApproximateMassProperties(context, { "entities" : aBody, "density" : 1 * kilogram / meter^3 });
      ${record("farAbout", "(far.inertia / (kilogram * meter^2))[2][2]")}`);
    expect(r.status, r.why).toBe("OK");
    expect(r.numbers("center")[0]).toBeCloseTo(STAR_40.x * 0.005, 10);
    within(r.number("about"), STAR_40.about * 5e-15 * 0.005 ** 5);
    within(r.number("farAbout"), STAR_40.about * 5e-15 * 0.005 ** 5, 1e-6);
  });

  it("measures turned, swept and cut ones", () => {
    const outline = (n: number) => star("a", n, 50).split("opExtrude")[0]!;
    const turned = (n: number, degrees: number) => `${outline(n)}
      opRevolve(context, id + "r", { "entities" : qSketchRegion(id + "a"), "axis" : line(vector(0, 0, 0) * meter, Y_DIRECTION), "angleForward" : ${degrees} * degree });
      ${record("volume", 'evVolume(context, { "entities" : qCreatedBy(id + "r", EntityType.BODY) }) / millimeter^3')}`;
    for (const [n, degrees, volume] of [
      [40, 63, 103666.711],
      [100, 360, 598086.572],
      [300, 360, 599763.433],
    ] as const) {
      const r = run(turned(n, degrees));
      expect(r.status, `${n} points: ${r.why}`).toBe("OK");
      expect(r.number("volume"), `${n} points`).toBeCloseTo(volume, 2);
    }
    // Swept straight up, its walls are other surfaces, and it isn't inside out.
    const swept = run(`${star("a", 100).split("opExtrude")[0]!}
      const path = newSketchOnPlane(context, id + "path", { "sketchPlane" : plane(vector(0, 0, 0) * meter, vector(0, -1, 0), vector(1, 0, 0)) });
      skLineSegment(path, "up", { "start" : vector(0, 0) * millimeter, "end" : vector(0, 5) * millimeter });
      skSolve(path);
      opSweep(context, id + "e", { "profiles" : qSketchRegion(id + "a"), "path" : sketchEntityQuery(id + "path", EntityType.EDGE, "up") });
      const body = qCreatedBy(id + "e", EntityType.BODY);
      ${record("volume", 'evVolume(context, { "entities" : body }) / millimeter^3')}
      ${record("area", 'evArea(context, { "entities" : qOwnedByBody(body, EntityType.FACE) }) / millimeter^2')}`);
    expect(swept.status, swept.why).toBe("OK");
    expect(swept.number("volume")).toBeCloseTo(9527.727161, 4);
    expect(swept.number("area")).toBeCloseTo(6507.452973, 4);
    // Cut aslant through its middle: two halves of one volume, by symmetry.
    const cut = run(`${star("a", 40)}
      opPlane(context, id + "p", { "plane" : plane(vector(0, 0, 2.5) * millimeter, normalize(vector(0, 0.05, 1))), "width" : 1 * meter, "height" : 1 * meter });
      opSplitPart(context, id + "cut", { "targets" : aBody, "tool" : qCreatedBy(id + "p", EntityType.BODY) });
      ${record("halves", 'mapArray(evaluateQuery(context, aBody), function(half) { return evVolume(context, { "entities" : half }) / millimeter^3; })')}`);
    expect(cut.status, cut.why).toBe("OK");
    const halves = cut.numbers("halves");
    expect(halves).toHaveLength(2);
    for (const half of halves) within(half, STAR_40.area * 2.5, 1e-6);
  });

  it("measures what's left where a wall is bored through, and that wall", () => {
    const r = run(`${star("a", 40)}
      fCylinder(context, id + "bore", { "topCenter" : vector(40, 0, 2.5) * millimeter, "bottomCenter" : vector(0, 0, 2.5) * millimeter, "radius" : 1 * millimeter });
      opBoolean(context, id + "cut", { "targets" : aBody, "tools" : qCreatedBy(id + "bore", EntityType.BODY), "operationType" : BooleanOperationType.SUBTRACTION });
      ${record("volume", 'evVolume(context, { "entities" : aBody }) / millimeter^3')}
      ${record("wall", 'evArea(context, { "entities" : qNonCapEntity(id + "aSolid", EntityType.FACE) }) / millimeter^2')}`);
    expect(r.status, r.why).toBe("OK");
    expect(STAR_40.area * 5 - r.number("volume")).toBeCloseTo(65.503064, 3);
    expect(STAR_40.rim * 5 - r.number("wall")).toBeCloseTo(6.970358, 4);
  });

  it("builds a sweep downwards the right way out, with a hole", () => {
    const profile = Array.from({ length: 21 }, (_, i) => {
      const angle = (2 * Math.PI * (i % 20)) / 20;
      const reach = 10 + 1.5 * Math.cos(4 * angle);
      return `vector(${(reach * Math.cos(angle)).toFixed(9)}, ${(reach * Math.sin(angle)).toFixed(9)}) * millimeter`;
    });
    const swept = (z: number) =>
      run(`const s = newSketchOnPlane(context, id + "s", { "sketchPlane" : XY_PLANE });
        skFitSpline(s, "outline", { "points" : [${profile.join(", ")}] });
        skCircle(s, "hole", { "center" : vector(0, 0) * meter, "radius" : 3 * millimeter });
        skSolve(s);
        const path = newSketchOnPlane(context, id + "path", { "sketchPlane" : plane(vector(0, 0, 0) * meter, vector(0, -1, 0), vector(1, 0, 0)) });
        skLineSegment(path, "way", { "start" : vector(0, 0) * millimeter, "end" : vector(0, ${z}) * millimeter });
        skSolve(path);
        opSweep(context, id + "e", { "profiles" : qContainsPoint(qSketchRegion(id + "s"), vector(5, 0, 0) * millimeter), "path" : sketchEntityQuery(id + "path", EntityType.EDGE, "way"), "hasScale" : true, "scaleFactor" : 0.6 });
        ${record("volume", 'evVolume(context, { "entities" : qCreatedBy(id + "e", EntityType.BODY) }) / millimeter^3')}`);
    for (const z of [100, -100]) {
      const r = swept(z);
      expect(r.status, `${z}: ${r.why}`).toBe("OK");
      // Narrowing to 0.6, (1 + 0.6 + 0.36) / 3 of the straight one's 28911.944142.
      expect(r.number("volume"), `${z}`).toBeCloseTo(18889.13684, 4);
    }
  });

  it("measures a face past where its surface comes round", () => {
    // Half a tube wall of radius 10 and height 20 mm: a surface that closes after 4, from 3 to 5.
    const { oc } = run(star("a", 5));
    const [h, w] = [Math.SQRT1_2, 0.01];
    const ring = [
      [1, 0],
      [1, 1],
      [0, 1],
      [-1, 1],
      [-1, 0],
      [-1, -1],
      [0, -1],
      [1, -1],
    ];
    const poles = new oc.NCollection_Array2_gp_Pnt(1, 8, 1, 2);
    const weights = new oc.NCollection_Array2_double(1, 8, 1, 2);
    ring.forEach(([x, y], i) =>
      [0, 0.02].forEach((z, k) => {
        poles.SetValue(i + 1, k + 1, new oc.gp_Pnt(x! * w, y! * w, z));
        weights.SetValue(i + 1, k + 1, i % 2 ? h : 1);
      }),
    );
    const doubles = (list: number[]) => {
      const array = new oc.NCollection_Array1_double(1, list.length);
      list.forEach((n, i) => array.SetValue(i + 1, n));
      return array;
    };
    const times = (list: number[]) => {
      const array = new oc.NCollection_Array1_int(1, list.length);
      list.forEach((n, i) => array.SetValue(i + 1, n));
      return array;
    };
    const surface = new oc.Geom_BSplineSurface(
      poles,
      weights,
      doubles([0, 1, 2, 3, 4]),
      doubles([0, 1]),
      times([2, 2, 2, 2, 2]),
      times([2, 2]),
      2,
      1,
      true,
      false,
    );
    for (const [from, to] of [
      [1, 3],
      [3, 5],
    ] as const) {
      const face = new oc.BRepBuilderAPI_MakeFace(surface, from, to, 0, 1, 1e-9).Face();
      const { size, center } = integrated(oc, face, 2)!;
      within(size, Math.PI * 0.01 * 0.02);
      // Its middle is 2/π of the radius out, on the side it's on.
      expect(center[0]).toBeCloseTo(((from === 1 ? -1 : 1) * 0.02) / Math.PI, 12);
      expect(center[1]).toBeCloseTo(0, 12);
    }
  });

  // Trims can be disjoint on the same underlying patch. Two offset patches
  // can have overlapping boxes yet be separate. Projecting every such pair
  // makes the kernel retain hundreds of megabytes on a single patterned part.
  it("compares trimmed bilinear walls without projecting distant pairs", () => {
    const { oc } = run(star("a", 5));
    const knots = new oc.NCollection_Array1_double(1, 2);
    const times = new oc.NCollection_Array1_int(1, 2);
    for (const i of [1, 2]) {
      knots.SetValue(i, i - 1);
      times.SetValue(i, 2);
    }
    const wall = (height: number, start: number, end: number) => {
      const poles = new oc.NCollection_Array2_gp_Pnt(1, 2, 1, 2);
      const weights = new oc.NCollection_Array2_double(1, 2, 1, 2);
      for (const i of [0, 1])
        for (const j of [0, 1]) {
          poles.SetValue(i + 1, j + 1, new oc.gp_Pnt(i, j, i + j + 0.01 * i * j + height));
          weights.SetValue(i + 1, j + 1, 1);
        }
      const surface = new oc.Geom_BSplineSurface(
        poles,
        weights,
        knots,
        knots,
        times,
        times,
        1,
        1,
        false,
        false,
      );
      return new oc.BRepBuilderAPI_MakeFace(surface, start, end, 0, 1, 1e-9).Face();
    };
    const first = wall(0, 0, 0.3);
    expect(sameSurface(oc, first, wall(0, 0.6, 1))).toBe(true);
    expect(sameSurface(oc, first, wall(1e-8, 0, 1))).toBe(true);
    const other = wall(0.1, 0, 1);
    const initial = wasmMemoryBytes(oc);
    for (let i = 0; i < 400; i++) expect(sameSurface(oc, first, other)).toBe(false);
    expect(wasmMemoryBytes(oc) - initial).toBeLessThan(64 * 1024 ** 2);
  });

  it("measures lofts, cut aslant too", () => {
    const top = star("b", 40)
      .split("opExtrude")[0]!
      .replace("XY_PLANE", "plane(vector(0, 0, 5) * millimeter, Z_DIRECTION, X_DIRECTION)");
    const r = run(`${star("a", 40).split("opExtrude")[0]!} ${top}
      opLoft(context, id + "loft", { "profileSubqueries" : [qSketchRegion(id + "a"), qSketchRegion(id + "b")] });
      const body = qCreatedBy(id + "loft", EntityType.BODY);
      ${record("whole", 'evVolume(context, { "entities" : body }) / millimeter^3')}
      opPlane(context, id + "p", { "plane" : plane(vector(0, 0, 2.5) * millimeter, normalize(vector(0, 0.05, 1))), "width" : 1 * meter, "height" : 1 * meter });
      opSplitPart(context, id + "cut", { "targets" : body, "tool" : qCreatedBy(id + "p", EntityType.BODY) });
      ${record("halves", 'mapArray(evaluateQuery(context, body), function(half) { return evVolume(context, { "entities" : half }) / millimeter^3; })')}
      ${record("area", 'evArea(context, { "entities" : qOwnedByBody(body, EntityType.FACE) }) / millimeter^2')}`);
    expect(r.status, r.why).toBe("OK");
    within(r.number("whole"), STAR_40.area * 5, 1e-7);
    for (const half of r.numbers("halves")) within(half, STAR_40.area * 2.5, 1e-6);
    within(r.number("area"), 8897.761574, 1e-6);
  });

  it("stops at one the kernel builds inside out, its knots far from even", () => {
    const outline = [
      [20, 0],
      [20, 10],
      [20, 20],
      [10, 20],
      [0, 20],
      [0, 10],
      [0, 0],
      [10, 5],
      [20, 0],
    ];
    const knots = [0, 0, 0, 1e-4, 2e-4, 3e-4, 4e-4, 5e-4, 6e-4, 1, 1, 1];
    const guess = [1, 0, 2, 9, ...outline.flat().map((n) => n / 1000), ...knots];
    const r = run(`const s = newSketchOnPlane(context, id + "s", { "sketchPlane" : XY_PLANE });
      skSpline(s, "outline", {});
      skSetInitialGuess(s, { "outline" : [${guess.join(", ")}] });
      skSolve(s);
      opExtrude(context, id + "e", { "entities" : qSketchRegion(id + "s"), "direction" : Z_DIRECTION, "endBound" : BoundingType.BLIND, "endDepth" : 5 * millimeter });`);
    expect(r.fault?.message).toMatch(/has no positive volume/);
  });

  it("gives a sheet no volume, and a turned part all its moments", () => {
    const r = run(`${star("a", 40)}
      opExtractSurface(context, id + "wall", { "faces" : qNonCapEntity(id + "aSolid", EntityType.FACE) });
      const wall = qCreatedBy(id + "wall", EntityType.BODY);
      ${record("sheet", 'evVolume(context, { "entities" : wall }) / millimeter^3')}
      ${record("both", 'evVolume(context, { "entities" : qUnion([wall, aBody]) }) / millimeter^3')}
      opTransform(context, id + "turn", { "bodies" : aBody, "transform" : rotationAround(line(vector(0, 0, 0) * meter, X_DIRECTION), 30 * degree) });
      const mass = evApproximateMassProperties(context, { "entities" : aBody, "density" : 1 * kilogram / meter^3 });
      const inertia = mass.inertia / (kilogram * meter^2);
      ${record("yz", "[inertia[1][1], inertia[1][2], inertia[2][1], inertia[2][2]]")}`);
    expect(r.status, r.why).toBe("OK");
    expect(r.number("sheet")).toBe(0);
    within(r.number("both"), STAR_40.area * 5);
    // Upright its moments are about z and, half of that and a plate's 5²/12, about y: turned by 30
    // degrees, they mix by cos² and sin², and their difference by sin cos.
    const [yy, yz, zy, zz] = r.numbers("yz") as [number, number, number, number];
    const [upright, apart] = [STAR_40.about * 5e-15, Math.PI / 6];
    const flat = (yy * Math.cos(apart) ** 2 - zz * Math.sin(apart) ** 2) / Math.cos(2 * apart);
    within(yy + zz - flat, upright);
    within(yz, (flat - upright) * Math.sin(apart) * Math.cos(apart), 1e-8);
    expect(zy).toBe(yz);
  });

  it("splits a sheet of such walls", () => {
    const r = run(`${star("a", 40)}
      opExtractSurface(context, id + "wall", { "faces" : qNonCapEntity(id + "aSolid", EntityType.FACE) });
      opPlane(context, id + "p", { "plane" : plane(vector(0, 0, 1) * millimeter, vector(0, 0, 1)), "width" : 1 * meter, "height" : 1 * meter });
      opSplitPart(context, id + "cut", { "targets" : qCreatedBy(id + "wall", EntityType.BODY), "tool" : qCreatedBy(id + "p", EntityType.BODY), "keepType" : SplitOperationKeepType.KEEP_FRONT });
      ${record("area", 'evArea(context, { "entities" : qOwnedByBody(qCreatedBy(id + "wall", EntityType.BODY), EntityType.FACE) }) / millimeter^2')}`);
    expect(r.status, r.why).toBe("OK");
    within(r.number("area"), STAR_40.rim * 4, 1e-6);
  });

  it("gives back the memory it takes", () => {
    const { oc, solids } = run(star("a", 100));
    const { shape } = solids[0]!;
    integrated(oc, shape, 2);
    const before = wasmMemoryBytes(oc);
    expect(before).toBeGreaterThan(0);
    for (let i = 0; i < 30; i++) expect(integrated(oc, shape, 2)).not.toBeNull();
    expect(wasmMemoryBytes(oc) - before).toBeLessThan(2 ** 24);
  });
});
