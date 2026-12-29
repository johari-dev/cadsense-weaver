// oxlint-disable effecttsgo/node-builtin-import -- identify the mesh independently of its position in the model file
import * as NodeCrypto from "node:crypto";
import { readShapeFile } from "../models/joinParts.ts";

/** Face and edge ids can change on every build. A cut can change the mesh without changing its box. */
export function drawingParts(file: Uint8Array) {
  const { header, bytesOf } = readShapeFile(file);
  const meshes = header.meshes.map((mesh) => {
    const points = bytesOf("positions", mesh);
    const triangles = bytesOf("indices", mesh);
    if (points.length !== mesh.positions.count * 4 || triangles.length !== mesh.indices.count * 4)
      throw new Error("Incomplete CAD mesh");
    return NodeCrypto.createHash("sha256").update(points).update(triangles).digest("hex");
  });
  return header.parts.map(({ partId, name, mesh, transform }) => {
    if (!meshes[mesh]) throw new Error("Missing CAD mesh");
    return { partId, name, shape: meshes[mesh] + "/" + transform.join(",") };
  });
}
export type DrawingPart = ReturnType<typeof drawingParts>[number];
