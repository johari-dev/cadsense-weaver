import { describe, expect, it } from "vite-plus/test";
import type { FeatureJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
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

describe("ribbed plates", () => {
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
        const taken = sharp.volumes[0]! - round.volumes[0]!;
        // The kernel builds a round to 0.0001 mm.
        const wrong = Math.abs(taken / 6 - between(a, ra, b, rb, r, corner));
        expect(wrong, where).toBeLessThan(1e-4 * Math.PI * r);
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
  });
});
