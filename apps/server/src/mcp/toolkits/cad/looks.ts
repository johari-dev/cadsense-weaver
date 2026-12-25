import type { CadDraft, CadOperation, CadPartLook } from "@t3tools/contracts";
import { quotedName } from "@t3tools/shared/cadAssembly";
import * as Effect from "effect/Effect";

import type { DraftBody } from "../../../cad/assembly/draftBodies.ts";
import { invalid } from "./failures.ts";
import type { CadEdit } from "./tools.ts";

const hexOf = (color: NonNullable<CadPartLook["color"]>) =>
  `#${color.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
const look = ({ name, color }: Pick<CadPartLook, "name" | "color">) =>
  [...(name === undefined ? [] : [quotedName(name)]), ...(color ? [hexOf(color)] : [])].join(", ");

/** Of all parts, after these edits. Undefined when none of them names or colors one. */
export const looksFor = Effect.fn("CadToolkit.looksFor")(function* (
  { workingFeatures, partLooks = [] }: CadDraft,
  operations: ReadonlyArray<CadOperation>,
  edits: ReadonlyArray<CadEdit>,
) {
  const wanted = edits.flatMap((edit) => (edit.action === "set_part" ? [edit] : []));
  if (wanted.length === 0) return undefined;
  const known = new Map<string, CadPartLook["madeBy"]>(
    workingFeatures.map(({ featureId }) => [featureId, featureId]),
  );
  for (const operation of operations)
    if (operation._tag === "add-feature")
      known.set(operation.feature.featureId, operation.feature.featureId);
    else if (operation._tag === "delete-feature") known.delete(operation.featureId);
  const looks = new Map(partLooks.map((one) => [`${one.nth} ${one.madeBy}`, one]));
  for (const { featureId, number = 1, name, color } of wanted) {
    const madeBy = known.get(featureId);
    if (madeBy === undefined)
      return yield* invalid(`The draft has no feature ${featureId}. Nothing was saved.`);
    if (name === undefined && color === undefined)
      return yield* invalid("A part needs a name, a color or both. Nothing was saved.");
    const nth = number - 1;
    const rgb = color?.match(/[0-9a-f]{2}/gi)?.map((channel) => Number.parseInt(channel, 16));
    const [red, green, blue] = rgb ?? [];
    looks.set(`${nth} ${madeBy}`, {
      ...looks.get(`${nth} ${madeBy}`),
      madeBy,
      nth,
      ...(name !== undefined && { name }),
      ...(red !== undefined &&
        green !== undefined &&
        blue !== undefined && { color: [red, green, blue] as const }),
    });
  }
  return [...looks.values()];
});

/** One line for each name and color that is new in the draft. */
export const lookLines = ({ workingFeatures, partLooks = [] }: CadDraft): ReadonlyArray<string> => {
  const names = new Map(workingFeatures.map(({ featureId, name }) => [featureId, name]));
  return partLooks.map(
    ({ madeBy, nth, ...one }) =>
      `Part ${nth + 1} of ${quotedName(names.get(madeBy) ?? madeBy)} (${madeBy}): ${look(one)}`,
  );
};

/** What the draft makes, and which of its names reach no part. `bodies` are those of the last rebuild. */
export const partLines = ({ partLooks = [] }: CadDraft, bodies: ReadonlyArray<DraftBody>) => {
  const looks = new Map(partLooks.map((one) => [`${one.nth} ${one.madeBy}`, one]));
  const found = new Set<string>();
  const parts = bodies.map(({ name, part }) => {
    if (part === null) return `${quotedName(name)}; nobody knows which feature made it`;
    const key = `${part.nth} ${part.madeBy}`;
    found.add(key);
    const color = looks.get(key)?.color;
    return `${quotedName(name)}; part ${part.nth + 1} of feature ${part.madeBy}${color ? `; ${hexOf(color)}` : ""}`;
  });
  const lost = [...looks].flatMap(([key, one]) =>
    found.has(key)
      ? []
      : `NO PART is number ${one.nth + 1} of feature ${one.madeBy}, so ${look(one)} goes to none. A part belongs to the earliest feature that made any of its faces.`,
  );
  return { parts, lost };
};
