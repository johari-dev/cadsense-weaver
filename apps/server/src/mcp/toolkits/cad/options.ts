import {
  type CadDraft,
  type CadMilestone,
  CadMilestoneId,
  type CadOperation,
  type OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import type { Proposal } from "../../../cad/mirror/Options.ts";
import {
  applyOperations,
  diffFeatures,
  workingListProblem,
} from "../../../cad/mirror/featureList.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { checkDraft } from "./check.ts";
import { invalid, toFailure } from "./failures.ts";
import { partLag } from "./partLag.ts";
import type { CadEdit, OptionsInput } from "./tools.ts";

const volumeText = (mm3: number | null) =>
  mm3 === null ? "volume unavailable" : `${Number((mm3 / 1000).toPrecision(5))} cm³`;

const lines = (items: ReadonlyArray<CadMilestone>) =>
  items.flatMap(({ milestoneId, name, option, canRestore }) => {
    if (!option) return [];
    const state = option.beforeSync
      ? "From before sync. Cannot choose."
      : option.isCurrent
        ? "In the draft."
        : canRestore
          ? ""
          : "Draft changed. Cannot choose.";
    const volume = volumeText(option.volumeMm3);
    return [
      `${option.letter}. ${name} (${milestoneId}), ${volume}. ${option.tradeoff} ${state}`.trim(),
    ];
  });

export const cadOptions = Effect.fn("CadToolkit.options")(function* (
  { revision, choose, refine, options }: OptionsInput,
  operationsFor: (
    draft: CadDraft,
    edits: ReadonlyArray<CadEdit>,
  ) => Effect.Effect<ReadonlyArray<CadOperation>, OrchestratorMcpFailure>,
) {
  const {
    thread: { threadId },
  } = yield* McpInvocationContext.McpInvocationContext;
  const mirror = yield* CadMirror.CadMirror;
  const lag = yield* partLag;
  if (lag?.canEdit === false) return yield* invalid(lag.words);
  const draft = yield* mirror.readDraft({ threadId }).pipe(Effect.mapError(toFailure));
  if (draft.revision !== revision || draft.workingFilesProblem)
    return yield* invalid("The draft changed or has unreadable edits. Check cad_read first.");
  if (draft.manifest && !draft.baseFeatures.length)
    return yield* invalid(
      "Options need an existing synced part or a new part without a destination.",
    );
  const list = yield* Stream.runHead(mirror.milestones({ threadId })).pipe(
    Effect.mapError(toFailure),
    Effect.map(Option.getOrThrow),
  );
  const choices = list.filter((one) => one.option);
  const problems: string[] = [];
  if (choose) {
    if (options || refine) return yield* invalid("Choose separately, only after the user picks.");
    const found = choices.find((one) => one.milestoneId === choose);
    if (!found?.canRestore)
      return yield* invalid(
        "This choice is unavailable. List the options again. Never overwrite newer edits.",
      );
    const saved = yield* mirror
      .chooseOption({ threadId, revision, milestoneId: found.milestoneId }, "agent")
      .pipe(
        Effect.mapError((error) =>
          error._tag === "CadRequestError" && error.reason === "invalid-edit"
            ? invalid("Wait for the user to choose in a new message.")
            : toFailure(error),
        ),
      );
    return {
      revision: saved.revision,
      choices: [],
      problems,
      status: `${found.name} is in the local draft. Nothing sent. ${lag?.words ?? ""}`.trim(),
    };
  }
  if (!options && !refine)
    return {
      revision,
      choices: lines(choices),
      problems,
      status: lag?.words ?? "Only listed. The draft is unchanged.",
    };
  if (!options || (refine ? options.length !== 1 || choices.length >= 4 : options.length < 2))
    return yield* invalid("Offer 2 to 4 options, or refine one if fewer than 4 are offered.");
  if (refine && !choices.some((one) => one.milestoneId === refine && one.canRestore))
    return yield* invalid("The option or its starting draft is no longer available.");
  const start = refine
    ? (yield* mirror
        .milestoneDraft({ threadId, milestoneId: CadMilestoneId.make(refine) })
        .pipe(Effect.mapError(toFailure))).draft
    : draft;
  const builds = yield* CadLocalRebuilds.CadLocalRebuilds;
  const measure = yield* builds.measureOption(threadId, draft).pipe(Effect.mapError(toFailure));
  const base = yield* measure(draft).pipe(Effect.mapError(toFailure));
  if ("problem" in base)
    return yield* invalid(`Options need a complete starting part. ${base.problem}`);
  const shapes = new Set([base.shape]);
  const proposals: Proposal[] = [];
  for (const { name, tradeoff, edits } of options) {
    const ops = yield* Effect.result(operationsFor(start, edits));
    if (Result.isFailure(ops)) {
      problems.push(`${name}: ${ops.failure.message}`);
      continue;
    }
    const next = applyOperations(start.workingFeatures, ops.success);
    if (Result.isFailure(next) || workingListProblem(start.baseFeatures, next.success) !== null) {
      problems.push(`${name}: invalid feature edit.`);
      continue;
    }
    const workingFeatures = next.success;
    const candidate = {
      ...start,
      workingFeatures,
      operations: diffFeatures(start.baseFeatures, workingFeatures),
    };
    const {
      problems: [issue],
    } = checkDraft(candidate);
    if (issue) {
      problems.push(`${name}: ${issue.feature}. ${issue.problem} ${issue.fix}`);
      continue;
    }
    const built = yield* measure(candidate).pipe(Effect.mapError(toFailure));
    if ("problem" in built || shapes.has(built.shape)) {
      problems.push(`${name}: ${"problem" in built ? built.problem : "No distinct shape."}`);
      continue;
    }
    shapes.add(built.shape);
    proposals.push({ workingFeatures, name, tradeoff, ...built });
  }
  if (proposals.length < (refine ? 1 : 2))
    return {
      revision,
      choices: [],
      problems,
      status: "Too few valid designs. No new options saved. Fix and retry.",
    };
  const late = yield* partLag;
  if (late?.canEdit === false) return yield* invalid(late.words);
  const saved = yield* mirror
    .offerOptions({
      threadId,
      revision,
      proposals,
      startShape: base.shape,
      ...(refine && { extend: CadMilestoneId.make(refine) }),
    })
    .pipe(
      Effect.mapError((error) =>
        refine && error._tag === "CadRequestError" && error.reason === "invalid-edit"
          ? invalid("The refinement must differ from the starting part and every existing option.")
          : toFailure(error),
      ),
    );
  return {
    revision,
    choices: lines(saved),
    problems,
    status:
      `Local previews only. Draft unchanged (${volumeText(base.volumeMm3)}). The panel shows all choices and available volumes. Reply in at most 30 words. ${refine ? "Identify the new letter and change." : "Name only your recommended letter and why."} Say what remains unchecked. Then wait. ${late?.words ?? ""}`.trim(),
  };
});
