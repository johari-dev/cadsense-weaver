/**
 * Part Studios of any size as Onshape would describe them, for tests and measurements. Every part is a plate with round holes through it. As in recorded responses, copies
 * list their faces, triangles and edges in another order and may split flat faces differently.
 */

type Vector = readonly [x: number, y: number, z: number];

export interface SyntheticPart {
  readonly id: string;
  readonly name?: string;
  /** Width, height, thickness, in meters. */
  readonly size: Vector;
  readonly holes: number;
  /** Segments around each hole. */
  readonly segments: number;
  readonly position: Vector;
  /** Radians around an axis tilted between X, Y and Z. */
  readonly angle?: number;
  readonly mirrored?: boolean;
  /** Null for Onshape's automatic color, which its glTF leaves white. */
  readonly color?: Vector | null;
  /** Paints the first hole. */
  readonly holeColor?: Vector;
  /** Changes the order of everything in the part, without changing its shape. */
  readonly shuffle?: number;
  /** Splits the round faces along their other diagonals: the same points, another surface. */
  readonly otherDiagonals?: boolean;
}

/** Repeatable, so a failing run can be run again. */
function shuffled<T>(items: ReadonlyArray<T>, seed: number): Array<T> {
  const result = [...items];
  let state = seed;
  for (let index = result.length - 1; index > 0; index -= 1) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    const other = state % (index + 1);
    [result[index], result[other]] = [result[other]!, result[index]!];
  }
  return result;
}

const json = ([x, y, z]: Vector) => ({ x, y, z });
const appearance = (color: Vector) => ({
  color: Buffer.from(color).toString("base64"),
});

interface Facet {
  readonly indices: ReadonlyArray<number>;
  readonly normals: ReadonlyArray<ReturnType<typeof json>>;
}
interface Face {
  readonly id: string;
  readonly facets: ReadonlyArray<Facet>;
  readonly appearance: ReturnType<typeof appearance> | null;
}
interface Edge {
  readonly id: string;
  readonly vertices: ReadonlyArray<ReturnType<typeof json>>;
}
interface FaceBody extends Omit<Face, "facets"> {
  readonly name: string;
  readonly faces: ReadonlyArray<Face>;
}
interface EdgeBody {
  readonly id: string;
  readonly edges: ReadonlyArray<Edge>;
}

/** Turns around (1, 2, 3), so no axis of the part stays aligned with the world. */
function rotate([x, y, z]: Vector, angle: number): Vector {
  const length = Math.sqrt(14);
  const [u, v, w] = [1 / length, 2 / length, 3 / length];
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const along = (u * x + v * y + w * z) * (1 - cos);
  return [
    x * cos + (v * z - w * y) * sin + u * along,
    y * cos + (w * x - u * z) * sin + v * along,
    z * cos + (u * y - v * x) * sin + w * along,
  ];
}

export function syntheticTessellation(parts: ReadonlyArray<SyntheticPart>) {
  const facetPoints: Array<ReturnType<typeof json>> = [];
  const faceBodies: Array<FaceBody> = [];
  const edgeBodies: Array<EdgeBody> = [];

  for (const part of parts) {
    const turn = (vector: Vector): Vector =>
      rotate(part.mirrored ? [-vector[0], vector[1], vector[2]] : vector, part.angle ?? 0);
    const place = (point: Vector): Vector => {
      const [x, y, z] = turn(point);
      return [x + part.position[0], y + part.position[1], z + part.position[2]];
    };
    const pointAt = new Map<string, number>();
    /** Onshape lists a point once per part, however many faces meet there. */
    const pointIndex = (point: Vector) => {
      const key = point.join();
      const known = pointAt.get(key);
      if (known !== undefined) return known;
      pointAt.set(key, facetPoints.length);
      return facetPoints.push(json(place(point))) - 1;
    };
    const faces: Array<Face> = [];
    const edges: Array<Edge> = [];
    const [width, height, thickness] = part.size;

    /** A grid of points `columns` wide, two triangles per cell. */
    const addFace = (
      points: ReadonlyArray<Vector>,
      normals: ReadonlyArray<Vector>,
      columns: number,
      color?: Vector,
    ) => {
      const indices = points.map(pointIndex);
      const facets: Array<Facet> = [];
      const add = (a: number, b: number, c: number) => {
        const ordered = part.shuffle ? [b, c, a] : [a, b, c];
        const corners = part.mirrored ? ordered.toReversed() : ordered;
        facets.push({
          indices: corners.map((corner) => indices[corner]!),
          normals: corners.map((corner) => json(turn(normals[corner] ?? [0, 0, 1]))),
        });
      };
      for (let row = 0; row + columns < points.length; row += columns) {
        for (let column = 0; column + 1 < columns; column += 1) {
          const corner = row + column;
          if (columns === 2 ? part.shuffle : part.otherDiagonals) {
            add(corner, corner + 1, corner + columns);
            add(corner + 1, corner + columns + 1, corner + columns);
            continue;
          }
          add(corner, corner + 1, corner + columns + 1);
          add(corner, corner + columns + 1, corner + columns);
        }
      }
      faces.push({
        id: `${part.id}F${faces.length}`,
        facets: part.shuffle ? shuffled(facets, part.shuffle) : facets,
        appearance: color ? appearance(color) : null,
      });
    };
    const addEdge = (points: ReadonlyArray<Vector>) => {
      edges.push({
        id: `${part.id}E${edges.length}`,
        // Onshape's edge points carry single precision, its face points double.
        vertices: points.map((point) => {
          const [x, y, z] = place(point);
          return json([Math.fround(x), Math.fround(y), Math.fround(z)]);
        }),
      });
    };

    const [x, y, z] = [width / 2, height / 2, thickness / 2];
    const flat = (normal: Vector, points: ReadonlyArray<Vector>) =>
      addFace(
        points,
        points.map(() => normal),
        2,
      );
    flat(
      [0, 0, 1],
      [
        [-x, -y, z],
        [x, -y, z],
        [-x, y, z],
        [x, y, z],
      ],
    );
    flat(
      [0, 0, -1],
      [
        [x, -y, -z],
        [-x, -y, -z],
        [x, y, -z],
        [-x, y, -z],
      ],
    );
    flat(
      [1, 0, 0],
      [
        [x, -y, z],
        [x, -y, -z],
        [x, y, z],
        [x, y, -z],
      ],
    );
    flat(
      [-1, 0, 0],
      [
        [-x, -y, -z],
        [-x, -y, z],
        [-x, y, -z],
        [-x, y, z],
      ],
    );
    flat(
      [0, 1, 0],
      [
        [-x, y, z],
        [x, y, z],
        [-x, y, -z],
        [x, y, -z],
      ],
    );
    flat(
      [0, -1, 0],
      [
        [-x, -y, -z],
        [x, -y, -z],
        [-x, -y, z],
        [x, -y, z],
      ],
    );
    for (const side of [z, -z]) {
      addEdge([
        [-x, -y, side],
        [x, -y, side],
      ]);
      addEdge([
        [x, -y, side],
        [x, y, side],
      ]);
      addEdge([
        [x, y, side],
        [-x, y, side],
      ]);
      addEdge([
        [-x, y, side],
        [-x, -y, side],
      ]);
    }
    for (const [cornerX, cornerY] of [
      [-x, -y],
      [x, -y],
      [x, y],
      [-x, y],
    ] as const) {
      addEdge([
        [cornerX, cornerY, -z],
        [cornerX, cornerY, z],
      ]);
    }

    for (let hole = 0; hole < part.holes; hole += 1) {
      const radius = Math.min(height, width / part.holes) / 4;
      // Off center and of growing size, so a mirrored part cannot pass for a turned one.
      const centerX = -x + ((hole + 0.4) * width) / part.holes;
      const ring = (side: number): Array<Vector> =>
        Array.from({ length: part.segments + 1 }, (_, index) => {
          const angle = ((index % part.segments) / part.segments) * Math.PI * 2;
          const grown = radius * (1 + hole / (4 * part.holes));
          return [centerX + Math.cos(angle) * grown, y / 5 + Math.sin(angle) * grown, side];
        });
      const inward = ring(0).map((_, index): Vector => {
        const angle = (index / part.segments) * Math.PI * 2;
        return [-Math.cos(angle), -Math.sin(angle), 0];
      });
      addFace(
        [...ring(z), ...ring(-z)],
        [...inward, ...inward],
        part.segments + 1,
        hole === 0 ? part.holeColor : undefined,
      );
      addEdge(ring(z));
      addEdge(ring(-z));
    }

    faceBodies.push({
      id: part.id,
      name: part.name ?? part.id,
      appearance: part.color === null ? null : appearance(part.color ?? [157, 207, 237]),
      faces: part.shuffle ? shuffled(faces, part.shuffle) : faces,
    });
    edgeBodies.push({
      id: part.id,
      edges: part.shuffle ? shuffled(edges, part.shuffle) : edges,
    });
  }

  return {
    faces: { facetPoints, bodies: faceBodies },
    edges: { errorEnum: "NO_ERROR", bodies: edgeBodies },
  };
}

type Synthetic = ReturnType<typeof syntheticTessellation>;

/** The same faces as the binary glTF that Onshape would send. */
export function syntheticGlb({ facetPoints, bodies }: Synthetic["faces"]): Uint8Array {
  const chunks: Array<Uint8Array> = [];
  let binaryLength = 0;
  const bufferViews: Array<object> = [];
  const accessors: Array<object> = [];
  const meshes: Array<object> = [];
  const materials: Array<object> = [];
  const nodes: Array<object> = [];
  const materialAt = new Map<string, number>();
  const accessor = (values: Float32Array | Uint32Array, type: "SCALAR" | "VEC3") => {
    bufferViews.push({ buffer: 0, byteOffset: binaryLength, byteLength: values.byteLength });
    chunks.push(new Uint8Array(values.buffer));
    binaryLength += values.byteLength;
    const componentType = values instanceof Float32Array ? 5126 : 5125;
    const count = values.length / (type === "VEC3" ? 3 : 1);
    return accessors.push({ bufferView: bufferViews.length - 1, componentType, count, type }) - 1;
  };
  const node = (id: string, more: object) =>
    nodes.push({ extensions: { PTC_onshape_metadata: { id: [id] } }, ...more }) - 1;
  const roots = bodies.map((body) => {
    const children = body.faces.map((face) => {
      const vertexAt = new Map<string, number>();
      const positions: Array<number> = [];
      const normals: Array<number> = [];
      const indices: Array<number> = [];
      for (const facet of face.facets) {
        for (const [corner, point] of facet.indices.entries()) {
          const normal = facet.normals[corner]!;
          const key = `${point} ${normal.x} ${normal.y} ${normal.z}`;
          let vertex = vertexAt.get(key);
          if (vertex === undefined) {
            vertex = vertexAt.size;
            vertexAt.set(key, vertex);
            const { x, y, z } = facetPoints[point]!;
            positions.push(x, y, z);
            normals.push(normal.x, normal.y, normal.z);
          }
          indices.push(vertex);
        }
      }
      const color = face.appearance ?? body.appearance;
      const channels = color ? [...Buffer.from(color.color, "base64")] : [255, 255, 255];
      const material = materialAt.get(channels.join()) ?? materials.length;
      if (material === materials.length) {
        materialAt.set(channels.join(), material);
        const baseColorFactor = [...channels.map((channel) => channel / 255), 1];
        materials.push({ pbrMetallicRoughness: { baseColorFactor } });
      }
      const attributes = {
        POSITION: accessor(new Float32Array(positions), "VEC3"),
        NORMAL: accessor(new Float32Array(normals), "VEC3"),
      };
      const primitive = {
        attributes,
        indices: accessor(new Uint32Array(indices), "SCALAR"),
        material,
      };
      return node(face.id, { mesh: meshes.push({ primitives: [primitive] }) - 1 });
    });
    return node(body.id, { name: body.name, children });
  });
  const gltf = JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: roots }],
    nodes,
    meshes,
    materials,
    accessors,
    bufferViews,
    buffers: [{ byteLength: binaryLength }],
  });
  const json = Buffer.from(gltf.padEnd(Math.ceil(Buffer.byteLength(gltf) / 4) * 4));
  const head = (...values: ReadonlyArray<number>) => new Uint8Array(new Uint32Array(values).buffer);
  return Buffer.concat([
    head(0x46546c67, 2, 28 + json.length + binaryLength, json.length, 0x4e4f534a),
    json,
    head(binaryLength, 0x004e4942),
    ...chunks,
  ]);
}
