import type { CadDraft, CadPart } from "@t3tools/contracts";
import { diffFeatures } from "../mirror/featureList.ts";
import { readShapeFile, type ShapeFile } from "../models/joinParts.ts";
import type { Inverse } from "./inverseBodies.ts";
import { previewBodies, syncedOperation } from "./previewBodies.ts";

// A mirror reverses winding and Onshape can choose other diagonals and
// reorder the faces. Compare the actual points and boundary of each face
// in world coordinates. Neither face number nor bounding box identifies it.
function flat(xyz: Float32Array, a: number, b: number, c: number, d: number) {
  const diff = (p: number, k: number) => xyz[p * 3 + k]! - xyz[a * 3 + k]!;
  const x = diff(b, 0),
    y = diff(b, 1),
    z = diff(b, 2);
  const u = diff(c, 0),
    v = diff(c, 1),
    w = diff(c, 2);
  return (
    (y * w - z * v) * diff(d, 0) + (z * u - x * w) * diff(d, 1) + (x * v - y * u) * diff(d, 2) === 0
  );
}

function faces(file: ShapeFile, part: CadPart, points: Map<string, number>, create: boolean) {
  const mesh = file.header.meshes[part.mesh]!;
  const xyz = new Float32Array(new Uint8Array(file.bytesOf("positions", mesh)).buffer);
  const indices = new Uint32Array(new Uint8Array(file.bytesOf("indices", mesh)).buffer);
  const ends = new Uint32Array(new Uint8Array(file.bytesOf("faceEnds", mesh)).buffer);
  if (
    xyz.length > 1_200_000 ||
    indices.length > 3_600_000 ||
    !ends.length ||
    ends.length !== part.faceIds.length ||
    xyz.length !== mesh.positions.count ||
    indices.length !== mesh.indices.count ||
    ends.at(-1) !== indices.length ||
    xyz.length % 3
  )
    return null;
  const t = part.transform;
  const ids = new Uint32Array(xyz.length / 3);
  for (let i = 0; i < xyz.length; i += 3) {
    const x = xyz[i]!,
      y = xyz[i + 1]!,
      z = xyz[i + 2]!;
    const at = (k: number) => t[k]! * x + t[k + 4]! * y + t[k + 8]! * z + t[k + 12]!;
    const a = at(0),
      b = at(1),
      c = at(2);
    if (!Number.isFinite(a + b + c)) return null;
    const key = a + "," + b + "," + c;
    let id = points.get(key);
    if (id === undefined) {
      if (!create) return null;
      id = points.size;
      points.set(key, id);
    }
    ids[i / 3] = id;
  }
  const keys = new Map<string, number>();
  let start = 0;
  for (const end of ends) {
    if (end <= start || end > indices.length || end % 3) return null;
    const vertices = new Set<number>();
    const edges = new Map<number, number>();
    for (let i = start; i < end; i++) {
      const a = ids[indices[i]!]!,
        b = ids[indices[i % 3 === 2 ? i - 2 : i + 1]!]!;
      if (a === undefined || b === undefined) return null;
      vertices.add(a);
      const key = Math.min(a, b) * points.size + Math.max(a, b);
      const other = edges.get(key);
      const opposite = indices[start + 3 * Math.floor((i - start) / 3) + ((i + 2) % 3)]!;
      if (other === undefined) edges.set(key, opposite);
      else if (other < 0) return null;
      else if (flat(xyz, indices[i]!, indices[i % 3 === 2 ? i - 2 : i + 1]!, opposite, other))
        edges.delete(key);
      else edges.set(key, -1);
    }
    const key = [...vertices].sort().join(",") + "/" + [...edges.keys()].sort().join(",");
    if (keys.has(key)) return null;
    keys.set(key, keys.size);
    start = end;
  }
  return keys;
}

function match(file: ShapeFile, part: CadPart, prior: ShapeFile, old: CadPart) {
  if (
    !part.isSolid ||
    !part.name.trim() ||
    part.name !== old.name ||
    !old.isSolid ||
    old.faceIds.length !== part.faceIds.length ||
    old.faceFeatureIds.length !== old.faceIds.length ||
    old.faceFeatureIds.some((m) => !m.length) ||
    file.header.meshes[part.mesh]!.positions.count !==
      prior.header.meshes[old.mesh]!.positions.count
  )
    return null;
  // Reject a different placement before indexing a large mesh. This is
  // only an early rejection. Every accepted point is still checked below.
  const currentMesh = file.header.meshes[part.mesh]!;
  const oldMesh = prior.header.meshes[old.mesh]!;
  if (
    part.transform.slice(0, 12).every((n, i) => n === old.transform[i]) &&
    currentMesh.bounds.min.every((n, i) => n === oldMesh.bounds.min[i]) &&
    currentMesh.bounds.max.every((n, i) => n === oldMesh.bounds.max[i]) &&
    part.transform.slice(12).some((n, i) => n !== old.transform[i + 12])
  )
    return null;
  const points = new Map<string, number>();
  const now = faces(file, part, points, true);
  if (!now) return null;
  const before = faces(prior, old, points, false);
  if (!before || before.size !== now.size) return null;
  const makers = [];
  for (const key of now.keys()) {
    const i = before.get(key);
    if (i === undefined) return null;
    makers.push(old.faceFeatureIds[i]!);
  }
  return makers;
}

// A checked Send kept its input mesh. Replay only the proven body-only
// suffix, and only for a size drawing. The real rebuild still sees Main.
export function sentInput(
  draft: CadDraft,
  prefix: CadDraft["baseFeatures"],
  before: Uint8Array,
  current: Uint8Array,
): Inverse | null {
  // A mirror can replace every face maker. Check the original inventory
  // before replay, while an unattributed source is still detectable.
  const parts = readShapeFile(before).header.parts;
  if (
    parts.some(
      (p) =>
        p.isSolid &&
        (!p.faceIds.length ||
          p.faceFeatureIds.length !== p.faceIds.length ||
          p.faceFeatureIds.some((ids) => !ids.length)),
    )
  )
    return null;
  const after = draft.baseFeatures.slice(prefix.length);
  const operations = [];
  for (const f of after) {
    const op = syncedOperation(f);
    if (!op || draft.manifest?.featureStatuses[f.featureId] === "ERROR") return null;
    operations.push(op);
  }
  const replay = operations.map((op) => op.replay);
  const result = previewBodies(before, replay, prefix);
  if (!result) return null;
  // The size evidence precedes the body edits. Every original solid
  // needs a surviving occurrence, including a replacement mirror.
  const survivors = new Set(Object.values(result.origins));
  if (parts.some((p) => p.isSolid && !survivors.has(p.partId))) return null;
  for (const { ids, replay: feature } of operations) {
    const targets = result.targets[feature.featureId];
    if (
      !targets ||
      targets.length !== ids.length ||
      new Set(ids).size !== ids.length ||
      !ids.every((id) => targets.includes(id))
    )
      return null;
  }
  const drawn = readShapeFile(result.file),
    actual = readShapeFile(current);
  if (drawn.header.parts.length !== actual.header.parts.length) return null;
  const byName = new Map(actual.header.parts.map((p) => [p.name, p]));
  if (byName.size !== actual.header.parts.length) return null;
  for (const p of drawn.header.parts) {
    const candidate = byName.get(p.name);
    if (!candidate || !match(actual, candidate, drawn, p)) return null;
    byName.delete(p.name);
  }
  const workingFeatures = [...prefix, ...replay];
  return {
    file: before,
    made: [],
    skipped: new Set(),
    removed: new Set(),
    replay,
    draft: {
      ...draft,
      baseFeatures: [...prefix],
      workingFeatures,
      operations: diffFeatures(prefix, workingFeatures),
    },
  };
}
