import type { CadDraft, CadLocalResult, CadDrawingCoverage, ThreadId } from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import { deletionKind } from "../../../cad/local/previewBodies.ts";
import { sameJson } from "../../../cad/mirror/featureList.ts";
import { undrawnReferences } from "./check.ts";
import { inTime } from "./inTime.ts";
import { partialSize, uncertainSize } from "./sizeNotes.ts";

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

const coverageLines = (coverage: CadDrawingCoverage) =>
  // The caller caps its reply. A partial size may have no separate
  // comparison to report it before a long list of feature statuses.
  [
    ...coverage.features.filter((f) => f.unchecked),
    ...coverage.sizes.filter(partialSize),
    ...coverage.features.filter((f) => !f.unchecked),
    ...coverage.sizes.filter((size) => !partialSize(size)),
  ].flatMap((edit) => {
    const name = "featureId" in edit ? edit.name || edit.featureId : edit.name;
    if ("unchecked" in edit && edit.unchecked)
      return edit.reason ?? `“${name}” is applied here, but couldn't be checked.`;
    if (!("featureId" in edit) && partialSize(edit)) {
      const missing = edit.missingParts?.length
        ? [`Partly drawn locally: "${name}". Not drawn for "${edit.missingParts.join('", "')}".`]
        : [];
      return [...missing, ...uncertainSize(edit)];
    }
    return `${edit.drawn ? "Drawn locally" : "Not drawn locally"}: "${name}"`;
  });

/**
 * What a rebuild on this computer says, for an agent, in lines short enough to be shown whole. The
 * engine's own words about a new failure name what to change. A stop in the original part
 * does not explain why a particular edit is missing from a partial drawing.
 */
const describeRebuild = (
  draft: CadDraft,
  { features, stop, originalStop, leftOut, modelId, partly, coverage }: CadLocalResult,
): ReadonlyArray<string> => {
  const known =
    coverage && (coverage.features.length || coverage.sizes.length || coverage.looks?.length)
      ? coverage
      : undefined;
  const missingLooks = known?.looks?.filter((l) => !l.drawn).map((l) => l.name);
  const names = new Map(draft.workingFeatures.map((one) => [one.featureId, shownName(one)]));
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
    if (stop.reason === "not-supported" && stop.featureId !== null) {
      if (originalStop?.reason === "not-supported" && originalStop.featureId === stop.featureId)
        return known || partly || leftOut.length ? [] : ["No complete local drawing of this part."];
      // The partial drawing can include a feature the full rebuild stopped at.
      const edited = known?.features.find((edit) => edit.featureId === stop.featureId);
      if (edited) return edited.drawn ? [] : [`The local rebuild stopped${at}.`];
    }
    if (stop.reason === "failed" && !originalStop) return [happened];
    if (known && (partly || stop.isFinal)) return [];
    if (partly?.bodyPreview) return ["Local drawing from synced bodies."];
    return stop.isFinal
      ? [happened, "This is a local limitation. Keep the requested feature."]
      : [happened];
  };
  const troubled = features.filter(
    ({ featureId, status }) =>
      (status === "WARNING" || status === "ERROR") && featureId !== stop?.featureId,
  );
  const summary = outcome();
  if (
    !summary.length &&
    !troubled.length &&
    known?.looks?.length &&
    !known.features.length &&
    !known.sizes.length &&
    !missingLooks?.length
  )
    return [`Name or color applied locally: "${known.looks.map((l) => l.name).join('", "')}".`];
  return [
    ...summary,
    ...(missingLooks?.length
      ? [`Name or color not applied locally: "${missingLooks.join('", "')}".`]
      : []),
    ...(known ? undrawnReferences(draft, known) : []),
    // A cached Undo picture is display-only. The feature still tells us
    // that the intended part could not be checked.
    ...(known
      ? coverageLines(known)
      : draft.operations.flatMap((op) => {
          if (op._tag === "delete-feature") return [];
          const f = op.feature;
          return deletionKind(draft.baseFeatures, f) === "handwritten"
            ? [`The deletion “${shownName(f)}” couldn't be checked. The wrong part may be gone.`]
            : [];
        })),
    ...(partly && !known
      ? [
          `${partly.made.length} part${partly.made.length === 1 ? "" : "s"} built locally.`,
          ...(partly.doubtful.length || partly.missesParts
            ? [
                "Parts shown may still have their old size, and “Not drawn” refers only to the picture.",
              ]
            : []),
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

export const matchesDraft = (result: CadLocalResult, draft: CadDraft) =>
  result.draftRevision === draft.revision &&
  (!result.coverage || sameJson(result.coverage.source, draft.manifest?.source));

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
      : yield* inTime(Effect.result(rebuilds.rebuild({ threadId })), waitMs);
  if (built && Result.isFailure(built))
    return { lines: ["Saved in the draft. This computer could not draw it."], result: null };
  const timedOut = waitMs !== undefined && built === null;
  const current = built ? null : yield* rebuilds.current({ threadId });
  const result =
    built?.success ?? (timedOut && current?.rebuilding !== null ? null : current?.result);
  if (result && matchesDraft(result, draft))
    return { lines: describeRebuild(draft, result), result };
  return {
    lines: [
      waitMs === undefined && (draft.operations.length || draft.variableChanges.length)
        ? "No local result for this revision yet. Say what you saved in the draft and that you have not seen the result yet."
        : waitMs === undefined || built !== null
          ? "No local result for this revision yet."
          : "Saved in the draft. The picture follows.",
    ],
    result: null,
    timedOut,
  };
});
