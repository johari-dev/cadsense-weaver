import {
  CAD_PICTURE_MAX_VIEWS,
  type CadDraft,
  type CadOperation,
  CadPictureCamera,
  CadPictureView,
  NonNegativeInt,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as CadBatches from "../../../cad/batch/CadBatches.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import * as CadModels from "../../../cad/models/CadModels.ts";
import * as CadPictures from "../../../cad/pictures/CadPictures.ts";
import { latestShape } from "../../../cad/pictures/latestShape.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { changeLines } from "./describe.ts";
import { invalid, toFailure } from "./failures.ts";

const Names = Schema.Array(Schema.String).check(Schema.isMaxLength(50));
const Lines = Schema.Array(Schema.String);

export const CadViewTool = Tool.make("cad_view", {
  description:
    "See the model: a picture of the last shape Onshape built for this thread, which is the synced part or the user's checked temporary branch. Your draft edits are NOT in it until the user applies them; the picture and `notShown` say which are missing. Look before placing something on a side or a face, and after a rebuild. Parts and features go by id or part name. Drawn in perspective, so take exact positions from numbers. Drawn for you alone: the user's view does not change.",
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
          "Paint these parts, or faces these features made, blue. Default on a branch: what it changed.",
      }),
    ),
    names: Schema.optional(Schema.Boolean.annotate({ description: "Write part names on it." })),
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
 * a sync to save its model, and the first picture for the browser's install.
 */
const CALL_TIMEOUT = "55 seconds";

export const layer = McpToolAccess.toLayer(CadViewToolkit, {
  cad_view: McpToolAccess.reads(
    ({ views = DEFAULT_VIEWS, fit = [], only = [], hide = [], highlight, names = false }) =>
      Effect.gen(function* () {
        const { thread } = yield* McpInvocationContext.McpInvocationContext;
        const mirror = yield* CadMirror.CadMirror;
        const pictures = yield* CadPictures.CadPictures;
        const draft = yield* mirror
          .readDraft({ threadId: thread.threadId })
          .pipe(Effect.mapError(toFailure));
        const shape = yield* latestShape(thread.threadId, draft).pipe(Effect.mapError(toFailure));
        const { manifest } = draft;
        if (shape === null || manifest === null)
          return yield* invalid(
            [
              manifest === null
                ? "There is no shape to show: this is a new part, only on this computer, and Onshape has not built it."
                : `There is no shape to show yet: the Part Studio had no parts when it was synced ${manifest.syncedAt}, and no shape of the draft's changes is here.`,
              ...(draft.workingFilesProblem === null ? [] : [draft.workingFilesProblem]),
              ...firstOf(linesFor(draft, draft.operations)),
            ].join("\n"),
          );

        const notShown = linesFor(draft, shape.missing);
        const outdated = linesFor(draft, shape.outdated);
        const what =
          shape.source === "branch"
            ? "Onshape's temporary branch, as Onshape rebuilt and checked it"
            : `The Part Studio as Onshape built it, synced ${manifest.syncedAt}`;
        const warnings = [
          ...(notShown.length === 0
            ? []
            : [`NOT SHOWN, ${count(notShown.length, "draft change")}: ${notShown.join("; ")}`]),
          ...(outdated.length === 0
            ? []
            : [`SHOWN BUT NO LONGER IN THE DRAFT: ${outdated.join("; ")}`]),
          ...shape.doubts,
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
          deleted.length === 0 ? [] : [`Deleted in this branch: ${firstOf(deleted).join(", ")}.`];
        const toShape = (items: ReadonlyArray<string>) => items.map(shape.idInShape);
        const isPartial = only.length > 0 || hide.length > 0;
        const picture = yield* pictures
          .draw(shape.modelId, {
            views,
            fit: toShape(fit),
            only: toShape(only),
            hide: toShape(hide),
            highlight: marks.map(({ id, name }) => ({ id: shape.idInShape(id), name })),
            highlightCaption:
              highlight === undefined ? "Blue: faces this branch changed." : "Blue: highlighted.",
            names,
            caption: [
              { text: `${what}. Draft revision ${draft.revision}.`, warning: false },
              ...(warnings.length === 0 && !isPartial
                ? [{ text: "Every change in the draft is in this picture.", warning: false }]
                : warnings.map((text) => ({ text: clip(text, MAX_CAPTION), warning: true }))),
              ...removal.map((text) => ({ text: clip(text, MAX_CAPTION), warning: false })),
            ],
          })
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
          duration: CALL_TIMEOUT,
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
