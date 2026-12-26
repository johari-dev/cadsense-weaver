// oxlint-disable effecttsgo/node-builtin-import -- runs in the plain Node process of cad-model-worker.ts.
import * as NodeFS from "node:fs";
import type { CadColor } from "@t3tools/contracts";

/** One body's triangles, face by face. */
export interface TessellatedBody {
  readonly id: string;
  readonly name: string;
  readonly faces: Array<{ readonly id: string; readonly color: CadColor }>;
  /** x, y, z for each vertex, in meters. No vertex belongs to two faces. */
  readonly positions: Array<number>;
  readonly normals: Array<number>;
  /** Where each face's vertices end. */
  readonly faceVertexEnds: Array<number>;
  /** Three per triangle, counted from the body's first vertex. */
  readonly indices: Array<number>;
  /** Where each face's indices end. */
  readonly faceEnds: Array<number>;
}

export interface TessellatedEdges {
  readonly ids: Array<string>;
  /** x, y, z for each point along each edge. */
  readonly points: Array<number>;
  /** Where each edge ends, in points. */
  readonly ends: Array<number>;
}

const unreadable = (what: string) => new Error(`Onshape's response has an unexpected ${what}.`);
const present = <T>(value: T | null | undefined, what: string): T => {
  if (value === null || value === undefined) throw unreadable(what);
  return value;
};

// The parts of glTF 2.0 that Onshape sends. Everything is optional because nothing checked it yet.
interface Gltf {
  readonly scene?: number;
  readonly scenes?: ReadonlyArray<{ readonly nodes?: ReadonlyArray<number> }>;
  readonly nodes?: ReadonlyArray<GltfNode>;
  readonly meshes?: ReadonlyArray<{
    readonly primitives?: ReadonlyArray<{
      readonly mode?: number;
      readonly attributes?: { readonly POSITION?: number; readonly NORMAL?: number };
      readonly indices?: number;
      readonly material?: number;
    }>;
  }>;
  readonly materials?: ReadonlyArray<{
    readonly pbrMetallicRoughness?: { readonly baseColorFactor?: ReadonlyArray<number> };
  }>;
  readonly accessors?: ReadonlyArray<{
    readonly bufferView?: number;
    readonly byteOffset?: number;
    readonly componentType?: number;
    readonly count?: number;
    readonly type?: string;
    readonly sparse?: unknown;
  }>;
  readonly bufferViews?: ReadonlyArray<{
    readonly buffer?: number;
    readonly byteLength?: number;
    readonly byteOffset?: number;
    readonly byteStride?: number;
  }>;
}
interface GltfNode {
  readonly name?: string;
  readonly mesh?: number;
  readonly children?: ReadonlyArray<number>;
  readonly matrix?: unknown;
  readonly translation?: unknown;
  readonly rotation?: unknown;
  readonly scale?: unknown;
  readonly extensions?: {
    readonly PTC_onshape_metadata?: { readonly id?: ReadonlyArray<unknown> };
  };
}

const GLB = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;
const BINARY_CHUNK = 0x004e4942;
const TRIANGLES = 4;

/**
 * Reads a binary glTF that has a node for each face, named by Onshape's id, under one for its body.
 * A Part Studio without parts gives no bodies. Its file may leave out the scene and the binary chunk,
 * but any geometry in it means that there are parts.
 */
export function readFaces(path: string): Array<TessellatedBody> {
  const file = NodeFS.readFileSync(path);
  if (file.length < 20 || file.readUInt32LE(0) !== GLB) throw unreadable("file type");
  if (file.readUInt32LE(8) !== file.length) throw unreadable("length");
  const jsonEnd = 20 + file.readUInt32LE(12);
  if (jsonEnd > file.length || file.readUInt32LE(16) !== JSON_CHUNK) throw unreadable("layout");
  const binary = jsonEnd + 8;
  const hasBinary = jsonEnd < file.length;
  if (hasBinary && binary > file.length) throw unreadable("layout");
  const binaryLength = hasBinary ? file.readUInt32LE(jsonEnd) : 0;
  if (
    hasBinary &&
    (binary + binaryLength > file.length || file.readUInt32LE(jsonEnd + 4) !== BINARY_CHUNK)
  ) {
    throw unreadable("layout");
  }
  const gltf = JSON.parse(file.toString("utf8", 20, jsonEnd)) as Gltf;
  const hasGeometry =
    [gltf.meshes, gltf.accessors, gltf.bufferViews].some((list) => list?.length) ||
    gltf.nodes?.some(({ mesh }) => mesh !== undefined);
  if (!hasGeometry) return [];

  const wholeNumber = (value: number, what: string) => {
    if (!Number.isInteger(value) || value < 0) throw unreadable(what);
    return value;
  };
  /** Appends an accessor's numbers, each moved by `offset`. Vectors are floats, single numbers not. */
  const read = (
    accessorIndex: number | undefined,
    width: 1 | 3,
    into: Array<number>,
    offset = 0,
  ) => {
    const accessor = present(gltf.accessors?.[present(accessorIndex, "accessor")], "accessor");
    if (accessor.sparse !== undefined) throw unreadable("sparse accessor");
    const view = present(gltf.bufferViews?.[present(accessor.bufferView, "view")], "view");
    if (accessor.type !== (width === 1 ? "SCALAR" : "VEC3")) throw unreadable("accessor type");
    const [size, number] = present(
      (
        {
          5121: [1, (at: number) => file.readUInt8(at)],
          5123: [2, (at: number) => file.readUInt16LE(at)],
          5125: [4, (at: number) => file.readUInt32LE(at)],
          5126: [4, (at: number) => file.readFloatLE(at)],
        } as const
      )[accessor.componentType as 5121 | 5123 | 5125 | 5126],
      "number type",
    );
    if ((accessor.componentType === 5126) !== (width === 3)) throw unreadable("number type");
    if ((view.buffer ?? 0) !== 0) throw unreadable("buffer");
    const viewStart = wholeNumber(view.byteOffset ?? 0, "offset");
    const viewLength = wholeNumber(present(view.byteLength, "length"), "length");
    const skipped = wholeNumber(accessor.byteOffset ?? 0, "offset");
    const count = wholeNumber(present(accessor.count, "count"), "count");
    const stride = wholeNumber(view.byteStride ?? size * width, "stride");
    const end = count === 0 ? 0 : skipped + (count - 1) * stride + size * width;
    if (stride < size * width || end > viewLength || viewStart + viewLength > binaryLength) {
      throw unreadable("accessor size");
    }
    const start = binary + viewStart + skipped;
    for (let item = 0; item < count; item += 1) {
      for (let part = 0; part < width; part += 1) {
        const value = number(start + item * stride + part * size);
        if (!Number.isFinite(value)) throw unreadable("number");
        into.push(value + offset);
      }
    }
    return count;
  };

  // The factors are sRGB as Onshape shows them, though glTF asks for linear ones.
  const colorOf = (material: number | undefined): CadColor => {
    const factor = gltf.materials?.[material ?? -1]?.pbrMetallicRoughness?.baseColorFactor;
    const [red = 1, green = 1, blue = 1, alpha = 1] = factor ?? [];
    const channel = (value: number) => Math.min(255, Math.max(0, Math.round(value * 255)));
    return [channel(red), channel(green), channel(blue), channel(alpha)];
  };

  const bodies: Array<TessellatedBody> = [];
  /** Onshape places every point itself, so a node that moves its mesh is one we would draw wrong. */
  const nodeAt = (index: number) => {
    const node = present(gltf.nodes?.[index], "node");
    if (node.matrix ?? node.translation ?? node.rotation ?? node.scale) throw unreadable("move");
    return node;
  };
  const visit = (node: GltfNode) => {
    if (node.mesh !== undefined) throw unreadable("face outside a body");
    const children = (node.children ?? []).map(nodeAt);
    const faces = children.filter((child) => child.mesh !== undefined);
    if (faces.length > 0) {
      const body: TessellatedBody = {
        id: idOf(node),
        name: node.name ?? "",
        faces: [],
        positions: [],
        normals: [],
        faceVertexEnds: [],
        indices: [],
        faceEnds: [],
      };
      for (const face of faces) {
        if (face.children?.length) throw unreadable("node inside a face");
        let color = colorOf(undefined);
        for (const primitive of present(gltf.meshes?.[face.mesh!]?.primitives, "mesh")) {
          if ((primitive.mode ?? TRIANGLES) !== TRIANGLES) throw unreadable("mesh mode");
          const first = body.positions.length / 3;
          const vertices = read(primitive.attributes?.POSITION, 3, body.positions);
          if (read(primitive.attributes?.NORMAL, 3, body.normals) !== vertices) {
            throw unreadable("normal count");
          }
          const start = body.indices.length;
          if (read(primitive.indices, 1, body.indices, first) % 3 !== 0)
            throw unreadable("triangle");
          for (let at = start; at < body.indices.length; at += 1) {
            if (body.indices[at]! >= first + vertices) throw unreadable("vertex index");
          }
          color = colorOf(primitive.material);
        }
        body.faces.push({ id: idOf(face), color });
        body.faceVertexEnds.push(body.positions.length / 3);
        body.faceEnds.push(body.indices.length);
      }
      if (body.indices.length === 0) throw unreadable("body without triangles");
      bodies.push(body);
    }
    for (const child of children) if (child.mesh === undefined) visit(child);
  };
  const scene = present(gltf.scenes?.[gltf.scene ?? 0], "scene");
  for (const root of scene.nodes ?? []) visit(nodeAt(root));
  // There is geometry, but no body leads to it, so this is not a Part Studio without parts.
  if (bodies.length === 0) throw unreadable("scene");
  return bodies;
}

const idOf = (node: GltfNode) => {
  const ids = node.extensions?.PTC_onshape_metadata?.id ?? [];
  const [id] = ids;
  if (ids.length !== 1 || typeof id !== "string" || id === "") throw unreadable("id");
  return id;
};

interface EdgesResponse {
  readonly errorEnum?: string;
  readonly bodies?: ReadonlyArray<{
    readonly id?: string;
    readonly edges?: ReadonlyArray<{
      readonly id?: string;
      readonly vertices?: ReadonlyArray<{
        readonly x?: number;
        readonly y?: number;
        readonly z?: number;
      }>;
    }>;
  }>;
}

/** Reads the body of a `tessellatededges` response into edges by body id. */
export function readEdges(path: string): Map<string, TessellatedEdges> {
  const response = JSON.parse(NodeFS.readFileSync(path, "utf8")) as EdgesResponse;
  if (response.errorEnum !== "NO_ERROR") throw unreadable("status");
  return new Map(
    present(response.bodies, "body list").map((body) => {
      const edges: TessellatedEdges = { ids: [], points: [], ends: [] };
      for (const edge of body.edges ?? []) {
        const vertices = present(edge.vertices, "edge");
        if (vertices.length === 0) throw unreadable("edge without points");
        for (const { x, y, z } of vertices) {
          edges.points.push(present(x, "point"), present(y, "point"), present(z, "point"));
        }
        edges.ids.push(present(edge.id, "edge id"));
        edges.ends.push(edges.points.length / 3);
      }
      return [present(body.id, "body id"), edges];
    }),
  );
}

/** How far apart two numbers for the same place can be: Onshape's own rounding, and one step of a float. */
const roundingOf = (value: number) =>
  1e-9 + 1.1 * 2 ** (Math.floor(Math.log2(Math.abs(value))) - 23);
/** Far larger than that, so that nearly every point is well inside one cell. */
const CELL = 1e-5;
/**
 * The first vertex at the same place, for each vertex. Onshape repeats a point for every face it is in,
 * and along the seam of a round one, and rounds it anew each time.
 */
function joinedPoints(positions: ReadonlyArray<number>): Array<number> {
  /** The points in or next to each cell. */
  const cells = new Map<string, Array<number>>();
  // Round sizes are in the middle of a cell.
  const cell = (value: number) => Math.round(value / CELL);
  const cellsNear = (value: number) =>
    new Set([cell(value - roundingOf(value)), cell(value + roundingOf(value))]);
  const isSame = (one: number, other: number) =>
    Math.abs(one - other) < Math.min(roundingOf(one), roundingOf(other));
  return Array.from({ length: positions.length / 3 }, (_, vertex) => {
    const x = positions[vertex * 3]!;
    const y = positions[vertex * 3 + 1]!;
    const z = positions[vertex * 3 + 2]!;
    const known = cells
      .get(`${cell(x)},${cell(y)},${cell(z)}`)
      ?.find(
        (other) =>
          isSame(positions[other * 3]!, x) &&
          isSame(positions[other * 3 + 1]!, y) &&
          isSame(positions[other * 3 + 2]!, z),
      );
    if (known !== undefined) return known;
    for (const i of cellsNear(x))
      for (const j of cellsNear(y))
        for (const k of cellsNear(z)) {
          const key = `${i},${j},${k}`;
          const here = cells.get(key);
          if (here) here.push(vertex);
          else cells.set(key, [vertex]);
        }
    return vertex;
  });
}

/** The cosine of 20 degrees. A curve turns less than that from one flat piece to the next. */
const CORNER = 0.94;
/**
 * The edges of a body, worked out from its faces: a side of a triangle that no other triangle of its face
 * has is on an edge. For when Onshape does not tell the edges in time. They lie on the faces exactly, and
 * their ids are empty, because only Onshape knows those.
 */
export function edgesFromFaces({
  positions,
  indices,
  faceEnds,
}: Pick<TessellatedBody, "positions" | "indices" | "faceEnds">): TessellatedEdges {
  const count = positions.length / 3;
  const pointOf = joinedPoints(positions);
  /** A piece of an edge is known by its two points, the lower one first. */
  const pieceOf = (a: number, b: number) => Math.min(a, b) * count + Math.max(a, b);
  const endsOf = (piece: number) => [Math.floor(piece / count), piece % count] as const;
  /** The one or two faces beside each piece, as one number. */
  const besides = new Map<number, number>();
  let start = 0;
  for (const [face, end] of faceEnds.entries()) {
    const once = new Set<number>();
    for (let at = start; at < end; at += 3) {
      for (let side = 0; side < 3; side += 1) {
        const from = pointOf[indices[at + side]!]!;
        const to = pointOf[indices[at + ((side + 1) % 3)]!]!;
        if (from !== to && !once.delete(pieceOf(from, to))) once.add(pieceOf(from, to));
      }
    }
    for (const piece of once)
      besides.set(piece, (besides.get(piece) ?? 0) * (faceEnds.length + 1) + face + 1);
    start = end;
  }
  const around = new Map<number, Array<number>>();
  for (const piece of besides.keys())
    for (const point of endsOf(piece)) {
      const here = around.get(point);
      if (here) here.push(piece);
      else around.set(point, [piece]);
    }
  const farEnd = (piece: number, point: number) => {
    const [low, high] = endsOf(piece);
    return low === point ? high : low;
  };
  const isCorner = (from: number, point: number, to: number) => {
    let [along, before, after] = [0, 0, 0];
    for (let axis = 0; axis < 3; axis += 1) {
      const at = positions[point * 3 + axis]!;
      const [into, out] = [at - positions[from * 3 + axis]!, positions[to * 3 + axis]! - at];
      along += into * out;
      before += into * into;
      after += out * out;
    }
    return along < CORNER * Math.sqrt(before * after);
  };
  /** The piece that goes on from a point, null where an edge ends: at a corner, or between other faces. */
  const next = (point: number, from: number) => {
    const here = around.get(point)!;
    const other = here[0] === from ? here[1]! : here[0]!;
    if (here.length !== 2 || besides.get(other) !== besides.get(from)) return null;
    return isCorner(farEnd(from, point), point, farEnd(other, point)) ? null : other;
  };
  const edges: TessellatedEdges = { ids: [], points: [], ends: [] };
  const drawn = new Set<number>();
  const add = (point: number) =>
    edges.points.push(positions[point * 3]!, positions[point * 3 + 1]!, positions[point * 3 + 2]!);
  const draw = (first: number, from: number) => {
    let point = from;
    add(point);
    for (let piece: number | null = first; piece !== null && !drawn.has(piece);) {
      drawn.add(piece);
      point = farEnd(piece, point);
      add(point);
      piece = next(point, piece);
    }
    edges.ids.push("");
    edges.ends.push(edges.points.length / 3);
  };
  for (const piece of besides.keys())
    for (const point of endsOf(piece))
      if (!drawn.has(piece) && next(point, piece) === null) draw(piece, point);
  // What is left are closed loops, which start anywhere.
  for (const piece of besides.keys()) if (!drawn.has(piece)) draw(piece, endsOf(piece)[0]);
  return edges;
}
