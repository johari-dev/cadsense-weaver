import { beforeAll, describe, expect, it } from "vite-plus/test";
import { numberVariable, partStudio, solidVolumes } from "./partStudio.ts";

/**
 * std's primitive features (fCone sketches a profile and revolves it) and its Revolve, end to end.
 *
 * Ways it goes wrong:
 * - A pointed cone (topRadius 0) sketches a zero-length segment, and the solver or OpenCascade
 *   throws out of the run instead of building the cone.
 * - The revolved profile comes out with the wrong radii, so the volume is off.
 * - A revolve's angles aren't read, so part of a turn comes out whole, or it starts or goes the
 *   wrong way.
 */
let studio: Awaited<ReturnType<typeof partStudio>>;
beforeAll(async () => {
  studio = await partStudio();
});

describe("fCone", () => {
  // A cone 20 mm tall on a 10 mm radius: pi r^2 h / 3 = 2094.395 mm^3 pointed, and the frustum
  // pi h (R^2 + R r + r^2) / 3 = 3665.191 mm^3 with a 5 mm top.
  it.each([
    [0, (Math.PI * 100 * 20) / 3],
    [5, (Math.PI * 20 * (100 + 50 + 25)) / 3],
  ])("builds a cone with a %i mm top radius", (top, volume) => {
    const run = studio.run([
      {
        body: `fCone(context, id + "cone", { "bottomCenter" : vector(0, 0, 0) * millimeter, "topCenter" : vector(0, 0, 20) * millimeter, "bottomRadius" : 10 * millimeter, "topRadius" : ${top} * millimeter });`,
      },
    ]);
    expect(run.features.map((f) => [f.status, f.fault?.message ?? null])).toEqual([["OK", null]]);
    const [solid] = solidVolumes(run);
    expect(solid!).toBeCloseTo(volume, 3);
  });
});

describe("part of a turn", () => {
  const bend = (operation: string) => {
    const run = studio.run([
      {
        body: `
        const sketch = newSketchOnPlane(context, id + "sketch", { "sketchPlane" : XY_PLANE });
        skCircle(sketch, "c", { "center" : vector(20, 0) * millimeter, "radius" : 3 * millimeter });
        skLineSegment(sketch, "axis", { "start" : vector(0, -5) * millimeter, "end" : vector(0, 5) * millimeter });
        skSolve(sketch);
        const axis = sketchEntityQuery(id + "sketch", EntityType.EDGE, "axis");
        const profile = qSketchRegion(id + "sketch");
        ${operation}
        const bodies = qBodyType(qCreatedBy(id + "bend", EntityType.BODY), BodyType.SOLID);
        setVariable(context, "z", evApproximateCentroid(context, { "entities" : bodies })[2] / millimeter);`,
      },
    ]);
    expect(run.features[0]?.status, run.features[0]?.fault?.message).toBe("OK");
    return { volume: solidVolumes(run)[0]!, z: numberVariable(run, "z") };
  };
  const feature = (angle: number, more = "") =>
    `revolve(context, id + "bend", { "bodyType" : ExtendedToolBodyType.SOLID, "operationType" : NewBodyOperationType.NEW, "entities" : profile, "axis" : axis, "fullRevolve" : false, "endBound" : RevolveBoundingType.BLIND, "angle" : ${angle} * degree${more} });`;
  const operation = (angles: string) =>
    `opRevolve(context, id + "bend", { "entities" : profile, "axis" : evAxis(context, { "axis" : axis }), ${angles} });`;
  /** Pappus: the circle's area times the way its middle goes. */
  const swept = (degrees: number) => ((9 * Math.PI * 2 * Math.PI * 20) / 360) * degrees;

  it("turns by the Revolve feature's angle, to one side or evenly to both", () => {
    const quarter = bend(feature(90));
    expect(quarter.volume).toBeCloseTo(swept(90), 4);
    // About +y, x turns towards -z.
    expect(quarter.z).toBeLessThan(-5);
    const other = bend(feature(90, ', "oppositeDirection" : true'));
    expect(other.z).toBeGreaterThan(5);
    const even = bend(feature(90, ', "symmetric" : true'));
    expect(even.volume).toBeCloseTo(swept(90), 4);
    expect(even.z).toBeCloseTo(0, 4);
  });

  it("takes opRevolve's angles as where it starts and ends", () => {
    // From 30 degrees before the profile to 30 after.
    const across = bend(operation('"angleForward" : 30 * degree, "angleBack" : 330 * degree'));
    expect(across.volume).toBeCloseTo(swept(60), 4);
    expect(across.z).toBeCloseTo(0, 4);
    const after = bend(operation('"angleForward" : 60 * degree, "angleBack" : 20 * degree'));
    expect(after.volume).toBeCloseTo(swept(40), 4);
    expect(after.z).toBeLessThan(-5);
    // The same angle twice is a whole turn.
    const whole = bend(operation('"angleForward" : 30 * degree, "angleBack" : 30 * degree'));
    expect(whole.volume).toBeCloseTo(swept(360), 4);
  });
});
