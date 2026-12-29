import type { CadDraftCause } from "@t3tools/contracts";
import { joinParts, readShapeFile } from "../models/joinParts.ts";
import { sameTessellation } from "./sameTessellation.ts";
import { compareParts, makePairing, measureModel, treeOf, type Part } from "./shapeDifference.ts";
import type { CompareRequest, Comparison } from "./workerMessages.ts";

const unavailable = { result: "not-compared" } as const;

// Both sides of an untouched part can have coarse chords. Only a point
// outside the other mesh's surface and its possible curved edges proves
// disagreement. This check can veto a mismatch, never establish a match.
function envelope(other: Part) {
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
  return treeOf(pieces);
}

function outside(one: Part, other: Part) {
  const tree = envelope(other);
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

type Evidence = Pick<CompareRequest["comparePreview"], "made" | "bodyPreview"> &
  NonNullable<CompareRequest["comparePreview"]["drawn"]>;

/** Only local replacements, copies and deletions speak for an edit. A synced
 * neighbour is useful for pairing, but its shape is not a prediction. */
export function compareDrawn(
  local: Uint8Array,
  onshape: Uint8Array,
  evidence: Evidence,
): Comparison {
  const { made, whole, bodyPreview, partIds } = evidence;
  const here = readShapeFile(local);
  const there = readShapeFile(onshape);
  const ours = new Map(here.header.parts.map((p) => [p.partId, p]));
  const theirs = new Map(there.header.parts.map((p) => [p.partId, p]));
  const drawn = new Map(made.map((p) => [p.partId, p]));
  if (
    ours.size !== here.header.parts.length ||
    theirs.size !== there.header.parts.length ||
    ours.has("") ||
    theirs.has("") ||
    drawn.size !== made.length ||
    made.some((p) => !ours.has(p.partId)) ||
    (!whole && !bodyPreview && !made.length)
  )
    return unavailable;
  const inventory = new Set(partIds);
  const doubtful = new Set(evidence.doubtful);
  const complete =
    !doubtful.size &&
    partIds &&
    inventory.size === partIds.length &&
    inventory.size === theirs.size &&
    partIds.every((id) => theirs.has(id));
  const causes: CadDraftCause[] = [];
  let uncertain = doubtful.size > 0;
  type Body = (typeof here.header.parts)[number];
  const describe = ({ partId, name }: Body) => ({ partId, name: name.trim() || partId });
  const report = (part: Body, one: Part, two: Part) => {
    // Face counts, areas and midpoints can differ just because a curve was sampled differently.
    const a = envelope(two).farthest(one.drawn().surface.places);
    const b = envelope(one).farthest(two.drawn().surface.places);
    const off = Math.max(a?.by ?? 0, b?.by ?? 0);
    if (!off || !Number.isFinite(off)) uncertain = true;
    else causes.push({ _tag: "different", ...describe(part), off });
  };
  const copies: Body[] = [];
  const used = new Set<string>();
  const missing: Body[] = [];
  let lostIdentity = false;
  for (const part of ours.values()) {
    const replacement = drawn.get(part.partId);
    if (whole || (replacement && !replacement.syncedPartId)) {
      copies.push(part);
      continue;
    }
    const id = replacement?.syncedPartId ?? part.partId;
    if (used.has(id)) return unavailable;
    used.add(id);
    const other = theirs.get(id);
    theirs.delete(id);
    if (!other) lostIdentity = true;
    // A transform can move a synced body without drawing its size change.
    // Reserve its identity above, but don't measure the old-size mesh.
    if (!replacement || doubtful.has(part.partId)) continue;
    const named = { ...part, name: replacement.name };
    if (!other) {
      missing.push(named);
      continue;
    }
    if (sameTessellation(here, part, there, other)) continue;
    const [one] = measureModel(joinParts([{ from: here, part }])!, !bodyPreview);
    const [two] = measureModel(joinParts([{ from: there, part: other }])!, false);
    if (!one?.faces.length || !two?.faces.length) uncertain = true;
    else if (compareParts([one], [two])) report(named, one, two);
  }
  // A vanished id and a new id can denote the same solid. Keep independently
  // measured changes, but don't infer counts from an ambiguous pairing.
  const pairRest = copies.length > 0 || ((whole || bodyPreview) && theirs.size > 0);
  // A partial rebuild doesn't identify deleted neighbours. A confirmed
  // inventory gap rules out agreement but can't be blamed on a drawn part.
  if (complete && (lostIdentity || (!pairRest && theirs.size))) uncertain = true;
  if ((lostIdentity && theirs.size) || (pairRest && !complete)) uncertain = true;
  else if (pairRest) {
    // Copies and fully local models have engine ids. Pair by geometry before
    // calling a residual body missing, extra, or a measurable one-to-one change.
    const rest = [...theirs.values()];
    const a = copies.length
      ? measureModel(joinParts(copies.map((part) => ({ from: here, part })))!, !bodyPreview)
      : [];
    const b = rest.length
      ? measureModel(joinParts(rest.map((part) => ({ from: there, part })))!, false)
      : [];
    const unreadable = [...a, ...b].some((p) => !p.faces.length);
    if (unreadable) uncertain = true;
    const difference = unreadable ? null : compareParts(a, b);
    if (difference) {
      const identical = makePairing(difference.ours, (one, two) =>
        sameTessellation(here, copies[a.indexOf(one)]!, there, rest[b.indexOf(two)]!),
      );
      const unmatched = difference.theirs.filter((p) => !identical.findTwin(p));
      const free = difference.ours.filter(identical.isFree);
      const pairing = makePairing(free, possiblySame);
      const right = unmatched.filter((p) => !pairing.findTwin(p));
      const left = free.filter(pairing.isFree);
      if (left.length !== free.length) uncertain = true;
      if (left.length === 1 && right.length === 1)
        report(copies[a.indexOf(left[0]!)]!, left[0]!, right[0]!);
      else if (!right.length) {
        for (const one of left)
          causes.push({ _tag: "missing", ...describe(copies[a.indexOf(one)]!) });
      } else if (!left.length && (whole || bodyPreview)) {
        for (const two of right) causes.push({ _tag: "extra", ...describe(rest[b.indexOf(two)]!) });
      } else uncertain = true;
    }
  }
  if (missing.length) {
    if (!complete || theirs.size) uncertain = true;
    else for (const part of missing) causes.push({ _tag: "missing", ...describe(part) });
  }
  if (causes.length)
    return { result: "differs", how: "the locally drawn parts differ", places: null, causes };
  return uncertain ? unavailable : { result: "same" };
}
