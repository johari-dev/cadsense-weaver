import { assert, it } from "@effect/vitest";
import { OnshapeFeature } from "@t3tools/contracts";
import { FeatureScriptRuntime } from "@t3tools/featurescript";
import * as Schema from "effect/Schema";

import recorded from "../../mcp/toolkits/cad/fixtures/bracket.json" with { type: "json" };
import { writeModelFile } from "../models/writeModelFile.ts";
import { makeBuilder } from "./buildDraft.ts";
import { shapeDifference } from "./shapeDifference.ts";

// Failures these guard against: another size, place, turn or bend of any face passes, also on a long
// part or behind other parts; the same shape is refused, also with many faces that are nearly alike or
// with other triangles; a surface passes for a solid; a file from disk, which is a view into a larger
// buffer, is misread; a large part takes minutes.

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

it("tells apart what differs only between the middles and the sizes of its faces", () => {
  type Outline = (angle: number) => readonly [number, number];
  /** One smooth wall around the axis, 12 mm high, that starts at another place when it is turned. */
  const wall = (outline: Outline, sides: number, turned = 0) => {
    const at = (angle: number) => {
      const [x, y] = outline(angle);
      const [cos, sin] = [Math.cos(turned), Math.sin(turned)];
      return [x * cos - y * sin, x * sin + y * cos] as const;
    };
    const normals = new Map<string, ReadonlyArray<number>>();
    const corner = (side: number, height: number) => {
      const angle = (side / sides) * 2 * Math.PI;
      const point = [...at(angle), height];
      const [[ax, ay], [bx, by]] = [at(angle - 1e-4), at(angle + 1e-4)];
      const length = Math.hypot(bx - ax, by - ay);
      normals.set(point.join(), [(by - ay) / length, (ax - bx) / length, 0]);
      return point;
    };
    const quads = Array.from({ length: sides }, (_, side) => [
      corner(side, 0),
      corner(side + 1, 0),
      corner(side + 1, 0.012),
      corner(side, 0.012),
    ]);
    return fileOf([quads], undefined, (point) => normals.get(point.join())!);
  };
  const oval: Outline = (angle) => [0.04 * Math.cos(angle), 0.01 * Math.sin(angle)];
  // As wide in every direction by any average, so only the surface itself shows how it is turned.
  const clover: Outline = (angle) => {
    const radius = 0.03 + 0.002 * Math.cos(4 * angle);
    return [radius * Math.cos(angle), radius * Math.sin(angle)];
  };
  for (const [outline, turned] of [
    [oval, Math.PI / 2],
    [oval, 0.1],
    [clover, Math.PI / 4],
  ] as const) {
    assert.isString(shapeDifference(wall(outline, 96, turned), wall(outline, 96)));
    assert.isString(shapeDifference(wall(outline, 96), wall(outline, 24, turned)));
  }
  // The same ones, drawn with other triangles and from another place on.
  assert.isNull(shapeDifference(wall(oval, 200), wall(oval, 24)));
  assert.isNull(shapeDifference(wall(oval, 96, Math.PI), wall(oval, 40)));
  assert.isNull(shapeDifference(wall(clover, 96, Math.PI / 2), wall(clover, 60)));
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
      undefined,
      ([x, y]) => [x! / Math.hypot(x!, y!), y! / Math.hypot(x!, y!), 0],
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
const fileOf = (
  faces: ReadonlyArray<ReadonlyArray<Quad>>,
  isSolid?: boolean,
  normalAt: (corner: ReadonlyArray<number>) => ReadonlyArray<number> = () => [0, 0, 1],
) => {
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
    normals: quads.flatMap((quad) => quad.flatMap(normalAt)),
    faceVertexEnds: ends(4),
    indices: quads.flatMap((_, quad) => [0, 1, 2, 0, 2, 3].map((corner) => quad * 4 + corner)),
    faceEnds: ends(6),
  };
  const solidParts = isSolid === undefined ? {} : { body: isSolid };
  return writeModelFile([body], new Map(), { partColors: {}, solidParts, faceFeatureIds: {} });
};
