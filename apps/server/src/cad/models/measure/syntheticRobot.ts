import type { TessellatedBody, TessellatedEdges } from "../readTessellation.ts";

/** Counts of the 1,208-part robot this stands in for, whose geometry is private. */
const ROBOT = { parts: 1_208, meshes: 467, triangles: 8_009_212, faces: 68_748 };

/** `count` curved bodies, no two alike, with about as many triangles and faces as the robot's. */
export function robotBodies(count = ROBOT.meshes) {
  const bodies: Array<TessellatedBody> = [];
  const edges = new Map<string, TessellatedEdges>();
  const facesEach = Math.round(ROBOT.faces / ROBOT.meshes);
  // Each face is a square patch of cells, two triangles per cell.
  const cells = Math.round(Math.sqrt(ROBOT.triangles / ROBOT.faces / 2));
  for (let index = 0; index < count; index += 1) {
    const id = `BODY${index}`;
    const body: TessellatedBody = {
      id,
      name: id,
      faces: [],
      positions: [],
      normals: [],
      faceVertexEnds: [],
      indices: [],
      faceEnds: [],
    };
    const outline: TessellatedEdges = { ids: [], points: [], ends: [] };
    const radius = 0.02 + (index % 23) * 0.002;
    const height = 0.02 + index * 0.0003;
    const [offsetX, offsetY] = [(index % 25) * 0.12, Math.floor(index / 25) * 0.12];
    const rings = Math.ceil(facesEach / 12);
    for (let face = 0; face < facesEach; face += 1) {
      const first = body.positions.length / 3;
      for (let row = 0; row <= cells; row += 1) {
        for (let column = 0; column <= cells; column += 1) {
          const angle = (((face % 12) + column / cells) / 12) * Math.PI * 2;
          const z = ((Math.floor(face / 12) + row / cells) / rings) * height;
          const [x, y] = [Math.cos(angle), Math.sin(angle)];
          const point = [offsetX + x * radius, offsetY + y * radius, z] as const;
          body.positions.push(...point);
          body.normals.push(x, y, 0);
          if (row === 0) outline.points.push(...point);
          if (row === cells || column === cells) continue;
          const corner = first + row * (cells + 1) + column;
          const above = corner + cells + 1;
          body.indices.push(corner, corner + 1, above + 1, corner, above + 1, above);
        }
      }
      body.faces.push({ id: `${id}F${face}`, color: [150, 160, 170 + (index % 80), 255] });
      body.faceVertexEnds.push(body.positions.length / 3);
      body.faceEnds.push(body.indices.length);
      outline.ids.push(`${id}E${face}`);
      outline.ends.push(outline.points.length / 3);
    }
    bodies.push(body);
    edges.set(id, outline);
  }
  return { bodies, edges };
}

/** Adds copies of the file's parts until there are as many as in the robot, each somewhere else. */
export function addCopies(file: Uint8Array): Uint8Array {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const headerEnd = 8 + view.getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(file.subarray(8, headerEnd))) as {
    readonly bounds: { readonly max: Array<number> };
    readonly parts: Array<{ readonly partId: string; readonly transform: ReadonlyArray<number> }>;
  };
  const originals = [...header.parts];
  for (let index = originals.length; index < ROBOT.parts; index += 1) {
    const part = originals[index % originals.length]!;
    const layer = Math.floor(index / originals.length) * 0.4;
    const transform = part.transform.map((value, at) => (at === 14 ? value + layer : value));
    header.parts.push({ ...part, partId: `${part.partId}C${index}`, transform });
    header.bounds.max[2] = Math.max(header.bounds.max[2]!, transform[14]! + 0.2);
  }
  const json = Buffer.from(JSON.stringify(header));
  const length = Math.ceil(json.length / 4) * 4;
  const head = Buffer.alloc(8 + length, 0x20);
  head.write("CADM");
  head.writeUInt32LE(length, 4);
  json.copy(head, 8);
  return Buffer.concat([head, file.subarray(headerEnd)]);
}
