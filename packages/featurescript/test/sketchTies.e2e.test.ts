import { describe, expect, it } from "vite-plus/test";

import { ordered } from "../src/geometry/Model.ts";
import type { FeatureJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { amount, choice, circle, feature, flag, line, picks, TOP } from "./featureJson.ts";

/**
 * Sketch constraints Onshape's own tools write. Each sketch here is drawn at one size and tied at
 * another, so a constraint that's ignored or read wrongly leaves it at the drawn one. Ways a distance to
 * a circle goes wrong: it's measured to the circle's other side; it takes the first curve's side for the
 * second's; or it names one side only, and is built all the same.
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
  const { run, why } = solve(entities, constraints);
  expect(run.complete, why).toBe(true);
  const oc = run.oc!;
  const curves = ordered(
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
  expect(curves).toHaveLength(entities.filter(({ geometry }) => geometry).length);
  return curves;
};
const near = ([x, y]: Spot) => [expect.closeTo(x, 6), expect.closeTo(y, 6)];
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
    ["LEFT", 2, 2, 3],
    ["LEFT", 6, 12, 7],
    ["RIGHT", 9, 3, 8],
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
    for (const half of ["halfSpace0", "halfSpace1"])
      expect(solve(above, [distance("12 mm", "base", "ring", { [half]: "LEFT" })]).why).toMatch(
        /names a side of only one of its two curves/,
      );
  });
});
