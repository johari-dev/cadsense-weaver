import type { CadDraft, CadLocalResult, CadDrawingCoverage, ThreadId } from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import * as Effect from "effect/Effect";

import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import { sameJson } from "../../../cad/mirror/featureList.ts";
import { inTime } from "./inTime.ts";

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

const coverageLines = (coverage: CadDrawingCoverage) =>
  [...coverage.features, ...coverage.sizes].map((edit) => {
    const name = "featureId" in edit ? edit.name || edit.featureId : edit.name;
    return `${edit.drawn ? "Drawn locally" : "Not drawn locally"}: "${name}"${edit.reason ? ". " + edit.reason : ""}`;
  });

/**
 * What a rebuild on this computer says, for an agent, in lines short enough to be shown whole. The
 * engine's own words about a stop are kept: they name what to change. A stop is never called the
 * draft's mistake, because it can be the engine's.
 */
const describeRebuild = (
  { workingFeatures }: Pick<CadDraft, "workingFeatures">,
  { features, stop, leftOut, modelId, partly, coverage }: CadLocalResult,
): ReadonlyArray<string> => {
  const known =
    coverage && (coverage.features.length || coverage.sizes.length) ? coverage : undefined;
  const names = new Map(workingFeatures.map((one) => [one.featureId, shownName(one)]));
  const nameOf = (featureId: CadLocalResult["features"][number]["featureId"]) =>
    `"${names.get(featureId) ?? "?"}" (${featureId})`;
  const at = stop?.featureId ? ` at ${nameOf(stop.featureId)}` : "";
  const outcome = (): ReadonlyArray<string> => {
    if (stop === null) {
      return modelId !== null || features.length === 0
        ? ["The whole draft was rebuilt on this computer."]
        : ["The whole draft was rebuilt on this computer, but it makes no solid yet."];
    }
    const verb =
      stop.reason === "failed" ? "failed" : stop.reason === "not-supported" ? "stopped" : "ended";
    const happened =
      stop.reason === "differs-from-onshape" || stop.reason === "not-compared"
        ? sentence(stop.message)
        : `The rebuild on this computer ${verb}${at}: ${sentence(stop.message)}`;
    if (partly?.bodyPreview) return ["Local drawing from synced bodies."];
    return stop.isFinal
      ? [happened, "This is a local limitation. Keep the requested feature."]
      : [happened];
  };
  const troubled = features.filter(
    ({ featureId, status }) =>
      (status === "WARNING" || status === "ERROR") && featureId !== stop?.featureId,
  );
  return [
    ...outcome(),
    ...(known ? coverageLines(known) : []),
    ...(partly && !known
      ? [
          `${partly.made.length} part${partly.made.length === 1 ? "" : "s"} built locally, ${partly.doubtful.length} may retain the synced shape.${partly.missesParts ? " Some parts are missing." : ""}`,
        ]
      : []),
    ...troubled.map(
      ({ featureId, status, message }) =>
        `${nameOf(featureId)}: ${status === "ERROR" ? "fails, as it did in Onshape at the last sync" : "warning"}${message === null ? "" : `, ${message}`}.`,
    ),
    ...(known
      ? []
      : (partly?.leftOut ?? leftOut).map(
          ({ name, change }) => `Not rebuilt locally: "${name}" (${change}).`,
        )),
  ];
};

/** A check only samples the local state. An edit starts the build and can leave it running. */
export const rebuildDraft = Effect.fn("CadToolkit.rebuildDraft")(function* (
  threadId: ThreadId,
  draft: CadDraft,
  waitMs?: number,
) {
  const rebuilds = yield* CadLocalRebuilds.CadLocalRebuilds;
  const built =
    waitMs === undefined
      ? null
      : yield* inTime(
          rebuilds.rebuild({ threadId }).pipe(Effect.orElseSucceed(() => null)),
          waitMs,
        );
  const state = built ? null : yield* rebuilds.current({ threadId });
  const result = built ?? state?.result;
  if (
    result?.draftRevision === draft.revision &&
    (!result.coverage || sameJson(result.coverage.source, draft.manifest?.source))
  )
    return { lines: describeRebuild(draft, result), result };
  const estimate = state?.estimate;
  if (
    estimate?.draftRevision === draft.revision &&
    estimate.coverage &&
    sameJson(estimate.source, draft.manifest?.source) &&
    sameJson(estimate.coverage.source, estimate.source) &&
    (estimate.coverage.features.length || estimate.coverage.sizes.length)
  )
    return { lines: coverageLines(estimate.coverage), result: null };
  return {
    lines: [
      waitMs === undefined
        ? "No local result for this revision yet."
        : "Saved in the draft. The picture follows.",
    ],
    result: null,
  };
});
