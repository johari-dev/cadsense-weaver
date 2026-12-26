import type { CadDraft, CadOperation, CadPartLook, ThreadId } from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import { quotedName } from "@t3tools/shared/cadAssembly";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as CadPlacedDrawing from "../../../cad/assembly/CadPlacedDrawing.ts";
import type { DraftBody } from "../../../cad/assembly/draftBodies.ts";
import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import { bodyFor, givenIn } from "../../../cad/models/partLooks.ts";
import type { CadEdit } from "./tools.ts";

const hexOf = (color: NonNullable<CadPartLook["color"]>) =>
  `#${color.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
const look = ({ name, color }: Pick<CadPartLook, "name" | "color">) =>
  [...(name === undefined ? [] : [quotedName(name)]), ...(color ? [hexOf(color)] : [])].join(", ");

type Wanted = Extract<CadEdit, { readonly action: "set_part" }>;
type Looks = NonNullable<CadDraft["partLooks"]>;

/** What agents hear of names and colors that went to no part, and of the parts there are. */
export interface NotNamed {
  readonly notNamed: ReadonlyArray<string>;
  readonly parts: ReadonlyArray<string>;
}
const notNamedLine = (wanted: Wanted, why: string) =>
  `Not set for feature ${wanted.featureId}: ${[
    ...(wanted.name === undefined ? [] : [quotedName(wanted.name)]),
    ...(wanted.color === undefined ? [] : [wanted.color]),
  ].join(", ")}. ${why}`;

/** The looks with this one, or why nobody can say which part it is for. */
const lookFor = (
  looks: Looks,
  wanted: Wanted,
  bodies: ReadonlyArray<DraftBody>,
  madeBy: CadPartLook["madeBy"],
): Result.Result<Looks, string> => {
  const { featureId, number = 1, name, color } = wanted;
  const nth = number - 1;
  const given = givenIn(bodies, { madeBy, nth });
  if (given === null)
    return Result.fail(
      `No part is surely number ${number} of feature ${featureId}. cad_check lists the parts. A part belongs to the earliest feature that made any of its faces.`,
    );
  const rgb = color?.match(/[0-9a-f]{2}/gi)?.map((channel) => Number.parseInt(channel, 16));
  const [red, green, blue] = rgb ?? [];
  const isSame = (one: CadPartLook) => one.nth === nth && one.madeBy === madeBy;
  const before = looks.find(isSame);
  const next = {
    // What another body was called is not for this one, also if this has its number now.
    ...(before && bodyFor(before, bodies) !== null && before),
    madeBy,
    nth,
    given,
    ...(name !== undefined && { name }),
    ...(red !== undefined &&
      green !== undefined &&
      blue !== undefined && { color: [red, green, blue] as const }),
  };
  return Result.succeed(
    before ? looks.map((one) => (one === before ? next : one)) : [...looks, next],
  );
};

/** The names and colors in an agent's edits: those for parts that are there, and for what the edits add. */
export const wantedLooks = (
  operations: ReadonlyArray<CadOperation>,
  edits: ReadonlyArray<CadEdit>,
) => {
  const added = new Set<string>(
    operations.flatMap((one) => (one._tag === "add-feature" ? [one.feature.featureId] : [])),
  );
  const wanted = edits.flatMap((edit) => (edit.action === "set_part" ? [edit] : []));
  return {
    known: wanted.filter(({ featureId }) => !added.has(featureId)),
    fresh: wanted.filter(({ featureId }) => added.has(featureId)),
  };
};

/**
 * The looks of all parts with these, for parts that the draft made before the edits. A part that is not in
 * `bodies` gets none, as nobody could find it again later.
 */
export const looksOfKnown = (
  { workingFeatures, partLooks = [] }: CadDraft,
  operations: ReadonlyArray<CadOperation>,
  wanted: ReadonlyArray<Wanted>,
  bodies: ReadonlyArray<DraftBody>,
) => {
  const refused: Array<{ readonly wanted: Wanted; readonly why: string }> = [];
  let looks = partLooks;
  for (const one of wanted) {
    const { featureId } = one;
    const madeBy = workingFeatures.find((feature) => feature.featureId === featureId)?.featureId;
    const isDeleted = operations.some(
      (operation) => operation._tag === "delete-feature" && operation.featureId === featureId,
    );
    const next = isDeleted
      ? Result.fail(`Feature ${featureId} is deleted in the same call, so it has no part to name.`)
      : madeBy === undefined
        ? Result.fail(`The draft has no feature ${featureId}.`)
        : one.name === undefined && one.color === undefined
          ? Result.fail("A part needs a name, a color or both.")
          : bodies.length === 0
            ? Result.fail(
                "This computer has no shape of the draft now, so nobody can tell its parts apart. Use cad_check, which says why.",
              )
            : lookFor(looks, one, bodies, madeBy);
    if (Result.isSuccess(next)) looks = next.success;
    else refused.push({ wanted: one, why: next.failure });
  }
  return { looks, refused };
};

/**
 * The same for features that were just added, whose parts nobody has seen yet. `bodies` are those of the
 * finished rebuild. The name can only mean a part that is the only one of its feature.
 */
const looksOfFresh = (
  { workingFeatures, partLooks = [] }: CadDraft,
  wanted: ReadonlyArray<Wanted>,
  bodies: ReadonlyArray<DraftBody>,
) => {
  const refused: Array<{ readonly wanted: Wanted; readonly why: string }> = [];
  let looks = partLooks;
  for (const one of wanted) {
    const { featureId, number = 1 } = one;
    const madeBy = workingFeatures.find((feature) => feature.featureId === featureId)?.featureId;
    const count = bodies.filter(({ part }) => part?.madeBy === madeBy).length;
    // The rebuild lists a part without a number when several of a feature cannot be told apart.
    const isUnclear = bodies.some(({ part }) => part === null);
    const next =
      one.name === undefined && one.color === undefined
        ? Result.fail("A part needs a name, a color or both.")
        : madeBy === undefined || count === 0
          ? Result.fail(
              "No part is this feature's own: a part belongs to the earliest feature that made any of its faces.",
            )
          : count > 1 || number > 1 || isUnclear
            ? Result.fail("Nobody can tell which part is meant before you have seen their numbers.")
            : lookFor(looks, one, bodies, madeBy);
    if (Result.isSuccess(next)) looks = next.success;
    else refused.push({ wanted: one, why: next.failure });
  }
  return { looks, refused };
};

/**
 * Names and colors what the edit that made `revision` has added, once its shape is there. It joins that edit, so
 * one undo takes back both. Nothing that goes wrong here may touch the features, which are saved.
 */
export const nameFresh = Effect.fn("CadToolkit.nameFresh")(function* (
  threadId: ThreadId,
  revision: number,
  operations: ReadonlyArray<CadOperation>,
  wanted: ReadonlyArray<Wanted>,
  waitMs: number,
) {
  const mirror = yield* CadMirror.CadMirror;
  const rebuilds = yield* CadLocalRebuilds.CadLocalRebuilds;
  const drawing = yield* CadPlacedDrawing.CadPlacedDrawing;
  const none = (why: string, bodies: ReadonlyArray<DraftBody> = []) => ({
    revision,
    notNamed: wanted.map((one) => notNamedLine(one, why)),
    bodies,
  });
  const changed = "The draft changed right after. Use cad_read.";
  return yield* Effect.gen(function* () {
    const result = yield* rebuilds.rebuild({ threadId });
    const draft = yield* mirror.readDraft({ threadId });
    if (result.draftRevision !== revision || draft.revision !== revision) return none(changed);
    const touched = new Set(
      operations.flatMap((one) => (one._tag === "delete-feature" ? [] : [one.feature.featureId])),
    );
    // Onshape may still build one that failed here, and a cut can make two parts of one.
    const isWhole =
      result.stop === null &&
      result.features.every(
        ({ featureId, status }) =>
          !touched.has(featureId) || (status !== "ERROR" && status !== "NOT_BUILT"),
      );
    if (!isWhole)
      return none(
        "This computer did not build the shape to its end, so its parts can still change. cad_check says why. Name it when it is built.",
      );
    const bodies = yield* drawing.bodiesAt({ threadId, draftRevision: revision });
    const { looks, refused } = looksOfFresh(draft, wanted, bodies);
    const notNamed = refused.map((one) => notNamedLine(one.wanted, one.why));
    if (refused.length === wanted.length) return { revision, notNamed, bodies };
    const saved = yield* mirror.updateDraft(
      { threadId, revision, operations: [], partLooks: looks },
      "agent",
      { joinsLast: true },
    );
    return { revision: saved.revision, notNamed, bodies };
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        none(
          error._tag === "CadRequestError" && error.reason === "draft-changed"
            ? changed
            : error.message,
        ),
      ),
    ),
    Effect.timeoutOrElse({
      duration: waitMs,
      orElse: () =>
        Effect.succeed(
          none("This computer is still building the shape. Name it once cad_check lists it."),
        ),
    }),
  );
});

/** For names that went to no part, with the parts there are. */
export const notNamedOf = (
  draft: CadDraft,
  bodies: ReadonlyArray<DraftBody>,
  lines: ReadonlyArray<string>,
): Partial<NotNamed> =>
  lines.length === 0 ? {} : { notNamed: lines, parts: partLines(draft, bodies).parts };
export const refusedLines = (refused: ReturnType<typeof looksOfKnown>["refused"]) =>
  refused.map(({ wanted, why }) => notNamedLine(wanted, why));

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
    // The shape can be from just before it was named.
    const shown = isFor ? (own.name ?? name) : name;
    return `${quotedName(shown)}; part ${part.nth + 1} of feature ${part.madeBy}${color ? `; ${hexOf(color)}` : ""}`;
  });
  const lost = [...looks].flatMap(([key, one]) =>
    found.has(key)
      ? []
      : `NO PART is surely number ${one.nth + 1} of feature ${one.madeBy}, so ${look(one)} goes to none. Its part is gone, has moved away, or changed as one of several of that feature, and another part could have its number by now. Use set_part again for the part that is meant.`,
  );
  return { parts, lost };
};
