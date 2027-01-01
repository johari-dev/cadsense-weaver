import { boundsOf, joinParts, readShapeFile, type ShapeFile } from "../models/joinParts.ts";
import { previewBodies } from "./previewBodies.ts";
import { restoredBodies, type MirrorPair } from "./inverseBodies.ts";
import { estimateBodies } from "./estimateBodies.ts";
import type { EstimateResult } from "./sizePictures.ts";

const box = (from: ShapeFile, id: string) => {
  const part = from.header.parts.find((p) => p.partId === id);
  if (!part) return [];
  const { min, max } = boundsOf(
    [{ ...part, mesh: 0 }],
    [{ from, mesh: from.header.meshes[part.mesh]! }],
  );
  return [...min, ...max];
};

export type Boxes = ReadonlyMap<string, readonly number[]>;
export function fullEstimate(
  synced: Uint8Array,
  value: number,
  target: number,
  context: Parameters<typeof estimateBodies>[2] & {
    readonly edits?: Parameters<typeof previewBodies>[1];
    readonly omitted?: readonly string[];
    readonly restore?: MirrorPair;
  },
): EstimateResult | null {
  const file = context.restore ? restoredBodies(synced, context.restore)?.file : synced;
  if (!file) return null;
  const changed = estimateBodies({ file, value }, target, context);
  if (!changed) return null;
  const base = readShapeFile(file);
  const from = readShapeFile(changed.file);
  const parts = new Map(from.header.parts.map((part) => [part.partId, part]));
  if (parts.size !== from.header.parts.length) return null;
  const boxes = new Map<string, number[]>();
  const chosen = base.header.parts.map((part) => {
    const replacement = parts.get(part.partId);
    if (!replacement) return { from: base, part };
    boxes.set(part.partId, box(from, part.partId));
    return { from, part: replacement };
  });
  if (boxes.size !== parts.size) return null;
  const joined = joinParts(chosen);
  if (!joined) return null;
  if (!context.edits) return { file: joined, boxes, made: changed.made };
  const omitted: string[] = [];
  const combined = previewBodies(
    file,
    context.edits,
    context.features,
    {
      file: joined,
      made: changed.made,
      riskyChange: true,
      ...(context.omitted && { omitted: context.omitted }),
    },
    (feature) => omitted.push(feature.featureId),
  );
  // A missing selection invalidates the overlay, not the independent size.
  if (!combined)
    return {
      file: joined,
      boxes,
      made: changed.made,
      omitted: context.edits.map((f) => f.featureId),
    };
  const picture = readShapeFile(combined.file);
  boxes.clear();
  for (const { partId, syncedPartId } of combined.made)
    boxes.set(syncedPartId ?? partId, box(picture, partId));
  return {
    file: combined.file,
    made: combined.made,
    boxes,
    omitted,
    ...(combined.uncheckedDeletions && { uncheckedDeletions: combined.uncheckedDeletions }),
  };
}

export function compareEstimate(
  boxes: Boxes,
  file: Uint8Array,
  made: readonly { partId: string; syncedPartId?: string }[],
) {
  const real = readShapeFile(file);
  let maxMm = 0;
  const matched = new Set<string>();
  for (const { partId, syncedPartId = partId } of made) {
    if (!syncedPartId || matched.has(syncedPartId)) continue;
    const expected = boxes.get(syncedPartId);
    if (!expected) continue;
    const actual = box(real, partId);
    if (!actual.length) continue;
    for (const [i, coordinate] of actual.entries())
      maxMm = Math.max(maxMm, Math.abs(coordinate - expected[i]!) * 1000);
    matched.add(syncedPartId);
  }
  const missing = made.length - matched.size;
  const extra = boxes.size - matched.size;
  return { matches: !missing && !extra && maxMm <= 1, missing, extra, maxMm };
}
