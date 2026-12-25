import type { CadModelHeader, CadPartLook, OnshapeFeatureId } from "@t3tools/contracts";

import { draftBodies } from "../assembly/draftBodies.ts";

/** What the parts of a shape are called and which color they have, for another shape of the same features. */
export const looksIn = (
  header: Pick<CadModelHeader, "parts" | "meshes">,
  buildOrder: ReadonlyArray<OnshapeFeatureId>,
): ReadonlyArray<CadPartLook> =>
  draftBodies(header, buildOrder, 0).flatMap(({ part }, at) => {
    if (part === null) return [];
    const { name, color } = header.parts[at]!;
    const [red, green, blue] = color;
    const { madeBy, nth } = part;
    return [{ madeBy, nth, color: [red, green, blue], ...(name.trim() && { name }) }];
  });

/** The model file with these names and colors. The last look at a body counts for what it says. */
export const withLooks = (
  file: Uint8Array,
  looks: ReadonlyArray<CadPartLook>,
  buildOrder: ReadonlyArray<OnshapeFeatureId>,
): Uint8Array => {
  if (looks.length === 0) return file;
  const length = new DataView(file.buffer, file.byteOffset).getUint32(4, true);
  const header = JSON.parse(
    new TextDecoder().decode(file.subarray(8, 8 + length)),
  ) as CadModelHeader;
  const bodies = draftBodies(header, buildOrder, 0);
  const parts = header.parts.map((part, at) => {
    const body = bodies[at]!.part;
    const own = looks.filter(({ madeBy, nth }) => madeBy === body?.madeBy && nth === body.nth);
    const name = own.findLast((look) => look.name !== undefined)?.name;
    const color = own.findLast((look) => look.color !== undefined)?.color;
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
