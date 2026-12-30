import type { CadPart } from "@t3tools/contracts";
import type { Manifold, ManifoldToplevel } from "manifold-3d";
import { boxAt } from "../assembly/draftBodies.ts";
import { readShapeFile } from "../models/joinParts.ts";
import { surface } from "./bodyMesh.ts";
import type { BodyComparison, BodyWarnings, BodyFile } from "./bodyWorker.ts";

// The synced tessellation permits 0.1 mm chord error on each surface.
// A thin patch of contact can have considerable volume on a broad face.
const clearance = 0.2;
function scene(
  kernel: ManifoldToplevel,
  bytes: Uint8Array,
  source: BodyFile,
  budget: { triangles: number },
  mainKeys?: ReadonlyMap<string, string>,
) {
  const file = readShapeFile(bytes);
  const { parts, meshes } = file.header;
  if (parts.length > 500) throw new Error("Too many parts to compare");
  const { origins = {} } = source;
  const faces = new Map(source.queries?.map((q) => [q.faceId, q.part]));
  const uncertain = new Set(source.uncertain);
  const added = new Map<string, string>();
  for (const [id, copy] of Object.entries(source.copies ?? {})) added.set(id, "copy:" + copy);
  for (const maker of source.added ?? []) {
    const ids = file.header.bodyQueries?.createdBy[maker];
    if (ids?.length === 1) added.set(ids[0]!, "maker:" + maker);
  }
  const body = (part: CadPart) => {
    const mesh = meshes[part.mesh]!;
    const box = boxAt(part.transform, mesh.bounds);
    let solid: Manifold | undefined;
    return {
      part,
      added: added.has(part.partId),
      uncertain: !!source.unfinished || uncertain.has(part.name),
      box,
      positions: file.bytesOf("positions", mesh),
      indices: file.bytesOf("indices", mesh),
      solid() {
        if (!solid) {
          budget.triangles -= mesh.indices.count / 3;
          if (budget.triangles < 0) throw new Error("Too much geometry");
          solid = new kernel.Manifold(new kernel.Mesh64({ numProp: 3, ...surface(file, part) }));
        }
        if (solid.status() !== "NoError" || !(solid.volume() > 0)) throw new Error("Not a solid");
        return solid;
      },
    };
  };
  const result = new Map<string, ReturnType<typeof body> | null>();
  for (const part of parts) {
    if (!part.isSolid) continue;
    const queries = new Set(part.faceIds.flatMap((id) => faces.get(id) ?? []));
    if (queries.size > 1) throw new Error("Conflicting body queries");
    const origin = Object.hasOwn(origins, part.partId) ? origins[part.partId]! : part.partId;
    const key = added.has(part.partId)
      ? "added:" + added.get(part.partId)
      : queries.size === 1
        ? "query:" + [...queries][0]
        : (!source.queries && mainKeys?.get(origin)) || "id:" + origin;
    result.set(key, result.has(key) ? null : body(part));
  }
  return result;
}

type Solid = NonNullable<ReturnType<ReturnType<typeof scene>["get"]>>;
function shared(a: Solid, b: Solid, margin: number) {
  if (
    a.box.min.some(
      (v, i) =>
        Math.min(a.box.max[i]!, b.box.max[i]!) - Math.max(v, b.box.min[i]!) <= margin / 1000,
    )
  )
    return false;
  const cut = a.solid().intersect(b.solid());
  try {
    const volume = cut.volume();
    if (cut.status() !== "NoError" || !Number.isFinite(volume))
      throw new Error("Intersection failed");
    return volume > 0 && 2 * volume > margin * cut.surfaceArea();
  } finally {
    cut.delete();
  }
}

function count(body: Solid) {
  const pieces = body.solid().decompose();
  try {
    return pieces.filter((p) => p.volume() > 0).length;
  } finally {
    for (const p of pieces) p.delete();
  }
}

// This runs in the disposable solid worker. Neither transient mesh order
// nor a matching name can identify a part across revisions.
export function interference(
  kernel: ManifoldToplevel,
  input: BodyComparison,
  read: (file: BodyComparison["before"]) => Uint8Array,
): BodyWarnings {
  const budget = { triangles: 800000 };
  const main = input.main ?? input.before;
  const synced = scene(kernel, read(main), main, budget);
  // Only Main can tie a synced occurrence to a query from the full builder.
  // Duplicate queries have no solid in this map and supply no such evidence.
  const mainKeys = new Map<string, string>();
  for (const [key, solid] of synced)
    if (solid && key.startsWith("query:")) mainKeys.set(solid.part.partId, key);
  const a = input.main ? scene(kernel, read(input.before), input.before, budget, mainKeys) : synced;
  const b = scene(kernel, read(input.after), input.after, budget, mainKeys);
  const overlaps: BodyWarnings["overlaps"] = [];
  const splits: BodyWarnings["splits"] = [];
  let incomplete = false;
  const paired: { main?: Solid; old?: Solid; now: Solid; stationary: boolean; changed: boolean }[] =
    [];
  for (const [id, now] of b) {
    const old = a.get(id);
    const main = synced.get(id);
    if (now?.added && old === undefined && now.part.name.trim()) {
      paired.push({ now, stationary: false, changed: true });
      continue;
    }
    if (
      !old ||
      (!main && !now?.added) ||
      !now ||
      !now.part.name.trim() ||
      (id.startsWith("id:") &&
        (old.part.name !== now.part.name || main?.part.name !== now.part.name))
    ) {
      incomplete = true;
      continue;
    }
    const sameMesh =
      Buffer.from(old.positions.buffer, old.positions.byteOffset, old.positions.length).equals(
        now.positions,
      ) &&
      Buffer.from(old.indices.buffer, old.indices.byteOffset, old.indices.length).equals(
        now.indices,
      );
    if (!sameMesh)
      try {
        if (!now.uncertain && !old.uncertain && count(old) === 1) {
          const solids = count(now);
          if (solids > 1 && (!main || main === old || count(main) === 1))
            splits.push({ name: now.part.name, solids });
        }
      } catch {
        if (budget.triangles < 0) throw new Error("Comparison budget exhausted");
        incomplete = true;
      }
    const stationary = old.box.min.every(
      (v, i) =>
        Math.abs(v - now.box.min[i]!) < 1e-6 && Math.abs(old.box.max[i]! - now.box.max[i]!) < 1e-6,
    );
    paired.push({
      ...(main && { main }),
      old,
      now,
      stationary,
      changed: !sameMesh || now.part.transform.some((x, i) => x !== old.part.transform[i]),
    });
  }
  const occupied = new Map<Solid, boolean>();
  const hadOverlap = (part: Solid) => {
    const prior = occupied.get(part);
    if (prior !== undefined) return prior;
    const hit = paired.some(({ old }) => old && old !== part && shared(old, part, clearance));
    occupied.set(part, hit);
    return hit;
  };
  for (const [i, x] of paired.entries()) {
    for (const y of paired.slice(i + 1)) {
      if (!x.changed && !y.changed) continue;
      try {
        if (
          !shared(x.now, y.now, clearance) ||
          (x.old && y.old && shared(x.old, y.old, 0)) ||
          (synced !== a && x.main && y.main && shared(x.main, y.main, 0))
        )
          continue;
        const possible = [x, y].some(
          ({ now, old, stationary }) =>
            now.uncertain || old?.uncertain || (stationary && old && hadOverlap(old)),
        );
        // A stationary part can be remeshed. Name the moving part first in the notice.
        const [first, second] = x.stationary && !y.stationary ? [y, x] : [x, y];
        overlaps.push({ parts: [first.now.part.name, second.now.part.name], possible });
      } catch {
        if (budget.triangles < 0) throw new Error("Comparison budget exhausted");
        incomplete = true;
      }
    }
  }
  return { overlaps, splits, incomplete };
}
