import type {
  CadDraft,
  CadLocalResult,
  CadModelHeader,
  CadPart,
  CadPartLook,
  CadPlaceablePart,
  OnshapeFeatureId,
} from "@t3tools/contracts";

import { type Box, draftBodies } from "../assembly/draftBodies.ts";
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
  const lookOf = new Map(partLooks.map((look) => [bodyFor(look, bodies), look]));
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
