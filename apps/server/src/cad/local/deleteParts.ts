import type { CadPartLook, CadPart, OnshapeFeature } from "@t3tools/contracts";
import { evaluateBodyQuery } from "@t3tools/featurescript";
import { draftBodies } from "../assembly/draftBodies.ts";
import { bodyFor } from "../models/partLooks.ts";
import { readShapeFile, type ShapeFile } from "../models/joinParts.ts";
import type { DrawingPart } from "./drawingParts.ts";
import { bodyQuery, bodyTable } from "./previewBodies.ts";
import { positionPicks } from "./positionPicks.ts";

function* pickPoints(file: ShapeFile, part: CadPart) {
  const mesh = file.header.meshes[part.mesh]!;
  const t = part.transform;
  const point = (x: number, y: number, z: number) => {
    const xyz = [0, 1, 2].map((row) => {
      const metres = t[row]! * x + t[row + 4]! * y + t[row + 8]! * z + t[row + 12]!;
      return (metres * 1000).toFixed(5);
    });
    return `vector(${xyz.join(", ")}) * millimeter`;
  };
  // A later copy can share a face. Prefer the center only if the mesh
  // confirms it is strictly inside this solid, rather than in a hole.
  const { min, max } = mesh.bounds;
  const mid = (i: number) => (min[i]! + max[i]!) / 2;
  yield { point: point(mid(0), mid(1), mid(2)), checkInside: true };
  const raw = new Float32Array(new Uint8Array(file.bytesOf("positions", mesh)).buffer);
  const count = raw.length / 3;
  for (let i = 0; i < Math.min(count, 8); i++) {
    const at = 3 * Math.floor((i * count) / Math.min(count, 8));
    yield { point: point(raw[at]!, raw[at + 1]!, raw[at + 2]!), checkInside: false };
  }
}

/** Prefer picks that stay unique if earlier deletions are removed. In a
 * tightly packed stack a pick may only be possible after an earlier deletion. */
export function deletionPicks(
  bytes: Uint8Array,
  features: readonly OnshapeFeature[],
  names: readonly string[],
  looks?: readonly CadPartLook[],
  afterSize?: {
    unchanged: ReadonlySet<string>;
    shown: readonly DrawingPart[];
    made: readonly { partId: string; syncedPartId?: string }[];
  },
) {
  const file = readShapeFile(bytes);
  const drawn = file.header.parts;
  let parts = drawn;
  const orphaned = new Set<string>();
  if (looks?.some((l) => l.name)) {
    const bodies = draftBodies(
      file.header,
      features.map((f) => f.featureId),
      0,
    );
    const labels = new Map<string, string>();
    for (const look of looks) {
      if (!look.name) continue;
      const body = bodyFor(look, bodies);
      if (body) labels.set(body.partId, look.name);
      else orphaned.add(look.name);
    }
    parts = drawn.map((p) => ({ ...p, name: labels.get(p.partId) ?? p.name }));
  }
  const table = bodyTable(file.header);
  if (!table) throw new Error("The drawing cannot identify all solid parts.");
  const { solids, byFeature } = table;
  // The synced query omits any sibling added by a size edit. Account for
  // every new id, including when a different body vanished in the same edit.
  const newMakers = new Set<string>();
  if (afterSize) {
    const synced = new Set(drawn.map((p) => p.partId));
    const shown = new Set(afterSize.shown.map((p) => p.partId));
    const replacements = new Map(afterSize.made.map((p) => [p.partId, p.syncedPartId]));
    const used = new Set<string>();
    for (const id of shown) {
      if (synced.has(id) && !replacements.has(id)) continue;
      const prior = replacements.get(id);
      if (prior && synced.has(prior) && !shown.has(prior) && !used.has(prior)) {
        used.add(prior);
        continue;
      }
      // previewBodies gives each replayed mirror copy its maker's id.
      const mirror = /^local:([^:]+):\d+$/.exec(id)?.[1];
      if (!mirror || !features.some((f) => f.featureId === mirror && f.featureType === "mirror"))
        throw new Error(
          "The size edit may add another part to this pick. Delete the part first, then change the size.",
        );
      newMakers.add(mirror);
    }
  }
  const live = new Map(parts.map((part) => [part.partId, { part, from: file }]));
  const selected = new Set<string>();
  const position = positionPicks(live, new Set(), { verifySurface: true });
  return names.map((name) => {
    const matches = parts.filter((p) => p.name === name);
    const byId = parts.find((p) => p.partId === name);
    // A sibling change can orphan a saved name while another solid still shows it.
    if (!byId && orphaned.has(name))
      throw new Error("Cannot confirm which part has that name. Use a part id from cad_view.");
    const part = byId ?? matches[0];
    if (
      afterSize &&
      !byId &&
      afterSize.shown.some(
        (p) => p.partId === name || (p.name === name && p.partId !== part?.partId),
      )
    )
      throw new Error(
        "The size edit may have changed which part this identifies. Use an unchanged part id.",
      );
    if (!part || !name.trim())
      throw new Error(`No part with that id or name. Use cad_view for the current part ids.`);
    if (!byId && matches.length > 1)
      throw new Error(
        `Several parts have that name. Use a part id from cad_view (${matches
          .slice(0, 8)
          .map((p) => p.partId)
          .join(", ")}).`,
      );
    // A name moved between parts can still label a different body in cad_view.
    if (!byId && parts !== drawn && drawn.some((p) => p.name === name && p.partId !== part.partId))
      throw new Error(
        "That name also labels a different part in the drawing. Use a part id from cad_view.",
      );
    const id = part.partId;
    if (!solids.has(id) || selected.has(id))
      throw new Error("Choose a different solid part for each deletion.");
    const maker = features.find(
      (f) =>
        !f.suppressed &&
        /^[\w+/=.-]+$/.test(f.featureId) &&
        byFeature.get(f.featureId)?.includes(id),
    );
    // qClosestTo compares every solid from this maker. A changed sibling
    // can win the pick even when the requested body itself never moved.
    if (
      afterSize &&
      (!maker ||
        maker.namespace ||
        maker.suppressionConfigured ||
        newMakers.has(maker.featureId) ||
        !byFeature.get(maker.featureId)?.every((key) => afterSize.unchanged.has(key)))
    )
      throw new Error(
        `The size edit may change ${part.name} or another part this pick depends on. Cannot safely delete it.`,
      );
    const base = maker
      ? `qCreatedBy(makeId("${maker.featureId}"), EntityType.BODY)`
      : "qEverything(EntityType.BODY)";
    let refusal: string | undefined;
    const verifies = (query: string, ids: Iterable<string>, deleted: ReadonlySet<string>) => {
      const picked = evaluateBodyQuery(bodyQuery(query), {
        ids,
        solids,
        createdBy: byFeature,
        deleted,
        position,
        unsupported(reason) {
          refusal = reason;
          throw new Error(reason);
        },
      });
      return picked.size === 1 && picked.has(id);
    };
    // Even a sole output can gain siblings when a later size edit changes a pattern.
    const findPick = (deleted: ReadonlySet<string>) => {
      const ids = [...live.keys()].filter((key) => !deleted.has(key));
      for (const { point, checkInside } of pickPoints(file, part)) {
        const pick = `qClosestTo(qBodyType(${base}, BodyType.SOLID), ${point})`;
        try {
          if (
            checkInside &&
            !verifies(`qContainsPoint(qEverything(EntityType.BODY), ${point})`, [id], deleted)
          )
            continue;
          if (verifies(pick, ids, deleted)) return pick;
        } catch {
          // A shared face can tie. Try another point on this same solid.
        }
      }
      return null;
    };
    const query = findPick(new Set()) ?? (selected.size ? findPick(selected) : null);
    if (!query)
      throw new Error(refusal ?? `Cannot safely distinguish part ${id} from the other solids.`);
    selected.add(id);
    return {
      part,
      query,
      imported: maker?.featureType === "importDerived",
    };
  });
}
