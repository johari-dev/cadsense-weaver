import type {
  CadDraft,
  CadLocalResult,
  CadModelHeader,
  CadPart,
  CadPartLook,
  CadPlaceablePart,
  OnshapeFeatureId,
} from "@t3tools/contracts";

import { type Box, type DraftBody, draftBodies } from "../assembly/draftBodies.ts";
import { isSameBox } from "../batch/placing.ts";

type Look = Pick<CadPartLook, "name" | "color">;

const cornerOf = ([x, y, z]: ReadonlyArray<number>) => [x!, y!, z!] as const;
type AnyBody = { readonly box: Box; readonly part: CadPlaceablePart | null };
const madeIn = <Body extends AnyBody>(bodies: ReadonlyArray<Body>, madeBy: OnshapeFeatureId) =>
  bodies.filter(({ part }) => part?._tag === "draft" && part.madeBy === madeBy);
const isNumber =
  (nth: number) =>
  ({ part }: AnyBody) =>
    part?._tag === "draft" && part.nth === nth;

/** What to find a body again by. Null when there is none. */
export const givenIn = (
  bodies: ReadonlyArray<AnyBody>,
  { madeBy, nth }: Pick<CadPartLook, "madeBy" | "nth">,
): NonNullable<CadPartLook["given"]> | null => {
  const alike = madeIn(bodies, madeBy);
  const body = alike.find(isNumber(nth));
  return body === undefined
    ? null
    : { count: alike.length, min: cornerOf(body.box.min), max: cornerOf(body.box.max) };
};

/** Whether a box holds the middle of the one that was there. */
export const isAround = (box: Box, was: Box) =>
  [0, 1, 2].every((axis) => {
    const middle = (was.min[axis]! + was.max[axis]!) / 2;
    return middle >= box.min[axis]! && middle <= box.max[axis]!;
  });

/**
 * The body that a look is for, null rather than a guess. The numbers of a feature's bodies follow from where
 * they are, so when one goes or moves, another has its number. The only one, then and now, may change its size
 * and has to be around where it was. One of several has to be just as it was.
 */
export const bodyFor = <Body extends AnyBody>(
  { madeBy, nth, given }: Pick<CadPartLook, "madeBy" | "nth" | "given">,
  bodies: ReadonlyArray<Body>,
): Body | null => {
  const alike = madeIn(bodies, madeBy);
  const body = alike.find(isNumber(nth));
  if (body === undefined || alike.length !== given.count || !isAround(body.box, given)) return null;
  const isOnlyOne =
    given.count === 1 ||
    (isSameBox(body.box, given) && alike.filter(({ box }) => isSameBox(box, given)).length === 1);
  return isOnlyOne ? body : null;
};

/** What the parts of a shape are called and which color they have, for another shape of the same features. */
export const looksIn = (
  header: Pick<CadModelHeader, "parts" | "meshes">,
  buildOrder: ReadonlyArray<OnshapeFeatureId>,
): ReadonlyArray<CadPartLook> => {
  const bodies = draftBodies(header, buildOrder, 0);
  return bodies.flatMap(({ part }, at) => {
    if (part === null) return [];
    const { name, color } = header.parts[at]!;
    const [red, green, blue] = color;
    const { madeBy, nth } = part;
    const given = givenIn(bodies, part);
    if (given === null) return [];
    return [
      {
        madeBy,
        nth,
        ...(name.trim() && { name }),
        color: [red, green, blue],
        given,
      },
    ];
  });
};

/** The parts that features of the draft make and Onshape's do not, as in `CadLocalResult`. */
export const ownPartsIn = (
  header: Pick<CadModelHeader, "parts" | "meshes">,
  { baseFeatures, workingFeatures, partLooks = [] }: CadDraft,
): NonNullable<CadLocalResult["ownParts"]> => {
  const fromOnshape = new Set(baseFeatures.map(({ featureId }) => featureId));
  const order = workingFeatures.map(({ featureId }) => featureId);
  const bodies = draftBodies(header, order, 0);
  const lookOf = new Map(partLooks.map((look) => [localBodyFor(look, bodies), look]));
  return bodies.flatMap((body) => {
    const { part, name: label } = body;
    if (part === null || fromOnshape.has(part.madeBy)) return [];
    const { madeBy, nth } = part;
    const given = givenIn(bodies, part);
    if (given === null) return [];
    const look = lookOf.get(body);
    return [{ label, madeBy, nth, given, ...(look && { look }) }];
  });
};

/** Change only the header. Mesh data and the offsets within it stay byte for byte the same. */
export const withPartDetails = (
  file: Uint8Array,
  change: (part: CadPart, header: CadModelHeader) => CadPart,
  bodyQueries?: CadModelHeader["bodyQueries"],
): Uint8Array => {
  const length = new DataView(file.buffer, file.byteOffset).getUint32(4, true);
  const header = JSON.parse(
    new TextDecoder().decode(file.subarray(8, 8 + length)),
  ) as CadModelHeader;
  const parts = header.parts.map((part) => change(part, header));
  const json = Buffer.from(
    JSON.stringify({ ...header, parts, ...(bodyQueries && { bodyQueries }) }),
  );
  const start = 8 + Math.ceil(json.length / 4) * 4;
  const sections = file.subarray(8 + length);
  const next = new Uint8Array(start + sections.length);
  next.set(file.subarray(0, 4));
  new DataView(next.buffer).setUint32(4, start - 8, true);
  next.fill(0x20, 8, start);
  next.set(json, 8);
  next.set(sections, start);
  return next;
};

/** The model file with other names and colors, where `lookOf` gives a part one. */
export const withPartLooks = (
  file: Uint8Array,
  lookOf: (part: CadPart, header: CadModelHeader) => Look | undefined,
): Uint8Array =>
  withPartDetails(file, (part, header) => {
    const { name, color } = lookOf(part, header) ?? {};
    return {
      ...part,
      ...(name !== undefined && { name }),
      ...(color && { color: [...color, part.color[3]] as const }),
    };
  });

/** The same for a draft's looks. The last one at a body counts for what it says. */
export const withLooks = (
  file: Uint8Array,
  looks: ReadonlyArray<CadPartLook>,
  buildOrder: ReadonlyArray<OnshapeFeatureId>,
): Uint8Array => {
  if (looks.length === 0) return file;
  let found: ReadonlyMap<string, Look> | null = null;
  const find = (header: CadModelHeader) => {
    const bodies = draftBodies(header, buildOrder, 0);
    const byPart = new Map<string, Look>();
    for (const look of looks) {
      const body = bodyFor(look, bodies);
      if (body !== null) byPart.set(body.partId, { ...byPart.get(body.partId), ...look });
    }
    return byPart;
  };
  return withPartLooks(file, ({ partId }, header) => (found ??= find(header)).get(partId));
};

// Numbers follow position. After a count change only a unique box match
// can identify the part. Otherwise the number and any box match must agree.
function siblingFor(look: CadPartLook, bodies: readonly DraftBody[]) {
  const { given, nth } = look;
  const matches = bodies.filter((p) => isSameBox(p.box, given));
  if (matches.length > 1) return;
  if (given.count !== bodies.length) return matches[0];
  const numbered = bodies.find(isNumber(nth));
  if (matches.length && matches[0] !== numbered) return;
  if (!numbered || given.count === 1) return numbered;
  // A frame can take the block's number and contain its old center.
  // For siblings, also require both bounds within 1 mm on at least two axes.
  const kept = [0, 1, 2].filter(
    (axis) =>
      Math.abs(numbered.box.min[axis]! - given.min[axis]!) <= 1e-3 &&
      Math.abs(numbered.box.max[axis]! - given.max[axis]!) <= 1e-3,
  );
  return isAround(numbered.box, given) && kept.length >= 2 ? numbered : undefined;
}

/** A saved appearance at the same number in a local drawing. Send and
 * new selections still need their own stricter checks. */
export function localBodyFor(look: CadPartLook, bodies: readonly DraftBody[]) {
  const alike = madeIn(bodies, look.madeBy);
  if (alike.length !== look.given.count) return null;
  return look.given.count === 1 ? bodyFor(look, alike) : (siblingFor(look, alike) ?? null);
}

/** Apply draft appearances after all geometry edits. A partial drawing can
 * also identify a renumbered body by its synced id or a single replacement.
 * A complete rebuild has its own, unrelated ids. */
export function drawingLooks(
  file: Uint8Array,
  draft: Pick<CadDraft, "baseFeatures" | "workingFeatures" | "partLooks">,
  synced?: CadModelHeader,
  made?: readonly { partId: string; syncedPartId?: string }[],
) {
  const appliedLooks: number[] = [];
  const looks = draft.partLooks;
  if (!looks?.length) return { file, appliedLooks };
  const original =
    synced &&
    draftBodies(
      synced,
      draft.baseFeatures.map((f) => f.featureId),
      0,
    );
  const find = (header: CadModelHeader) => {
    const current = draftBodies(
      header,
      draft.workingFeatures.map((f) => f.featureId),
      0,
    );
    const ids = new Set(current.map((p) => p.partId));
    const found = new Map<string, Look>();
    if (ids.size !== current.length) return found;
    const replacements = Map.groupBy(made ?? [], (p) => p.syncedPartId);
    const origins = new Map(made?.map((p) => [p.partId, p.syncedPartId]));
    const syncedIds = new Set(original?.map((p) => p.partId));
    const before = Map.groupBy(original ?? [], (p) => p.part?.madeBy);
    const after = Map.groupBy(current, (p) => p.part?.madeBy);
    for (const [index, look] of looks.entries()) {
      const siblings = before.get(look.madeBy) ?? [];
      const drawn = after.get(look.madeBy) ?? [];
      // An existing maker without numbers may have indistinguishable bodies.
      if (!siblings.length && synced && draft.baseFeatures.some((f) => f.featureId === look.madeBy))
        continue;
      const source = siblingFor(look, siblings);
      // A draft-only maker has no synced identity to follow through
      // a deletion. Use the same count and number as the editable list.
      const target = siblings.length ? siblingFor(look, drawn) : localBodyFor(look, drawn);
      let id = target?.partId;
      // A block named after deleting its frame may later be replaced by
      // the frame alone. Both would be number one, with a count of one.
      // Require an unchanged box or a verified identity after a count change.
      if (siblings.length > look.given.count && target && !isSameBox(target.box, look.given))
        id = undefined;
      if (made && source) {
        const candidates = new Set(
          [source.partId, ...(replacements.get(source.partId) ?? []).map((p) => p.partId)].filter(
            (id) => ids.has(id),
          ),
        );
        if (candidates.size > 1) continue;
        const [known] = candidates;
        if (known) {
          if (drawn.length === look.given.count && known !== target?.partId) continue;
          id = known;
        } else if (id && syncedIds.has(id)) continue;
        const origin = id && origins.get(id);
        if (origin && origin !== source.partId) continue;
      }
      if (!id) continue;
      found.set(id, { ...found.get(id), ...look });
      appliedLooks.push(index);
    }
    return found;
  };
  let found: ReadonlyMap<string, Look> | undefined;
  const changed = withPartLooks(file, ({ partId }, header) => (found ??= find(header)).get(partId));
  return { file: appliedLooks.length ? changed : file, appliedLooks };
}
