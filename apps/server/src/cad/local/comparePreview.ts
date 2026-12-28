import { joinParts, readShapeFile } from "../models/joinParts.ts";
import { sameTessellation } from "./sameTessellation.ts";
import { compareParts, makePairing, measureModel, treeOf, type Part } from "./shapeDifference.ts";
import type { CompareRequest, Comparison } from "./workerMessages.ts";

const unavailable = { result: "not-compared" } as const;

// Both sides of an untouched part can have coarse chords. Only a point
// outside the other mesh's surface and its possible curved edges proves
// disagreement. This check can veto a mismatch, never establish a match.
function outside(one: Part, other: Part) {
  const { surface, chords } = other.drawn();
  const pieces = surface.pieces.slice();
  for (const { from, to, maxHeight, faces, normals } of chords) {
    // The intersection of two nonparallel planes is straight. A long
    // straight edge has no arc error, however far apart its endpoints are.
    const a = normals[0]?.[0],
      b = normals[1]?.[0];
    if (
      a &&
      b &&
      faces.every((index) => other.faces[index]!.height <= 1e-12) &&
      Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) < 0.9999
    )
      continue;
    pieces.push(...from, ...to, ...to, maxHeight);
  }
  const tree = treeOf(pieces);
  const { places } = one.drawn().surface;
  for (let i = 0; i < places.length; i += 4) {
    if (!tree.holds([places[i]!, places[i + 1]!, places[i + 2]!], places[i + 3]!)) return true;
  }
  return false;
}

const possiblySame = (one: Part, two: Part) =>
  one.isSolid === two.isSolid && !outside(one, two) && !outside(two, one);

/** The saved local file mixes our new solids with untouched Onshape meshes.
 * Each must match its own counterpart, even if two bodies have traded places. */
export function comparePreview(
  local: Uint8Array,
  onshape: Uint8Array,
  made: CompareRequest["comparePreview"]["made"],
  bodyPreview = false,
): Comparison {
  if (bodyPreview) {
    // Copied parts have no synced id. Pair the two complete sets in world
    // space, both at Onshape mesh tolerance. This cannot certify a rebuild.
    const difference = compareParts(measureModel(local, false), measureModel(onshape, false));
    if (!difference) return { result: "same" };
    // Coarser chords can explain a difference only if all unmatched
    // bodies still pair one to one. This never establishes agreement.
    if (
      difference.ours.length === difference.theirs.length &&
      difference.theirs.every(makePairing(difference.ours, possiblySame).findTwin)
    )
      return unavailable;
    return { result: "differs", how: difference.first.text, places: null };
  }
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
  let uncertain = false;
  for (const part of here.header.parts) {
    const id = replacements.get(part.partId);
    const other = exact.get(id ?? part.partId)!;
    if (id === undefined && sameTessellation(here, part, there, other)) continue;
    const ours = measureModel(joinParts([{ from: here, part }])!, id !== undefined);
    const theirs = measureModel(joinParts([{ from: there, part: other }])!, false);
    if (!ours[0]?.faces.length || !theirs[0]?.faces.length) return unavailable;
    const difference = compareParts(ours, theirs);
    if (!difference) continue;
    const one = ours[0],
      two = theirs[0];
    if (id === undefined && possiblySame(one, two)) {
      uncertain = true;
      continue;
    }
    return { result: "differs", how: difference.first.text, places: null };
  }
  return uncertain ? unavailable : { result: "same" };
}
