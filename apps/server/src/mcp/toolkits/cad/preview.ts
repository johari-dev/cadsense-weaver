import type { CadDraftPreview, CadLocalResult, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as CadBatches from "../../../cad/batch/CadBatches.ts";

const waiting = (state: CadDraftPreview) =>
  state._tag === "building" || (state._tag === "ready" && state.checking);
const again =
  "Onshape has not finished checking the preview. Use cad_check again before answering.";

const failed = (state: Extract<CadDraftPreview, { _tag: "failed" }>, earlier = false) => {
  const where = state.studio ? ` in "${state.studio}"` : "";
  const problems = state.problems.filter(
    (p) => !p.brokenBefore && (p.status === "ERROR" || p.status === "UNKNOWN"),
  );
  return [
    `Onshape could not build draft revision ${state.draftRevision}${where}${earlier ? " before this edit" : ""}.`,
    earlier
      ? "Run cad_check on the new draft to verify the fix."
      : "Fix the cause yourself, then run cad_check again.",
    ...problems
      .slice(0, 12)
      .map(({ name, featureId, parameterId, reason }) =>
        `"${name}" (${featureId})${parameterId ? " input " + parameterId : ""}: ${reason ?? "No reason given."}`.slice(
          0,
          500,
        ),
      ),
  ];
};

/** The panel owns the branch. Even a complete local result cannot overrule a refusal. */
export const checkPreview = Effect.fn("CadToolkit.checkPreview")(function* (
  threadId: ThreadId,
  revision: number,
  local: CadLocalResult | null,
  waitMs: number,
) {
  const batches = yield* CadBatches.CadBatches;
  let started = false;
  const answer = yield* batches.previewStatus({ threadId }, local).pipe(
    Stream.filter((state) => {
      if (!state || state.draftRevision !== revision || !waiting(state)) return true;
      started = true;
      return false;
    }),
    Stream.runHead,
    Effect.map(Option.getOrNull),
    Effect.timeoutOrElse({
      duration: Math.max(0, waitMs),
      orElse: () => Effect.succeed("timeout" as const),
    }),
  );
  if (answer === "timeout" || answer?._tag === "building") return [again];
  if (!answer || answer.draftRevision !== revision)
    return started
      ? ["The preview stopped before verification. Check the current draft again."]
      : [];
  if (answer._tag === "failed") return failed(answer);
  if (answer._tag === "ready")
    return [
      "Onshape rebuilt this draft on the temporary preview branch. Only the user can send it to main.",
    ];
  return [
    `The Onshape preview is unavailable (${answer.reason}). The local rebuild alone cannot confirm it.`,
  ];
});

/** Other tools report a refusal immediately, without waiting for an unfinished check. */
export const previewNotice = Effect.fn("CadToolkit.previewNotice")(function* (
  batches: CadBatches.CadBatches["Service"],
  threadId: ThreadId,
  beforeEdit?: number,
) {
  const state = yield* batches
    .previewStatus({ threadId })
    .pipe(
      Stream.runHead,
      Effect.map(Option.getOrNull),
      Effect.timeoutOrElse({ duration: "500 millis", orElse: () => Effect.succeed(null) }),
    );
  if (beforeEdit !== undefined)
    return state?._tag === "failed" && state.draftRevision === beforeEdit
      ? failed(state, true)
      : [];
  if (state?._tag === "failed") return failed(state);
  return [];
});
