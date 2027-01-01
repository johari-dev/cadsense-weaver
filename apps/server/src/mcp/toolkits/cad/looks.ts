import {
  type CadDraft,
  type CadLocalError,
  type CadLocalResult,
  type CadOperation,
  type CadPartLook,
  CadRequestError,
  OnshapeFeatureId,
  type ThreadId,
} from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import { quotedName } from "@t3tools/shared/cadAssembly";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import * as CadPlacedDrawing from "../../../cad/assembly/CadPlacedDrawing.ts";
import type { DraftBody } from "../../../cad/assembly/draftBodies.ts";
import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import { bodyFor, givenIn, localBodyFor } from "../../../cad/models/partLooks.ts";
import { inTime } from "./inTime.ts";
import { scheduleCheck } from "./preview.ts";
import type { CadEdit } from "./tools.ts";

const hexOf = (color: NonNullable<CadPartLook["color"]>) =>
  `#${color.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
const look = ({ name, color }: Pick<CadPartLook, "name" | "color">) =>
  [...(name === undefined ? [] : [quotedName(name)]), ...(color ? [hexOf(color)] : [])].join(", ");

type Wanted = Extract<CadEdit, { readonly action: "set_part" }>;
type Looks = NonNullable<CadDraft["partLooks"]>;
type Bodies = ReadonlyArray<DraftBody>;

/** A name or color, and the part it is for. */
interface Meant {
  readonly wanted: Wanted;
  readonly madeBy: OnshapeFeatureId;
  /** The part as it was before the edit. Null when the edit draws it. */
  readonly was: Pick<CadPartLook, "madeBy" | "nth" | "given"> | null;
}
interface Refused {
  readonly wanted: Wanted;
  /** As in `Meant`, if it was known which part is meant. */
  readonly was?: Meant["was"];
  readonly why: string;
}

const MAX_NAME = 256;
const MAX_NUMBER = 1_000;
const COLOR = /^#[0-9a-f]{6}$/i;

/** What is wrong with it whatever the shape is, or null. */
const flawIn = (
  { workingFeatures }: CadDraft,
  operations: ReadonlyArray<CadOperation>,
  { featureId, name, color, number = 1 }: Wanted,
) => {
  const isThere = workingFeatures.some((one) => one.featureId === featureId);
  const isAdded = operations.some(
    (one) => one._tag === "add-feature" && one.feature.featureId === featureId,
  );
  const isDeleted = operations.some(
    (one) => one._tag === "delete-feature" && one.featureId === featureId,
  );
  if (isThere && isAdded)
    return `Feature ${featureId} is deleted and drawn again in the same call, so nobody can tell which part is meant.`;
  if (isDeleted)
    return `Feature ${featureId} is deleted in the same call, so it has no part to name.`;
  if (!isThere && !isAdded) return `The draft has no feature ${featureId}.`;
  if (name === undefined && color === undefined) return "A part needs a name, a color or both.";
  if (name !== undefined && (name.trim() === "" || name.trim().length > MAX_NAME))
    return `A name has 1 to ${MAX_NAME} characters.`;
  if (color !== undefined && !COLOR.test(color)) return "A color is written like #6b7075.";
  if (!Number.isInteger(number) || number < 1 || number > MAX_NUMBER)
    return "A part's number is a whole one, from 1 on.";
  return null;
};

const madeBy = (bodies: Bodies, featureId: string) =>
  bodies.filter(({ part }) => part?.madeBy === featureId);

/** The part of an existing feature that is meant, as it is in the draft now. */
const findKnown = (wanted: Wanted, bodies: Bodies): Meant | Refused => {
  const { featureId, number } = wanted;
  if (bodies.length === 0)
    return {
      wanted,
      why: "This computer has no shape of the draft now, so nobody can tell its parts apart.",
    };
  const own = madeBy(bodies, featureId);
  if (number === undefined && own.length > 1)
    return { wanted, why: `Feature ${featureId} makes ${own.length} parts. Say which number.` };
  const part = own.find((one) => one.part?.nth === (number ?? 1) - 1)?.part ?? null;
  const given = part && givenIn(bodies, part);
  if (part === null || given === null)
    return {
      wanted,
      why: `No part is surely number ${number ?? 1} of feature ${featureId}. cad_check lists the parts. A part belongs to the earliest feature that made any of its faces.`,
    };
  return { wanted, madeBy: part.madeBy, was: { madeBy: part.madeBy, nth: part.nth, given } };
};

/** Which part of the shape after the edit is meant, null rather than a guess. */
const findNow = ({ wanted, madeBy: maker, was }: Meant, bodies: Bodies): DraftBody | string => {
  if (was !== null)
    return (
      bodyFor(was, bodies) ??
      `Number ${was.nth + 1} of feature ${wanted.featureId} is gone, or is not surely the same part after this edit.`
    );
  const own = madeBy(bodies, maker);
  if (own.length === 0)
    return "No part is this feature's own: a part belongs to the earliest feature that made any of its faces.";
  // One that nobody knows the maker of can be a second one of this feature.
  const isUnclear = bodies.some(({ part }) => part === null);
  if (own.length > 1)
    return `It makes ${own.length} parts. Use set_part for each, with featureId ${wanted.featureId} and number 1 to ${own.length}, as \`parts\` lists them.`;
  return isUnclear || (wanted.number ?? 1) > 1
    ? "Nobody can tell which part is meant before you have seen their numbers."
    : own[0]!;
};

/** The looks with this one, for a body of that shape. */
const withLook = (
  looks: Looks,
  { name, color }: Wanted,
  body: DraftBody,
  bodies: Bodies,
): Looks | string => {
  const { part } = body;
  const given = part && givenIn(bodies, part);
  if (part === null || given === null) return looks;
  const [red, green, blue] =
    color?.match(/[0-9a-f]{2}/gi)?.map((channel) => Number.parseInt(channel, 16)) ?? [];
  const before = looks.find((one) => one.nth === part.nth && one.madeBy === part.madeBy);
  const same = before && localBodyFor(before, bodies) === body;
  // Looks share a slot by number. A color-only edit must not overwrite
  // a saved name when the number may now belong to a different body.
  if (before?.name && name === undefined && !same)
    return "This part may have changed. To keep the saved name safe, set the name and color together for the intended part.";
  const next = {
    ...(same && before),
    madeBy: part.madeBy,
    nth: part.nth,
    given,
    ...(name !== undefined && { name: name.trim() }),
    ...(red !== undefined &&
      green !== undefined &&
      blue !== undefined && { color: [red, green, blue] as const }),
  };
  return before ? looks.map((one) => (one === before ? next : one)) : [...looks, next];
};

/** Sets what can be set on this shape, and says why not for the rest. */
const setOn = (looks: Looks, meant: ReadonlyArray<Meant>, bodies: Bodies) => {
  const refused: Array<Refused> = [];
  let next = looks;
  for (const one of meant) {
    const body = findNow(one, bodies);
    const result = typeof body === "string" ? body : withLook(next, one.wanted, body, bodies);
    if (typeof result === "string") refused.push({ wanted: one.wanted, was: one.was, why: result });
    else next = result;
  }
  return { looks: next, refused };
};

/**
 * Which parts an agent's names and colors are for. `bodiesBefore` are what the draft made before its edits, and
 * are only asked for when one is for a part that was there.
 */
export const partsMeant = Effect.fn("CadToolkit.partsMeant")(function* <R>(
  draft: CadDraft,
  operations: ReadonlyArray<CadOperation>,
  edits: ReadonlyArray<CadEdit>,
  bodiesBefore: Effect.Effect<Bodies, never, R>,
) {
  const meant: Array<Meant> = [];
  const refused: Array<Refused> = [];
  let bodies: Bodies | null = null;
  for (const wanted of edits.flatMap((edit) => (edit.action === "set_part" ? [edit] : []))) {
    const why = flawIn(draft, operations, wanted);
    if (why !== null) {
      refused.push({ wanted, why });
      continue;
    }
    const isThere = draft.workingFeatures.some((one) => one.featureId === wanted.featureId);
    if (!isThere) {
      meant.push({ wanted, madeBy: OnshapeFeatureId.make(wanted.featureId), was: null });
      continue;
    }
    bodies ??= yield* bodiesBefore;
    const found = findKnown(wanted, bodies);
    if ("why" in found) refused.push(found);
    else meant.push(found);
  }
  return { meant, refused, bodies: bodies ?? [] };
});

/** All looks of the draft with these, for an edit that changes no shape. */
export const looksWith = (
  { partLooks = [] }: CadDraft,
  meant: ReadonlyArray<Meant>,
  bodies: Bodies,
) => setOn(partLooks, meant, bodies);

/** Whether the very part that is meant has just that name and color already, so that nothing is missing. */
export const isSetAlready = (
  { partLooks = [] }: CadDraft,
  bodies: Bodies,
  { was, wanted: { name, color } }: Refused,
) => {
  // By what it was, not by its number, which another part can have by now.
  const meant = was && bodyFor(was, bodies);
  const own = meant && partLooks.find((one) => localBodyFor(one, bodies) === meant);
  return (
    !!own &&
    (name === undefined || own.name === name.trim()) &&
    (color === undefined || (own.color && hexOf(own.color)) === color.toLowerCase())
  );
};

/** What agents hear of names and colors that went to no part. */
export const notNamedLines = (refused: ReadonlyArray<Refused>) =>
  refused.map(({ wanted: { featureId, name, color }, why }) => {
    const what = [...(name === undefined ? [] : [quotedName(name)]), ...(color ? [color] : [])];
    return `Not set for feature ${featureId}: ${what.join(", ")}. ${why}`;
  });

/**
 * Sets names and colors after the edit that made `revision`, once its shape is there: only for a part that is in
 * it. They join that edit, so one undo takes back both. The features are saved by then, whatever happens here.
 */
export const nameAfter = Effect.fn("CadToolkit.nameAfter")(function* (
  threadId: ThreadId,
  revision: number,
  operations: ReadonlyArray<CadOperation>,
  meant: ReadonlyArray<Meant>,
  waitMs: { readonly forShape: number; readonly forAll: number },
) {
  const mirror = yield* CadMirror.CadMirror;
  const rebuilds = yield* CadLocalRebuilds.CadLocalRebuilds;
  const drawing = yield* CadPlacedDrawing.CadPlacedDrawing;
  const none = (why: string) => ({
    revision,
    refused: meant.map(({ wanted, was }): Refused => ({ wanted, was, why })),
    /** None when the shape is not known. */
    bodies: [] as Bodies,
    looks: null,
    isUnsure: false,
  });
  const startedAt = yield* Clock.currentTimeMillis;
  const failed = (error: CadLocalError) =>
    none(
      error._tag === "CadRequestError" && error.reason === "draft-changed"
        ? "The draft changed right after. Use cad_read."
        : error.message,
    );
  const looking = Effect.gen(function* () {
    const result = yield* rebuilds.rebuild({ threadId });
    const draft = yield* mirror.readDraft({ threadId });
    if (result.draftRevision !== revision || draft.revision !== revision)
      return yield* new CadRequestError({ reason: "draft-changed" });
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
        "This computer did not build the shape to its end, so its parts can still change. What it lists can still be named, in a call with names alone.",
      );
    // Of this very rebuild: another one could fail, and older bodies would pass for these.
    const bodies = yield* drawing.bodiesIn({ threadId, result });
    const set = setOn(draft.partLooks ?? [], meant, bodies);
    return { ...set, revision, bodies, isUnsure: false };
  }).pipe(Effect.catch((error) => Effect.succeed(failed(error))));
  const ready =
    (yield* inTime(looking, waitMs.forShape)) ??
    none(
      "The shape was not built yet. Retry only set_part once the part is available, without repeating the saved features.",
    );
  const { looks, bodies, refused } = ready;
  if (looks === null || refused.length === meant.length) return ready;
  const spentMs = (yield* Clock.currentTimeMillis) - startedAt;
  const named = yield* inTime(
    mirror
      .updateDraft({ threadId, revision, operations: [], partLooks: looks }, "agent", {
        joinsLast: true,
      })
      .pipe(
        Effect.tap(scheduleCheck(threadId)),
        Effect.map((saved) => ({ revision: saved.revision, refused, bodies, isUnsure: false })),
        Effect.catch((error) => Effect.succeed(failed(error))),
      ),
    waitMs.forAll - spentMs,
  );
  return named ?? { revision, refused, bodies, isUnsure: true };
});

/**
 * One line for each name and color in the draft that one of these bodies has, and one for all others: without a
 * shape, or on another one, nobody can say that they are on a part.
 */
export const lookLines = (
  { workingFeatures, partLooks = [] }: CadDraft,
  bodies: Bodies,
): ReadonlyArray<string> => {
  const names = new Map(workingFeatures.map((one) => [one.featureId, shownName(one)]));
  const shown = partLooks.filter((one) => localBodyFor(one, bodies) !== null);
  const others = partLooks.length - shown.length;
  return [
    ...shown.map(
      ({ madeBy, nth, ...one }) =>
        `Part ${nth + 1} of ${quotedName(names.get(madeBy) ?? madeBy)} (${madeBy}): ${look(one)}`,
    ),
    ...(others === 0
      ? []
      : [
          `The draft ${shown.length === 0 ? "" : "also "}holds names or colors for ${others} ${others === 1 ? "part" : "parts"} that ${others === 1 ? "is" : "are"} not in a shape known here.`,
        ]),
  ];
};

/** Finer than that is only what calculating leaves over. */
const inMm = (meters: number) => Number((meters * 1000).toFixed(4));
/** How large a body is and where: the box around what is drawn, so round sides come out a little smaller. */
const sizeLine = ({ min, max }: DraftBody["box"]) =>
  `${max.map((to, axis) => inMm(to - min[axis]!)).join(" x ")} mm along X, Y, Z, from ${min.map(inMm).join(", ")}`;

/** The file can mix edited and retained bodies. Their order is not a naming or placement key. */
export const partialPartLines = (bodies: Bodies, partly: NonNullable<CadLocalResult["partly"]>) => {
  const doubtful = new Set(partly.doubtful.map(({ partId }) => partId));
  const retained: string[] = [];
  const drawn: string[] = [];
  for (const { partId, name, box } of bodies) {
    if (doubtful.has(partId))
      retained.push(`${quotedName(name)}; may still show the synced shape; ${sizeLine(box)}`);
    else drawn.push(`${quotedName(name)}; ${sizeLine(box)}`);
  }
  // Keep the warnings visible when the caller limits a long list.
  return [...retained, ...drawn];
};

/**
 * What the draft makes, and which of its names reach no part. Without sizes unless the bodies are of a rebuild of
 * this very draft: those of an older shape would pass for what came of the last edit.
 */
export const partLines = (
  { partLooks = [] }: CadDraft,
  bodies: ReadonlyArray<DraftBody>,
  areOfDraft: boolean,
) => {
  const looks = new Map(partLooks.map((one) => [`${one.nth} ${one.madeBy}`, one]));
  const found = new Set<string>();
  const parts = bodies.map(({ name, part, box }) => {
    const size = areOfDraft ? `; ${sizeLine(box)}` : "";
    if (part === null) return `${quotedName(name)}; nobody knows which feature made it${size}`;
    const key = `${part.nth} ${part.madeBy}`;
    const own = looks.get(key);
    const isFor = own !== undefined && localBodyFor(own, bodies) !== null;
    if (isFor) found.add(key);
    const color = isFor ? own.color : undefined;
    // The shape can be from just before it was named.
    const shown = isFor ? (own.name ?? name) : name;
    return `${quotedName(shown)}; part ${part.nth + 1} of feature ${part.madeBy}${color ? `; ${hexOf(color)}` : ""}${size}`;
  });
  const lost = [...looks].flatMap(([key, one]) =>
    found.has(key)
      ? []
      : `NO PART is surely number ${one.nth + 1} of feature ${one.madeBy}, so ${look(one)} goes to none. Its part is gone, has moved away, or changed as one of several of that feature, and another part could have its number by now. Use set_part again for the part that is meant.`,
  );
  return { parts, lost };
};
