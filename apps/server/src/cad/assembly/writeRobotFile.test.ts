import { assert, it } from "@effect/vitest";
import type { CadAssemblyPiece, CadColor, CadModelHeader, CadPart } from "@t3tools/contracts";

import type { TessellatedBody, TessellatedEdges } from "../models/readTessellation.ts";
import { writeModelFile } from "../models/writeModelFile.ts";
import { writeRobotFile } from "./writeRobotFile.ts";

// The failures (R3.1 to R3.11) are in the lane's list for the robot file.

const WHITE: CadColor = [255, 255, 255, 255];
const RED: CadColor = [200, 30, 30, 255];
type Point = readonly [number, number, number];

/** A pyramid with a face for each triangle, somewhere in its Part Studio. */
const pyramid = (id: string, size: number, [x, y, z]: Point, paint = WHITE) => {
  const corners: ReadonlyArray<Point> = [
    [x, y, z],
    [x + size, y, z],
    [x, y + size, z],
    [x, y, z + size],
  ];
  const triangles = [
    [0, 2, 1],
    [0, 1, 3],
    [1, 2, 3],
    [2, 0, 3],
  ];
  const body: TessellatedBody = {
    id,
    name: id,
    faces: triangles.map((_, face) => ({ id: `${id}F${face}`, color: face === 0 ? paint : WHITE })),
    positions: triangles.flatMap((corner) => corner.flatMap((at) => corners[at]!)),
    normals: triangles.flatMap((_, face) => [face, face, face].flatMap(() => [0, 0, 1])),
    faceVertexEnds: [3, 6, 9, 12],
    indices: Array.from({ length: 12 }, (_, at) => at),
    faceEnds: [3, 6, 9, 12],
  };
  const edges: TessellatedEdges = {
    ids: [`${id}E`],
    points: [...corners[0]!, ...corners[1]!],
    ends: [2],
  };
  return { body, edges };
};
const shapeFile = (...pyramids: ReadonlyArray<ReturnType<typeof pyramid>>) =>
  writeModelFile(
    pyramids.map(({ body }) => body),
    new Map(pyramids.map(({ body, edges }) => [body.id, edges])),
    { partColors: { JHD: RED }, solidParts: { JHD: true }, faceFeatureIds: {} },
  );

const UNMOVED = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** A quarter turn to the left, then 1 m along X and 2 m up. */
const TURNED = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 2, 1];
const turned = ([x, y, z]: Point): Point => [1 - y, x, 2 + z];
const piece = (
  path: string,
  source: number,
  partId: string,
  transform: ReadonlyArray<number> = UNMOVED,
  state: CadAssemblyPiece["state"] = "shown",
): CadAssemblyPiece => ({
  path: path.split("/"),
  name: `${path} <1>`,
  kind: "part",
  state,
  isHidden: state === "hidden",
  transform,
  shape: { source, partId },
});

/** What the viewer gets out of a file: every part's points where it draws them. */
const open = (file: Uint8Array) => {
  const { buffer } = file.slice();
  const length = new DataView(buffer).getUint32(4, true);
  const header: CadModelHeader = JSON.parse(new TextDecoder().decode(file.subarray(8, 8 + length)));
  const start = 8 + length;
  const { positions, normals, indices, faceEnds, edgePoints, edgeEnds } = header.sections;
  const all = new Float32Array(buffer, start + positions.byteOffset, positions.length);
  const placed = ({ transform: t }: CadPart, values: Float32Array): ReadonlyArray<Point> =>
    Array.from({ length: values.length / 3 }, (_, at) => {
      const [x, y, z] = values.subarray(at * 3);
      const axis = (row: number) =>
        Number((t[row]! * x! + t[4 + row]! * y! + t[8 + row]! * z! + t[12 + row]!).toFixed(4)) + 0;
      return [axis(0), axis(1), axis(2)];
    });
  const slice = (values: Float32Array | Int16Array | Uint32Array, from: number, count: number) =>
    values.slice(from, from + count);
  return {
    header,
    pointsOf: (part: CadPart) => {
      const { start: from, count } = header.meshes[part.mesh]!.positions;
      return placed(part, all.slice(from, from + count));
    },
    /** Everything a mesh has beside its points, for comparing it with where it came from. */
    restOf: (part: CadPart) => {
      const mesh = header.meshes[part.mesh]!;
      const corner = (mesh.positions.start / 3) * 4;
      const at = (section: typeof positions, Type: typeof Uint32Array | typeof Float32Array) =>
        new Type(buffer, start + section.byteOffset, section.length);
      const allNormals = new Int16Array(buffer, start + normals.byteOffset, normals.length);
      return [
        slice(allNormals, corner, (mesh.positions.count / 3) * 4),
        slice(at(indices, Uint32Array), mesh.indices.start, mesh.indices.count),
        slice(at(faceEnds, Uint32Array), mesh.faces.start, mesh.faces.count),
        slice(at(edgePoints, Float32Array), mesh.edgePoints.start, mesh.edgePoints.count),
        slice(at(edgeEnds, Uint32Array), mesh.edges.start, mesh.edges.count),
        mesh.bounds,
      ];
    },
  };
};
const partIn = (file: ReturnType<typeof open>, id: string) =>
  file.header.parts.find(({ partId }) => partId === id)!;

const plates = shapeFile(
  pyramid("JHD", 0.1, [0.5, 0, 0], RED),
  pyramid("Unused", 0.7, [0, 0, 0]),
  pyramid("Small", 0.03, [0, 0.2, 0]),
);
const motor = shapeFile(pyramid("JHD", 0.2, [0, 0, 0.3]));
const files = [plates, motor];

it("R3.1 R3.3 R3.5 R3.11 draws each copy where the assembly has it, with its own shape", () => {
  const { file, missing } = writeRobotFile(
    {
      pieces: [
        piece("Left/Plate", 0, "JHD"),
        piece("Left/Motor", 1, "JHD", TURNED),
        piece("Right/Plate", 0, "JHD", TURNED),
        piece("Right/Small", 0, "Small", TURNED),
      ],
    },
    (source) => files[source]!,
  );
  assert.deepEqual(missing, []);
  const robot = open(file!);
  assert.deepEqual(
    robot.header.parts.map(({ partId }) => partId),
    ["Left Plate", "Left Motor", "Right Plate", "Right Small"],
  );
  // Two copies of the plate share a mesh, and the unused part did not come along. (R3.4)
  assert.lengthOf(robot.header.meshes, 3);
  for (const [id, source, partId, move] of [
    ["Left Plate", plates, "JHD", (point: Point) => point],
    ["Left Motor", motor, "JHD", turned],
    ["Right Plate", plates, "JHD", turned],
    ["Right Small", plates, "Small", turned],
  ] as const) {
    const [from, to] = [open(source), partIn(robot, id)];
    const original = partIn(from, partId);
    const wanted = from.pointsOf(original).map(move);
    const drawn = robot.pointsOf(to);
    assert.lengthOf(drawn, wanted.length);
    for (const [at, point] of drawn.entries())
      for (const axis of [0, 1, 2] as const)
        assert.closeTo(point[axis], wanted[at]![axis], 2e-4, `${id} ${at}`);
    assert.deepEqual(robot.restOf(to), from.restOf(original));
  }
  // The motor reaches highest, and its tip is 0.5 m above where it was moved to.
  assert.closeTo(robot.header.bounds.max[2], 2.5, 1e-5);
  assert.closeTo(robot.header.bounds.min[0], 0.5, 1e-5);
});

it("R3.6 keeps color, paint, solid and the faces' ids", () => {
  const { file } = writeRobotFile({ pieces: [piece("Plate", 0, "JHD")] }, () => plates);
  const drawn = partIn(open(file!), "Plate");
  const original = partIn(open(plates), "JHD");
  const { partId: _id, name: _name, mesh: _mesh, transform: _transform, ...rest } = original;
  assert.deepInclude(drawn, rest);
  assert.strictEqual(drawn.name, "Plate <1>");
});

it("R3.2 R3.7 leaves out what is not shown, and names what its file does not have", () => {
  const gone = piece("Surface", 0, "NotThere");
  const { file, missing } = writeRobotFile(
    {
      pieces: [
        piece("Plate", 0, "JHD"),
        piece("Hidden", 0, "JHD", UNMOVED, "hidden"),
        piece("Off", 0, "JHD", UNMOVED, "suppressed"),
        piece("Later", 1, "JHD"),
        gone,
      ],
    },
    (source) => (source === 0 ? plates : null),
  );
  assert.deepEqual(
    open(file!).header.parts.map(({ partId }) => partId),
    ["Plate"],
  );
  // The motor's file is only not there yet.
  assert.deepEqual(missing, [gone]);
});

it("R3.5 reads files as the disk gives them, wherever they lie in memory", () => {
  const pieces = [piece("A", 0, "JHD"), piece("B", 1, "JHD", TURNED)];
  const wanted = writeRobotFile({ pieces }, (source) => files[source]!).file;
  for (const shift of [0, 1, 4]) {
    const fromDisk = files.map((bytes) =>
      Buffer.concat([Buffer.alloc(shift), bytes, Buffer.alloc(9, 0x7f)]).subarray(
        shift,
        shift + bytes.length,
      ),
    );
    assert.deepEqual(writeRobotFile({ pieces }, (source) => fromDisk[source]!).file, wanted);
  }
});

it("R3.8 R3.9 gives the same bytes for the same robot, and none for nothing", () => {
  const pieces = [piece("A", 0, "JHD"), piece("B", 1, "JHD", TURNED)];
  const write = () => writeRobotFile({ pieces }, (source) => files[source]!).file;
  assert.deepEqual(write(), write());
  assert.isNull(writeRobotFile({ pieces }, () => null).file);
  assert.isNull(writeRobotFile({ pieces: [] }, () => plates).file);
});
