import { NonNegativeInt, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as CadDrives from "../../../cad/mechanism/CadDrives.ts";
import { CheckInput, DriveCheck, checkDrive } from "../../../cad/mechanism/check.ts";
import { Proposal, Study } from "../../../cad/mechanism/study.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { invalid, toFailure } from "./failures.ts";

const shared = {
  success: Study,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [McpInvocationContext.McpInvocationContext, CadDrives.CadDrives],
};
const ReadDrive = Tool.make("cad_read_drive", {
  ...shared,
  description:
    "Read this robot's local drive study and revision. Read again after a context change. Reinspect review.reinspect groups on the current robot. For a CAD-only request use the open robot and CAD tools only, without reading or writing project files. Follow local.nextCursor with localCursor to see all local parts. Use cad_read_robot with their IDs for positions.",
  parameters: Schema.Struct({ localCursor: Schema.optionalKey(NonNegativeInt) }),
})
  .annotate(Tool.Title, "Read the drive study")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const ProposeDrive = Tool.make("cad_propose_drive", {
  ...shared,
  dependencies: [...shared.dependencies, ThreadManagementService.ThreadManagementService],
  description:
    "Save or correct a complete proposal for what drives the open robot, including locally placed parts. Inspect cad_read_robot and cad_view_robot first. Name moving groups and connect each to its input. Ratios are output per input. Use absolute slide travel and shaft rotation with carriers held still. Omit unknown fields and list gaps in omissions. This saves a proposal only and never edits CAD. Report guesses as guesses. Distances are estimated, including derived travel. Name the parts compared beside every CAD stop estimate or omit it. Cite other sources directly.",
  parameters: Schema.Struct({
    revision: Schema.String.annotate({ description: "From cad_read_drive." }),
    proposal: Proposal,
  }),
})
  .annotate(Tool.Title, "Propose a drive study")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const CheckDrive = Tool.make("cad_check_drive", {
  ...shared,
  description:
    "Trace one moving group from the latest study. Use the revision from cad_read_drive or cad_propose_drive. Check direction and ratios even with gaps. Give a sourced motor mode for a nominal speed ceiling and an optional speed goal for a load check. Leave unknowns out. Hypotheses are never measurements. An empty ruledOut list does not establish feasibility. No ball flight, contact or travel verification. Say estimated beside every stop or stroke and cite its source. For CAD distances name the compared parts or omit the estimate.",
  parameters: CheckInput,
  success: DriveCheck,
})
  .annotate(Tool.Title, "Check a drive path")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const CadDriveToolkit = Toolkit.make(ReadDrive, ProposeDrive, CheckDrive);

const study = Effect.fn("cad.drive")(
  function* (
    input:
      | { readonly revision: string; readonly proposal: Proposal }
      | { readonly localCursor?: number },
  ) {
    const {
      thread: { threadId },
    } = yield* McpInvocationContext.McpInvocationContext;
    const drives = yield* CadDrives.CadDrives;
    return yield* "proposal" in input
      ? drives.propose({ threadId, ...input })
      : drives.read({ threadId, ...input });
  },
  Effect.mapError((error) =>
    error._tag === "DriveError" ? invalid(error.message) : toFailure(error),
  ),
);

export const layer = McpToolAccess.toLayer(CadDriveToolkit, {
  cad_check_drive: McpToolAccess.reads((input) =>
    study({}).pipe(
      Effect.flatMap((current) =>
        checkDrive(current, input).pipe(Effect.mapError((error) => invalid(error.message))),
      ),
    ),
  ),
  cad_read_drive: McpToolAccess.reads((input) => study(input)),
  cad_propose_drive: McpToolAccess.actsAsCaller((input) => study(input)),
});
