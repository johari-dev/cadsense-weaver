import { assert, it } from "@effect/vitest";
import { OnshapeFeature } from "@t3tools/contracts";
import { FeatureScriptRuntime } from "@t3tools/featurescript";
import * as Schema from "effect/Schema";

import recorded from "../../mcp/toolkits/cad/fixtures/bracket.json" with { type: "json" };
import { writeModelFile } from "../models/writeModelFile.ts";
import { makeBuilder } from "./buildDraft.ts";
import { shapeDifference } from "./shapeDifference.ts";

// Failures these guard against: a hole or fillet of another size passes, or one of the right size in
// another place, also on a long part; a wrong part hides behind others; the same shape is refused,
// also with many faces that are nearly alike; a file read from disk, which is a view into a larger
// buffer, is misread; a closed surface with the faces of a solid passes for it.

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
    fileOf(
      order.map((fin) => {
        const [near, far] = [fin * 0.001, fin * 0.001 + 0.0005];
        return [
          [
            [0, near, 0],
            [0.8, near, 0],
            [0.8, far, 0],
            [0, far, 0],
          ],
        ];
      }),
    );
  const inOrder = Array.from({ length: 30 }, (_, fin) => fin);
  const shuffled = inOrder.map((fin) => (fin * 7) % 30);
  assert.isNull(shapeDifference(comb(shuffled), comb(inOrder)));
});

it("tells a surface from a solid with the same faces, where both files say which it is", () => {
  const square = [
    [0, 0, 0],
    [0.01, 0, 0],
    [0.01, 0.01, 0],
    [0, 0.01, 0],
  ];
  const [solid, surface, unknown] = [true, false, undefined].map((isSolid) =>
    fileOf([[square]], isSolid),
  ) as [Uint8Array, Uint8Array, Uint8Array];
  assert.isString(shapeDifference(surface, solid));
  assert.isString(shapeDifference(solid, surface));
  for (const same of [solid, surface, unknown]) {
    assert.isNull(shapeDifference(same, same));
    assert.isNull(shapeDifference(same, unknown));
  }
});

it("accepts walls around one axis, whose middles are the same, in any mesh and order", () => {
  /** Upright round walls, 4 mm high, each drawn with this many flat sides. */
  const walls = (radii: ReadonlyArray<number>, sides: number) =>
    fileOf(
      radii.map((radius) =>
        Array.from({ length: sides }, (_, side) => {
          const [from, to] = [side, side + 1].map((at) => {
            const angle = (at / sides) * 2 * Math.PI;
            return [radius * Math.cos(angle), radius * Math.sin(angle)] as const;
          }) as [readonly [number, number], readonly [number, number]];
          return [
            [...from, 0],
            [...to, 0],
            [...to, 0.004],
            [...from, 0.004],
          ];
        }),
      ),
    );
  for (const [inner, step] of [
    [0.03, 0.0005],
    [0.05, 0.001],
    [0.1, 0.002],
  ] as const) {
    const radii = Array.from({ length: 16 }, (_, wall) => inner + wall * step);
    for (const order of [radii, radii.toReversed(), radii.map((_, at) => radii[(at * 7) % 16]!)]) {
      assert.isNull(shapeDifference(walls(order, 64), walls(radii, 48)));
      assert.isNull(shapeDifference(walls(radii, 48), walls(order, 64)));
    }
    // One wall too wide, and nobody can stand in for it.
    const wrong = radii.with(15, radii[15]! * 1.03);
    assert.isString(shapeDifference(walls(wrong, 64), walls(radii, 48)));
  }
});

type Quad = ReadonlyArray<ReadonlyArray<number>>;
/** A model file with one body, whose faces are drawn with these quads. */
const fileOf = (faces: ReadonlyArray<ReadonlyArray<Quad>>, isSolid?: boolean) => {
  const quads = faces.flat();
  const ends = (perQuad: number) => {
    let end = 0;
    return faces.map((face) => (end += face.length * perQuad));
  };
  const body = {
    id: "body",
    name: "Body",
    faces: faces.map((_, face) => ({ id: `F${face}`, color: [255, 255, 255, 255] as const })),
    positions: quads.flat(2),
    normals: quads.flatMap(() => [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    faceVertexEnds: ends(4),
    indices: quads.flatMap((_, quad) => [0, 1, 2, 0, 2, 3].map((corner) => quad * 4 + corner)),
    faceEnds: ends(6),
  };
  const solidParts = isSolid === undefined ? {} : { body: isSolid };
  return writeModelFile([body], new Map(), { partColors: {}, solidParts, faceFeatureIds: {} });
};
