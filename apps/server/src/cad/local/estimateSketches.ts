import type { CadPart, OnshapeFeature } from "@t3tools/contracts";
import type * as Schema from "effect/Schema";
import { isJsonObject } from "../batch/sameFeatureJson.ts";
import { boundsOf, joinParts, readShapeFile, type ShapeFile } from "../models/joinParts.ts";
import { evaluate, table } from "./estimateBodies.ts";
import type { EstimateInput } from "./sizePictures.ts";

const objects = (value: Schema.Json | undefined) =>
  Array.isArray(value) ? value.filter(isJsonObject) : [];
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
type Circle = { x: number; y: number; r: number; next: number; dx: number; dy: number };

// Only sketches with explicit radii or fully dimensioned circle centers.
// Match the original dimensions against the recorded coordinates first.
function circles(sketch: OnshapeFeature, before: Map<string, number>, after: Map<string, number>) {
  const found: Circle[] = [];
  for (const e of objects(sketch.entities)) {
    if (e.isConstruction || e.btType === "BTMSketchPoint-158") continue;
    const g = e.geometry;
    if (!isJsonObject(g)) return null;
    if (g.btType === "BTCurveGeometryLine-117") continue;
    const { radius: r, xCenter: x, yCenter: y } = g;
    if (
      g.btType !== "BTCurveGeometryCircle-115" ||
      typeof r !== "number" ||
      typeof x !== "number" ||
      typeof y !== "number" ||
      r <= 0
    )
      return null;
    const circle = { x, y, r, next: NaN, dx: NaN, dy: NaN };
    for (const c of objects(sketch.constraints)) {
      const params = objects(c.parameters);
      const p = (id: string) => params.find((v) => v.parameterId === id);
      const first = p("localFirst")?.value,
        second = p("localSecond")?.value;
      const text = p("length")?.expression;
      if (typeof text !== "string") continue;
      const a = evaluate(text, before),
        b = evaluate(text, after);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
      if (
        (c.constraintType === "RADIUS" || c.constraintType === "DIAMETER") &&
        first === e.entityId
      ) {
        const divisor = c.constraintType === "DIAMETER" ? 2 : 1;
        if (Number.isFinite(circle.next) || !near(r, a / divisor) || b <= 0 || b > 500) return null;
        circle.next = b / divisor;
      }
      if (
        c.constraintType === "DISTANCE" &&
        (first === e.centerId || second === e.centerId) &&
        e.centerId
      ) {
        const ref = objects(p(first === e.centerId ? "externalSecond" : "externalFirst")?.queries);
        if (ref.length !== 1 || p("alignment")?.value !== "ALIGNED") return null;
        const axis = p("direction")?.value;
        const old = axis === "HORIZONTAL" ? x : axis === "VERTICAL" ? y : NaN;
        if (
          !near(Math.abs(old), a) ||
          a <= 0 ||
          b <= 0 ||
          b > 500 ||
          Number.isFinite(axis === "HORIZONTAL" ? circle.dx : circle.dy)
        )
          return null;
        if (axis === "HORIZONTAL") circle.dx = Math.sign(x) * (b - a);
        else circle.dy = Math.sign(y) * (b - a);
      }
    }
    if (!Number.isFinite(circle.next)) return null;
    found.push(circle);
  }
  return found;
}

function adjust(from: ShapeFile, part: CadPart, profile: Circle[]) {
  const mesh = from.header.meshes[part.mesh]!,
    t = part.transform;
  const positions = new Float32Array(new Uint8Array(from.bytesOf("positions", mesh)).buffer);
  const world = (data: Float32Array, i: number, k: number) =>
    t[12 + k]! + data[i]! * t[k]! + data[i + 1]! * t[4 + k]! + data[i + 2]! * t[8 + k]!;
  const first = profile[0]!;
  if (profile.every((c) => near(c.r, c.next) && near(c.dx, first.dx) && near(c.dy, first.dy))) {
    if (Math.hypot(first.dx, first.dy) < 1e-6) return null;
    // Copies can be mirrored. The present cylinder, including its center
    // and radius, has to identify just one placement of the sketch.
    const candidates = [];
    const radius = Math.max(...profile.map((c) => c.r));
    for (const c of profile.filter((c) => near(c.r, radius)))
      for (const sx of [-1, 1])
        for (const sy of [-1, 1]) {
          let rim = 0,
            i = 0;
          for (; i < positions.length; i += 3) {
            const d = Math.hypot(
              world(positions, i, 0) - sx * c.x,
              world(positions, i, 1) - sy * c.y,
            );
            if (d > radius + 1e-6) break;
            if (near(d, radius)) rim++;
          }
          if (i === positions.length && rim >= 12) candidates.push([sx * c.dx, sy * c.dy] as const);
        }
    if (candidates.length !== 1) return null;
    const [dx, dy] = candidates[0]!;
    return {
      from,
      part: { ...part, transform: t.map((v, i) => (i === 12 ? v + dx : i === 13 ? v + dy : v)) },
    };
  }
  // A concentric wall has exactly two radii. Keep the inner surface and
  // change the outer one only if every point is accounted for.
  const inner = Math.min(...profile.map((c) => c.r)),
    outer = Math.max(...profile.map((c) => c.r));
  const next = profile.find((c) => c.r === outer)!.next;
  if (
    near(inner, outer) ||
    next <= inner ||
    near(next, outer) ||
    !profile.every(
      (c) =>
        near(c.x, 0) &&
        near(c.y, 0) &&
        ((near(c.r, inner) && near(c.next, inner)) || (near(c.r, outer) && near(c.next, next))),
    )
  )
    return null;
  const edges = new Float32Array(new Uint8Array(from.bytesOf("edgePoints", mesh)).buffer);
  const min: [number, number, number] = [Infinity, Infinity, Infinity],
    max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let seenInner = false,
    seenOuter = false;
  for (const data of [positions, edges])
    for (let i = 0; i < data.length; i += 3) {
      const x = world(data, i, 0),
        y = world(data, i, 1),
        r = Math.hypot(x, y);
      if (near(r, outer)) seenOuter = true;
      else if (near(r, inner)) seenInner = true;
      else return null;
      const scale = near(r, inner) ? 0 : next / r - 1;
      for (const k of [0, 1, 2] as const) {
        data[i + k] = data[i + k]! + scale * (x * t[4 * k]! + y * t[4 * k + 1]!);
        if (data === positions) {
          min[k] = Math.min(min[k], data[i + k]!);
          max[k] = Math.max(max[k], data[i + k]!);
        }
      }
    }
  if (!seenInner || !seenOuter) return null;
  const replacement: ShapeFile = {
    ...from,
    header: { ...from.header, meshes: [{ ...mesh, bounds: { min, max } }] },
    bytesOf(name) {
      if (name === "positions") return new Uint8Array(positions.buffer);
      if (name === "edgePoints") return new Uint8Array(edges.buffer);
      return from.bytesOf(name, mesh);
    },
  };
  return { from: replacement, part: { ...part, mesh: 0 } };
}

export function estimateSketches(
  synced: Uint8Array,
  file: Uint8Array,
  input: Pick<EstimateInput, "features" | "variables" | "original"> & {
    origins: Readonly<Record<string, string>>;
  },
) {
  const { bodyQueries } = readShapeFile(synced).header;
  if (!bodyQueries) return null;
  const from = readShapeFile(file);
  const before = table(input.original),
    after = table(input.variables);
  const sketches = new Map(
    input.features
      .filter((f) => !f.namespace && !f.suppressed && f.featureType === "newSketch")
      .map((f) => [String(f.featureId), f]),
  );
  const changed = new Map<string, { from: ShapeFile; part: CadPart }>();
  const boxes = new Map<string, number[]>();
  for (const f of input.features) {
    if (f.featureType !== "extrude" || f.namespace || f.suppressed) continue;
    const ids = bodyQueries.createdBy[f.featureId];
    if (!ids?.length) continue;
    const params = objects(f.parameters);
    if (!params.some((p) => p.parameterId === "operationType" && p.value === "NEW")) continue;
    const depth = params.find((p) => p.parameterId === "depth")?.expression;
    if (typeof depth !== "string" || !near(evaluate(depth, before), evaluate(depth, after)))
      continue;
    const queries = objects(params.find((p) => p.parameterId === "entities")?.queries);
    const q = queries.length === 1 && queries[0]!.queryString;
    if (typeof q !== "string") continue;
    const id = /^\s*query\s*=\s*qSketchRegion\(id\s*\+\s*"([\w+/]+)",\s*true\);\s*$/.exec(q)?.[1];
    const sketch = id && sketches.get(id);
    if (!sketch) continue;
    const profile = circles(sketch, before, after);
    if (
      !profile?.length ||
      !profile.some((c) => Math.hypot(c.dx, c.dy) > 1e-6 || !near(c.r, c.next))
    )
      continue;
    for (const p of from.header.parts) {
      if (!ids.includes(input.origins[p.partId] ?? "")) continue;
      const change = adjust(from, p, profile);
      if (!change || changed.has(p.partId)) return null;
      changed.set(p.partId, change);
      const { min, max } = boundsOf(
        [{ ...change.part, mesh: 0 }],
        [{ from: change.from, mesh: change.from.header.meshes[change.part.mesh]! }],
      );
      boxes.set(p.partId, [...min, ...max]);
    }
  }
  if (!changed.size) return null;
  const joined = joinParts(
    from.header.parts.map((part) => changed.get(part.partId) ?? { from, part }),
  );
  return joined && { file: joined, boxes };
}
