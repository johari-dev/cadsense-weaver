import type { CadDraft, CadOperation, CadPartLook } from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import { quotedName } from "@t3tools/shared/cadAssembly";
import * as Effect from "effect/Effect";

import type { DraftBody } from "../../../cad/assembly/draftBodies.ts";
import { bodyFor, givenIn } from "../../../cad/models/partLooks.ts";
import { invalid } from "./failures.ts";
import type { CadEdit } from "./tools.ts";

const hexOf = (color: NonNullable<CadPartLook["color"]>) =>
  `#${color.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
const look = ({ name, color }: Pick<CadPartLook, "name" | "color">) =>
  [...(name === undefined ? [] : [quotedName(name)]), ...(color ? [hexOf(color)] : [])].join(", ");

/**
 * Of all parts, after these edits. Undefined when none of them names or colors one. `bodiesBefore` are what the
 * draft made before them. A part that is not among those has no name, as nobody could find it again later.
 */
export const looksFor = Effect.fn("CadToolkit.looksFor")(function* <E, R>(
  { workingFeatures, partLooks = [] }: CadDraft,
  operations: ReadonlyArray<CadOperation>,
  edits: ReadonlyArray<CadEdit>,
  bodiesBefore: Effect.Effect<ReadonlyArray<DraftBody>, E, R>,
) {
  const wanted = edits.flatMap((edit) => (edit.action === "set_part" ? [edit] : []));
  if (wanted.length === 0) return undefined;
  const isNew = (id: string) =>
    operations.some((one) => one._tag === "add-feature" && one.feature.featureId === id);
  const looks = new Map(partLooks.map((one) => [`${one.nth} ${one.madeBy}`, one]));
  const bodies = yield* bodiesBefore;
  for (const { featureId, number = 1, name, color } of wanted) {
    if (isNew(featureId))
      return yield* invalid(
        `Feature ${featureId} is new, so its part cannot be named in the same call. Nothing was saved. Save the features without set_part, look at the parts in cad_check, then name them.`,
      );
    if (operations.some((one) => one._tag === "delete-feature" && one.featureId === featureId))
      return yield* invalid(
        `Feature ${featureId} is deleted in the same call, so it has no part to name. Nothing was saved.`,
      );
    const madeBy = workingFeatures.find((one) => one.featureId === featureId)?.featureId;
    if (madeBy === undefined)
      return yield* invalid(`The draft has no feature ${featureId}. Nothing was saved.`);
    if (name === undefined && color === undefined)
      return yield* invalid("A part needs a name, a color or both. Nothing was saved.");
    if (bodies.length === 0)
      return yield* invalid(
        "This computer has no shape of the draft now, so nobody can tell its parts apart. Nothing was saved. Use cad_check, which says why.",
      );
    const nth = number - 1;
    const given = givenIn(bodies, { madeBy, nth });
    if (given === null)
      return yield* invalid(
        `No part is surely number ${number} of feature ${featureId}. Nothing was saved. cad_check lists the parts. A part belongs to the earliest feature that made any of its faces.`,
      );
    const rgb = color?.match(/[0-9a-f]{2}/gi)?.map((channel) => Number.parseInt(channel, 16));
    const [red, green, blue] = rgb ?? [];
    const key = `${nth} ${madeBy}`;
    const before = looks.get(key);
    looks.set(key, {
      // What another body was called is not for this one, also if this has its number now.
      ...(before && bodyFor(before, bodies) !== null && before),
      madeBy,
      nth,
      given,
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
  const names = new Map(workingFeatures.map((one) => [one.featureId, shownName(one)]));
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
    const own = looks.get(key);
    const isFor = own !== undefined && bodyFor(own, bodies) !== null;
    if (isFor) found.add(key);
    const color = isFor ? own.color : undefined;
    return `${quotedName(name)}; part ${part.nth + 1} of feature ${part.madeBy}${color ? `; ${hexOf(color)}` : ""}`;
  });
  const lost = [...looks].flatMap(([key, one]) =>
    found.has(key)
      ? []
      : `NO PART is surely number ${one.nth + 1} of feature ${one.madeBy}, so ${look(one)} goes to none. Its part is gone, has moved away, or changed as one of several of that feature, and another part could have its number by now. Use set_part again for the part that is meant.`,
  );
  return { parts, lost };
};
