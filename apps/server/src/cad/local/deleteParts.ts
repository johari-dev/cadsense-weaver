import type { CadPartLook, CadPart, OnshapeFeature } from "@t3tools/contracts";
import { evaluateBodyQuery } from "@t3tools/featurescript";
import { draftBodies } from "../assembly/draftBodies.ts";
import { bodyFor } from "../models/partLooks.ts";
import { readShapeFile, type ShapeFile } from "../models/joinParts.ts";
import type { DrawingPart } from "./drawingParts.ts";
import { bodyQuery, bodyTable } from "./previewBodies.ts";
import { positionPicks } from "./positionPicks.ts";

// A box center may be in a hole, or even inside a different part. Use points on
// the actual mesh, in studio coordinates. The evaluator rejects near ties.
function* surfacePoints(file: ShapeFile, part: CadPart) {
  const mesh = file.header.meshes[part.mesh]!;
  const raw = new Float32Array(new Uint8Array(file.bytesOf("positions", mesh)).buffer);
  const t = part.transform;
  const count = raw.length / 3;
  for (let i = 0; i < Math.min(count, 8); i++) {
    const at = 3 * Math.floor((i * count) / Math.min(count, 8));
    const xyz = [0, 1, 2].map((row) => {
      const metres =
        t[row]! * raw[at]! + t[row + 4]! * raw[at + 1]! + t[row + 8]! * raw[at + 2]! + t[row + 12]!;
      return (metres * 1000).toFixed(5);
    });
    yield `vector(${xyz.join(", ")}) * millimeter`;
  }
}

/** Resolve all names against the original drawing, then check each saved pick
 * in order. A transient part id must never be written as a feature id. */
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
          "The size edit may add another part to this pick. Cannot safely delete it.",
        );
      newMakers.add(mirror);
    }
  }
  const live = new Map(parts.map((part) => [part.partId, { part, from: file }]));
  const deleted = new Set<string>();
  const position = positionPicks(live, new Set());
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
    if (!solids.has(id) || deleted.has(id))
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
    const single = maker && byFeature.get(maker.featureId)?.length === 1;
    let refusal: string | undefined;
    const verifies = (query: string) => {
      const picked = evaluateBodyQuery(bodyQuery(query), {
        ids: live.keys(),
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
    let query = single && verifies(base) ? base : "";
    if (!query) {
      for (const point of surfacePoints(file, part)) {
        const pick = `qClosestTo(qBodyType(${base}, BodyType.SOLID), ${point})`;
        try {
          if (verifies(pick)) {
            query = pick;
            break;
          }
        } catch {
          // A shared face can tie. Try another point on this same solid.
        }
      }
    }
    if (!query)
      throw new Error(refusal ?? `Cannot safely distinguish part ${id} from the other solids.`);
    live.delete(id);
    deleted.add(id);
    return {
      part,
      query,
      byPosition: query !== base,
      imported: maker?.featureType === "importDerived",
    };
  });
}
