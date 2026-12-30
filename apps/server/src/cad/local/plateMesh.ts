import type { CadPart } from "@t3tools/contracts";
import type { ShapeFile } from "../models/joinParts.ts";

interface Profile {
  bottom: number;
  top: number;
  delta: number;
  bore: number;
  width: number;
  angle: number;
  count: number;
}

const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;

type Grid = { rings: number; sectors: number };
type Wall = { x: number; y: number; length: number };

// An inverse mirror loses the original face makers. Account for every
// remaining wall as one of two rounded triangular cells per ring and
// sector. The endpoints survive different tessellations of the fillets.
function repeats(walls: Wall[], { rings, sectors }: Grid) {
  if (!(rings >= 1 && sectors >= 3) || walls.length !== 12 * rings * sectors) return false;
  const angle = (2 * Math.PI) / sectors;
  const cos = Math.cos(angle),
    sin = Math.sin(angle);
  // Different rings may line up exactly. Match by position within a
  // micron rather than relying on the order of nearly equal angles.
  const columns = Map.groupBy(walls, (wall) => Math.floor(wall.x * 1e6));
  const used = new Set<Wall>();
  for (const wall of walls) {
    const x = wall.x * cos - wall.y * sin,
      y = wall.x * sin + wall.y * cos;
    const column = Math.floor(x * 1e6);
    const matches = [column - 1, column, column + 1]
      .flatMap((i) => columns.get(i) ?? [])
      .filter((w) => near(w.x, x) && near(w.y, y) && near(w.length, wall.length));
    const [next] = matches;
    if (!next || matches.length !== 1 || used.has(next)) return false;
    used.add(next);
  }
  return true;
}

// A drawing of a horizontal plate with one family of countersinks. A change
// to the clear span below the cones preserves every triangle's winding and
// the original surface normals. A cap-only displacement would deepen the cones.
export function plateMesh(
  source: ShapeFile,
  part: CadPart,
  profile: Profile,
  radii: readonly number[] = [],
  grid?: Grid,
): ShapeFile | null {
  const { bottom, top, delta, bore, width, angle, count } = profile;
  const shoulder = top - width * Math.tan(angle);
  const mesh = source.header.meshes[part.mesh]!;
  const { min, max } = mesh.bounds;
  const t = part.transform;
  const origin = t[14]!;
  if (
    !part.isSolid ||
    !Object.values(profile).every(Number.isFinite) ||
    !(bore > 0 && width > 0 && count >= 1 && angle > 0 && angle < Math.PI / 2) ||
    shoulder + Math.min(0, delta) <= bottom + 1e-6 ||
    shoulder >= top - 1e-6 ||
    t[2] !== 0 ||
    t[6] !== 0 ||
    t[10] !== 1 ||
    !near(min[2] + origin, bottom) ||
    !near(max[2] + origin, top)
  )
    return null;
  const read = (name: Parameters<ShapeFile["bytesOf"]>[0]) =>
    new Uint8Array(source.bytesOf(name, mesh)).buffer;
  const points = new Float32Array(read("positions"));
  const lines = new Float32Array(read("edgePoints"));
  const indices = new Uint32Array(read("indices"));
  const ends = new Uint32Array(read("faceEnds"));
  const x = (i: number) => points[i * 3]!;
  const y = (i: number) => points[i * 3 + 1]!;
  const level = (z: number) => (near(z, bottom) ? 1 : near(z, shoulder) ? 2 : near(z, top) ? 4 : 0);
  const caps = new Set<number>();
  const bores = new Set<string>(),
    cones = new Set<string>();
  const outlines = new Set(radii);
  const walls: Wall[] = [];
  let start = 0;
  for (const end of ends) {
    if (end <= start || end % 3 || end > indices.length) return null;
    const rings = new Map<number, Set<number>>();
    let mask = 0;
    for (; start < end; start++) {
      const index = indices[start]!;
      const row = level(points[index * 3 + 2]! + origin);
      if (!row) return null;
      mask |= row;
      if (!rings.has(row)) rings.set(row, new Set());
      rings.get(row)!.add(index);
    }
    if (mask === 1 || mask === 4) {
      if (caps.has(mask)) return null;
      caps.add(mask);
      continue;
    }
    const key = (i: number) => Math.round(x(i) * 1e7) + "," + Math.round(y(i) * 1e7);
    if (mask === 5) {
      const remaining = outlines.size;
      const base = new Set([...rings.get(1)!].map(key));
      const lid = new Set([...rings.get(4)!].map(key));
      if (base.size !== lid.size || !base.isSubsetOf(lid)) return null;
      // The tessellator occasionally inserts an extra point on a chord.
      // Both full cylindrical outlines must agree with the source sketch.
      if (base.size >= 12) {
        for (const radius of outlines) {
          const distances = [...rings.get(1)!].map((i) => Math.hypot(x(i), y(i)));
          if (
            distances.every((r) => Math.abs(r - radius) < 0.00011) &&
            distances.some((r) => near(r, radius))
          )
            outlines.delete(radius);
        }
      }
      if (grid && remaining === outlines.size) {
        const vertices = rings.get(1)!;
        let length = 0,
          cx = 0,
          cy = 0;
        for (const a of vertices)
          for (const b of vertices) {
            const distance = Math.hypot(x(a) - x(b), y(a) - y(b));
            if (distance <= length) continue;
            length = distance;
            cx = (x(a) + x(b)) / 2;
            cy = (y(a) + y(b)) / 2;
          }
        if (!length) return null;
        walls.push({ x: cx, y: cy, length });
      }
      continue;
    }
    if (mask !== 3 && mask !== 6) return null;
    // The shoulder is shared. A bore and its conical mouth may use
    // different angular samples on their other two rims.
    const rim = [...rings.get(2)!];
    if (rim.length < 6) return null;
    const mid = (coord: (i: number) => number) => {
      let lo = Infinity,
        hi = -Infinity;
      for (const i of rim) {
        lo = Math.min(lo, coord(i));
        hi = Math.max(hi, coord(i));
      }
      return (lo + hi) / 2;
    };
    const cx = mid(x),
      cy = mid(y);
    for (const [row, vertices] of rings)
      for (const i of vertices)
        if (!near(Math.hypot(x(i) - cx, y(i) - cy), bore + (row === 4 ? width : 0))) return null;
    const ring = rim.map(key).sort().join(" ");
    const found = mask === 3 ? bores : cones;
    if (found.has(ring)) return null;
    found.add(ring);
  }
  if (
    outlines.size ||
    (grid && !repeats(walls, grid)) ||
    start !== indices.length ||
    caps.size !== 2 ||
    bores.size !== count ||
    cones.size !== count ||
    !cones.isSubsetOf(bores)
  )
    return null;
  for (const data of [points, lines]) {
    for (let i = 0; i < data.length; i += 3) {
      const row = level(data[i + 2]! + origin);
      if (!row || !Number.isFinite(data[i]) || !Number.isFinite(data[i + 1])) return null;
      if (row !== 1) data[i + 2] = data[i + 2]! + delta;
      if (!Number.isFinite(data[i + 2])) return null;
    }
  }
  return {
    ...source,
    header: {
      ...source.header,
      meshes: [{ ...mesh, bounds: { min, max: [max[0], max[1], max[2] + delta] } }],
    },
    bytesOf(name) {
      if (name === "positions") return new Uint8Array(points.buffer);
      if (name === "edgePoints") return new Uint8Array(lines.buffer);
      return source.bytesOf(name, mesh);
    },
  };
}
