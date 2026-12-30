import {
  CAD_PICTURE_MAX_VIEWS,
  type CadDraft,
  type CadMilestone,
  CadMillimeters,
  type CadOperation,
  type CadVariableChange,
  CadPictureCamera,
  type CadPictureView,
  NonNegativeInt,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as CadPartAndRobot from "../../../cad/assembly/CadPartAndRobot.ts";
import * as CadBatches from "../../../cad/batch/CadBatches.ts";
import { isAsAnswered } from "../../../cad/batch/sameFeatureJson.ts";
import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import { warningLines } from "../../../cad/local/drawingWarnings.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import { diffFeatures, sameJson } from "../../../cad/mirror/featureList.ts";
import * as CadModels from "../../../cad/models/CadModels.ts";
import * as CadPictures from "../../../cad/pictures/CadPictures.ts";
import { type LatestShape, latestShape, refusedEdits } from "../../../cad/pictures/latestShape.ts";
import { localShape } from "../../../cad/pictures/localShape.ts";
import { milestoneName, milestoneShape } from "../../../cad/pictures/milestoneShape.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { RequestedView, resolveViews } from "./userView.ts";
import { changeLines } from "./describe.ts";
import { invalid, toFailure } from "./failures.ts";
import { matchesDraft } from "./rebuilt.ts";
import { settled } from "./settled.ts";
import { omittedNames, sizeNotes } from "./sizeNotes.ts";

const Names = Schema.Array(Schema.String).check(Schema.isMaxLength(50));
const Lines = Schema.Array(Schema.String);

export const CadViewTool = Tool.make("cad_view", {
  description:
    "See the model with your draft edits, at any time, also in the middle of an edit. Edits that Onshape has not built are rebuilt on this computer for the picture. If only some edits are drawn, the picture names the rest. If none are drawn, ask for onshape: true to see the last shape Onshape built. The picture and the text always say which shape it is and what is missing from it. Look before placing something on a side or a face. Skip this after a clean size edit unless the user asks for a view. Parts and features go by id or part name. Drawn in perspective, so take exact positions from numbers. Drawn for you alone: the user's view does not change.",
  parameters: Schema.Struct({
    views: Schema.optional(
      Schema.Array(RequestedView)
        .check(Schema.isMinLength(1), Schema.isMaxLength(CAD_PICTURE_MAX_VIEWS))
        .annotate({
          description:
            "Up to 4, in one picture. 'user' fits the model at the user's exact orientation when they sent the message. Default: isometric, the opposite corner from below, top, front. For your own angle pass a camera. `cameras` then says each one's target and distance.",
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
          "Draw a ring around this X, Y, Z in mm in the Part Studio's coordinates, not the assembly's, such as the middle of what the user circled.",
      }),
    ),
    onshape: Schema.optional(
      Schema.Boolean.annotate({
        description: "Only the last shape Onshape itself built, to compare with your draft.",
      }),
    ),
    milestone: Schema.optional(
      Schema.String.annotate({
        description:
          "Show the milestone with this name instead of the draft. Use the same views for both to see that a change moved nothing else. The notes say what changed since.",
      }),
    ),
  }),
  success: Schema.Struct({
    shape: Schema.String,
    /** Of a milestone, the draft it was. */
    draftRevision: NonNegativeInt,
    /** Changes of that draft that are not in the picture. */
    notShown: Lines,
    notes: Lines,
    size: Schema.String,
    parts: Lines,
    /** Only when one was passed, to go on from. */
    cameras: Schema.optional(Schema.Array(CadPictureCamera)),
    screenshot: Schema.Struct({
      mimeType: Schema.Literal("image/jpeg"),
      data: Schema.String,
      width: Schema.Int,
      height: Schema.Int,
    }),
  }),
  failure: OrchestratorMcpFailure,
  dependencies: [
    ThreadManagement.ThreadManagementService,
    McpInvocationContext.McpInvocationContext,
    CadMirror.CadMirror,
    CadModels.CadModels,
    CadBatches.CadBatches,
    CadLocalRebuilds.CadLocalRebuilds,
    CadPictures.CadPictures,
    CadPartAndRobot.CadPartAndRobot,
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
const linesFor = (
  draft: CadDraft,
  operations: ReadonlyArray<CadOperation>,
  variableChanges: ReadonlyArray<CadVariableChange>,
) => changeLines({ ...draft, operations, variableChanges }).map((line) => clip(line, 300));

/**
 * Agents' tool calls end at about 60 seconds. This covers all of a call: reading the draft can wait for
 * a sync to save its model, the shape for a rebuild, and the first picture for the browser's install.
 */
const CALL_TIMEOUT_MS = 55_000;

const TITLES = {
  synced: ({ manifest }) =>
    `The Part Studio as Onshape built it, synced ${manifest?.syncedAt ?? "never"}`,
  branch: () => "Onshape's temporary branch, as Onshape rebuilt and checked it",
  local: ({ revision }) => `Drawn on this computer, draft revision ${revision}.`,
} satisfies Record<LatestShape["source"], (draft: CadDraft) => string>;

/** What to draw. `draft` is what it is a shape of, and for a milestone the draft it was. */
interface Shown {
  readonly draft: CadDraft;
  readonly canCompare?: boolean;
  readonly shape: LatestShape | null;
  /** Why it is not another shape, or none. */
  readonly reasons: ReadonlyArray<string>;
  readonly milestone: {
    readonly saved: CadMilestone;
    readonly since: ReadonlyArray<string>;
  } | null;
}

const unlikeDraft = ({ missing, outdated, missingValues, outdatedValues }: LatestShape) =>
  missing.length + outdated.length + missingValues.length + outdatedValues.length;

/**
 * Use a checked shape if it covers the draft. With outstanding edits only a current
 * rebuild can show them. Looking at the older Onshape shape is an explicit choice.
 */
const shapeToShow = Effect.fn("CadView.shapeToShow")(function* (
  threadId: ThreadId,
  onlyOnshape: boolean,
) {
  const mirror = yield* CadMirror.CadMirror;
  const draft = yield* mirror.readDraft({ threadId });
  const built = yield* latestShape(threadId, draft, onlyOnshape);
  const shown = (of: CadDraft, shape: LatestShape | null, reasons: ReadonlyArray<string> = []) =>
    ({ draft: of, shape, reasons, milestone: null }) satisfies Shown;
  const isWhole =
    built === null
      ? draft.operations.length + draft.variableChanges.length === 0
      : unlikeDraft(built) === 0;
  if (onlyOnshape || isWhole) return shown(draft, built);
  const local = yield* localShape(threadId, draft);
  const reasons = local.reason === null ? [] : [local.reason];
  // Somebody can edit, sync, apply or discard meanwhile, and all that is said must be about one moment.
  const now = local.draft ?? (yield* mirror.readDraft({ threadId }));
  const current = yield* latestShape(threadId, now);
  if (current !== null && unlikeDraft(current) === 0) return shown(now, current);
  if (local.shape) return shown(now, local.shape);
  return { ...shown(now, null, reasons), canCompare: current !== null };
});

/** What turned `before`, a milestone's draft, into `now`. Both are from the same sync. */
const linesSince = (before: CadDraft, now: CadDraft) => {
  const { workingFeatures: baseFeatures } = before;
  const valueIn = (draft: CadDraft, elementId: string, name: string) =>
    draft.variableChanges.find((one) => one.elementId === elementId && one.name === name)
      ?.expression;
  const variableStudios = now.variableStudios.map((studio) => ({
    ...studio,
    variables: studio.variables.map((one) => ({
      ...one,
      expression: valueIn(before, studio.elementId, one.name) ?? one.expression,
    })),
  }));
  const values = now.variableStudios.flatMap(({ elementId, variables }) =>
    variables.flatMap(({ name, expression: synced }) => {
      const expression = valueIn(now, elementId, name) ?? synced;
      return expression === (valueIn(before, elementId, name) ?? synced)
        ? []
        : [{ elementId, name, expression }];
    }),
  );
  const idsOf = (list: CadDraft["workingFeatures"], others: CadDraft["workingFeatures"]) =>
    list.map((one) => one.featureId).filter((id) => others.some((one) => one.featureId === id));
  const isReordered = !sameJson(
    idsOf(baseFeatures, now.workingFeatures),
    idsOf(now.workingFeatures, baseFeatures),
  );
  return [
    ...linesFor(
      { ...now, baseFeatures, variableStudios },
      // Between two drafts, a pick that lost its ids was cleared.
      diffFeatures(baseFeatures, now.workingFeatures, (one, other) => !isAsAnswered(one, other)),
      values,
    ),
    ...(isReordered ? ["Put features in another order"] : []),
  ];
};

const milestoneToShow = Effect.fn("CadView.milestoneToShow")(function* (
  threadId: ThreadId,
  name: string,
) {
  const { milestone: saved, draft, now, shape, reason } = yield* milestoneShape(threadId, name);
  const changes = shape === null ? [] : linesSince(draft, now);
  const since =
    changes.length === 0
      ? `The draft, now at revision ${now.revision}, has the same features and sizes.`
      : `Changed in the draft since, up to revision ${now.revision}: ${firstOf(changes).join("; ")}`;
  return {
    draft,
    shape,
    reasons: reason === null ? [] : [reason],
    milestone: { saved, since: [since, ...refusedEdits(now)] },
  } satisfies Shown;
});

export const layer = McpToolAccess.toLayer(CadViewToolkit, {
  cad_view: McpToolAccess.reads(
    ({
      views: requested = DEFAULT_VIEWS,
      fit = [],
      only = [],
      hide = [],
      highlight,
      names = false,
      mark,
      onshape = false,
      milestone: wanted,
    }) =>
      Effect.gen(function* () {
        if (onshape && wanted !== undefined)
          return yield* invalid("Ask for `onshape` or for a `milestone`, not for both.");
        const { thread } = yield* McpInvocationContext.McpInvocationContext;
        const { views, directions } = yield* resolveViews(requested);
        const pictures = yield* CadPictures.CadPictures;
        const deadline = (yield* Clock.currentTimeMillis) + CALL_TIMEOUT_MS;
        const { threadId } = thread;
        // Asked for in the same moment as an edit, the picture is meant to show what came of it.
        const { early, lag } = yield* settled;
        const { draft, shape, reasons, milestone, canCompare }: Shown =
          wanted === undefined
            ? yield* shapeToShow(threadId, onshape).pipe(Effect.mapError(toFailure))
            : yield* milestoneToShow(threadId, wanted).pipe(
                Effect.mapError((error) =>
                  error._tag === "MilestoneNotFound" ? invalid(error.message) : toFailure(error),
                ),
              );
        if (shape === null && milestone !== null)
          return yield* invalid(
            [
              `There is no shape to show of the milestone "${milestoneName(milestone.saved)}".`,
              ...reasons,
            ].join("\n"),
          );
        if (shape === null && canCompare) {
          return yield* invalid(
            [
              "These changes cannot be shown yet. Ask for `onshape: true` to see the last shape Onshape built.",
              ...reasons,
              ...firstOf(linesFor(draft, draft.operations, draft.variableChanges)),
            ].join("\n"),
          );
        }
        if (shape === null) {
          const models = yield* CadModels.CadModels;
          const { partsWithoutShape } = yield* models
            .shapesOf(threadId, draft.manifest?.source ?? null)
            .pipe(Effect.mapError(toFailure));
          return yield* invalid(
            [
              draft.manifest === null
                ? "There is no shape to show yet: this is a new part, only on this computer."
                : partsWithoutShape > 0
                  ? `Onshape lists ${count(partsWithoutShape, "part")} in this Part Studio and gave no shape for ${partsWithoutShape === 1 ? "it" : "any of them"} when it was synced ${draft.manifest.syncedAt}. They are there, only not on screen. A sync asks again, and only the user can do that, in the CAD panel.`
                  : `There is no shape to show yet: the Part Studio had no parts when it was synced ${draft.manifest.syncedAt}, or its shape could not be stored then, which a sync does again. No shape of the draft's changes is here either.`,
              ...(early === null ? [] : [early]),
              ...reasons,
              ...(draft.workingFilesProblem === null ? [] : [draft.workingFilesProblem]),
              ...firstOf(linesFor(draft, draft.operations, draft.variableChanges)),
            ].join("\n"),
          );
        }

        const notShown = linesFor(draft, shape.missing, shape.missingValues);
        const outdated = linesFor(draft, shape.outdated, shape.outdatedValues);
        const localDraft = shape.source === "local" && milestone === null;
        const missing =
          localDraft && notShown.length > 0 ? `Not in this picture: ${notShown.join("; ")}` : null;
        const what =
          milestone === null
            ? shape.retainedRevision === undefined
              ? TITLES[shape.source](draft)
              : `Kept the drawing of revision ${shape.retainedRevision}. The draft is now at revision ${draft.revision}.`
            : `MILESTONE "${milestoneName(milestone.saved)}", saved ${milestone.saved.savedAt}, not the draft as it is now. Rebuilt on this computer. ONSHAPE HAS NOT CHECKED IT`;
        const isLocal = shape.source === "local";
        // Coverage puts the plate first. Its thickness is visible but unchecked,
        // so only the other parts belong in the "may not show" list for this size.
        const thicknessWarnings: string[] = [];
        const partialSizes = (shape.partialSizes ?? []).map((size) => {
          if (!size.reason || !size.uncertainParts?.[0]?.endsWith(" (unchecked thickness)"))
            return size;
          thicknessWarnings.push(size.reason);
          return { ...size, uncertainParts: size.uncertainParts.slice(1) };
        });
        const whole = milestone === null ? "draft" : "milestone";
        const warnings = [
          ...(notShown.length === 0
            ? []
            : [`NOT SHOWN, ${count(notShown.length, `${whole} change`)}: ${notShown.join("; ")}`]),
          ...(outdated.length === 0
            ? []
            : [`SHOWN BUT NO LONGER IN THE DRAFT: ${outdated.join("; ")}`]),
          ...(early === null ? [] : [early]),
          ...(lag === null ? [] : [lag.words]),
          ...new Set([...thicknessWarnings, ...shape.doubts, ...reasons]),
        ];
        // Against a milestone, what matters is what changed since, which the notes say.
        const included = milestone === null ? shape.included : [];
        // Removing a body leaves no faces to mark on the remaining parts.
        const changed = included.flatMap((operation) => {
          if (operation._tag === "delete-feature") return [];
          const { feature } = operation;
          return feature.suppressed ||
            (!feature.namespace && feature.featureType === "deleteBodies")
            ? []
            : [feature];
        });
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
        const deleted = included.flatMap((operation) =>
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
                ...(missing ? [{ text: clip(missing, MAX_CAPTION), warning: true }] : []),
                localDraft
                  ? { text: what, warning: false }
                  : { text: `${what}. Draft revision ${draft.revision}.`, warning: isLocal },
                ...directions.map((text) => ({ text, warning: false })),
                ...(partialSizes.length
                  ? [
                      {
                        text: clip(
                          "Partly drawn: " + partialSizes.map((size) => "#" + size.name).join(", "),
                          MAX_CAPTION,
                        ),
                        warning: true,
                      },
                    ]
                  : []),
                ...(warnings.length === 0 && !isPartial && !localDraft
                  ? [{ text: `Every change in the ${whole} is in this picture.`, warning: false }]
                  : warnings
                      .slice(missing ? 1 : 0)
                      .map((text) => ({ text: clip(text, MAX_CAPTION), warning: true }))),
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

        // A hidden part may still be in the file. Read its complete list
        // before the final checks for a replaced or withdrawn drawing.
        const fullParts =
          picture.parts.length === picture.partsInShape
            ? picture.parts
            : partialSizes.length
              ? yield* (yield* CadLocalRebuilds.CadLocalRebuilds).partsOfDrawing(
                  threadId,
                  shape.modelId,
                )
              : null;

        const checked =
          localDraft && !onshape
            ? (yield* (yield* CadLocalRebuilds.CadLocalRebuilds).current({ threadId })).result
            : null;

        // The renderer may have waited behind another drawing or a large model.
        if ((!onshape && !milestone) || shape.branch) {
          const mirror = yield* CadMirror.CadMirror;
          const now = yield* mirror.readDraft({ threadId }).pipe(Effect.mapError(toFailure));
          if (
            now.revision !== draft.revision ||
            !sameJson(now.manifest?.source ?? null, draft.manifest?.source ?? null)
          )
            return yield* invalid(
              "The draft was edited while the picture was drawn. Look again to see it.",
            );
          // Discard or a new check can replace the branch without editing the draft.
          if (shape.branch) {
            const current = yield* latestShape(threadId, now, onshape).pipe(
              Effect.mapError(toFailure),
            );
            if (
              current?.source !== "branch" ||
              current.modelId !== shape.modelId ||
              !sameJson(current.branch, shape.branch)
            )
              return yield* invalid(
                "The checked branch changed while drawing. Look again to see the current shape.",
              );
          }
        }

        if (shape.isWithdrawn && (yield* shape.isWithdrawn))
          return yield* invalid(
            "The local drawing was replaced, withdrawn or became unavailable. Look again for a new drawing.",
          );

        const missingFrom = (list: ReadonlyArray<string>, items: ReadonlyArray<string>) =>
          [...new Set(items)].filter((item) => list.includes(shape.idInShape(item)));
        const asked = [...fit, ...marks.map(({ id }) => id)];
        const leftOut = missingFrom(picture.leftOut, asked);
        const unknown = missingFrom(picture.unknown, asked);
        const faceless = unknown.filter((item) => named.has(item));
        const size = picture.size.map((side) => String(side)).join(" x ");
        const omitted =
          partialSizes.length && fullParts
            ? omittedNames(
                partialSizes.flatMap((size) => size.missingParts ?? []),
                new Set(fullParts.map((part) => part.name)),
              )
            : [];
        return {
          shape: missing ? `${missing}\n${what}` : what,
          draftRevision: draft.revision,
          notShown: firstOf(notShown),
          notes: [
            ...(checked &&
            matchesDraft(checked, draft) &&
            (checked.partly?.modelId ?? checked.modelId) === shape.modelId
              ? warningLines(checked, "view")
              : []),
            ...directions,
            ...(milestone?.since ?? []),
            ...sizeNotes(partialSizes, new Set(omitted)),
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
          ...(views !== DEFAULT_VIEWS &&
            views.some((view) => typeof view !== "string") && { cameras: picture.cameras }),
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
