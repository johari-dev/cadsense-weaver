import type { CadMesh, CadPart } from "@t3tools/contracts";
import { type Expression, parseExpression, sourceFile } from "@t3tools/featurescript";
import { VARIABLE_REFERENCE } from "@t3tools/shared/cadVariables";

import { isJsonObject } from "../batch/sameFeatureJson.ts";
import { joinParts, readShapeFile, type ShapeFile } from "../models/joinParts.ts";
import type { BuildRequest } from "./workerMessages.ts";

type Inputs = Pick<BuildRequest, "variables" | "features"> & {
  readonly original: BuildRequest["variables"];
};

// Only arithmetic needed to locate the ends of vertical extrusions. Never execute a feature.
const units = new Map(
  Object.entries({ meter: 1, m: 1, mm: 0.001, cm: 0.01, inch: 0.0254, ft: 0.3048 }),
);
function evaluate(text: string | null, values: ReadonlyMap<string, number>) {
  if (!text || text.length > 512) return NaN;
  const source = text
    .replace(/(\d|\))\s*(inch|in|mm|cm|m|meter|ft)\b/g, "$1 * $2")
    .replace(/\bin\b/g, "inch")
    .replace(VARIABLE_REFERENCE, "row_$1");
  const { expression, diagnostics } = parseExpression(sourceFile("quantity", source));
  function number(x: Expression): number {
    switch (x.kind) {
      case "Number":
        return x.value;
      case "Identifier":
        return (x.name.startsWith("row_") ? values.get(x.name.slice(4)) : units.get(x.name)) ?? NaN;
      case "Unary":
        return x.operator === "-" ? -number(x.operand) : NaN;
      case "Call":
        return x.callee.kind === "Identifier" && x.callee.name === "floor" && x.args.length === 1
          ? Math.floor(number(x.args[0]!))
          : NaN;
      case "Binary": {
        const a = number(x.left),
          b = number(x.right);
        switch (x.operator) {
          case "+":
            return a + b;
          case "-":
            return a - b;
          case "*":
            return a * b;
          case "/":
            return b === 0 ? NaN : a / b;
        }
      }
    }
    return NaN;
  }
  return expression && !diagnostics.length ? number(expression) : NaN;
}

function table(rows: BuildRequest["variables"]) {
  const values = new Map<string, number>();
  for (const row of rows)
    values.set(row.name, evaluate("formula" in row ? row.formula : row.value, values));
  return values;
}

// One micron for the rounding of CADM float positions and instance placements, in metres.
const tolerance = 1e-6;
const near = (a: number, b: number) => Math.abs(a - b) < tolerance;

function levels(value: number, target: number, input: Inputs) {
  const before = table(input.original),
    after = table(input.variables);
  const planes: number[] = [];
  const ends: { from: number; to: number }[] = [];
  for (const feature of input.features) {
    if (feature.suppressed || !Array.isArray(feature.parameters)) continue;
    for (const p of feature.parameters) {
      if (!isJsonObject(p) || typeof p.expression !== "string") continue;
      const text = p.expression;
      if (feature.featureType === "cPlane" && p.parameterId === "offset") {
        const z = evaluate(text, before);
        if (near(evaluate(text, after) - z, target - value)) planes.push(z);
      }
      if (feature.featureType === "extrude" && p.parameterId === "depth") {
        const pair = /^\s*#(\w+)\s*-\s*#(\w+)\s*$/.exec(text);
        if (
          !pair ||
          !near(before.get(pair[1]!) ?? NaN, value) ||
          !near(after.get(pair[1]!) ?? NaN, target)
        )
          continue;
        const from = before.get(pair[2]!),
          to = after.get(pair[2]!);
        if (
          from === undefined ||
          to === undefined ||
          !Number.isFinite(from) ||
          !Number.isFinite(to) ||
          near(to, target) ||
          // A formula-driven seat can move to the opposite side of the
          // plane. Crossing a fixed end would reverse this extrusion.
          (near(from, to) && (value - from) * (target - to) <= 0)
        )
          return null;
        ends.push({ from, to });
      }
      if (
        feature.featureType.endsWith("Pattern") &&
        /count/i.test(String(p.parameterId)) &&
        text.includes("#") &&
        evaluate(text, before) !== evaluate(text, after)
      )
        return null;
    }
  }
  if (!planes.some((z) => near(z, value)) || ends.length !== 1) return null;
  return { planes, end: ends[0]! };
}

type Body = { part: CadPart; from: ShapeFile };

// The longest interval free of vertices must survive the edit. Reject a taper or a slanted
// brace even if it happens to finish on the same plane. Holes on either side move intact.
function straightSpan(
  from: ShapeFile,
  mesh: CadMesh,
  part: CadPart,
  points: Float32Array,
  z: Float64Array,
  delta: number,
) {
  const sorted = z.toSorted();
  let low = sorted[0]!,
    high = low;
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]! - sorted[i - 1]! > high - low) {
      low = sorted[i - 1]!;
      high = sorted[i]!;
    }
  }
  if (high - low + delta <= tolerance || high - low < (sorted.at(-1)! - sorted[0]!) / 4)
    return null;
  const indices = new Uint32Array(new Uint8Array(from.bytesOf("indices", mesh)).buffer);
  const t = part.transform;
  let crossed = false;
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i]!,
      b = indices[i + 1]!,
      c = indices[i + 2]!;
    if (Math.max(z[a]!, z[b]!, z[c]!) <= low || Math.min(z[a]!, z[b]!, z[c]!) >= high) continue;
    crossed = true;
    const u = 3 * a,
      v = 3 * b,
      w = 3 * c;
    const x = points[v]! - points[u]!,
      y = points[v + 1]! - points[u + 1]!,
      h = points[v + 2]! - points[u + 2]!;
    const dx = points[w]! - points[u]!,
      dy = points[w + 1]! - points[u + 1]!,
      dh = points[w + 2]! - points[u + 2]!;
    const nx = y * dh - h * dy,
      ny = h * dx - x * dh,
      nz = x * dy - y * dx;
    // Tessellated cylinders can differ slightly from the tangent plane.
    if (Math.abs(nx * t[2]! + ny * t[6]! + nz * t[10]!) > 0.001 * Math.hypot(nx, ny, nz))
      return null;
  }
  return crossed ? { low, high } : null;
}

/**
 * An interim picture only. Each body reaching the edited height must sit on a moving
 * plane, end on one with a clear vertical span, or match both ends of the short extrusion.
 * Anything else cancels the entire estimate. Preserve placements and move mesh and edges
 * along the world Z axis in each instance's local coordinates.
 */
export function estimateBodies(
  base: { file: Uint8Array; value: number },
  target: number,
  input: Inputs,
) {
  const { value } = base;
  if (!Number.isFinite(value) || !Number.isFinite(target) || target <= 0 || near(target, value))
    return null;
  const move = levels(value, target, input);
  if (!move) return null;
  const { planes, end } = move;
  const delta = target - value;
  const source = readShapeFile(base.file);
  const bodies: Body[] = [];
  let stretched = false,
    capped = false;
  for (const part of source.header.parts) {
    const mesh = source.header.meshes[part.mesh]!;
    const t = part.transform;
    const axes = [0, 1, 2] as const;
    const up = [t[2]!, t[6]!, t[10]!] as const;
    let top = t[14]!;
    for (const axis of axes) top += up[axis] * mesh.bounds[up[axis] < 0 ? "min" : "max"][axis];
    if (top < value - tolerance) continue;
    const points = new Float32Array(new Uint8Array(source.bytesOf("positions", mesh)).buffer);
    const height = (p: Float32Array, i: number) =>
      p[i]! * up[0] + p[i + 1]! * up[1] + p[i + 2]! * up[2] + t[14]!;
    const z = new Float64Array(points.length / 3);
    let bottom = Infinity;
    top = -Infinity;
    for (let i = 0; i < z.length; i++) {
      z[i] = height(points, 3 * i);
      bottom = Math.min(bottom, z[i]!);
      top = Math.max(top, z[i]!);
    }
    if (top < value - tolerance) continue;
    if (!Number.isFinite(top) || !Number.isFinite(bottom)) return null;
    let offset: (z: number) => number;
    if (near(bottom, Math.min(value, end.from)) && near(top, Math.max(value, end.from))) {
      if (top - bottom < tolerance) return null;
      const low = Math.min(target, end.to),
        scale = Math.abs(target - end.to) / (top - bottom);
      offset = (h) => low + (h - bottom) * scale - h;
      capped = true;
    } else if (planes.some((p) => near(p, bottom))) {
      bodies.push({
        from: source,
        part: { ...part, transform: t.map((v, i) => (i === 14 ? v + delta : v)) },
      });
      continue;
    } else {
      if (!planes.some((p) => near(p, top))) return null;
      const span = straightSpan(source, mesh, part, points, z, delta);
      if (!span) return null;
      offset = (h) => delta * Math.min(1, Math.max(0, (h - span.low) / (span.high - span.low)));
      stretched = true;
    }
    const edges = new Float32Array(new Uint8Array(source.bytesOf("edgePoints", mesh)).buffer);
    const min: [number, number, number] = [Infinity, Infinity, Infinity],
      max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (const data of [points, edges]) {
      for (let i = 0; i < data.length; i += 3) {
        const dz = offset(height(data, i));
        for (const axis of axes) {
          data[i + axis] = data[i + axis]! + dz * up[axis];
          const next = data[i + axis]!;
          if (!Number.isFinite(next)) return null;
          if (data === points) {
            min[axis] = Math.min(min[axis], next);
            max[axis] = Math.max(max[axis], next);
          }
        }
      }
    }
    const from: ShapeFile = {
      ...source,
      header: { ...source.header, meshes: [{ ...mesh, bounds: { min, max } }] },
      bytesOf(name) {
        if (name === "positions") return new Uint8Array(points.buffer);
        if (name === "edgePoints") return new Uint8Array(edges.buffer);
        return source.bytesOf(name, mesh);
      },
    };
    bodies.push({ from, part: { ...part, mesh: 0 } });
  }
  if (!stretched || !capped) return null;
  const file = joinParts(bodies);
  return (
    file && {
      file,
      made: bodies.map(({ part: { partId, name } }) => ({ partId, syncedPartId: partId, name })),
    }
  );
}
