import type {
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
  { madeBy, nth, given }: CadPartLook,
  bodies: ReadonlyArray<Body>,
): Body | null => {
  const alike = madeIn(bodies, madeBy);
  const body = alike.find(isNumber(nth));
  if (body === undefined || alike.length !== (given?.count ?? 1)) return null;
  if (given === undefined) return body;
  if (given.count > 1)
    return alike.filter(({ box }) => isSameBox(box, given)).length === 1 &&
      isSameBox(body.box, given)
      ? body
      : null;
  return isAround(body.box, given) ? body : null;
};

/** Given by the call that drew its part, when there was no shape yet. It is for just those features. */
export const isOpen = ({ given }: CadPartLook) => given === undefined;

/** With a note of what each part is like, before an edit that may change it. */
export const withGiven = (looks: ReadonlyArray<CadPartLook>, bodies: ReadonlyArray<AnyBody>) =>
  looks.map((look): CadPartLook => {
    const given = isOpen(look) && bodyFor(look, bodies) !== null ? givenIn(bodies, look) : null;
    return given === null ? look : { ...look, given };
  });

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
    return [
      {
        madeBy,
        nth,
        ...(name.trim() && { name }),
        color: [red, green, blue],
        ...(given && { given }),
      },
    ];
  });
};

/** The model file with other names and colors, where `lookOf` gives a part one. */
export const withPartLooks = (
  file: Uint8Array,
  lookOf: (part: CadPart, header: CadModelHeader) => Look | undefined,
): Uint8Array => {
  const length = new DataView(file.buffer, file.byteOffset).getUint32(4, true);
  const header = JSON.parse(
    new TextDecoder().decode(file.subarray(8, 8 + length)),
  ) as CadModelHeader;
  const parts = header.parts.map((part) => {
    const { name, color } = lookOf(part, header) ?? {};
    return {
      ...part,
      ...(name !== undefined && { name }),
      ...(color && { color: [...color, part.color[3]] as const }),
    };
  });
  const json = Buffer.from(JSON.stringify({ ...header, parts }));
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
