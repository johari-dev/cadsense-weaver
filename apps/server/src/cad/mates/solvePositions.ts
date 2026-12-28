import type { CadAssembly, CadMateCenter, CadPartStudioRef, CadPlace } from "@t3tools/contracts";
import { combined, pieceId } from "@t3tools/shared/cadAssembly";
import { namedBy, type Mate } from "@t3tools/shared/cadHolds";

import { matePose } from "./matePose.ts";
import { add, cross, length, scale, type Vector } from "./vectors.ts";

/** Only ask the worker about picks on the very Part Studio it is rebuilding. */
export function mateQueries(assembly: CadAssembly, source: CadPartStudioRef): string[] {
  const { ref, mates, sources, pieces } = assembly;
  if (
    !mates ||
    ref.documentId !== source.documentId ||
    ref.workspaceId !== source.workspaceId ||
    ref.microversionId !== source.microversionId
  )
    return [];
  const index = sources.findIndex(
    (s) =>
      s.documentId === source.documentId &&
      s.elementId === source.elementId &&
      s.microversionId === source.microversionId &&
      s.versionId === null &&
      s.configuration === "default",
  );
  if (index < 0) return [];
  const here = new Set(pieces.filter((p) => p.shape?.source === index).map((p) => pieceId(p.path)));
  const queries = new Set<string>();
  for (const feature of mates.features) {
    if (feature._tag !== "mate" || feature.isOff || feature.state !== "ok") continue;
    for (const { path, center } of feature.ends)
      if (center && here.has(pieceId(path))) queries.add(center.query);
  }
  return [...queries];
}

const tolerance = 1e-7;
const vector = (v: readonly number[]): Vector => [v[0]!, v[1]!, v[2]!];
const same = (a: Vector, b: Vector) => length(add(a, b, -1)) < tolerance;
const parallel = (a: Vector, b: Vector) => same(a, b) || same(a, scale(b, -1));

/** Compare axes as lines. The kernel can parameterize the same circle in the opposite sense.
 * The saved connector supplies the direction, including any flip. Only axial travel is supported. */
function travel(
  end: Mate["ends"][number],
  place: CadPlace,
  before: CadMateCenter,
  after: CadMateCenter,
) {
  if (!end.frame || !end.center) return null;
  const turn = (v: readonly number[]): Vector => {
    const [x, y, z] = vector(v);
    const row = (i: number) => place[i]! * x + place[i + 4]! * y + place[i + 8]! * z;
    return [row(0), row(1), row(2)];
  };
  const z = vector(end.frame.z);
  // The original pick must explain the saved seat. A draft pick on its own cannot prove travel.
  if (
    !parallel(turn(before.z), z) ||
    !parallel(turn(before.x), vector(end.frame.x)) ||
    !same(vector(before.z), vector(after.z)) ||
    !same(vector(before.x), vector(after.x))
  )
    return null;
  const center = add(turn(before.at), vector(place.slice(12)));
  if (!same(add(center, z, end.center.offset), vector(end.frame.at))) return null;
  const delta = turn(add(vector(after.at), vector(before.at), -1));
  return length(cross(delta, z)) < tolerance ? delta : null;
}

/**
 * Local size preview only. Keep the edited bodies in their assembly places and the revolute's
 * previous angle. A single translated connector can carry a loose part or one rigid group.
 * The caller must have accounted for every changed solid. Null means wait for Onshape.
 */
export function solvePositions(
  assembly: CadAssembly,
  source: number,
  made: readonly { readonly partId: string; readonly syncedPartId?: string }[],
  centers: readonly CadMateCenter[],
  baseCenters: readonly CadMateCenter[],
): { id: string; place: CadPlace }[] | null {
  const { mates, pieces, sources, ref } = assembly;
  const studio = sources[source];
  if (
    !mates ||
    !studio ||
    studio.documentId !== ref.documentId ||
    studio.microversionId !== ref.microversionId ||
    studio.configuration !== "default" ||
    studio.versionId !== null ||
    mates.notKnown.owners.some((p) => !p.length) ||
    mates.patterns.some((p) => !p.isOff && !p.owner.length)
  )
    return null;
  const ids = new Map<string, string>();
  for (const { partId, syncedPartId } of made) {
    if (!syncedPartId || ids.has(syncedPartId)) return null;
    ids.set(syncedPartId, partId);
  }
  if (new Set(ids.values()).size !== ids.size) return null;
  const byId = new Map(pieces.map((p) => [pieceId(p.path), p]));
  if (byId.size !== pieces.length) return null;
  const changed = new Map<string, string>();
  for (const { shape, path, state } of pieces) {
    if (shape?.source !== source) continue;
    const id = ids.get(shape.partId);
    if (!id) continue;
    if (path.length !== 1 || state === "unreadable") return null;
    changed.set(pieceId(path), id);
  }
  const active = mates.features.filter((f) => !f.owner.length && !f.isOff);
  const moved: { id: string; place: CadPlace }[] = [];
  for (const mate of active) {
    if (mate._tag === "relation" || mate._tag === "other" || mate.state !== "ok") return null;
    if (mate._tag === "group") continue;
    const edited = mate.ends.filter((end) => changed.has(pieceId(end.path)));
    if (!edited.length) continue;
    if (edited.length !== 1 || mate.kind !== "revolute") return null;
    const fixed = edited[0]!;
    const free = mate.ends[0] === fixed ? mate.ends[1] : mate.ends[0];
    const from = byId.get(pieceId(fixed.path));
    const original = from?.transform;
    const follower = byId.get(pieceId(free.path))?.transform;
    if (
      !original ||
      !follower ||
      !fixed.frame ||
      !free.frame ||
      !free.center ||
      !same(vector(fixed.frame.at), vector(free.frame.at)) ||
      !parallel(vector(fixed.frame.z), vector(free.frame.z))
    )
      return null;
    const query = fixed.center?.query;
    const [before, ...otherBases] = baseCenters.filter((c) => c.query === query);
    const [after, ...otherDrafts] = centers.filter((c) => c.query === query);
    if (
      !before ||
      otherBases.length ||
      before.partId !== from.shape?.partId ||
      !after ||
      otherDrafts.length ||
      after.partId !== changed.get(pieceId(fixed.path))
    )
      return null;
    const delta = travel(fixed, original, before, after);
    if (!delta) return null;
    if (length(delta) < tolerance) continue;
    if (free.path.length !== 1) return null;

    const group = active.find(
      (f) => f._tag === "group" && f.members.some((p) => pieceId(p) === pieceId(free.path)),
    );
    const members = group?._tag === "group" ? group.members : [free.path];
    if (members.some((p) => p.length !== 1 || !byId.has(pieceId(p)) || changed.has(pieceId(p))))
      return null;
    const roots = new Set(members.map(pieceId));
    const carried = (path: readonly string[]) => roots.has(path[0]!);
    // A second joint or overlapping group can anchor even a child of a carried assembly.
    if (
      active.some((f) => f !== mate && f !== group && namedBy(f).some(carried)) ||
      mates.fixed.some(carried) ||
      mates.notKnown.fixed.some(carried) ||
      mates.notKnown.owners.some(carried)
    )
      return null;

    const pose = matePose(
      follower,
      free.frame,
      { ...fixed.frame, at: add(vector(fixed.frame.at), delta) },
      { kind: "revolute", flip: same(vector(free.frame.z), vector(fixed.frame.z)) },
    );
    if (!pose || pose.radians > tolerance) return null;
    for (const piece of pieces) {
      if (!carried(piece.path) || piece.state === "suppressed") continue;
      if (!piece.transform || piece.state === "unreadable" || piece.state === "lost") return null;
      moved.push({ id: pieceId(piece.path), place: combined(pose.delta, piece.transform) });
    }
  }
  return moved;
}
