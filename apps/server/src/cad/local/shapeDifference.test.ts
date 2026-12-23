import { assert, it } from "@effect/vitest";
import { OnshapeFeature } from "@t3tools/contracts";
import { FeatureScriptRuntime } from "@t3tools/featurescript";
import * as Schema from "effect/Schema";

import recorded from "../../mcp/toolkits/cad/fixtures/bracket.json" with { type: "json" };
import { writeModelFile } from "../models/writeModelFile.ts";
import { makeBuilder } from "./buildDraft.ts";
import { shapeDifference } from "./shapeDifference.ts";

// Failures these guard against: a hole or fillet of another size passes, or one of the right size in
// another place, also on a long part; a wrong part hides behind others; the same shape is refused; a file read from disk,
// which is a view into a larger buffer, is misread.

const decodeFeatures = Schema.decodeSync(Schema.fromJsonString(Schema.Array(OnshapeFeature)));
const text = JSON.stringify(recorded.features);
/** The bracket with the first `from` after this feature's name replaced. */
const changed = (name: string, from: string, to: string) => {
  const at = text.indexOf(from, text.indexOf(`"name":"${name}"`));
  assert.isAbove(at, 0, `${name} has no ${from}`);
  return text.slice(0, at) + to + text.slice(at + from.length);
};

it("notices another size or place of any face, and accepts the same shape", async () => {
  const build = makeBuilder(await FeatureScriptRuntime.withGeometry(), {
    onFeature: () => undefined,
    onDrawing: () => undefined,
  });
  const shapeOf = (features: string) => {
    const { model, stop } = build({
      draft: features,
      features: decodeFeatures(features),
      references: [],
      mayFail: [],
    });
    assert.isNull(stop, JSON.stringify(stop));
    return model!;
  };
  const real = shapeOf(text);
  // As Node reads a small file: somewhere in the middle of a buffer that others share.
  const shared = Buffer.concat([Buffer.alloc(24, 7), real, Buffer.alloc(64, 7)]);
  const onshape = shared.subarray(24, 24 + real.length);

  assert.isNull(shapeDifference(shapeOf(`${text} `), onshape));
  for (const [name, from, to] of [
    ["Bore", "8 mm", "8.5 mm"],
    ["Corner fillet", "5 mm", "6 mm"],
    ["Root fillet", "2 mm", "2.5 mm"],
    // The same four holes, two of them a millimeter further.
    ["Drill pattern", "60 mm", "60.5 mm"],
  ] as const)
    assert.isString(shapeDifference(shapeOf(changed(name, from, to)), onshape), name);
  assert.isString(shapeDifference(null, onshape));
  assert.isString(shapeDifference(real, null));
  assert.isNull(shapeDifference(null, null));
});

it("is as strict on a long part, and finds a row of equal fins in any order", async () => {
  const build = makeBuilder(await FeatureScriptRuntime.withGeometry(), {
    onFeature: () => undefined,
    onDrawing: () => undefined,
  });
  const shapeOf = (features: string) =>
    build({
      draft: features,
      features: decodeFeatures(features),
      references: [],
      mayFail: [],
    }).model!;
  const long = text.replace('"80 mm"', '"1000 mm"');
  assert.notStrictEqual(long, text);
  const moved = long.replace('"60 mm"', '"61 mm"');
  assert.isString(shapeDifference(shapeOf(moved), shapeOf(long)));

  // Thirty fins of half a millimeter, as close together, on a long bar.
  const comb = (order: ReadonlyArray<number>) =>
    writeModelFile(
      [bodyOf(order.map((fin) => ({ id: `F${fin}`, at: fin * 0.001, length: 0.8 })))],
      new Map(),
      { partColors: {}, faceFeatureIds: {} },
    );
  const inOrder = Array.from({ length: 30 }, (_, fin) => fin);
  const shuffled = inOrder.map((fin) => (fin * 7) % 30);
  assert.isNull(shapeDifference(comb(shuffled), comb(inOrder)));
});

/** One body of flat strips, each a face of half a millimeter by `length`. */
const bodyOf = (
  strips: ReadonlyArray<{ readonly id: string; readonly at: number; readonly length: number }>,
) => ({
  id: "comb",
  name: "Comb",
  faces: strips.map(({ id }) => ({ id, color: [255, 255, 255, 255] as const })),
  positions: strips.flatMap(({ at, length }) =>
    [
      [0, at, 0],
      [length, at, 0],
      [length, at + 0.0005, 0],
      [0, at + 0.0005, 0],
    ].flat(),
  ),
  normals: strips.flatMap(() => [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
  faceVertexEnds: strips.map((_, index) => (index + 1) * 4),
  indices: strips.flatMap((_, index) => [0, 1, 2, 0, 2, 3].map((corner) => index * 4 + corner)),
  faceEnds: strips.map((_, index) => (index + 1) * 6),
});
