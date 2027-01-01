import { CadMilestoneName, NonNegativeInt, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as CadAssemblies from "../../../cad/assembly/CadAssemblies.ts";
import * as CadPlacedParts from "../../../cad/assembly/CadPlacedParts.ts";
import * as OnshapeBridge from "../../../cad/OnshapeBridge.ts";
import * as CadBatches from "../../../cad/batch/CadBatches.ts";
import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import * as CadPartAndRobot from "../../../cad/assembly/CadPartAndRobot.ts";
import * as CadPlacedDrawing from "../../../cad/assembly/CadPlacedDrawing.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as UserWords from "./userWords.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    CadMirror.CadMirror,
    CadLocalRebuilds.CadLocalRebuilds,
    CadBatches.CadBatches,
    CadAssemblies.CadAssemblies,
    CadPlacedParts.CadPlacedParts,
    OnshapeBridge.OnshapeBridge,
    CadPlacedDrawing.CadPlacedDrawing,
    CadPartAndRobot.CadPartAndRobot,
    UserWords.UserWords,
  ],
};

const Lines = Schema.Array(Schema.String);
/** What the user wrote before the agent's context was shortened. */
const userSaid = Schema.optional(Schema.String);
const Problems = Schema.Array(
  Schema.Struct({
    featureId: Schema.String,
    feature: Schema.String,
    input: Schema.String,
    problem: Schema.String,
    fix: Schema.String,
  }),
);
const Part = Schema.optional(
  Schema.NonEmptyString.annotate({
    description: "Exact assembly part name or id from cad_read_robot. Copies share one design.",
  }),
);
const DraftRevision = Schema.Union([
  NonNegativeInt,
  Schema.String.check(Schema.isPattern(/^\d+$/)).pipe(
    Schema.decodeTo(Schema.NumberFromString),
    Schema.decodeTo(NonNegativeInt),
  ),
]);
const EditRevision = Schema.Union([DraftRevision, Schema.String]).annotate({
  description:
    "From cad_read, cad_start or cad_edit. For a shared size use the assembly revision from the message.",
});

const SEND =
  "For questions about Send, use `sent` for the user's last Send, its status, values and later draft changes. Never suggest sending again while the outcome is pending or unknown.";

const CadReadTool = Tool.make("cad_read", {
  ...shared,
  description:
    SEND +
    " For mirror, move, copy or delete, find the named feature or body and act on it directly instead of guessing from a similar variable name. To delete one part even from a multi-part import or derived feature, use `deletePart` with its cad_view id or exact unique name and Weaver makes the pick. Read the draft or pass part to inspect any editable part in the assembly directly. In a Part Studio use search for features and sizes. In an assembly use variable for shared sizes by name or description (empty string for all). Without `featureId`: its features in build order with their main sizes, variables with the Variable Studios they come from, and features that failed in Onshape at the last sync. With `featureId`: that feature's JSON and which later features use it. Page with `cursor`. CAD work needs no project files: do not look for any, and write no requirements, specs, plans or notes unless the user asks for one.",
  parameters: Schema.Struct({
    part: Part,
    variable: Schema.optional(Schema.String),
    featureId: Schema.optional(Schema.String),
    search: Schema.optional(
      Schema.String.annotate({
        description: "List only features whose name, type or id has this, and variables with it.",
      }),
    ),
    cursor: Schema.optional(NonNegativeInt),
  }),
  success: Schema.Struct({
    revision: Schema.Union([NonNegativeInt, Schema.NonEmptyString]),
    restore: Schema.optional(NonNegativeInt),
    sent: Schema.optional(Lines),
    partStudio: Schema.optional(Schema.String),
    features: Schema.optional(Lines),
    variables: Schema.optional(Lines),
    failedInOnshape: Schema.optional(Lines),
    feature: Schema.optional(Schema.Json),
    usedBy: Schema.optional(Lines),
    nextCursor: Schema.NullOr(NonNegativeInt),
    userSaid,
    warning: Schema.optional(Schema.String),
  }),
})
  .annotate(Tool.Title, "Read the CAD draft")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const CadStartTool = Tool.make("cad_start", {
  ...shared,
  description:
    "Only for a new part. Start an empty local draft with Origin, Top, Front and Right, then use cad_edit. For an existing design use cad_read with part or variable.",
  success: Schema.Struct({ revision: NonNegativeInt }),
})
  .annotate(Tool.Title, "Start a new CAD part")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const CadEdit = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("add"),
    feature: Schema.Record(Schema.String, Schema.Json).annotate({
      description:
        "Onshape feature JSON with featureId, featureType, name and parameters. Read a similar feature for the shape. Choose a new featureId; later features can refer to it.",
    }),
    afterFeatureId: Schema.optional(
      Schema.String.annotate({ description: "Default: last. `Origin` puts it first." }),
    ),
  }),
  Schema.Struct({
    action: Schema.Literal("update"),
    featureId: Schema.String,
    changes: Schema.Record(Schema.String, Schema.Json).annotate({
      description:
        'Only what changes. `parameters`, `entities`, `constraints` and `subFeatures` merge by parameterId, entityId or featureId and keep what you leave out, e.g. {"parameters":[{"parameterId":"depth","expression":"12 mm"}]}. Other values are replaced.',
    }),
  }),
  Schema.Struct({ action: Schema.Literal("delete"), featureId: Schema.String }),
  Schema.Struct({
    action: Schema.Literal("deletePart"),
    part: Schema.NonEmptyString.annotate({
      description:
        "Part id or exact unique name in the current drawing, before any mirror removal in this call.",
    }),
  }),
  Schema.Struct({
    action: Schema.Literal("set_variable"),
    table: Schema.optional(
      Schema.String.annotate({
        description: "Only to disambiguate, the shared table name or id.",
      }),
    ),
    name: Schema.String.annotate({ description: "An existing variable, such as `width`." }),
    expression: Schema.String.annotate({ description: "Such as `12 mm` or `#width / 2`." }),
  }),
  Schema.Struct({
    action: Schema.Literal("set_part"),
    featureId: Schema.String.annotate({
      description:
        "The earliest feature that made any of the part's faces, often its first extrude.",
    }),
    number: Schema.optional(
      Schema.Number.annotate({
        description:
          "Which one, if the feature makes several, as cad_check lists them. Default: the only one.",
      }),
    ),
    // Checked by the tool, because features sent along must not be lost over a name.
    name: Schema.optional(Schema.String),
    color: Schema.optional(Schema.String.annotate({ description: "Such as `#6b7075`." })),
  }),
]);

export type CadEdit = typeof CadEdit.Type;

/** The language of `steps.ts`, for agents. */
const STEPS = `Draws with short steps instead of \`edits\`, one in each line. Quicker to write, and Weaver adds the constraints and dimensions, so sizes stay changeable. Numbers are mm. People change one size later, and then the rest must still fit. So begin with a variable for each size you were given, and write every number that follows from one with it: the middle #width / 2, the inner side of a wall #width - #wall, what comes next to it #width + #gap. A bare number is only for what depends on nothing.
#width = 40                     sets a length variable, new or not. Also #rib = #width / 2 - 3
sketch s1 on Top                Top (X right, Y up, grows upwards), Front (X right, Z up, grows towards you, -Y), Right (Y right, Z up, grows to +X), or the face where an extrude ends or starts: plate.top, plate.bottom. Such a face is seen from outside: on an underside Y runs the other way, on a back or left side X does. Its outlines follow, indented:
  rect r 0,0 60 x #width        lower left corner, width x height. Or: rect r center 0,0 60 x 40
  circle c 10,20 d 8            middle, diameter. circle c 30,0 d 8 x6 around 0,0 makes six, evenly spaced
  poly p 0,0 #width,0 #width,#wall 0,30    closed, through these corners
  slot g 10,10 50,10 w 8        between the middles of its round ends
extrude plate s1 6 "Base"       a new part from the areas of s1, 6 deep. An outline inside another is a hole. After the depth: add joins the part there, cut cuts into it, both goes half each way, back the other way. extrude h s2 through cut
revolve shaft s1 around X       a full turn around the sketch's X or Y axis. Also with add or cut
fillet f1 3 plate.along         edges of a step: name.along its extrusion, name.top, name.bottom, name.all
chamfer c1 1 plate.top
name plate "Base plate"         and a color like #336699 only if the user wants one
set plate depth 12              a size of a step by its parameterId, or of an outline: set s1 r.width 50 (width, height, diameter, x, y)
change s1                       then, indented, each outline that is different now, whole, under its old name
delete f1                       exact feature id or name first, otherwise a part
delete part Side plate          part id or exact unique name in the current Part Studio
raw {"featureId": "p1", ...}    any other feature, as in \`edits\`
Each step has a name of its own, and later steps use it. "Text" at the end is what people read.`;

const ANSWER =
  "After a successful save, answer immediately unless cad_edit asks for one cad_check. Answer in one or two sentences. Say what changed, including old and new values when known. Omit variable names for shared sizes. A saved, locally drawn edit is complete. If cad_check has no local result yet, say what you saved in the draft and that you have not seen the result yet. Pass on any warning that a size may not show on every part yet. Keep the word “may”. Otherwise omit routine checks and previews. Do not wait, poll, advise delaying Send, or ask the user to check again. A missing picture or local limitation is not a failed edit. If a real problem is reported, fix it if possible or name the affected feature and explain the problem. Only the user can send the draft to main.";

const CadEditTool = Tool.make("cad_edit", {
  ...shared,
  description:
    'To undo your last answer, use its restore number with its final revision, without edits or steps. If you lost the numbers, cad_read returns them while the answer can be undone. Never reverse it by hand. Add, update or delete features in the draft, all or none. Make requested changes directly, with no plan or file. For an assembly part pass part and its cad_read revision. For a shared size in the message use set_variable directly with the assembly revision, name and new expression. It changes every part that uses it. For a local size, trace the named part to the feature and variable that drive it. If a revision is stale read again. To delete one part even from a multi-part import or derived feature, use `deletePart` with its cad_view id or exact unique name and Weaver makes the pick. If refused, follow the suggested steps. Never write deleteBodies to bypass the check. When removing a mirror, use the current drawing to name one part outside the mirror. On an unedited synced draft you can delete the final mirror and its cleanup, then that part in one save. If the user means a position in the resulting drawing, save the mirror removal first, then use cad_view to pick the part for a second save. For a hole, sketch a point on the flat face it enters, never on Top, Front or Right, because the hole starts there and cuts one way. Then add a `hole` feature on that point with startStyle SKETCH and oppositeDirection false, not a circle and a cut. Draw only points in that sketch and pick them as `qBodyType(qCreatedBy(makeId(id), EntityType.VERTEX), BodyType.POINT)`: a sketch on a face holds the outline of that face too, so without qBodyType the hole is also drilled at every corner of the part. Dimension the point from the geometry it relates to, with an existing variable where one fits, such as #width / 2. Give each part you draw a telling name with set_part in the same call, by the feature that begins it, and a color if the user wants one. The shape is saved also when a name cannot be set, which `notNamed` says. Do not change features you were not asked about, not even to add a variable. Pick geometry with queries that survive a size change: a whole sketch, `qCreatedBy(makeId("Top"), EntityType.FACE)`, the end face of an extrude that adds material as `qCapEntity(makeId(id), CapType.END, EntityType.FACE)`, or what a feature made narrowed by `qGeometry` or `qParallelEdges`. Never use qClosestTo, qContainsPoint, ids like JHC, or `makeId(id) + "..."`. You edit the draft. `rebuilt` and `parts` describe any local result available now. A box around the drawn shape can measure a round side slightly short or a turned copy longer. Ask one short question only if two equally likely meanings would change different things. ' +
    ANSWER,
  parameters: Schema.Struct({
    revision: EditRevision,
    restore: Schema.optional(
      DraftRevision.annotate({ description: "Revision before your answer, returned by cad_edit." }),
    ),
    part: Schema.optional(
      Schema.NonEmptyString.annotate({
        description:
          'Assembly part name or id. In a Part Studio with steps "delete", use a cad_view part id or exact unique name.',
      }),
    ),
    steps: Schema.optional(Schema.String.annotate({ description: STEPS })),
    edits: Schema.optional(
      Schema.Array(CadEdit).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
    ),
  }),
  success: Schema.Struct({
    revision: NonNegativeInt,
    restore: Schema.optional(NonNegativeInt),
    preview: Schema.optional(Lines),
    changes: Lines,
    problems: Problems,
    /** Left out when nobody knows what the edit came to. */
    rebuilt: Schema.optional(Lines),
    parts: Schema.optional(Lines),
    /** Names and colors that went to no part. The rest of the edit is saved. */
    notNamed: Schema.optional(Lines),
    /** New sketches that a person can hardly change by hand. */
    sketches: Schema.optional(Schema.String),
    userSaid,
    warning: Schema.optional(Schema.String),
  }),
})
  .annotate(Tool.Title, "Edit the CAD draft")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const CadCheckTool = Tool.make("cad_check", {
  ...shared,
  description:
    SEND +
    " Read the local draft changes, input problems and available rebuild results. This is a snapshot. An empty parts list can mean the drawing is unavailable. When cad_edit requests this snapshot, call once. Do not poll for a drawing or confirm an already drawn edit. " +
    ANSWER,
  success: Schema.Struct({
    revision: NonNegativeInt,
    preview: Schema.optional(Lines),
    sent: Schema.optional(Lines),
    changes: Lines,
    problems: Problems,
    rebuilt: Lines,
    parts: Lines,
    userSaid,
    notChecked: Schema.optional(Lines),
  }),
})
  .annotate(Tool.Title, "Check the CAD draft")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const CadMilestoneTool = Tool.make("cad_milestone", {
  ...shared,
  description:
    "Keep the draft as it is now under a name, for the user to look at and compare. Older versions of a draft are dropped after 50 edits; milestones never are. Save one when a stage of the design is done and checked, and before you change much of it. Not after every edit. The name says what the design has now, in at most 80 characters, such as `Housing with bearing seats`. Use a new name each time. Tell the user the name: only they can go back to it, and only until the draft is merged into main, the Part Studio changes in Onshape, or another part is opened. For a design of about five parts or more, such as a whole mechanism, show a rough version before any detail. In a few minutes, build each main part as a plain block, plate or cylinder with its real outer size, in its real place. Check it, save it, and end your turn: say in a few lines what it shows and what you assumed, and ask one short question that settles the direction. Once per design, never for fewer parts or a small change, and not if the user told you to go on to the finished design.",
  parameters: Schema.Struct({
    revision: DraftRevision,
    name: CadMilestoneName,
  }),
  success: Schema.Struct({
    saved: Schema.String,
    features: NonNegativeInt,
    warning: Schema.optional(Schema.String),
  }),
})
  .annotate(Tool.Title, "Save a CAD milestone")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const CadToolkit = Toolkit.make(
  CadStartTool,
  CadReadTool,
  CadEditTool,
  CadCheckTool,
  CadMilestoneTool,
);
