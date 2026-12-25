import {
  CAD_PICTURE_MAX_VIEWS,
  type CadDraft,
  CadMillimeters,
  type CadOperation,
  CadPictureCamera,
  CadPictureView,
  NonNegativeInt,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as CadBatches from "../../../cad/batch/CadBatches.ts";
import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import * as CadModels from "../../../cad/models/CadModels.ts";
import * as CadPictures from "../../../cad/pictures/CadPictures.ts";
import { type LatestShape, latestShape } from "../../../cad/pictures/latestShape.ts";
import { localShape } from "../../../cad/pictures/localShape.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { changeLines } from "./describe.ts";
import { invalid, toFailure } from "./failures.ts";

const Names = Schema.Array(Schema.String).check(Schema.isMaxLength(50));
const Lines = Schema.Array(Schema.String);

export const CadViewTool = Tool.make("cad_view", {
  description:
    "See the model with your draft edits, at any time, also in the middle of an edit. Edits that Onshape has not built are rebuilt on this computer for the picture. If that ends early, you see how far it got, or the last shape Onshape built. The picture and the text always say which shape it is and what is missing from it. Look before placing something on a side or a face, and after an edit that changes the shape. Parts and features go by id or part name. Drawn in perspective, so take exact positions from numbers. Drawn for you alone: the user's view does not change.",
  parameters: Schema.Struct({
    views: Schema.optional(
      Schema.Array(CadPictureView)
        .check(Schema.isMinLength(1), Schema.isMaxLength(CAD_PICTURE_MAX_VIEWS))
        .annotate({
          description:
            "Up to 4, in one picture. Default: isometric, the opposite corner from below, top, front. For your own angle pass a camera, starting from one in `cameras`.",
        }),
    ),
    fit: Schema.optional(Names.annotate({ description: "Zoom in on these parts or features." })),
    only: Schema.optional(Names.annotate({ description: "Draw only these parts." })),
    hide: Schema.optional(Names.annotate({ description: "Leave out these parts." })),
    highlight: Schema.optional(
      Names.annotate({
        description:
          "Paint these parts, or faces these features made, blue. Default: what your draft changed, where that is in the picture.",
      }),
    ),
    names: Schema.optional(Schema.Boolean.annotate({ description: "Write part names on it." })),
    mark: Schema.optional(
      CadMillimeters.annotate({
        description:
          "Draw a ring around this X, Y, Z in mm in the Part Studio's coordinates, not the robot's, such as the middle of what the user circled.",
      }),
    ),
    onshape: Schema.optional(
      Schema.Boolean.annotate({
        description: "Only the last shape Onshape itself built, to compare with your draft.",
      }),
    ),
  }),
  success: Schema.Struct({
    shape: Schema.String,
    draftRevision: NonNegativeInt,
    /** Draft changes that are not in the picture. */
    notShown: Lines,
    notes: Lines,
    size: Schema.String,
    parts: Lines,
    cameras: Schema.Array(CadPictureCamera),
    screenshot: Schema.Struct({
      mimeType: Schema.Literal("image/jpeg"),
      data: Schema.String,
      width: Schema.Int,
      height: Schema.Int,
    }),
  }),
  failure: OrchestratorMcpFailure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    CadMirror.CadMirror,
    CadModels.CadModels,
    CadBatches.CadBatches,
    CadLocalRebuilds.CadLocalRebuilds,
    CadPictures.CadPictures,
  ],
})
  .annotate(Tool.Title, "Look at the CAD model")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

/** Opposite corners between them show all six sides; the others are for judging positions. */
const DEFAULT_VIEWS: ReadonlyArray<CadPictureView> = [
  "isometric",
  { azimuth: 135, elevation: -35 },
  "top",
  "front",
];

export const CadViewToolkit = Toolkit.make(CadViewTool);

const MAX_LISTED = 40;
/** In the picture itself, where a long list would leave no room for the model. */
const MAX_CAPTION = 260;
/** Cuts between characters: providers reject half an emoji. */
const clip = (text: string, max: number) =>
  text.length > max
    ? `${text
        .slice(0, max - 1)
        .replace(/[\uD800-\uDBFF]$/, "")
        .trimEnd()}…`
    : text;
const firstOf = (lines: ReadonlyArray<string>) =>
  lines.length > MAX_LISTED
    ? [...lines.slice(0, MAX_LISTED), `${lines.length - MAX_LISTED} more.`]
    : lines;
const count = (many: number, what: string) => `${many} ${what}${many === 1 ? "" : "s"}`;
const linesFor = (draft: CadDraft, operations: ReadonlyArray<CadOperation>) =>
  changeLines({ ...draft, operations }).map((line) => clip(line, 300));

/**
 * Agents' tool calls end at about 60 seconds. This covers all of a call: reading the draft can wait for
 * a sync to save its model, the shape for a rebuild, and the first picture for the browser's install.
 */
const CALL_TIMEOUT_MS = 55_000;

const TITLES = {
  synced: ({ manifest }) =>
    `The Part Studio as Onshape built it, synced ${manifest?.syncedAt ?? "never"}`,
  branch: () => "Onshape's temporary branch, as Onshape rebuilt and checked it",
  local: () => "LOCAL PREVIEW of the draft, rebuilt on this computer. ONSHAPE HAS NOT CHECKED IT",
} satisfies Record<LatestShape["source"], (draft: CadDraft) => string>;

const unlikeDraft = ({ missing, outdated }: LatestShape) => missing.length + outdated.length;

/**
 * Onshape's shape where it has all of the draft, since only that one counts. Otherwise the draft as
 * rebuilt on this computer, if that shows more of it.
 */
const shapeToShow = Effect.fn("CadView.shapeToShow")(function* (
  threadId: ThreadId,
  onlyOnshape: boolean,
) {
  const mirror = yield* CadMirror.CadMirror;
  const draft = yield* mirror.readDraft({ threadId });
  const built = yield* latestShape(threadId, draft);
  const isWhole = built === null ? draft.operations.length === 0 : unlikeDraft(built) === 0;
  if (onlyOnshape || isWhole) return { draft, shape: built, reasons: [] };
  const local = yield* localShape(threadId);
  const reasons = local.reason === null ? [] : [local.reason];
  // Somebody can edit, sync, apply or discard meanwhile, and all that is said must be about one moment.
  const now = local.draft ?? draft;
  const current = yield* latestShape(threadId, now);
  if (current !== null && unlikeDraft(current) === 0)
    return { draft: now, shape: current, reasons: [] };
  return local.shape !== null &&
    (current === null || unlikeDraft(local.shape) < unlikeDraft(current))
    ? { draft: now, shape: local.shape, reasons: [] }
    : { draft: now, shape: current, reasons };
});

export const layer = McpToolAccess.toLayer(CadViewToolkit, {
  cad_view: McpToolAccess.reads(
    ({
      views = DEFAULT_VIEWS,
      fit = [],
      only = [],
      hide = [],
      highlight,
      names = false,
      mark,
      onshape = false,
    }) =>
      Effect.gen(function* () {
        const { thread } = yield* McpInvocationContext.McpInvocationContext;
        const pictures = yield* CadPictures.CadPictures;
        const deadline = (yield* Clock.currentTimeMillis) + CALL_TIMEOUT_MS;
        const { draft, shape, reasons } = yield* shapeToShow(thread.threadId, onshape).pipe(
          Effect.mapError(toFailure),
        );
        if (shape === null)
          return yield* invalid(
            [
              draft.manifest === null
                ? "There is no shape to show yet: this is a new part, only on this computer."
                : `There is no shape to show yet: the Part Studio had no parts when it was synced ${draft.manifest.syncedAt}, or its shape could not be stored then, which a sync does again. No shape of the draft's changes is here either.`,
              ...reasons,
              ...(draft.workingFilesProblem === null ? [] : [draft.workingFilesProblem]),
              ...firstOf(linesFor(draft, draft.operations)),
            ].join("\n"),
          );

        const notShown = linesFor(draft, shape.missing);
        const outdated = linesFor(draft, shape.outdated);
        const what = TITLES[shape.source](draft);
        const isLocal = shape.source === "local";
        const warnings = [
          ...(notShown.length === 0
            ? []
            : [`NOT SHOWN, ${count(notShown.length, "draft change")}: ${notShown.join("; ")}`]),
          ...(outdated.length === 0
            ? []
            : [`SHOWN BUT NO LONGER IN THE DRAFT: ${outdated.join("; ")}`]),
          ...new Set([...shape.doubts, ...reasons]),
        ];
        // A deleted feature has no faces to mark.
        const changed = shape.included.flatMap((operation) =>
          operation._tag === "delete-feature" ? [] : [operation.feature],
        );
        const named = new Map<string, string>(
          [...draft.baseFeatures, ...changed, ...draft.workingFeatures].map((one) => [
            one.featureId,
            one.name,
          ]),
        );
        const nameOf = (item: string) => {
          const name = named.get(item);
          return name === undefined ? item : `"${clip(name, 80)}"`;
        };
        const marks = (highlight ?? changed.map(({ featureId }): string => featureId)).map(
          (id) => ({
            id,
            name: nameOf(id),
          }),
        );
        const deleted = shape.included.flatMap((operation) =>
          operation._tag === "delete-feature" ? [nameOf(operation.featureId)] : [],
        );
        const removal =
          deleted.length === 0
            ? []
            : [
                `Deleted in ${isLocal ? "the draft" : "this branch"}: ${firstOf(deleted).join(", ")}.`,
              ];
        const toShape = (items: ReadonlyArray<string>) => items.map(shape.idInShape);
        const isPartial = only.length > 0 || hide.length > 0;
        const picture = yield* pictures
          .draw(
            shape.modelId,
            {
              views,
              fit: toShape(fit),
              only: toShape(only),
              hide: toShape(hide),
              highlight: marks.map(({ id, name }) => ({ id: shape.idInShape(id), name })),
              highlightCaption:
                highlight !== undefined
                  ? "Blue: highlighted."
                  : isLocal
                    ? "Blue: faces the draft's changes made."
                    : "Blue: faces this branch changed.",
              names,
              ...(mark && { mark }),
              caption: [
                { text: `${what}. Draft revision ${draft.revision}.`, warning: isLocal },
                ...(warnings.length === 0 && !isPartial
                  ? [{ text: "Every change in the draft is in this picture.", warning: false }]
                  : warnings.map((text) => ({ text: clip(text, MAX_CAPTION), warning: true }))),
                ...removal.map((text) => ({ text: clip(text, MAX_CAPTION), warning: false })),
                ...(mark
                  ? [
                      {
                        text: `Pink ring: ${mark.join(", ")} mm. It is drawn over the model, also where the model hides that point.`,
                        warning: false,
                      },
                    ]
                  : []),
              ],
            },
            deadline,
          )
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.message,
                }),
            ),
          );

        const missingFrom = (list: ReadonlyArray<string>, items: ReadonlyArray<string>) =>
          [...new Set(items)].filter((item) => list.includes(shape.idInShape(item)));
        const asked = [...fit, ...marks.map(({ id }) => id)];
        const leftOut = missingFrom(picture.leftOut, asked);
        const unknown = missingFrom(picture.unknown, asked);
        const faceless = unknown.filter((item) => named.has(item));
        const size = picture.size.map((side) => String(side)).join(" x ");
        return {
          shape: what,
          draftRevision: draft.revision,
          notShown: firstOf(notShown),
          notes: [
            ...warnings.slice(notShown.length === 0 ? 0 : 1),
            ...removal,
            ...(picture.parts.length < picture.partsInShape
              ? [`Only ${picture.parts.length} of ${picture.partsInShape} parts are drawn.`]
              : []),
            ...missingFrom(picture.unknownParts, [...only, ...hide]).map(
              (item) =>
                `${nameOf(item)} is not a part of this shape, so \`only\`/\`hide\` ignored it.`,
            ),
            ...(leftOut.length === 0
              ? []
              : [
                  `Not drawn, so not blue or zoomed in on: ${firstOf(leftOut.map(nameOf)).join(", ")}`,
                ]),
            ...(faceless.length === 0
              ? []
              : [
                  `It is not known which faces these made in this shape, so they are not blue or zoomed in on, which does not mean they changed nothing: ${firstOf(faceless.map(nameOf)).join(", ")}`,
                ]),
            ...unknown
              .filter((item) => !named.has(item))
              .map((item) => `This shape has no part or feature ${item}, so it was ignored.`),
            ...(picture.cameras.length < views.length
              ? [
                  `Drew ${picture.cameras.length} of ${views.length} views, because this model draws slowly here. Ask for the others alone.`,
                ]
              : []),
          ],
          size: `${size} mm along X, Y, Z`,
          parts: firstOf(picture.parts.map(({ partId, name }) => `${partId} "${clip(name, 80)}"`)),
          cameras: picture.cameras,
          screenshot: {
            mimeType: "image/jpeg" as const,
            data: picture.jpeg,
            width: picture.width,
            height: picture.height,
          },
        };
      }).pipe(
        Effect.timeoutOrElse({
          duration: CALL_TIMEOUT_MS,
          orElse: () =>
            Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: new CadPictures.CadPictureError({ reason: "too-slow" }).message,
              }),
            ),
        }),
      ),
  ),
});
