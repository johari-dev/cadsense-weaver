import {
  type CadAssembly,
  type CadBoughtPart,
  type CadPlace,
  type CadPlaceablePart,
  type CadPlacedPart,
  type CadPlacing,
  type CadPlacingEdit,
  CadRequestError,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import { boughtLabels, pieceId, quotedName } from "@t3tools/shared/cadAssembly";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as CadAssemblies from "../../../cad/assembly/CadAssemblies.ts";
import * as CadBoughtParts from "../../../cad/assembly/CadBoughtParts.ts";
import * as CadPartAndRobot from "../../../cad/assembly/CadPartAndRobot.ts";
import * as CadPlacedDrawing from "../../../cad/assembly/CadPlacedDrawing.ts";
import * as CadPlacedParts from "../../../cad/assembly/CadPlacedParts.ts";
import { holdTargetOf, type NotHoldable } from "../../../cad/mates/holdTarget.ts";
import { sameJson } from "../../../cad/mirror/featureList.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { invalid, toFailure } from "./failures.ts";
import { partLagOnRobot, robotWith } from "./partLag.ts";

const Millimeters = Schema.Array(Schema.Finite).check(Schema.isMinLength(3), Schema.isMaxLength(3));
const Where = {
  at: Millimeters.annotate({
    description:
      "X, Y, Z in mm in the assembly's coordinates, where the origin of the part's own Part Studio goes.",
  }),
  turn: Schema.optional(
    Schema.Array(Schema.Struct({ axis: Schema.Literals(["X", "Y", "Z"]), degrees: Schema.Finite }))
      .check(Schema.isMaxLength(6))
      .annotate({
        description:
          "Turns about the assembly's own axes through that point, one after the other, counterclockwise when the axis points at you. Default: as it is drawn.",
      }),
  ),
};
const Place = Schema.Struct({
  action: Schema.Literal("place"),
  part: Schema.String.annotate({
    description:
      "A name from `canPlace` in cad_read_robot, or the id or name of a part in the assembly for another copy of it.",
  }),
  name: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  ...Where,
});
const Move = Schema.Struct({ action: Schema.Literal("move"), id: Schema.String, ...Where });
const TakeBack = Schema.Struct({ action: Schema.Literal("take_back"), id: Schema.String });
export const CadPlaceEdit = Schema.Union([Place, Move, TakeBack]);
/** What it is held to, by its id, or that nothing holds it. */
const HoldTo = Schema.Union([
  Schema.Struct({ id: Schema.String }),
  Schema.Struct({ nothing: Schema.String.annotate({ description: "Why it is to stay loose." }) }),
]).annotate({
  description:
    "The id of the one part in the assembly, not one inside a group, that it stays with, right where it is placed. Look which part it touches or is bolted to, and say which one you took. If you are not sure, ask the user.",
});
const HoldingEdit = Schema.Union([
  Schema.Struct({ ...Place.fields, hold_to: HoldTo }),
  Move,
  TakeBack,
  Schema.Struct({ action: Schema.Literal("hold"), id: Schema.String, hold_to: HoldTo }),
]);
export type CadPlaceEdit = typeof CadPlaceEdit.Type;

const Lines = Schema.Array(Schema.String);
const LOOSE =
  "Nothing holds a new part there, and neither fit, collisions nor mates are checked, so never say that it fits or is fixed.";
const HELD =
  "Say of every new part what it is held to. Once it is sent, Onshape keeps the two together as a group: say that it will be held together with that part, and never that it is mated or fastened. You cannot make Fastened, Revolute or Slider mates. Neither fit nor collisions are checked, so never say that it fits.";
const placeTool = (canHold: boolean) =>
  Tool.make("cad_place", {
    description: `Place parts in the assembly, move them, or take them back, all or none. Only new parts that are not in Onshape yet: what is there already is moved in Onshape, by the user. Work out places from numbers: cad_read_robot with \`ids\` says where parts are, and cad_read what the sizes of your own part are. Then look with cad_view_robot. The user works on the same list, so an old \`revision\` is refused: read again. Nothing is sent to Onshape: only the user can do that, in the CAD panel. ${canHold ? HELD : LOOSE}`,
    parameters: Schema.Struct({
      revision: Schema.String.annotate({ description: "Of `placed` in your last cad_read_robot." }),
      edits: Schema.Array(canHold ? HoldingEdit : CadPlaceEdit).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(50),
      ),
    }),
    success: Schema.Struct({ revision: Schema.String, placed: Lines, notes: Lines }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService.ThreadManagementService,
      CadAssemblies.CadAssemblies,
      CadPartAndRobot.CadPartAndRobot,
      CadPlacedDrawing.CadPlacedDrawing,
      CadPlacedParts.CadPlacedParts,
      CadBoughtParts.CadBoughtParts,
      CadMirror.CadMirror,
    ],
  })
    .annotate(Tool.Title, "Place parts in the assembly")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false);

export const cadPlaceToolkit = (options: { readonly canHold: boolean }) =>
  Toolkit.make(placeTool(options.canHold));

const NOT_HOLDABLE: Record<NotHoldable, string> = {
  "mates-not-read":
    "what holds the assembly was not read yet. Only the user can sync it, in the CAD panel",
  "no-such-piece": "no part of the assembly in Onshape has this id",
  "a-group": "it is a group of parts, and only a single part can hold a new one",
  "inside-a-group":
    "it is inside a group. Only parts of the open assembly itself can hold a new one",
  "not-shown": "it is not shown, so nobody can see what that means",
  "copy-of-a-pattern": "a pattern made it, and Onshape does not say what holds it",
  "in-a-mate-group":
    "it is in a group with other parts already, and what a second one does was not tried",
  "mates-not-known": "Onshape did not say enough about the mates of the assembly",
};

type Matrix = readonly [x: Vector, y: Vector, z: Vector];
type Vector = readonly [number, number, number];
const AXES = { X: [1, 2], Y: [2, 0], Z: [0, 1] } as const;

/** Where the part's axes point, and its origin in meters, column by column. */
export function placeOfWords({
  at,
  turn = [],
}: Pick<CadPlaceEdit & { action: "move" }, "at" | "turn">) {
  let columns: Matrix = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (const { axis, degrees } of turn) {
    // Right angles stay exact.
    const quarter = Number.isInteger(degrees / 90) ? (((degrees / 90) % 4) + 4) % 4 : null;
    const radians = (degrees * Math.PI) / 180;
    const cos = quarter === null ? Math.cos(radians) : [1, 0, -1, 0][quarter]!;
    const sin = quarter === null ? Math.sin(radians) : [0, 1, 0, -1][quarter]!;
    const [a, b] = AXES[axis];
    const turned = (vector: Vector): Vector => {
      const next: [number, number, number] = [...vector];
      // Plus zero, or there would be a minus zero, which is not the same place to compare.
      next[a] = cos * vector[a] - sin * vector[b] + 0;
      next[b] = sin * vector[a] + cos * vector[b] + 0;
      return next;
    };
    columns = [turned(columns[0]), turned(columns[1]), turned(columns[2])];
  }
  const [x, y, z] = columns;
  const moved = at.map((side) => side / 1_000);
  return [...x, 0, ...y, 0, ...z, 0, ...moved, 1] satisfies CadPlace;
}

/**
 * Which list an agent has read, on which robot. Each robot counts from 0, and the user can open another one
 * meanwhile, or sync this one.
 */
export const revisionOf = (
  { on, revision }: Pick<CadPlacing, "on" | "revision">,
  { ref }: Pick<CadAssembly, "ref">,
) =>
  // In full, because two assemblies of one document differ in one of them only, and maybe at its end.
  `${[on.documentId, on.workspaceId, on.elementId].join("/")}/${revision}@${ref.microversionId}`;
/** Only of the list. A sync changes nothing about that, but the part that is to hold a new one. */
const listOf = (revision: string) => revision.split("@")[0]!;

const round = (value: number, digits = 100) => Math.round(value * digits) / digits + 0;
/** For an agent: the origin in mm, and the part's own axes unless they are the robot's. */
export const wordsOfPlace = (place: ReadonlyArray<number>) => {
  const at = place.slice(12, 15).map((side) => round(side * 1_000));
  const axes = [0, 4, 8].map((from) => place.slice(from, from + 3).map((one) => round(one, 1e4)));
  // All nine, because the ones on the diagonal hardly change with a small turn.
  const isTurned = axes.some((axis, at) => axis.some((one, on) => one !== (on === at ? 1 : 0)));
  const [x, y, z] = axes.map((axis) => `(${axis.join(", ")})`);
  return `origin at ${at.join(", ")} mm${isTurned ? `, its X points to ${x}, its Y to ${y}, its Z to ${z}` : ""}`;
};

/** What it will be held together with, and whether that is still there as it was. */
export const wordsOfHold = (assembly: CadAssembly, { hold }: Pick<CadPlacedPart, "hold">) => {
  if (hold === undefined) return "";
  const now = holdTargetOf(assembly, hold.to);
  const isThere = typeof now !== "string" && sameJson(now, hold);
  const name = assembly.pieces.find(({ path }) => pieceId(path) === hold.to)?.name;
  return isThere
    ? `; to be held together with ${quotedName(name ?? "")} (${hold.to})`
    : `; WAS TO BE HELD to ${hold.to}, which is gone, changed or in a group now. Say anew what it is held to`;
};

const withoutNumber = (name: string) => name.replace(/ <\d+>$/, "");

/**
 * What the user has loaded from links, as parts to place on this assembly. One of its own document could have
 * been loaded before it was opened. `label` tells apart those of one name, such as two versions of a part.
 */
export const asPlaceable = (
  parts: ReadonlyArray<CadBoughtPart>,
  { documentId }: CadPlacing["on"],
) => {
  const others = parts.filter(({ source }) => source.documentId !== documentId);
  const labels = boughtLabels(others);
  return others.map(({ name, source, partId }, at) => ({
    name,
    label: labels[at]!,
    part: { _tag: "known", source, partId } as const,
  }));
};

/** What an agent may call a part. Two with one name are never told apart by a guess. */
const findPlaceable = (
  wanted: string,
  { pieces, sources }: CadAssembly,
  others: ReadonlyArray<{
    readonly name: string;
    readonly label?: string;
    readonly part: CadPlaceablePart | null;
  }>,
) => {
  // Two long names can look the same in the list, where they are cut off.
  const isSame = (name: string) =>
    [name, withoutNumber(name)].some(
      (one) => one === wanted || quotedName(one) === quotedName(wanted),
    );
  const byId = pieces.find(({ path }) => pieceId(path) === wanted);
  const found = new Map<string, { readonly name: string; readonly part: CadPlaceablePart }>();
  for (const { shape, name } of byId ? [byId] : pieces.filter((piece) => isSame(piece.name)))
    if (shape) {
      const part = {
        _tag: "known",
        source: sources[shape.source]!,
        partId: shape.partId,
      } as const;
      found.set(JSON.stringify(part), { name: withoutNumber(name), part });
    }
  if (!byId)
    for (const { name, label, part } of others)
      if (part && (isSame(name) || (label !== undefined && isSame(label))))
        found.set(JSON.stringify(part), { name, part });
  return [...found.values()];
};

/** How the user can send what is placed, in the words of the CAD panel. None when the user can already send everything together. */
const sendingNote = Effect.fnUntraced(function* (threadId: ThreadId, { on, parts }: CadPlacing) {
  if (parts.length === 0) return [];
  const mirror = yield* CadMirror.CadMirror;
  // The parts are placed by now, so nothing here may look like a failure of that.
  const draft = yield* mirror.readDraft({ threadId }).pipe(Effect.orElseSucceed(() => null));
  if (draft === null)
    return [
      "Only the user can send them, with Send at the assembly in the CAD panel, which also merges them into main if nothing has to be decided. No part has to be open for that.",
    ];
  const source = draft.manifest?.source;
  if (source?.documentId === on.documentId && source.workspaceId === on.workspaceId) return [];
  return [
    draft.baseFeatures.length === 0
      ? `Your part has no place in the assembly's document yet. Tell the user: ${source === undefined ? "" : "if the CAD panel shows changes of the part that went to another document, discard them; "}add an empty Part Studio to the assembly's document in Onshape, then click Send in the CAD panel and paste its link. That sends your part and what is placed together, and merges both into main if nothing has to be decided.`
      : parts.some(({ part }) => part._tag === "draft")
        ? `Your open part is in another ${source?.documentId === on.documentId ? "workspace of the assembly's document" : "Onshape document than the assembly"}, so its copies cannot be sent. Tell the user: take them back, then ${source?.documentId === on.documentId ? "open the part from the assembly's own workspace" : 'paste the link of the part under "Add a bought part" in the CAD panel'}, and place it from there.`
        : "Only the user can send them, with Send at the assembly in the CAD panel, which also merges them into main if nothing has to be decided. It asks before it closes your open part, which is in another document.",
  ];
});

export const layerWith = (options: { readonly canHold: boolean }) =>
  McpToolAccess.toLayer(cadPlaceToolkit(options), {
    cad_place: McpToolAccess.actsAsCaller(({ revision, edits }) =>
      Effect.gen(function* () {
        const startedAt = yield* Clock.currentTimeMillis;
        const { thread } = yield* McpInvocationContext.McpInvocationContext;
        const assemblies = yield* CadAssemblies.CadAssemblies;
        const drawing = yield* CadPlacedDrawing.CadPlacedDrawing;
        const placed = yield* CadPlacedParts.CadPlacedParts;
        const bought = yield* CadBoughtParts.CadBoughtParts;
        const { threadId } = thread;
        const robot = yield* assemblies.read({ threadId });
        const before = yield* placed.read({ threadId });
        const now = revisionOf(before, robot.assembly);
        const holds = edits.some((edit) => "hold_to" in edit && "id" in edit.hold_to);
        if (holds ? revision !== now : listOf(revision) !== listOf(now))
          return yield* new CadRequestError({ reason: "places-changed" });
        const loaded = asPlaceable(yield* bought.read({ threadId }), before.on);
        const isPiece = new Set(robot.assembly.pieces.map(({ path }) => pieceId(path)));
        const isLoaded = new Set(loaded.map(({ label }) => label));
        // Only for a name that can be one of the draft's, because the draft is rebuilt for it.
        const usesPart = edits.some(
          (edit) => edit.action === "place" && !isPiece.has(edit.part) && !isLoaded.has(edit.part),
        );
        const {
          assembly,
          revision: robotRevision,
          said: lag,
        } = usesPart ? yield* robotWith(partLagOnRobot) : { ...robot, said: null };
        const spentMs = (yield* Clock.currentTimeMillis) - startedAt;
        const bodies = usesPart
          ? yield* drawing.bodies({ threadId }).pipe(
              Effect.timeoutOrElse({
                // The tool ends at about a minute, and what was read before this is part of that.
                duration: 55_000 - spentMs,
                orElse: () =>
                  Effect.fail(
                    invalid(
                      "Your part is still being rebuilt, so what it makes cannot be placed yet. Try again later, place a copy of a part in the assembly by its id, or a bought part by its full name in `canPlace`. Nothing was changed.",
                    ),
                  ),
              }),
            )
          : [];
        const idOf = Effect.fnUntraced(function* (id: string) {
          const known = before.parts.find(({ placedId }) => placedId === id);
          if (known) return known.placedId;
          return yield* invalid(
            isPiece.has(id)
              ? `${quotedName(id)} is in Onshape already, so only the user can move or remove it there. Nothing was changed.`
              : `No placed part has the id ${quotedName(id)}. Read the assembly again. Nothing was changed.`,
          );
        });
        /** The id of what is to hold it, null for nothing. Undefined where nobody can say it yet. */
        const holderOf = Effect.fnUntraced(function* (edit: (typeof edits)[number]) {
          if (!("hold_to" in edit)) return undefined;
          const { hold_to } = edit;
          if ("nothing" in hold_to) return null;
          const target = holdTargetOf(assembly, hold_to.id);
          if (typeof target !== "string") return target.to;
          return yield* invalid(
            `${quotedName(hold_to.id)} cannot hold a new part: ${NOT_HOLDABLE[target]}. Nothing was changed.`,
          );
        });
        const wanted = yield* Effect.forEach(
          edits,
          Effect.fnUntraced(function* (edit): Effect.fn.Return<
            CadPlacingEdit,
            OrchestratorMcpFailure
          > {
            switch (edit.action) {
              case "hold":
                return {
                  _tag: "hold",
                  placedId: yield* idOf(edit.id),
                  to: (yield* holderOf(edit)) ?? null,
                };
              case "take_back":
                return { _tag: "take-back", placedId: yield* idOf(edit.id) };
              case "move":
                return { _tag: "move", placedId: yield* idOf(edit.id), place: placeOfWords(edit) };
              case "place": {
                const [one, ...others] = findPlaceable(edit.part, assembly, [...bodies, ...loaded]);
                // Names are of the robot too, whose own pieces are as new as it is.
                if (lag?.canEdit === false && (one === undefined || one.part._tag === "draft"))
                  return yield* invalid(`${lag.words} Nothing was changed.`);
                if (one === undefined)
                  return yield* invalid(
                    `There is no part ${quotedName(edit.part)} to place. cad_read_robot lists what there is in \`canPlace\` and \`parts\`. Nothing was changed.`,
                  );
                if (others.length > 0)
                  return yield* invalid(
                    `${others.length + 1} different parts are called ${quotedName(edit.part)}. Give one of them another name, or use the id of a piece in the assembly. Nothing was changed.`,
                  );
                const name = edit.name?.trim() || one.name;
                const holdTo = yield* holderOf(edit);
                return {
                  _tag: "place",
                  part: one.part,
                  name,
                  place: placeOfWords(edit),
                  ...(typeof holdTo === "string" && { holdTo }),
                };
              }
            }
          }),
        );
        const isFromPart = wanted.some(
          (edit) => edit._tag === "place" && edit.part._tag === "draft",
        );
        // What was asked about the part is about the robot from before.
        if (isFromPart && (yield* assemblies.read({ threadId })).revision !== robotRevision)
          return yield* invalid(
            "The assembly was synced just now. Try again. Nothing was changed.",
          );
        const seen = { threadId, on: before.on, revision: before.revision };
        const after = yield* placed.edit(
          { ...seen, robotAt: robot.assembly.ref.microversionId, edits: wanted },
          "agent",
        );
        const old = new Map(before.parts.map((part) => [part.placedId, part]));
        const touched = after.parts.filter((part) => old.get(part.placedId) !== part);
        const isChanged = (part: (typeof touched)[number]) =>
          !sameJson(old.get(part.placedId), part);
        return {
          // Of the robot as the agent read it, because this does not show it anew.
          revision: `${listOf(revisionOf(after, assembly))}@${revision.split("@")[1] ?? ""}`,
          placed: touched
            .filter(isChanged)
            .map(
              (part) =>
                `${quotedName(part.name)}; id ${part.placedId}; ${wordsOfPlace(part.place)}${wordsOfHold(assembly, part)}`,
            ),
          notes: [
            ...(isFromPart && lag !== null ? [lag.words] : []),
            `${after.parts.length} new part${after.parts.length === 1 ? " is" : "s are"} in the assembly now, not in Onshape. Look with cad_view_robot.`,
            ...(yield* sendingNote(threadId, after)),
          ],
        };
      }).pipe(
        Effect.catchTags({
          CadRequestError: (error) =>
            Effect.fail(
              error.reason === "no-assembly"
                ? invalid(
                    "This thread has no assembly. Only the user can open one: by pasting its Onshape link into the CAD panel of a new thread.",
                  )
                : error.reason === "not-placeable"
                  ? invalid(
                      "Nothing was changed. A part has to be from the assembly's own document or at a fixed version, a place at most 100 m away, and there is room for 1000 new parts. A part with configurations cannot be placed yet.",
                    )
                  : toFailure(error),
            ),
          CadNotAvailableError: (error) => Effect.fail(toFailure(error)),
        }),
      ),
    ),
  });
