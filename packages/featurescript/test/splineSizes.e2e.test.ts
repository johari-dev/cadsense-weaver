import { describe, expect, it } from "vite-plus/test";
import { measureSolid } from "../src/builtins/edges.ts";
import { ordered } from "../src/geometry/Model.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { untag } from "../src/runtime/Value.ts";

/**
 * Volumes, areas, centers and moments of parts whose outline is one spline of many spans. The sizes
 * were worked out with SciPy from the outline's formula, span by span.
 *
 * Ways this goes wrong: the kernel skips the spline's knots and is off by up to threefold, or says a
 * good solid has no volume; volume and center disagree; a wall is measured whole though it's cut, or
 * its area comes out while its center doesn't; the larger of two is taken for the smaller; something
 * that was measured well before (a turned or swept outline, a spring) isn't, or takes far longer.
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
const star = (name: string, n: number, x = 0) => {
  const poles = Array.from({ length: n + 1 }, (_, i) => {
    const angle = (2 * Math.PI * (i % n)) / n;
    const reach = (i % n) % 2 === 0 ? 20 : 30;
    const round = (value: number) => Math.round(value * 1e6) / 1e6;
    return [(x + round(reach * Math.cos(angle))) / 1000, round(reach * Math.sin(angle)) / 1000];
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
    opExtrude(context, id + "${name}Solid", { "entities" : qSketchRegion(id + "${name}"), "direction" : Z_DIRECTION, "endBound" : BoundingType.BLIND, "endDepth" : 5 * millimeter });
    const ${name}Body = qCreatedBy(id + "${name}Solid", EntityType.BODY);`;
};
const record = (name: string, value: string) => `setVariable(context, "${name}", ${value});`;
const STAR_40 = { area: 1890.00375214, x: -0.116291162, rim: 266.604901021, about: 581211.271144 };
const STAR_300 = { area: 1909.699583195, x: -0.01553341 };
const within = (value: number, truth: number, share = 1e-6) =>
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
    within(r.number("all"), 2 * STAR_40.area + 5 * STAR_40.rim, 1e-9);
    const [x, y, z] = r.numbers("center");
    expect(x).toBeCloseTo(STAR_40.x, 5);
    expect(y).toBeCloseTo(0, 5);
    expect(z).toBeCloseTo(2.5, 5);
    // What the app measures a part by.
    const measured = measureSolid(r.oc, r.solids[0]!.shape)!;
    within(measured.volume, STAR_40.area * 5e-9);
    expect(measured.center[0] * 1000).toBeCloseTo(STAR_40.x, 5);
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
    within(r.number("volume"), STAR_300.area * 5, 1e-4);
    expect(untag(r.variables.getField("larger"))).toBe(true);
  });

  it("measures the solid when its wall is cut, and stops at that wall's own area", () => {
    const bored = `${star("a", 40)}
      fCylinder(context, id + "bore", { "topCenter" : vector(40, 0, 2.5) * millimeter, "bottomCenter" : vector(0, 0, 2.5) * millimeter, "radius" : 1 * millimeter });
      opBoolean(context, id + "cut", { "targets" : aBody, "tools" : qCreatedBy(id + "bore", EntityType.BODY), "operationType" : BooleanOperationType.SUBTRACTION });`;
    const volume = run(
      `${bored} ${record("volume", 'evVolume(context, { "entities" : aBody }) / millimeter^3')}`,
    );
    expect(volume.status, volume.why).toBe("OK");
    // The bore is about as long as the outline is wide there.
    const gone = STAR_40.area * 5 - volume.number("volume");
    expect(gone).toBeGreaterThan(Math.PI * 20);
    expect(gone).toBeLessThan(Math.PI * 30);
    const area = run(
      `${bored} ${record("area", 'evArea(context, { "entities" : qOwnedByBody(aBody, EntityType.FACE) })')}`,
    );
    expect(area.fault?.message).toMatch(/area of a wall with this spline outline can't be found/);
  });
});
