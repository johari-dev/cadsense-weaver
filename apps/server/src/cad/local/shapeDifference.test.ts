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
  const quad = [
    [0, 0, 0],
    [0.01, 0, 0],
    [0.01, 0.01, 0],
    [0, 0.01, 0],
  ];
  const [solid, surface, unknown] = [true, false, undefined].map((isSolid) =>
    fileOf([[quad]], { ...(isSolid !== undefined && { isSolid }) }),
  ) as [Uint8Array, Uint8Array, Uint8Array];
  assert.isString(shapeDifference(surface, solid));
  assert.isString(shapeDifference(solid, surface));
  for (const same of [solid, surface, unknown]) {
    assert.isNull(shapeDifference(same, same));
    assert.isNull(shapeDifference(same, unknown));
  }
});

/** Around the axis, by the angle, in meters. */
type Outline = (angle: number) => readonly [number, number];
const oval =
  (wide: number, high: number): Outline =>
  (angle) => [wide * Math.cos(angle), high * Math.sin(angle)];
const square =
  (half: number): Outline =>
  (angle) => {
    const scale = half / Math.max(Math.abs(Math.cos(angle)), Math.abs(Math.sin(angle)));
    return [scale * Math.cos(angle), scale * Math.sin(angle)];
  };
/** As wide in every direction by any average, so only the surface itself shows how it is turned. */
const clover: Outline = (angle) => {
  const radius = 0.03 + 0.002 * Math.cos(4 * angle);
  return [radius * Math.cos(angle), radius * Math.sin(angle)];
};
const turned =
  (outline: Outline, by: number): Outline =>
  (angle) => {
    const [x, y] = outline(angle);
    return [x * Math.cos(by) - y * Math.sin(by), x * Math.sin(by) + y * Math.cos(by)];
  };
interface Solid {
  readonly height: number;
  readonly outer: Outline;
  /** At the top, when it is not as at the bottom. */
  readonly upper?: Outline;
  readonly hole?: Outline;
  /** How many edges the outer outline is made of. */
  readonly corners?: number;
}
/** The model file of a closed solid with exact normals, drawn with so many flat sides. */
const solidOf = (
  { height, outer, upper = outer, hole, corners = 1 }: Solid,
  sides: number,
  place = (point: ReadonlyArray<number>) => point,
) => {
  const angleOf = (side: number) => (side / sides) * 2 * Math.PI;
  const at = (outline: Outline, side: number, z: number) => [...outline(angleOf(side)), z];
  const all = Array.from({ length: sides }, (_, side) => side);
  const wall = (low: Outline, high: Outline, outwards: number) =>
    all.map((side): Quad => {
      const normal = (corner: number) => {
        const [[ax, ay], [bx, by]] = [low(angleOf(corner) - 1e-5), low(angleOf(corner) + 1e-5)];
        const [[x, y], [upX, upY]] = [low(angleOf(corner)), high(angleOf(corner))];
        const [tx, ty, sx, sy] = [bx - ax, by - ay, upX - x, upY - y];
        const across = [ty * height, -tx * height, tx * sy - ty * sx];
        return across.map((value) => (outwards * value) / Math.hypot(...across));
      };
      const [near, far] = [normal(side), normal(side + 1)];
      return [
        [...at(low, side, 0), ...near],
        [...at(low, side + 1, 0), ...far],
        [...at(high, side + 1, height), ...far],
        [...at(high, side, height), ...near],
      ];
    });
  const cap = (outline: Outline, z: number, up: number) =>
    all.map((side): Quad => {
      const inner = hole ?? (() => [0, 0] as const);
      return [
        [...at(inner, side, z), 0, 0, up],
        [...at(outline, side, z), 0, 0, up],
        [...at(outline, side + 1, z), 0, 0, up],
        [...at(inner, side + 1, z), 0, 0, up],
      ];
    });
  const rim = (outline: Outline, z: number, count: number) => {
    // An edge of a square goes from one corner to the next.
    const first = count === 1 ? 0 : sides / 8;
    return Array.from({ length: count }, (_, edge) =>
      Array.from({ length: sides / count + 1 }, (_, step) =>
        at(outline, first + (edge * sides) / count + step, z),
      ),
    );
  };
  const placed = (faces: ReadonlyArray<ReadonlyArray<Quad>>) =>
    faces.map((face) =>
      face.map((quad) =>
        quad.map((corner) => [...place(corner.slice(0, 3)), ...place(corner.slice(3))]),
      ),
    );
  return fileOf(
    placed([
      ...(corners === 1
        ? [wall(outer, upper, 1)]
        : Array.from({ length: corners }, (_, face) =>
            Array.from(
              { length: sides / corners },
              (_, step) =>
                wall(outer, upper, 1)[(sides / 8 + (face * sides) / corners + step) % sides]!,
            ),
          )),
      cap(outer, 0, -1),
      cap(upper, height, 1),
      ...(hole ? [wall(hole, hole, -1)] : []),
    ]),
    {
      isSolid: true,
      edges: [
        ...rim(outer, 0, corners),
        ...rim(upper, height, corners),
        ...(hole ? [...rim(hole, 0, 1), ...rim(hole, height, 1)] : []),
      ].map((line) => line.map(place)),
    },
  );
};

const bar = { height: 0.4, outer: oval(0.015, 0.01) };
const plate = { height: 0.0012, outer: square(0.04), corners: 4, hole: oval(0.03, 0.0034) };
const quarter = Math.PI / 2;

it.each<readonly [string, Solid, Solid]>([
  ["a flat oval", { ...bar, height: 0.012 }, { height: 0.012, outer: turned(bar.outer, quarter) }],
  ["an oval that is turned a little", bar, { ...bar, outer: turned(bar.outer, 0.2) }],
  ["a long oval bar", bar, { ...bar, outer: turned(bar.outer, quarter) }],
  [
    "a clover",
    { height: 0.01, outer: clover },
    { height: 0.01, outer: turned(clover, quarter / 2) },
  ],
  ["a hole through a plate", plate, { ...plate, hole: turned(plate.hole, quarter) }],
])(
  "tells %s from one that is turned, though each face has the same size and middle",
  (_, one, other) => {
    for (const sides of [96, 40, 24]) {
      assert.isString(shapeDifference(solidOf(one, 96), solidOf(other, sides)));
      assert.isString(shapeDifference(solidOf(other, sides), solidOf(one, 96)));
    }
  },
);

it.each<readonly [string, Solid]>([
  ["a long oval bar", bar],
  ["a clover", { height: 0.01, outer: clover }],
  ["a hole through a plate", plate],
  // Almost flat, so its normals say nothing about how round its edges are.
  ["a shallow bevel", { height: 0.001, outer: oval(0.1, 0.1), upper: oval(0.09, 0.09) }],
  // Drawn as a single straight line each, which says nothing about how round they are.
  ["a cylinder whose edges are short arcs", { height: 0.01, outer: oval(0.03, 0.03), corners: 24 }],
  ["a cone", { height: 0.03, outer: oval(0.02, 0.02), upper: oval(1e-9, 1e-9) }],
])("accepts %s in a coarser mesh, and from another starting point", (_, solid) => {
  for (const sides of [24, 32, 48].filter((count) => count % (solid.corners ?? 1) === 0)) {
    assert.isNull(shapeDifference(solidOf(solid, 96), solidOf(solid, sides)));
    assert.isNull(shapeDifference(solidOf(solid, sides), solidOf(solid, 96)));
  }
  const { outer, upper = outer } = solid;
  const from =
    (outline: Outline): Outline =>
    (angle) =>
      outline(angle + Math.PI);
  if (solid.corners === undefined)
    assert.isNull(
      shapeDifference(
        solidOf({ ...solid, outer: from(outer), upper: from(upper) }, 40),
        solidOf(solid, 96),
      ),
    );
});

/**
 * A round solid around the axis, by the line of each of its faces: how far out and how high, for 0 to 1.
 * The circles between them are its edges, each cut into so many.
 */
const revolved = (
  lines: ReadonlyArray<(along: number) => readonly [number, number]>,
  {
    sides,
    steps,
    cuts = [0],
    angles = Array.from({ length: sides }, (_, side) => (side / sides) * 360),
  }: {
    readonly sides: number;
    readonly steps: number;
    /** Where one edge ends and the next begins, by the side. */
    readonly cuts?: ReadonlyArray<number>;
    /** Where the sides begin, in degrees. */
    readonly angles?: ReadonlyArray<number> | undefined;
  },
  swell = (_angle: number, _height: number) => 0,
) => {
  const at = (line: (along: number) => readonly [number, number], along: number, side: number) => {
    const [before, share] = [Math.floor(side), side - Math.floor(side)];
    const degrees = (index: number) =>
      angles[((index % sides) + sides) % sides]! + Math.floor(index / sides) * 360;
    const angle = ((degrees(before) * (1 - share) + degrees(before + 1) * share) * Math.PI) / 180;
    const [out, height] = line(along);
    const radius = out + swell(angle, height);
    return [radius * Math.cos(angle), radius * Math.sin(angle), height] as const;
  };
  const corner = (
    line: (along: number) => readonly [number, number],
    along: number,
    side: number,
  ) => {
    const small = 1e-5;
    const from = [Math.max(0, along - small), Math.min(1, along + small)] as const;
    const [low, high] = [at(line, from[0], side), at(line, from[1], side)];
    // At the axis all sides are one place, so its neighbors tell.
    const near = Math.min(1 - 1e-3, Math.max(1e-3, along));
    const [left, right] = [at(line, near, side - small), at(line, near, side + small)];
    const [ux, uy, uz] = [high[0] - low[0], high[1] - low[1], high[2] - low[2]];
    const [vx, vy, vz] = [right[0] - left[0], right[1] - left[1], right[2] - left[2]];
    const normal = [vy * uz - vz * uy, vz * ux - vx * uz, vx * uy - vy * ux];
    return [...at(line, along, side), ...normal.map((value) => value / Math.hypot(...normal))];
  };
  const faces = lines.map((line) =>
    Array.from({ length: steps * sides }, (_, index): Quad => {
      const [step, side] = [Math.floor(index / sides), index % sides];
      return [
        corner(line, step / steps, side),
        corner(line, step / steps, side + 1),
        corner(line, (step + 1) / steps, side + 1),
        corner(line, (step + 1) / steps, side),
      ];
    }),
  );
  const edges = lines.slice(1).flatMap((line) =>
    cuts.map((from, cut) => {
      const to = cuts[cut + 1] ?? cuts[0]! + sides;
      return Array.from({ length: to - from + 1 }, (_, side) => at(line, 0, from + side));
    }),
  );
  return fileOf(faces, { isSolid: true, edges });
};
const cylinder = [
  (along: number) => [0.1 * along, 0] as const,
  (along: number) => [0.1, 0.5 * along] as const,
  (along: number) => [0.1 * (1 - along), 0.5] as const,
];
/** A disk whose upper edge is rounded with 2 mm, and whose top rises to the middle by this angle. */
const roundedDisk = (slope = 0) => {
  const end = Math.PI / 2 - slope;
  const [out, high] = [0.03 + 0.002 * Math.cos(end), 0.008 + 0.002 * Math.sin(end)];
  return [
    (along: number) => [0.032 * along, 0] as const,
    (along: number) => [0.032, 0.008 * along] as const,
    (along: number) =>
      [0.03 + 0.002 * Math.cos(along * end), 0.008 + 0.002 * Math.sin(along * end)] as const,
    (along: number) => [out * (1 - along), high + out * along * Math.tan(slope)] as const,
  ];
};

it("notices a swelling in the middle of a face, in whatever order its triangles come", () => {
  const swellAt = (around: number) => (angle: number, height: number) => {
    const away = Math.hypot(0.1 * (angle - around), height - 0.25) / 0.025;
    return away < 1 ? 0.004 * Math.cos((away * Math.PI) / 2) ** 2 : 0;
  };
  const plain = revolved(cylinder, { sides: 96, steps: 60 });
  for (const around of [0.5, 1.3, 3]) {
    const swollen = revolved(cylinder, { sides: 96, steps: 60 }, swellAt(around));
    assert.isString(shapeDifference(swollen, plain));
    assert.isString(shapeDifference(plain, swollen));
  }
});

it.each([0, 5, 10, 15, 20])(
  "accepts a round edge that is cut into short arcs where its faces pass into each other, on a slope of %i degrees",
  (degrees) => {
    const disk = roundedDisk((degrees * Math.PI) / 180);
    const whole = revolved(disk, { sides: 96, steps: 8 });
    // The last one has arcs of 3, 15 and 3 degrees next to each other.
    for (const [cuts, angles] of [
      [[0], undefined],
      [Array.from({ length: 12 }, (_, cut) => cut * 2), undefined],
      [Array.from({ length: 24 }, (_, cut) => cut), undefined],
      [
        [0, 1, 2, 3],
        [0, 3, 18, ...Array.from({ length: 23 }, (_, side) => 21 + side * 14.74)],
      ],
    ] as const) {
      const other = revolved(disk, { sides: angles?.length ?? 24, steps: 6, cuts, angles });
      assert.isNull(shapeDifference(whole, other), `${cuts.length} cuts`);
      assert.isNull(shapeDifference(other, whole), `${cuts.length} cuts`);
    }
  },
);

it("takes little time and memory for thousands of long thin triangles across all axes", () => {
  const ripples: Outline = (angle) => {
    const radius = 0.075 + 0.00005 * Math.cos(700 * angle);
    return [radius * Math.cos(angle), radius * Math.sin(angle)];
  };
  /** Turns the axis into the diagonal of a cube. */
  const lean = ([x, y, z]: ReadonlyArray<number>) => {
    const [a, b, c] = [1 / Math.sqrt(2), 1 / Math.sqrt(6), 1 / Math.sqrt(3)];
    return [a * x! + b * y! + c * z!, -a * x! + b * y! + c * z!, -2 * b * y! + c * z!];
  };
  const file = solidOf({ height: 2, outer: ripples }, 6144, lean);
  assert.isNull(shapeDifference(file, file));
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
          const [near, far] = [from, to].map(([x, y]) => [
            x / radius,
            y / radius,
            0,
          ]) as unknown as readonly [ReadonlyArray<number>, ReadonlyArray<number>];
          return [
            [...from, 0, ...near],
            [...to, 0, ...far],
            [...to, 0.004, ...far],
            [...from, 0.004, ...near],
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

/** Four corners, each a point and the normal there. Without one, it points up. */
type Quad = ReadonlyArray<ReadonlyArray<number>>;
/** A model file with one body, whose faces are drawn with these quads, and its edges with these lines. */
const fileOf = (
  faces: ReadonlyArray<ReadonlyArray<Quad>>,
  {
    isSolid,
    edges = [],
  }: { readonly isSolid?: boolean; readonly edges?: ReadonlyArray<Quad> } = {},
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
    positions: quads.flatMap((quad) => quad.flatMap((corner) => corner.slice(0, 3))),
    normals: quads.flatMap((quad) =>
      quad.flatMap((corner) => (corner.length === 3 ? [0, 0, 1] : corner.slice(3))),
    ),
    faceVertexEnds: ends(4),
    indices: quads.flatMap((_, quad) => [0, 1, 2, 0, 2, 3].map((corner) => quad * 4 + corner)),
    faceEnds: ends(6),
  };
  let end = 0;
  const lines = {
    ids: edges.map((_, edge) => `E${edge}`),
    points: edges.flat(2),
    ends: edges.map((line) => (end += line.length)),
  };
  const solidParts = isSolid === undefined ? {} : { body: isSolid };
  const details = { partColors: {}, solidParts, faceFeatureIds: {} };
  return writeModelFile([body], new Map([["body", lines]]), details);
};
