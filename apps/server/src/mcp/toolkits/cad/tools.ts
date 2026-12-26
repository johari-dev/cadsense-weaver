import {
  CadMilestoneName,
  NonNegativeInt,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as CadBatches from "../../../cad/batch/CadBatches.ts";
import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import * as CadPartAndRobot from "../../../cad/assembly/CadPartAndRobot.ts";
import * as CadPlacedDrawing from "../../../cad/assembly/CadPlacedDrawing.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    CadMirror.CadMirror,
    CadLocalRebuilds.CadLocalRebuilds,
    CadBatches.CadBatches,
    CadPlacedDrawing.CadPlacedDrawing,
    CadPartAndRobot.CadPartAndRobot,
  ],
};

const Lines = Schema.Array(Schema.String);
const Problems = Schema.Array(
  Schema.Struct({
    featureId: Schema.String,
    feature: Schema.String,
    input: Schema.String,
    problem: Schema.String,
    fix: Schema.String,
  }),
);
const Revision = NonNegativeInt.annotate({
  description: "From your last cad_start, cad_read or cad_edit.",
});

const CadReadTool = Tool.make("cad_read", {
  ...shared,
  description:
    "Read this thread's draft copy of an Onshape Part Studio. For alternative ways to change a single solid part, offer cad_options before editing. Without `featureId`: its features in build order with their main sizes, variables with the Variable Studios they come from, and features that failed in Onshape at the last sync. With `featureId`: that feature's JSON and which later features use it. Page with `cursor`. For CAD-only inspections do not read or write project files. For design work, when file access is allowed, preserve requirements across context changes. Keep what the user requires of the design (directions, speeds, sizes, space to keep free) in CAD-REQUIREMENTS.md in your working folder, under this Part Studio's name and in their words. Add to it as soon as they say it, tell them it is there to correct, and read it before planning or changing the design.",
  parameters: Schema.Struct({
    featureId: Schema.optional(Schema.String),
    search: Schema.optional(
      Schema.String.annotate({
        description: "List only features whose name, type or id has this, and variables with it.",
      }),
    ),
    cursor: Schema.optional(NonNegativeInt),
  }),
  success: Schema.Struct({
    revision: NonNegativeInt,
    partStudio: Schema.optional(Schema.String),
    features: Schema.optional(Lines),
    variables: Schema.optional(Lines),
    failedInOnshape: Schema.optional(Lines),
    feature: Schema.optional(Schema.Json),
    usedBy: Schema.optional(Lines),
    nextCursor: Schema.NullOr(NonNegativeInt),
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
    "Start an empty part on this computer, in a thread that has none. Only when the user asked for a new part: if they may mean one that exists, ask for its Onshape link, which only they can open. It has nothing but Origin, Top, Front and Right. Build it with cad_edit. Onshape does not know it until the user sends it to an empty Part Studio of theirs, with Send to Onshape in the CAD panel. If a robot is open, that is one they add to the robot's own document, and what you placed on the robot goes with it.",
  success: Schema.Struct({ revision: NonNegativeInt }),
})
  .annotate(Tool.Title, "Start a new CAD part")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const FeatureEdit = Schema.Union([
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
]);

const CadEdit = Schema.Union([
  ...FeatureEdit.members,
  Schema.Struct({
    action: Schema.Literal("set_variable"),
    table: Schema.String.annotate({
      description: "The Variable Studio's name, or its id where two have the same name.",
    }),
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

const OptionsInput = Schema.Struct({
  revision: Revision,
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: TrimmedNonEmptyString.check(Schema.isMaxLength(24)),
        tradeoff: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
        edits: Schema.Array(FeatureEdit).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  ),
  refine: Schema.optional(TrimmedNonEmptyString),
  choose: Schema.optional(TrimmedNonEmptyString),
});
export type OptionsInput = typeof OptionsInput.Type;

const CadOptionsTool = Tool.make("cad_options", {
  ...shared,
  description:
    "For alternative designs of ONE solid part, synced or started here. When asked for options, use this instead of cad_edit. Tell the user how many extra local builds and that they cost time and usage. For a precise change use cad_edit. Offer 2–4 distinct options, each with a one-to-three-word name, a tradeoff under 80 characters (one gain and one cost, no unverified performance claims), and cad_edit feature edits from the SAME current draft. A new offer replaces the previous set. The panel shows the complete builds, tradeoffs and available volumes. Never estimate or rank an unmeasured option by volume. Reply in two short sentences (30 words total). Recommend one letter with a reason, then state what is unchecked. Do not recap the panel or list the others unless asked. Revision alone lists choices. To mix or revise before picking, set refine to an option id and supply one new option with edits relative to it (up to four total). Only after the user explicitly picks in a LATER message, pass choose with the returned id alone and the current revision. Never assume which is on screen. For none, leave the draft alone. Only the user can send to Onshape.",
  parameters: OptionsInput,
  success: Schema.Struct({
    revision: NonNegativeInt,
    choices: Lines,
    problems: Lines,
    status: Schema.String,
  }),
})
  .annotate(Tool.Title, "Compare CAD options")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const CadEditTool = Tool.make("cad_edit", {
  ...shared,
  description:
    'Add, update or delete features in the draft, all or none. The user edits the same draft, so an old `revision` is refused: read again. If a size is a variable such as #width, edit the variable\'s feature, or use set_variable if cad_read lists it in a Variable Studio. That also changes the other Part Studios that use it, so do it only when the user wants that, and tell them which ones. For a hole, sketch a point on the flat face it enters, never on Top, Front or Right, because the hole starts there and cuts one way. Then add a `hole` feature on that point with startStyle SKETCH and oppositeDirection false, not a circle and a cut. Draw only points in that sketch and pick them as `qBodyType(qCreatedBy(makeId(id), EntityType.VERTEX), BodyType.POINT)`: a sketch on a face holds the outline of that face too, so without qBodyType the hole is also drilled at every corner of the part. Dimension the point from the geometry it relates to, with an existing variable where one fits, such as #width / 2. Give each part you draw a telling name with set_part in the same call, by the feature that begins it, and a color if the user wants one. The shape is saved also when a name cannot be set, which `notNamed` says. Do not change features you were not asked about, not even to add a variable. Pick geometry with queries that survive a size change: a whole sketch, `qCreatedBy(makeId("Top"), EntityType.FACE)`, the end face of an extrude that adds material as `qCapEntity(makeId(id), CapType.END, EntityType.FACE)`, or what a feature made narrowed by `qGeometry` or `qParallelEdges`. Never use qClosestTo, qContainsPoint, ids like JHC, or `makeId(id) + "..."`. Only the draft changes: nothing is sent to Onshape, and only the user can send it with Send to Onshape in the CAD panel. Use cad_check to rebuild it on this computer.',
  parameters: Schema.Struct({
    revision: Revision,
    edits: Schema.Array(CadEdit).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
  }),
  success: Schema.Struct({
    revision: NonNegativeInt,
    changes: Lines,
    problems: Problems,
    /** Names and colors that went to no part, with the parts there are. The rest of the edit is saved. */
    notNamed: Schema.optional(Lines),
    parts: Schema.optional(Lines),
    /** New sketches that a person can hardly change by hand. */
    sketches: Schema.optional(Schema.String),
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
    "Check the draft without Onshape: required inputs, expressions, references, features that use a deleted one, sketch dimensions that point the wrong way, `rebuilt`: how a rebuild on this computer went, and where it stopped, and `parts`: what came out, and names that go to no part. `sent` says whether Onshape built the same shape of what the user sent last, and where it differs. Run it after each step of your work and fix what it finds. This computer cannot build everything Onshape can, and only Onshape decides, after the user sends it. When you are done, summarize the changes, say what was not rebuilt here, and say the user can click Send to Onshape in the CAD panel. Only the user can send, so never say a change was sent, or that Onshape rebuilt it.",
  success: Schema.Struct({
    revision: NonNegativeInt,
    changes: Lines,
    problems: Problems,
    rebuilt: Lines,
    /** Absent when nothing that was sent waits for a merge. */
    sent: Schema.optional(Lines),
    parts: Lines,
    notChecked: Lines,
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
    "Keep the draft as it is now under a name, for the user to look at and compare. Older versions of a draft are dropped after 50 edits; milestones never are. Save one when a stage of the design is done and checked, and before you change much of it. Not after every edit. The name says what the design has now, in at most 80 characters, such as `Frame with motor mounts`. Use a new name each time. Tell the user the name: only they can go back to it, and only until the draft is merged into main, the Part Studio changes in Onshape, or another part is opened. For a design of about five parts or more, such as a whole mechanism, show a rough version before any detail. In a few minutes, build each main part as a plain block, plate or cylinder with its real outer size, in its real place. Check it, save it, and end your turn: say in a few lines what it shows and what you assumed, and ask one short question that settles the direction. Once per design, never for fewer parts or a small change, and not if the user told you to go on to the finished design.",
  parameters: Schema.Struct({
    revision: Revision,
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
  CadOptionsTool,
  CadMilestoneTool,
);
