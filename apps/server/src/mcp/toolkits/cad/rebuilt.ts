import type {
  CadDraft,
  CadLocalError,
  CadLocalResult,
  CadLocalStop,
  ThreadId,
} from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

const ADVICE = {
  failed: [
    "Look for the cause in this feature and what it refers to. If you find none, it can be a limit of this computer: tell the user.",
  ],
  "not-supported": [
    "First look for a cause you can fix: a pick that finds nothing, a missing variable, or a size that cannot fit, such as a fillet larger than the faces beside it.",
    "If there is none, it is a limit of this computer and Onshape may build it: leave the feature as it is and tell the user.",
  ],
  "differs-from-onshape": ["The draft itself was built to its end on this computer."],
  "not-compared": ["The draft itself was built to its end on this computer."],
  "out-of-time": ["Onshape may still build it."],
  "out-of-memory": ["Onshape may still build it."],
  crashed: ["Onshape may still build it."],
} satisfies Record<CadLocalStop["reason"], ReadonlyArray<string>>;

const NO_WAY_HERE = [
  "This is a limit of this computer, not a mistake in the draft. The feature is kept as it is, and Onshape gets it with the rest when the user sends the draft.",
  "Do not try again and do not write it another way: that changes nothing here. Do not replace it with something else unless the user asks. Tell the user that this computer cannot show it, and go on.",
];

/**
 * What a rebuild on this computer says, for an agent, in lines short enough to be shown whole. The
 * engine's own words about a stop are kept: they name what to change. A stop is never called the
 * draft's mistake, because it can be the engine's.
 */
const describeRebuild = (
  { workingFeatures }: Pick<CadDraft, "workingFeatures">,
  { features, stop, leftOut, modelId }: CadLocalResult,
): ReadonlyArray<string> => {
  const names = new Map(workingFeatures.map((one) => [one.featureId, shownName(one)]));
  const nameOf = (featureId: CadLocalResult["features"][number]["featureId"]) =>
    `"${names.get(featureId) ?? "?"}" (${featureId})`;
  const at = stop?.featureId ? ` at ${nameOf(stop.featureId)}` : "";
  const outcome = (): ReadonlyArray<string> => {
    if (stop === null) {
      return modelId !== null || features.length === 0
        ? [
            "The whole draft was rebuilt on this computer.",
            "Only Onshape's own rebuild, after the user sends it, counts.",
          ]
        : ["The whole draft was rebuilt on this computer, but it makes no solid yet."];
    }
    const verb =
      stop.reason === "failed" ? "failed" : stop.reason === "not-supported" ? "stopped" : "ended";
    const happened =
      stop.reason === "differs-from-onshape" || stop.reason === "not-compared"
        ? sentence(stop.message)
        : `The rebuild on this computer ${verb}${at}: ${sentence(stop.message)}`;
    return [happened, ...(stop.isFinal ? NO_WAY_HERE : ADVICE[stop.reason])];
  };
  const troubled = features.filter(
    ({ featureId, status }) =>
      (status === "WARNING" || status === "ERROR") && featureId !== stop?.featureId,
  );
  return [
    ...outcome(),
    ...troubled.map(
      ({ featureId, status, message }) =>
        `${nameOf(featureId)}: ${status === "ERROR" ? "fails, as it did in Onshape at the last sync" : "warning"}${message === null ? "" : `, ${message}`}.`,
    ),
    ...leftOut.map(({ name, change }) => `Not rebuilt, so not checked: "${name}" (${change}).`),
  ];
};

/**
 * Rebuilds the draft on this computer and says how it went. After `waitMs` the agent goes on, and so does the
 * rebuild. A part with 300 features took 10 seconds here. Never fails the check it is part of.
 */
export const rebuildLines = Effect.fn("CadToolkit.rebuildLines")(function* (
  threadId: ThreadId,
  draft: CadDraft,
  waitMs: number,
) {
  const rebuilds = yield* CadLocalRebuilds.CadLocalRebuilds;
  return yield* rebuilds.rebuild({ threadId }).pipe(
    Effect.timeoutOption(waitMs),
    Effect.map(
      Option.match({
        onNone: () => ["Still being rebuilt on this computer. Use cad_check again later."],
        onSome: (result) =>
          result.draftRevision === draft.revision
            ? describeRebuild(draft, result)
            : ["The draft changed during its rebuild. Use cad_check again."],
      }),
    ),
    Effect.catch((error: CadLocalError) =>
      Effect.succeed([`This computer could not rebuild the draft: ${error.message}`]),
    ),
  );
});
