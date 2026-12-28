import { joinParts, readShapeFile } from "../models/joinParts.ts";
import { sameTessellation } from "./sameTessellation.ts";
import { compareParts, measureModel } from "./shapeDifference.ts";
import type { CompareRequest, Comparison } from "./workerMessages.ts";

const unavailable = { result: "not-compared" } as const;

/** The saved local file mixes our new solids with untouched Onshape meshes.
 * Each must match its own counterpart, even if two bodies have traded places. */
export function comparePreview(
  local: Uint8Array,
  onshape: Uint8Array,
  made: CompareRequest["comparePreview"]["made"],
): Comparison {
  const here = readShapeFile(local);
  const there = readShapeFile(onshape);
  const ids = new Set(here.header.parts.map((part) => part.partId));
  const exact = new Map(there.header.parts.map((part) => [part.partId, part]));
  if (
    !made.length ||
    ids.size !== here.header.parts.length ||
    exact.size !== there.header.parts.length ||
    ids.has("") ||
    exact.has("")
  )
    return unavailable;
  const replacements = new Map<string, string>();
  for (const { partId, syncedPartId } of made) {
    if (!syncedPartId || !ids.has(partId) || replacements.has(partId)) return unavailable;
    replacements.set(partId, syncedPartId);
  }
  const expected = new Set([...ids].map((id) => replacements.get(id) ?? id));
  if (expected.size !== ids.size) return unavailable;
  if (expected.size !== exact.size)
    return { result: "differs", how: "the number of parts changed", places: null };
  if ([...expected].some((id) => !exact.has(id))) return unavailable;
  // Compare one pair at a time to avoid holding a second studio's worth of triangles.
  for (const part of here.header.parts) {
    const id = replacements.get(part.partId);
    const other = exact.get(id ?? part.partId)!;
    if (id === undefined && sameTessellation(here, part, there, other)) continue;
    const ours = measureModel(joinParts([{ from: here, part }])!, id !== undefined);
    const theirs = measureModel(joinParts([{ from: there, part: other }])!, false);
    if (!ours[0]?.faces.length || !theirs[0]?.faces.length) return unavailable;
    const difference = compareParts(ours, theirs);
    if (difference) return { result: "differs", how: difference.first.text, places: null };
  }
  return { result: "same" };
}
