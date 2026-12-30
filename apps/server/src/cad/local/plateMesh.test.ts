import { expect, it } from "vite-plus/test";
import { readShapeFile } from "../models/joinParts.ts";
import type { TessellatedBody } from "../models/readTessellation.ts";
import { writeModelFile } from "../models/writeModelFile.ts";
import { plateMesh } from "./plateMesh.ts";

// A cap alone would stretch the cone. A ledge, taper, incomplete bore or
// collapsed shoulder would break the wall. A shared source must stay intact.
function washer(fault?: "taper" | "ledge" | "open" | "bore") {
  const body: TessellatedBody = {
    id: "ring",
    name: "ring",
    positions: [],
    normals: [],
    faceVertexEnds: [],
    faces: [],
    indices: [],
    faceEnds: [],
  };
  const face = (r: number, z: number, radius: number, height: number) => {
    const first = body.positions.length / 3;
    for (let i = 0; i < 16; i++) {
      const angle = (i * Math.PI) / 8;
      const x = Math.cos(angle),
        y = Math.sin(angle);
      body.positions.push(r * x, r * y, z, radius * x, radius * y, height);
      const a = first + 2 * i,
        b = first + 2 * ((i + 1) % 16);
      body.indices.push(a, b, a + 1, a + 1, b, b + 1);
      for (let k = 0; k < 2; k++) body.normals.push(x * (height - z), y * (height - z), r - radius);
    }
    body.faces.push({ id: String(first), color: [255, 255, 255, 255] });
    body.faceVertexEnds.push(body.positions.length / 3);
    body.faceEnds.push(body.indices.length);
  };
  face(0.01, 0, 0.04, 0);
  face(0.04, 0, fault === "taper" ? 0.041 : 0.04, 0.005);
  face(0.04, 0.005, 0.012, 0.005);
  face(0.012, 0.005, 0.01, 0.003);
  if (fault !== "open") face(0.01, 0.003, fault === "bore" ? 0.011 : 0.01, 0);
  if (fault === "ledge") face(0.01, 0.003, 0.011, 0.003);
  return writeModelFile([body], new Map(), {
    partColors: {},
    solidParts: { ring: true },
    faceFeatureIds: {},
  });
}
const profile = {
  bottom: 0,
  top: 0.005,
  delta: 0.002,
  bore: 0.01,
  width: 0.002,
  angle: Math.PI / 4,
  count: 1,
};
it("translates the complete countersink and edge lines, extending only the through walls", () => {
  const bytes = washer(),
    before = bytes.slice();
  const source = readShapeFile(bytes);
  const result = plateMesh(source, source.header.parts[0]!, profile)!;
  expect(result).toBeTruthy();
  const mesh = result.header.meshes[0]!;
  for (const key of ["positions", "edgePoints"] as const) {
    const v = new Float32Array(new Uint8Array(result.bytesOf(key, mesh)).buffer);
    const levels = new Set<number>();
    for (let i = 2; i < v.length; i += 3) levels.add(Math.round((v[i]! + 0.0025) * 1000));
    expect([...levels].sort()).toEqual([0, 5, 7]);
  }
  expect(mesh.bounds.max[2]).toBeCloseTo(0.0045, 7);
  expect(bytes).toEqual(before);
});
it("refuses a slope, blind ledge, missing wall, changed hole or consumed shoulder", () => {
  for (const fault of ["taper", "ledge", "open", "bore"] as const) {
    const s = readShapeFile(washer(fault));
    expect(plateMesh(s, s.header.parts[0]!, profile)).toBeNull();
  }
  const s = readShapeFile(washer());
  for (const edit of [
    { delta: -0.003 },
    { delta: NaN },
    { count: 2 },
    { width: 0.001 },
    { angle: 1 },
    { bore: 0.009 },
  ]) {
    expect(plateMesh(s, s.header.parts[0]!, { ...profile, ...edit })).toBeNull();
  }
});
