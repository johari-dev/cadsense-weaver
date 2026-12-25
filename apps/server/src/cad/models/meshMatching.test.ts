import { expect, it } from "vite-plus/test";

import type { TessellatedBody, TessellatedEdges } from "./readTessellation.ts";
import { writeModelFile } from "./writeModelFile.ts";

// Failures these guard against: two bodies that differ share a mesh, so one is drawn wrong; or a
// copy's face or edge gets the id of another one that lies close by.

type Point = readonly [number, number, number];
interface Flat {
  readonly id: string;
  /** Faces as lists of triangles. */
  readonly faces: ReadonlyArray<ReadonlyArray<readonly [Point, Point, Point]>>;
  readonly normals?: ReadonlyArray<ReadonlyArray<readonly [Point, Point, Point]>>;
  readonly edges?: ReadonlyArray<readonly [id: string, ...points: ReadonlyArray<Point>]>;
}

function parts(bodies: ReadonlyArray<Flat>) {
  const edges = new Map<string, TessellatedEdges>();
  const tessellated = bodies.map((flat): TessellatedBody => {
    const body: TessellatedBody = {
      id: flat.id,
      name: flat.id,
      faces: [],
      positions: [],
      normals: [],
      faceVertexEnds: [],
      indices: [],
      faceEnds: [],
    };
    for (const [face, triangles] of flat.faces.entries()) {
      for (const [at, triangle] of triangles.entries()) {
        for (const [corner, point] of triangle.entries()) {
          body.indices.push(body.positions.length / 3);
          // What a 32-bit file would hold.
          body.positions.push(...point.map(Math.fround));
          body.normals.push(...(flat.normals?.[face]?.[at]?.[corner] ?? [0, 0, 1]));
        }
      }
      body.faces.push({ id: `${flat.id}F${face}`, color: [1, 2, 3, 255] });
      body.faceVertexEnds.push(body.positions.length / 3);
      body.faceEnds.push(body.indices.length);
    }
    const lines: TessellatedEdges = { ids: [], points: [], ends: [] };
    for (const [id, ...points] of flat.edges ?? []) {
      lines.ids.push(id);
      lines.points.push(...points.flat());
      lines.ends.push(lines.points.length / 3);
    }
    edges.set(flat.id, lines);
    return body;
  });
  const file = writeModelFile(tessellated, edges, {
    partColors: {},
    solidParts: {},
    faceFeatureIds: {},
  });
  const length = new DataView(file.buffer).getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(file.subarray(8, 8 + length))) as {
    readonly parts: ReadonlyArray<{ readonly mesh: number; readonly edgeIds: Array<string> }>;
  };
  return header.parts;
}
const meshes = (...bodies: ReadonlyArray<Flat>) => parts(bodies).map(({ mesh }) => mesh);

it("does not share between small parts so far away that rounding hides their difference", () => {
  const triangle = (id: string, size: number): Flat => {
    const corners: [Point, Point, Point] = [
      [1000, 0, 0],
      [1000 + size, 0, 0],
      [1000, size, 0],
    ];
    const [a, b, c] = corners;
    return {
      id,
      faces: [[corners]],
      edges: [
        ["1", a, b],
        ["2", b, c],
        ["3", c, a],
      ],
    };
  };
  expect(meshes(triangle("A", 0.001), triangle("B", 0.00125))).toEqual([0, 1]);
});

it("does not guess between edges closer together than rounding", () => {
  const body = (id: string, order: ReadonlyArray<number>): Flat => ({
    id,
    faces: [
      [
        [
          [5, 0, 0],
          [6, 0, 0],
          [5, 1, 0],
        ],
      ],
    ],
    edges: order.map((at) => [`${id}${at}`, [5, at * 1e-7, 0], [6, at * 1e-7, 0]] as const),
  });
  const [, copy] = parts([body("A", [0, 1]), body("B", [1, 0])]);
  // A mesh of its own keeps the ids in their own order.
  expect(copy).toMatchObject({ mesh: 1, edgeIds: ["B1", "B0"] });
});

it("does not share between flat faces of the same area with different outlines", () => {
  const [a, b, c, d, e]: ReadonlyArray<Point> = [
    [0, 0, 0],
    [6, 0, 0],
    [6, 3, 0],
    [0, 3, 0],
    [2, 1, 0],
  ];
  const withoutBottom = [
    [b!, c!, e!],
    [c!, d!, e!],
    [d!, a!, e!],
  ] as const;
  const withoutLeft = [
    [a!, b!, e!],
    [b!, c!, e!],
    [c!, d!, e!],
  ] as const;
  expect(meshes({ id: "A", faces: [withoutBottom] }, { id: "B", faces: [withoutLeft] })).toEqual([
    0, 1,
  ]);
  // The same outline, split along the other diagonal.
  const one = [
    [a!, b!, c!],
    [a!, c!, d!],
  ] as const;
  const other = [
    [b!, c!, d!],
    [b!, d!, a!],
  ] as const;
  const copies = parts([
    { id: "A", faces: [one] },
    { id: "B", faces: [other] },
  ]);
  expect(copies.map(({ mesh }) => mesh)).toEqual([0, 0]);
  // Without edges from Onshape, the lines come from the faces, and start elsewhere in the other one.
  expect(copies.map(({ edgeIds }) => edgeIds)).toEqual([
    ["", "", "", ""],
    ["", "", "", ""],
  ]);
});

it("does not share when triangles use each other's normals", () => {
  const [o, x, y, z]: ReadonlyArray<Point> = [
    [0, 0, 0],
    [3, 0, 0],
    [0, 2, 0],
    [0, 0, 1],
  ];
  const [up, side]: ReadonlyArray<Point> = [
    [0, 0, 1],
    [1, 0, 0],
  ];
  const face = [
    [o!, x!, y!],
    [o!, y!, z!],
  ] as const;
  const normals = (first: Point, second: Point) =>
    [
      [
        [first, up!, up!],
        [second, up!, up!],
      ],
    ] as const;
  expect(
    meshes(
      { id: "A", faces: [face], normals: normals(up!, side!) },
      { id: "B", faces: [face], normals: normals(side!, up!) },
    ),
  ).toEqual([0, 1]);
});
