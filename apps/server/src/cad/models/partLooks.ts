import type {
  CadModelHeader,
  CadPart,
  CadPartLook,
  CadPlaceablePart,
  OnshapeFeatureId,
} from "@t3tools/contracts";

import { type Box, type DraftBody, draftBodies } from "../assembly/draftBodies.ts";

type Look = Pick<CadPartLook, "name" | "color">;

const middleOf = ({ min, max }: Box) => [0, 1, 2].map((axis) => (min[axis]! + max[axis]!) / 2);

/** How to find a body again among several of one feature, null for the only one or for none. */
export const amongOf = (
  bodies: ReadonlyArray<DraftBody>,
  { madeBy, nth }: Pick<CadPartLook, "madeBy" | "nth">,
): CadPartLook["among"] | null => {
  const alike = bodies.filter(({ part }) => part?.madeBy === madeBy);
  const body = alike.find(({ part }) => part?.nth === nth);
  if (body === undefined || alike.length === 1) return null;
  const [x, y, z] = middleOf(body.box);
  return { count: alike.length, middle: [x!, y!, z!] };
};

/**
 * The body that a look is for. The numbers of a feature's bodies follow from where they are, so without one of
 * them, its neighbor has its number. Then there have to be as many as there were, and this one has to be where
 * it was. Null rather than a guess.
 */
export const bodyFor = <Body extends { readonly box: Box; readonly part: CadPlaceablePart | null }>(
  { madeBy, nth, among }: CadPartLook,
  bodies: ReadonlyArray<Body>,
): Body | null => {
  const alike = bodies.filter(({ part }) => part?._tag === "draft" && part.madeBy === madeBy);
  const body = alike.find(({ part }) => part?._tag === "draft" && part.nth === nth);
  if (body === undefined || alike.length !== (among?.count ?? 1)) return null;
  const isThere =
    among === undefined ||
    among.middle.every((at, axis) => at >= body.box.min[axis]! && at <= body.box.max[axis]!);
  return isThere ? body : null;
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
    const among = amongOf(bodies, part);
    return [
      {
        madeBy,
        nth,
        ...(name.trim() && { name }),
        color: [red, green, blue],
        ...(among && { among }),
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
