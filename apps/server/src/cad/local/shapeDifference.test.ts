import { assert, it } from "@effect/vitest";
import { OnshapeFeature } from "@t3tools/contracts";
import { FeatureScriptRuntime } from "@t3tools/featurescript";
import * as Schema from "effect/Schema";

import recorded from "../../mcp/toolkits/cad/fixtures/bracket.json" with { type: "json" };
import { joinParts, readShapeFile } from "../models/joinParts.ts";
import { writeModelFile } from "../models/writeModelFile.ts";
import { makeBuilder } from "./buildDraft.ts";
import { compareDrawn, comparePreview } from "./comparePreview.ts";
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
  const { build } = makeBuilder(await FeatureScriptRuntime.withGeometry(), {
    onFeature: () => undefined,
    onDrawing: () => undefined,
  });
  const shapeOf = (features: string) => {
    const { model, stop } = build({
      draft: features,
      features: decodeFeatures(features),
      references: [],
      mayFail: [],
      looks: [],
      variables: [],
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
  const { build } = makeBuilder(await FeatureScriptRuntime.withGeometry(), {
    onFeature: () => undefined,
    onDrawing: () => undefined,
  });
  const shapeOf = (features: string) =>
    build({
      draft: features,
      features: decodeFeatures(features),
      references: [],
      mayFail: [],
      looks: [],
      variables: [],
    }).model!;
  const long = text.replace('"80 mm"', '"1000 mm"');
  assert.notStrictEqual(long, text);
  const moved = long.replace('"60 mm"', '"61 mm"');
  assert.match(
    shapeDifference(shapeOf(moved), shapeOf(long))!,
    /^a face of .* mm² in Onshape, .* 1 mm away$/,
  );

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
      assert.isString(shapeDifference(solidOf(other, 96), solidOf(one, sides)));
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
  // Its faces point away from each other where they meet.
  ["a very thin bevel", { height: 0.0006, outer: oval(0.1, 0.1), upper: oval(0.05, 0.05) }],
  ["a thin rim", { height: 0.00018, outer: oval(0.1, 0.1), upper: oval(0.09, 0.09) }],
  ["a cone", { height: 0.03, outer: oval(0.02, 0.02), upper: oval(1e-9, 1e-9) }],
])("accepts %s in a coarser mesh, and from another starting point", (_, solid) => {
  for (const sides of [24, 32, 48].filter((count) => count % (solid.corners ?? 1) === 0)) {
    assert.isNull(shapeDifference(solidOf(solid, 96), solidOf(solid, sides)));
  }
  const { outer, upper = outer } = solid;
  const from =
    (outline: Outline): Outline =>
    (angle) =>
      outline(angle + Math.PI);
  if (solid.corners === undefined)
    assert.isNull(
      shapeDifference(
        solidOf(solid, 96),
        solidOf({ ...solid, outer: from(outer), upper: from(upper) }, 40),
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
  /** Whether its line ends where it began, which is an edge then, and not at the axis. */
  isRing = false,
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
  const edges = lines.slice(isRing ? 0 : 1).flatMap((line) =>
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
    }
  },
);

/**
 * A plate with 24 straight sides, whose corners are arcs of 15 degrees and whose upper edge is rounded
 * with 2 mm. `pull` says by how much more that reaches inwards, along the first side.
 */
const roundedPlate = (
  { run, radius }: { readonly run: number; readonly radius: number },
  {
    perArc,
    perRun,
    steps,
  }: { readonly perArc: number; readonly perRun: number; readonly steps: number },
  pull = (_along: number) => 0,
) => {
  const [turn, thickness, fillet] = [Math.PI / 12, 0.01, 0.002];
  // Its middle is as far from every side.
  const reach = run / 2 / Math.tan(turn / 2);
  /** Along the outline: whole numbers are where a side begins, halves where its arc does. */
  const outline = (index: number) => {
    const side = Math.floor(index);
    const share = (index - side) * 2;
    const [cos, sin] = [Math.cos(side * turn), Math.sin(side * turn)];
    const along = Math.min(1, share) * run - run / 2;
    const heading = side * turn + Math.max(0, share - 1) * turn;
    const out = [Math.cos(heading), Math.sin(heading)] as const;
    const corner = [reach * cos - along * sin, reach * sin + along * cos] as const;
    const inwards = side % 24 === 0 && share < 1 ? pull(share) : 0;
    return {
      at: [corner[0] + radius * out[0], corner[1] + radius * out[1]],
      out,
      inwards,
    } as const;
  };
  const indexes = Array.from({ length: 24 }, (_, side) => [
    ...Array.from({ length: perRun }, (_, step) => side + step / perRun / 2),
    ...Array.from({ length: perArc }, (_, step) => side + 0.5 + step / perArc / 2),
  ]).flat();
  /** On the rounding: 0 where the wall ends, 1 where the top begins. */
  const onFillet = (index: number, share: number) => {
    const { at, out, inwards } = outline(index);
    const angle = (share * Math.PI) / 2;
    const inset = (fillet + inwards) * (1 - Math.cos(angle));
    const height = thickness - fillet + fillet * Math.sin(angle);
    return [at[0] - inset * out[0], at[1] - inset * out[1], height] as const;
  };
  const filletCorner = (index: number, share: number) => {
    const small = 1e-4;
    const at = (one: number, other: number) => onFillet(((one % 24) + 24) % 24, other);
    const [left, right] = [at(index - small, share), at(index + small, share)];
    const [low, high] = [
      at(index, Math.max(0, share - small)),
      at(index, Math.min(1, share + small)),
    ];
    const [ux, uy, uz] = [right[0] - left[0], right[1] - left[1], right[2] - left[2]];
    const [vx, vy, vz] = [high[0] - low[0], high[1] - low[1], high[2] - low[2]];
    const normal = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    return [...at(index, share), ...normal.map((value) => value / Math.hypot(...normal))];
  };
  const wallCorner = (index: number, height: number) => {
    const { at, out } = outline(index);
    return [...at, height, ...out, 0];
  };
  const around = indexes.map((from, at) => [from, indexes[at + 1] ?? 24] as const);
  const flat = (height: number, place: (index: number) => ReadonlyArray<number>, up: number) =>
    around.map(([from, to]): Quad => {
      const middle = [0, 0, height, 0, 0, up];
      return [middle, [...place(from), 0, 0, up], [...place(to), 0, 0, up], middle];
    });
  const bottom = (index: number) => [...outline(index).at, 0];
  const faces = [
    flat(0, bottom, -1),
    around.map(([from, to]): Quad => [
      wallCorner(from, 0),
      wallCorner(to, 0),
      wallCorner(to, thickness - fillet),
      wallCorner(from, thickness - fillet),
    ]),
    around.flatMap(([from, to]) =>
      Array.from({ length: steps }, (_, step): Quad => [
        filletCorner(from, step / steps),
        filletCorner(to, step / steps),
        filletCorner(to, (step + 1) / steps),
        filletCorner(from, (step + 1) / steps),
      ]),
    ),
    flat(thickness, (index) => onFillet(index, 1), 1),
  ];
  // Every side and every arc is an edge of its own.
  const lines = [
    bottom,
    (index: number) => onFillet(index, 0),
    (index: number) => onFillet(index, 1),
  ];
  const edges = lines.flatMap((line) =>
    Array.from({ length: 48 }, (_, edge) =>
      [...indexes, 24]
        .filter((index) => index >= edge / 2 && index <= (edge + 1) / 2)
        .map((index) => line(index)),
    ),
  );
  return fileOf(faces, { isSolid: true, edges });
};

it.each([
  { run: 0.1, radius: 0.01 },
  { run: 0.04, radius: 0.06 },
  { run: 0.02, radius: 0.03 },
])("accepts a rounded plate whose corners are one chord each, with sides of $run m", (size) => {
  const fine = roundedPlate(size, { perArc: 5, perRun: 1, steps: 8 });
  const coarse = roundedPlate(size, { perArc: 1, perRun: 1, steps: 6 });
  assert.isNull(shapeDifference(fine, coarse));
});

it("notices a rounding that reaches further inwards along one straight side", () => {
  const size = { run: 0.1, radius: 0.01 };
  const pull = (along: number) => 0.0015 * Math.sin(along * Math.PI) ** 2;
  const plain = roundedPlate(size, { perArc: 1, perRun: 1, steps: 6 });
  const pulled = roundedPlate(size, { perArc: 5, perRun: 20, steps: 8 }, pull);
  assert.isString(shapeDifference(pulled, plain));
  assert.isString(shapeDifference(plain, pulled));
});

it("tells apart faces that are split along other lines, though the solid is the same", () => {
  /** A block whose top has a rectangle of its own in the middle, for a later feature to work on. */
  const block = (wide: number, high: number) => {
    const [half, thickness] = [0.04, 0.01];
    const corners = (x: number, y: number, z: number) =>
      [
        [x, y, z],
        [-x, y, z],
        [-x, -y, z],
        [x, -y, z],
      ] as const;
    const facing = (quad: Quad, normal: ReadonlyArray<number>): Quad =>
      quad.map((corner) => [...corner, ...normal]);
    const [low, up, own] = [
      corners(half, half, 0),
      corners(half, half, thickness),
      corners(wide / 2, high / 2, thickness),
    ];
    const sides = [0, 1, 2, 3].map((side) => [side, (side + 1) % 4] as const);
    const normals = [
      [0, 1, 0],
      [-1, 0, 0],
      [0, -1, 0],
      [1, 0, 0],
    ];
    return fileOf(
      [
        [facing(low, [0, 0, -1])],
        ...sides.map(([from, to]) => [
          facing([low[from]!, low[to]!, up[to]!, up[from]!], normals[from]!),
        ]),
        sides.map(([from, to]) => facing([own[from]!, up[from]!, up[to]!, own[to]!], [0, 0, 1])),
        [facing(own, [0, 0, 1])],
      ],
      {
        isSolid: true,
        edges: [
          ...[low, up, own].flatMap((ring) => sides.map(([from, to]) => [ring[from]!, ring[to]!])),
          ...[0, 1, 2, 3].map((corner) => [low[corner]!, up[corner]!]),
        ],
      },
    );
  };
  assert.isNull(shapeDifference(block(0.04, 0.01), block(0.04, 0.01)));
  assert.isString(shapeDifference(block(0.04, 0.01), block(0.01, 0.04)));
});

it("accepts a round sheet, which has only one face beside its edge", () => {
  const sheet = (sides: number, radius = 0.1) => {
    const at = (side: number) => {
      const angle = (side / sides) * 2 * Math.PI;
      return [radius * Math.cos(angle), radius * Math.sin(angle), 0];
    };
    const all = Array.from({ length: sides + 1 }, (_, side) => at(side));
    const middle = [0, 0, 0];
    const face = all.slice(1).map((to, side): Quad => [middle, all[side]!, to, middle]);
    return fileOf([face], { isSolid: false, edges: [all] });
  };
  for (const sides of [24, 32, 48, 72])
    assert.isNull(shapeDifference(sheet(160), sheet(sides)), `${sides} sides`);
  // Where and by how much, which shows whether the tolerances fit what Onshape really gives.
  assert.match(
    shapeDifference(sheet(160, 0.1003), sheet(24))!,
    /^Onshape's edge .* 0\.3 mm off, where 0\.1/,
  );
});

/** A flat sheet with this outline, counterclockwise, whose corners the middle can see. */
const sheetOf = (outline: ReadonlyArray<readonly [number, number]>, rims: ReadonlyArray<Quad>) => {
  const all = outline.map(([x, y]) => [x, y, 0]);
  const middle = [0, 0, 0];
  const face = all.map((from, at): Quad => [middle, from, all[(at + 1) % all.length]!, middle]);
  return fileOf([face], { isSolid: false, edges: rims });
};
const lineBy = (count: number, at: (share: number) => readonly [number, number]) =>
  Array.from({ length: count + 1 }, (_, step) => at(step / count));

it("tells a straight edge from one with tabs and notches, or that bends both ways", () => {
  const [half, high] = [0.03, 0.005];
  /** The upper side from right to left, and the lower one turned by half around the middle. */
  const sheet = (upper: ReadonlyArray<readonly [number, number]>) => {
    const lower = upper.map(([x, y]) => [-x, -y] as const);
    const rim = (line: typeof upper) => line.map(([x, y]) => [x, y, 0]);
    const outline = [...upper, ...lower];
    const corners = [rim([upper.at(-1)!, lower[0]!]), rim([lower.at(-1)!, upper[0]!])];
    return (isOneEdge: boolean) =>
      sheetOf(outline, [
        ...[upper, lower].flatMap((line) =>
          isOneEdge ? [rim(line)] : line.slice(1).map((to, at) => rim([line[at]!, to])),
        ),
        ...corners,
      ]);
  };
  const plain = sheet([
    [half, high],
    [-half, high],
  ])(true);
  const tabbed = sheet([
    [half, high],
    [0.02, high],
    [0.02, high + 0.002],
    [0.01, high + 0.002],
    [0.01, high],
    [-0.01, high],
    [-0.01, high - 0.002],
    [-0.02, high - 0.002],
    [-0.02, high],
    [-half, high],
  ])(false);
  const wavy = (depth: number) =>
    sheet(
      lineBy(48, (share) => [
        half - 2 * half * share,
        high + depth * Math.sin(2 * Math.PI * share),
      ]),
    )(true);
  assert.isNull(shapeDifference(plain, plain));
  assert.isString(shapeDifference(tabbed, plain));
  assert.isString(shapeDifference(wavy(0.002), plain));
  assert.isString(shapeDifference(wavy(0.0006), plain));
});

it("accepts a face that is split by an arc and by the straight line between its ends", () => {
  const [half, high, rise] = [0.03, 0.005, 0.0009];
  const box = [
    [half, high],
    [-half, high],
    [-half, -high],
    [half, -high],
  ] as const;
  const rims = box.map(([x, y], at): Quad => {
    const [nextX, nextY] = box[(at + 1) % 4]!;
    return [
      [x, y, 0],
      [nextX, nextY, 0],
    ];
  });
  /** Two lines on the sheet from one short side to the other: one straight, one an arc over it. */
  const split = (parts: number) =>
    sheetOf(box, [
      ...rims,
      lineBy(1, (share) => [half - 2 * half * share, 0]).map(([x, y]) => [x!, y!, 0]),
      lineBy(parts, (share) => [half - 2 * half * share, 4 * rise * share * (1 - share)]).map(
        ([x, y]) => [x!, y!, 0],
      ),
    ]);
  assert.isNull(shapeDifference(split(24), split(1)));
});

/**
 * An upright solid on the line from one end to the other, `deep` below it, whose upper side is an arc that
 * rises over the line by this much, or this line. Drawn with so many chords and exact normals, up or
 * down from z = 0.
 */
const arched = (
  { wide, rise, deep, height }: Record<"wide" | "rise" | "deep" | "height", number>,
  parts: number,
  line?: ReadonlyArray<{ readonly at: ReadonlyArray<number>; readonly out: ReadonlyArray<number> }>,
) => {
  const radius = rise === 0 ? Infinity : (wide * wide) / 8 / rise + rise / 2;
  const half = rise === 0 ? 0 : Math.asin(wide / 2 / radius);
  const arc = Array.from({ length: parts + 1 }, (_, step) => {
    const angle = half * (1 - (2 * step) / parts);
    const x = rise === 0 ? wide * (0.5 - step / parts) : radius * Math.sin(angle);
    const y = rise === 0 ? 0 : radius * Math.cos(angle) - radius + rise;
    return { at: [x, y], out: [Math.sin(angle), Math.cos(angle)] };
  });
  const [right, left] = [wide / 2, -wide / 2];
  const flat = (
    from: ReadonlyArray<number>,
    to: ReadonlyArray<number>,
    out: ReadonlyArray<number>,
  ) => [from, to].map((at) => ({ at, out }));
  const walls = [
    line ?? arc,
    ...(deep === 0
      ? [flat([left, 0], [right, 0], [0, -1])]
      : [
          flat([left, 0], [left, -deep], [-1, 0]),
          flat([left, -deep], [right, -deep], [0, -1]),
          flat([right, -deep], [right, 0], [1, 0]),
        ]),
  ];
  const rim = walls.flatMap((wall) => wall.slice(1).map(({ at }, step) => [wall[step]!.at, at]));
  const cap = (z: number, up: number) =>
    rim.map((ends): Quad => {
      const middle = [0, -deep / 2, z, 0, 0, up];
      return [middle, ...ends.map((at) => [...at!, z, 0, 0, up]), middle];
    });
  const upwards = Math.sign(height);
  return {
    faces: [
      cap(0, -upwards),
      cap(height, upwards),
      ...walls.map((wall) =>
        wall.slice(1).map((to, step): Quad => {
          const from = wall[step]!;
          return [
            [...from.at, 0, ...from.out, 0],
            [...to.at, 0, ...to.out, 0],
            [...to.at, height, ...to.out, 0],
            [...from.at, height, ...from.out, 0],
          ];
        }),
      ),
    ],
    edges: [
      ...[0, height].flatMap((z) => walls.map((wall) => wall.map(({ at }) => [...at, z]))),
      ...walls.map(([first]) => [0, height].map((z) => [...first!.at, z])),
    ],
  };
};
const archedFile = (size: Parameters<typeof arched>[0], parts: number) => {
  const { faces, edges } = arched(size, parts);
  return fileOf(faces, { isSolid: true, edges });
};

it.each([
  { wide: 0.4, deep: 0.1, height: 0.002, rise: 0.00145 },
  { wide: 0.2, deep: 0.06, height: 0.001, rise: 0.0008 },
  { wide: 0.6, deep: 0.2, height: 0.001, rise: 0.002 },
])("tells a side of $wide m that is trimmed straight from one that still bends", (bowed) => {
  const straight = { ...bowed, rise: 0 };
  assert.isString(shapeDifference(archedFile(bowed, 24), archedFile(straight, 1)));
  assert.isString(shapeDifference(archedFile(straight, 1), archedFile(bowed, 1)));
  assert.isNull(shapeDifference(archedFile(bowed, 24), archedFile(bowed, 1)));
  assert.isNull(shapeDifference(archedFile(straight, 1), archedFile(straight, 1)));
});

it.each([
  [0.005, 3],
  [0.0038, 2],
  [0.03, 12],
])("accepts a face between a line and an arc %d m over it, drawn with %i chords", (rise, parts) => {
  const size = { wide: 0.06, deep: 0, height: 0.005, rise };
  assert.isNull(shapeDifference(archedFile(size, 60), archedFile(size, parts)));
  const higher = { ...size, rise: rise + 0.0004 };
  assert.isString(shapeDifference(archedFile(higher, 60), archedFile(size, parts)));
});

it("accepts a side that bends so little that it is one chord, and an S that hardly leaves it", () => {
  for (const [wide, deep, height, rise] of [
    [0.1, 0.01, 0.002, 0.0005],
    [0.2, 0.02, 0.003, 0.001],
    [0.08, 0.01, 0.005, 0.0006],
  ] as const) {
    const size = { wide, deep, height, rise };
    assert.isNull(shapeDifference(archedFile(size, 24), archedFile(size, 1)));
  }
  const wave = (depth: number, parts: number) => {
    const upper = Array.from({ length: parts + 1 }, (_, step) => {
      const angle = (2 * Math.PI * step) / parts;
      const slope = (2 * Math.PI * depth * Math.cos(angle)) / 0.1;
      const out = [slope, 1].map((value) => value / Math.hypot(slope, 1));
      return { at: [0.05 - (0.1 * step) / parts, depth * Math.sin(angle)], out };
    });
    const { faces, edges } = arched({ wide: 0.1, deep: 0.01, height: 0.002, rise: 0 }, 1, upper);
    return fileOf(faces, { isSolid: true, edges });
  };
  assert.isNull(shapeDifference(wave(0.000075, 48), wave(0.000075, 1)));
  assert.isString(shapeDifference(wave(0, 1), wave(0.002, 1)));
});

it.each([
  [{ wide: 0.6, deep: 0.07, height: 0.003 }, 0.0018, 0.0025],
  [{ wide: 0.5, deep: 0.06, height: 0.003 }, 0.0015, 0.0021],
  [{ wide: 0.25, deep: 0.03, height: 0.002 }, 0.0008, 0.0011],
  [{ wide: 1.2, deep: 0.11, height: 0.003 }, 0.00325, 0.0035],
  [{ wide: 1, deep: 0.2, height: 0.008 }, 0.029, 0.03],
  [{ wide: 1, deep: 0.2, height: 0.008 }, 0.0295, 0.03],
  [{ wide: 0.3, deep: 0.05, height: 0.005 }, 0.00775, 0.008],
])(
  "tells how far a side bends, though it is one chord either way: %o, by %d or %d m",
  (size, rise, other) => {
    const [low, high] = [rise, other].map((by) => ({ ...size, rise: by }));
    assert.isNull(shapeDifference(archedFile(low!, 24), archedFile(low!, 1)));
    assert.isString(shapeDifference(archedFile(high!, 24), archedFile(low!, 1)));
    assert.isString(shapeDifference(archedFile(low!, 24), archedFile(high!, 1)));
  },
);

it("accepts a narrow ring whose rims are rounded, and notices one that is wider by 0.25 mm", () => {
  const quarterTurn = Math.PI / 2;
  /** Around the axis: a wall outside, a bore of `bore` whose two rims are rounded with 1 mm. */
  const ring = (bore: number) => {
    const [wide, high, round] = [bore + 0.004, 0.01, 0.001];
    return [
      (along: number) => [bore, round + (high - 2 * round) * (1 - along)] as const,
      (along: number) =>
        [
          bore + round * (1 - Math.cos(along * quarterTurn)),
          round * (1 - Math.sin(along * quarterTurn)),
        ] as const,
      (along: number) => [bore + round + (wide - bore - round) * along, 0] as const,
      (along: number) => [wide, high * along] as const,
      (along: number) => [wide - (wide - bore - round) * along, high] as const,
      (along: number) =>
        [
          bore + round * (1 - Math.sin(along * quarterTurn)),
          high - round * (1 - Math.cos(along * quarterTurn)),
        ] as const,
    ];
  };
  const drawn = (bore: number, sides: number) =>
    revolved(ring(bore), { sides, steps: 6 }, undefined, true);
  assert.isNull(shapeDifference(drawn(0.046, 96), drawn(0.046, 24)));
  assert.isString(shapeDifference(drawn(0.046125, 96), drawn(0.046, 24)));
  const disk = (radius: number, sides: number) =>
    solidOf({ height: 0.01, outer: oval(radius, radius) }, sides);
  assert.isString(shapeDifference(disk(0.02, 96), disk(0.019875, 24)));
});

it("accepts the small shoulder of a flat on a shaft, of which our own mesh cuts something off as well", () => {
  const size = { wide: 0.00392, deep: 0, height: 0.01, rise: 0.0004 };
  assert.isNull(shapeDifference(archedFile(size, 5), archedFile(size, 4)));
});

it("notices a cone that is 0.4 mm too high, though the normal at its tip says nothing", () => {
  const cone = (height: number, sides: number) =>
    solidOf({ height, outer: oval(0.03, 0.03), upper: oval(1e-9, 1e-9) }, sides);
  assert.isNull(shapeDifference(cone(0.025, 96), cone(0.025, 24)));
  assert.isString(shapeDifference(cone(0.0254, 96), cone(0.025, 24)));
  assert.isString(shapeDifference(cone(0.025, 96), cone(0.0254, 24)));
});

it("notices a thin disk that is twice as thick, whatever its round edges cut off", () => {
  const disk = (radius: number, height: number) => ({ height, outer: oval(radius, radius) });
  for (const sides of [24, 96]) {
    const thin = solidOf(disk(0.03, 0.00005), sides);
    assert.isNull(shapeDifference(solidOf(disk(0.03, 0.00005), 96), thin));
    assert.isString(shapeDifference(solidOf(disk(0.03, 0.0001), 96), thin));
  }
});

it("says what differs when a part that has its twin is the nearest one", () => {
  const plates = (heights: ReadonlyArray<number>) =>
    filesOf(
      heights.map((height) => arched({ wide: 0.08, deep: 0.05, rise: 0, height }, 1)),
      { isSolid: true },
    );
  const onshape = plates([0.00025, -0.00025]);
  assert.isNull(shapeDifference(plates([-0.00025, 0.00025]), onshape));
  assert.match(shapeDifference(plates([0.00025, -0.001]), onshape)!, /^a face of .* away$/);
  assert.match(shapeDifference(plates([-0.001, 0.00025]), onshape)!, /^a face of .* away$/);
});

it("does not go by the normals of our own mesh, which are only averages", () => {
  const disk = roundedDisk();
  const [ours, theirs] = [
    revolved(disk, { sides: 96, steps: 8 }),
    revolved(disk, { sides: 24, steps: 6, cuts: Array.from({ length: 24 }, (_, cut) => cut) }),
  ];
  const start = 8 + new DataView(ours.buffer, ours.byteOffset).getUint32(4, true);
  const { sections } = JSON.parse(new TextDecoder().decode(ours.subarray(8, start)));
  const blurred = ours.slice();
  const { byteOffset, length } = sections.normals;
  // Every normal leans to the side by about 10 degrees, as beside a rounding.
  const normals = new DataView(blurred.buffer, start + byteOffset, length * 2);
  for (let at = 0; at < length; at += 4) normals.setInt16(at * 2, 5_700, true);
  assert.isNull(shapeDifference(ours, theirs));
  assert.isNull(shapeDifference(blurred, theirs));
});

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
      assert.isNull(shapeDifference(walls(order, 160), walls(radii, 48)));
    }
    // One wall too wide, and nobody can stand in for it.
    const wrong = radii.with(15, radii[15]! * 1.03);
    assert.isString(shapeDifference(walls(wrong, 160), walls(radii, 48)));
  }
});

/** Four corners, each a point and the normal there. Without one, it points up. */
type Quad = ReadonlyArray<ReadonlyArray<number>>;
interface Body {
  readonly faces: ReadonlyArray<ReadonlyArray<Quad>>;
  readonly edges: ReadonlyArray<Quad>;
}
/** A model file with these bodies, whose faces are drawn with these quads, and their edges with these lines. */
const filesOf = (bodies: ReadonlyArray<Body>, { isSolid }: { readonly isSolid?: boolean } = {}) => {
  const ids = bodies.map((_, index) => `body ${index}`);
  const solidParts =
    isSolid === undefined ? {} : Object.fromEntries(ids.map((id) => [id, isSolid] as const));
  return writeModelFile(
    bodies.map(({ faces }, index) => {
      const quads = faces.flat();
      const ends = (perQuad: number) => {
        let end = 0;
        return faces.map((face) => (end += face.length * perQuad));
      };
      return {
        id: ids[index]!,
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
    }),
    new Map(
      bodies.map(({ edges }, index) => {
        let end = 0;
        // As in Onshape's answers, every point within an edge comes twice.
        const drawn = edges.map((line) =>
          line.flatMap((point, at) =>
            at === 0 || at === line.length - 1 ? [point] : [point, point],
          ),
        );
        const lines = {
          ids: edges.map((_, edge) => `E${edge}`),
          points: drawn.flat(2),
          ends: drawn.map((line) => (end += line.length)),
        };
        return [ids[index]!, lines] as const;
      }),
    ),
    { partColors: {}, solidParts, faceFeatureIds: {} },
  );
};
/** The same with a single body. */
const fileOf = (
  faces: Body["faces"],
  { edges = [], ...kind }: { readonly isSolid?: boolean; readonly edges?: Body["edges"] } = {},
) => filesOf([{ faces, edges }], kind);

// Two Onshape meshes can place their edge chords differently on the same
// untouched cylinder. A mismatch here would disable the preview on later edits.
it("does not learn a mismatch from coarser chords but detects a moved cylinder", () => {
  const cylinder = { height: 0.02, outer: oval(0.05, 0.05) };
  const changed = readShapeFile(solidOf({ ...cylinder, outer: oval(0.01, 0.01) }, 96));
  const file = (sides: number, move: number) => {
    const from = readShapeFile(solidOf(cylinder, sides));
    const kept = from.header.parts[0]!;
    return joinParts([
      {
        from,
        part: {
          ...kept,
          partId: "kept",
          transform: kept.transform.map((v, i) => (i === 14 ? v + move : v)),
        },
      },
      { from: changed, part: { ...changed.header.parts[0]!, partId: "changed" } },
    ])!;
  };
  const local = file(24, 0);
  const compare = (by: number) =>
    comparePreview(local, file(42, by), [
      { partId: "changed", syncedPartId: "changed", name: "changed" },
    ]).result;
  assert.notStrictEqual(compare(0), "differs");
  assert.strictEqual(compare(0.002), "differs");
  // Copies have no synced ids. Coarser chords cannot prove disagreement here either.
  assert.notStrictEqual(comparePreview(local, file(42, 0), [], true).result, "differs");
  assert.strictEqual(comparePreview(local, file(42, 0.002), [], true).result, "differs");
});

// A straight edge on a long narrow bar can be longer than the whole width
// many times over. It must not absorb a small shift or growth as arc error.
it("keeps length and position differences on a bar with long straight edges", () => {
  const file = (length: number, offset: number) => {
    const faces: Quad[][] = [],
      edges: Quad[] = [];
    const size = [length, 0.025, 0.025];
    for (const axis of [0, 1, 2]) {
      const next = (axis + 1) % 3;
      for (const side of [0, 1]) {
        const quad = [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
        ].map(([a, b]) => [
          ...size.map(
            (s, i) => s * (i === axis ? side : i === next ? a! : b!) + (i === 1 ? offset : 0),
          ),
          ...size.map((_, i) => (i === axis ? 2 * side - 1 : 0)),
        ]);
        faces.push([quad]);
        edges.push(
          [quad[0]!.slice(0, 3), quad[1]!.slice(0, 3)],
          [quad[2]!.slice(0, 3), quad[3]!.slice(0, 3)],
        );
      }
    }
    const from = readShapeFile(fileOf(faces, { edges, isSolid: true }));
    const changed = readShapeFile(solidOf({ height: 0.01, outer: oval(0.01, 0.01) }, 96));
    return joinParts([
      { from, part: from.header.parts[0]! },
      { from: changed, part: { ...changed.header.parts[0]!, partId: "changed" } },
    ])!;
  };
  const made = [{ partId: "changed", syncedPartId: "changed", name: "changed" }];
  const before = file(0.5, 0);
  assert.strictEqual(comparePreview(before, file(0.5, 0.005), made).result, "differs");
  assert.strictEqual(comparePreview(before, file(0.505, 0), made).result, "differs");
});

// Different triangulations and doubtful bodies must not cause false alarms.
// Keep independently measured changes even when an inventory is ambiguous.
const drawnExample = () => {
  const cylinder = { height: 0.02, outer: oval(0.05, 0.05) };
  const studio = (sides: number, parts: readonly (readonly [string, number])[]) => {
    const from = readShapeFile(solidOf(cylinder, sides));
    const one = from.header.parts[0]!;
    return joinParts(
      parts.map(([partId, z]) => ({
        from,
        part: {
          ...one,
          partId,
          name: partId,
          transform: one.transform.map((v, i) => (i === 14 ? v + z : v)),
        },
      })),
    )!;
  };
  const local = studio(24, [
    ["ours", 0],
    ["kept", 1],
  ]);
  const made = [{ partId: "ours", name: "Plate", syncedPartId: "there" }];
  return { studio, local, made };
};

it("skips doubtful bodies after a move or copy but measures independent changes", () => {
  const { studio, local, made } = drawnExample();
  for (const copy of [false, true]) {
    const evidence = {
      made: [
        copy ? { partId: "ours", name: "Plate" } : made[0]!,
        { partId: "kept", name: "Boss", syncedPartId: "boss" },
      ],
      bodyPreview: true as const,
      doubtful: ["ours"],
      partIds: ["there", "boss"],
    };
    const result = (at: number) =>
      compareDrawn(
        local,
        studio(24, [
          ["there", 0.002],
          ["boss", at],
        ]),
        evidence,
      );
    assert.strictEqual(result(1).result, "not-compared");
    const moved = result(1.002);
    if (moved.result !== "differs") return assert.fail("lost the known change");
    assert.deepEqual(
      moved.causes?.map((cause) => cause._tag === "different" && cause.name),
      ["Boss"],
    );
  }
});

it("withholds agreement when a complete list gains or loses a synced neighbour", () => {
  const { studio, local, made } = drawnExample();
  const inventory = (parts: readonly (readonly [string, number])[]) =>
    compareDrawn(local, studio(24, parts), { made, partIds: parts.map(([id]) => id) }).result;
  assert.deepEqual(
    [
      inventory([
        ["there", 0],
        ["kept", 1],
        ["extra", 2],
      ]),
      inventory([["there", 0]]),
      inventory([
        ["there", 0],
        ["kept", 1],
      ]),
    ],
    ["not-compared", "not-compared", "same"],
  );
});

it("compares only drawn bodies and measures changes across different meshes", () => {
  const { studio, local, made } = drawnExample();
  const check = (
    parts: readonly (readonly [string, number])[],
    partIds = parts.map(([id]) => id),
  ) => compareDrawn(local, studio(42, parts), { made, partIds });
  assert.notStrictEqual(
    check([
      ["there", 0],
      ["kept", 2],
    ]).result,
    "differs",
  );
  assert.deepEqual(
    compareDrawn(
      local,
      studio(24, [
        ["there", 0],
        ["kept", 2],
        ["other", 4],
      ]),
      { made },
    ),
    { result: "same" },
  );
  const moved = check([
    ["there", 0.002],
    ["kept", 1],
  ]);
  if (moved.result !== "differs") return assert.fail("missed the move");
  const change = moved.causes?.[0];
  if (change?._tag !== "different") return assert.fail("missing measurement");
  assert.strictEqual(change.name, "Plate");
  assert.closeTo(change.off, 0.002, 0.0001);
  assert.deepInclude(check([["kept", 1]]), {
    causes: [{ _tag: "missing", partId: "ours", name: "Plate" }],
  });
  assert.strictEqual(check([["kept", 1]], ["there", "kept"]).result, "not-compared");
  // A changed body id alone proves neither a missing part nor an extra one.
  assert.strictEqual(
    check([
      ["renamed", 0],
      ["kept", 1],
    ]).result,
    "not-compared",
  );
  assert.strictEqual(
    compareDrawn(
      local,
      studio(24, [
        ["there", 0],
        ["renamed", 1],
      ]),
      {
        made,
        bodyPreview: true,
        partIds: ["there", "renamed"],
      },
    ).result,
    "not-compared",
  );
  assert.strictEqual(
    check([
      ["there", 0],
      ["there", 1],
    ]).result,
    "not-compared",
  );
  const copied = studio(24, [
    ["copy", 0],
    ["kept", 1],
    ["unexpected", 2],
  ]);
  assert.deepInclude(
    compareDrawn(local, copied, {
      made: [{ partId: "ours", name: "Plate" }],
      bodyPreview: true,
      partIds: ["copy", "kept", "unexpected"],
    }),
    { causes: [{ _tag: "extra", partId: "unexpected", name: "unexpected" }] },
  );
  // When a copy cannot be paired because another edit was left out, we
  // can still measure a known replacement. Don't count undrawn bodies.
  const partial = compareDrawn(
    local,
    studio(24, [
      ["there", 0.002],
      ["copy", 1],
      ["undrawn", 2],
    ]),
    { made: [...made, { partId: "kept", name: "Copy" }], bodyPreview: true },
  );
  if (partial.result !== "differs") return assert.fail("lost the known change");
  assert.deepEqual(
    partial.causes?.map((c) => c._tag),
    ["different"],
  );
  assert.deepEqual(
    compareDrawn(
      local,
      studio(24, [
        ["a", 1],
        ["b", 0],
      ]),
      { whole: true, made: [], partIds: ["a", "b"] },
    ),
    { result: "same" },
  );
});
