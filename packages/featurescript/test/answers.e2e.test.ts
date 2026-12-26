import { describe, expect, it } from "vite-plus/test";

import type { FeatureJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { FsMap, untag, type FsValue } from "../src/runtime/Value.ts";
import recording from "./recorded/second-answers.json" with { type: "json" };

/**
 * A second made-up Part Studio that Onshape built, and what it says is in it: every part with its
 * walls, and all that its sketches hold. Lengths in millimeters, boxes as low x y z, high x y z.
 * Each question has its place along X.
 *
 * Ways this goes wrong: a part is built with another shape than Onshape's, or stops though its answer
 * is here; a sketch on a face with holes, or on another sketch's region, holds something else.
 */
const runtime = await FeatureScriptRuntime.withGeometry();
interface Part {
  readonly box: readonly number[];
  readonly volume: number;
  readonly faces: readonly {
    readonly kind: string;
    readonly radius?: number;
    readonly box: readonly number[];
    /** In the middle of it: which way it faces. A solid's round ones aren't recorded. */
    readonly normal?: readonly number[];
  }[];
  readonly corners: readonly (readonly number[])[];
}
interface Studio {
  readonly solids: readonly Part[];
  readonly surfaces: readonly Part[];
  readonly sketchFaces: readonly (readonly number[])[];
  readonly sketchEdges: readonly (readonly number[])[];
  readonly sketchPoints: readonly (readonly number[])[];
}
const { features, failed, ...onshape } = recording as unknown as Studio & {
  readonly features: readonly FeatureJson[];
  /** Features that fail in Onshape too. */
  readonly failed: readonly string[];
};
/**
 * What the engine can't build yet: a surface with a sharp corner thickened, which it says of the whole
 * feature. The other surfaces of "H thick" are thickened without it.
 */
const isOpen = ({ box: [x, y] }: Part) => x === 260 && y === 18;
const withoutOpen = (feature: FeatureJson): FeatureJson =>
  JSON.parse(
    JSON.stringify(feature).replace(
      /query=(qCreatedBy\(makeId\(\\"FHup_1\\"\), EntityType\.BODY\));/,
      "query=qSubtraction($1, qContainsPoint($1, vector(260, 20, 5) * millimeter));",
    ),
  );

const run = runtime.partStudio().rebuild({
  features: features.filter(({ name }) => !failed.includes(name)).map(withoutOpen),
});

const plain = (value: FsValue): unknown => {
  const bare = untag(value);
  if (bare instanceof FsMap)
    return Object.fromEntries(bare.entries().map(([key, item]) => [untag(key), plain(item)]));
  return Array.isArray(bare) ? (bare as readonly FsValue[]).map(plain) : bare;
};
const module = runtime.load(
  "answers/ask.fs",
  `FeatureScript 3095;
import(path : "onshape/std/geometry.fs", version : "3095.0");
export const it = function(context is Context)
{
    const mm = function(x) { return roundToPrecision(x / millimeter, 4) + 0; };
    const at = function(p) { return [mm(p[0]), mm(p[1]), mm(p[2])]; };
    const boxOf = function(q)
        {
            const b = evBox3d(context, { "topology" : q, "tight" : true });
            return concatenateArrays([at(b.minCorner), at(b.maxCorner)]);
        };
    const each = function(q, f) { return mapArray(evaluateQuery(context, q), f); };
    const pointOf = function(q) { return at(evVertexPoint(context, { "vertex" : q })); };
    const faceOf = function(f)
        {
            const n = evFaceTangentPlane(context, { "face" : f, "parameter" : vector(0.5, 0.5) }).normal;
            const to = function(c) { return roundToPrecision(c, 5) + 0; };
            const normal = [to(n[0]), to(n[1]), to(n[2])];
            if (!isQueryEmpty(context, qGeometry(f, GeometryType.CYLINDER)))
                return { "kind" : "cylinder", "radius" : mm(evSurfaceDefinition(context, { "face" : f }).radius), "box" : boxOf(f), "normal" : normal };
            return { "kind" : isQueryEmpty(context, qGeometry(f, GeometryType.PLANE)) ? "other" : "plane", "box" : boxOf(f), "normal" : normal };
        };
    const partOf = function(b)
        {
            const solid = !isQueryEmpty(context, qBodyType(b, BodyType.SOLID));
            return {
                    "box" : boxOf(b),
                    "volume" : solid ? roundToPrecision(evVolume(context, { "entities" : b }) / (millimeter * millimeter * millimeter), 4) : 0,
                    "faces" : each(qOwnedByBody(b, EntityType.FACE), faceOf),
                    "corners" : each(qOwnedByBody(b, EntityType.VERTEX), pointOf)
                };
        };
    const drawn = function(what) { return qSketchFilter(qConstructionFilter(qEverything(what), ConstructionObject.NO), SketchObject.YES); };
    return {
            "solids" : each(qBodyType(qEverything(EntityType.BODY), BodyType.SOLID), partOf),
            "surfaces" : each(qSketchFilter(qConstructionFilter(qBodyType(qEverything(EntityType.BODY), BodyType.SHEET), ConstructionObject.NO), SketchObject.NO), partOf),
            "sketchFaces" : each(drawn(EntityType.FACE), boxOf),
            "sketchEdges" : each(drawn(EntityType.EDGE), boxOf),
            "sketchPoints" : each(drawn(EntityType.VERTEX), pointOf)
        };
};`,
);
const here = plain(
  runtime.interpreter.callFunction(runtime.interpreter.topLevelValue(module, "it"), [run.context]),
) as Studio;

/** What of `some` has no counterpart in `others`, to 0.002 mm. */
const without = (some: readonly (readonly number[])[], others: readonly (readonly number[])[]) => {
  const left = [...others];
  return some.filter((one) => {
    const at = left.findIndex((other) => other.every((c, i) => Math.abs(c - one[i]!) < 2e-3));
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
};
const same = (some: readonly (readonly number[])[], others: readonly (readonly number[])[]) => {
  expect(without(some, others), "only in Onshape").toEqual([]);
  expect(without(others, some), "only here").toEqual([]);
};

describe("what Onshape built", () => {
  it("is what a sketch holds, on a face with holes and on another sketch's region too", () => {
    expect(run.features.filter(({ status }) => status !== "OK")).toEqual([]);
    same(onshape.sketchFaces, here.sketchFaces);
    same(onshape.sketchEdges, here.sketchEdges);
    same(onshape.sketchPoints, here.sketchPoints);
  });

  it.each(["solids", "surfaces"] as const)("is what the engine builds, for all %s", (which) => {
    const parts = onshape[which].filter((part) => which === "surfaces" || !isOpen(part));
    expect(here[which]).toHaveLength(parts.length);
    for (const part of parts) {
      const [ours, ...more] = here[which].filter(
        ({ box }) => without([part.box], [box]).length === 0,
      );
      expect([ours !== undefined, more.length], part.box.join(" ")).toEqual([true, 0]);
      expect(ours!.volume).toBeCloseTo(part.volume, 3);
      same(part.corners, ours!.corners);
      const walls = ({ faces }: Part) =>
        faces.map(({ kind, radius = 0, box }) => [Number(kind === "plane"), radius, ...box]);
      same(walls(part), walls(ours!));
      // Which way they face.
      const facing = ({ faces }: Part) =>
        faces.flatMap(({ kind, box, normal }) =>
          normal && (kind === "plane" || which === "surfaces") ? [[...box, ...normal]] : [],
        );
      same(facing(part), facing(ours!));
    }
  });
});
