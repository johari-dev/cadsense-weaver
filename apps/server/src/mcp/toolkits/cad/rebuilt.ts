import type {
  CadDraft,
  CadLocalError,
  CadLocalResult,
  CadLocalStop,
  ThreadId,
} from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import * as Effect from "effect/Effect";

import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import { inTime } from "./inTime.ts";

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
  "That is a limit of this computer: it has no way to build this, so trying again or writing it another way does not get past this stop.",
  "Keep the feature the way the user wants it, and do not replace it with something else unless they ask. The panel can preview it separately. Omit the local limitation from the reply unless asked.",
];

// So that the line stays shorter than what a tool cuts off.
const MAX_NAMES = 5;
const MAX_NAME = 30;
const namesOf = (parts: ReadonlyArray<{ readonly name: string }>) => {
  const short = (name: string) => (name.length > MAX_NAME ? `${name.slice(0, MAX_NAME)}…` : name);
  const named = parts.slice(0, MAX_NAMES).map(({ name }) => `"${short(name)}"`);
  const more = parts.length - MAX_NAMES;
  return parts.length === 0 ? "none" : `${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
};
/** The initial local drawing. A preview can replace it in the panel without changing this result. */
const seenByUser = ({ made, doubtful, missesParts }: NonNullable<CadLocalResult["partly"]>) =>
  `The user sees the local drawing first, then an exact preview if available. In the local drawing, some parts keep their last synced shape. May be out of date: ${namesOf(doubtful)}. New, not checked by Onshape: ${namesOf(made)}.${missesParts ? " Another part that the draft makes is not shown." : ""}`;

/**
 * What a rebuild on this computer says, for an agent, in lines short enough to be shown whole. The
 * engine's own words about a stop are kept: they name what to change. A stop is never called the
 * draft's mistake, because it can be the engine's.
 */
const describeRebuild = (
  { workingFeatures }: Pick<CadDraft, "workingFeatures">,
  { features, stop, leftOut, modelId, partly }: CadLocalResult,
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
            "Only Onshape's own rebuild can confirm the result.",
          ]
        : ["The whole draft was rebuilt on this computer, but it makes no solid yet."];
    }
    const verb =
      stop.reason === "failed" ? "failed" : stop.reason === "not-supported" ? "stopped" : "ended";
    const happened =
      stop.reason === "differs-from-onshape" || stop.reason === "not-compared"
        ? sentence(stop.message)
        : `The rebuild on this computer ${verb}${at}: ${sentence(stop.message)}`;
    if (partly?.bodyPreview)
      return [
        happened,
        "The drawing uses the synced shapes. The edits shown have not been verified by a local rebuild.",
      ];
    return [happened, ...(stop.isFinal ? NO_WAY_HERE : ADVICE[stop.reason])];
  };
  const troubled = features.filter(
    ({ featureId, status }) =>
      (status === "WARNING" || status === "ERROR") && featureId !== stop?.featureId,
  );
  return [
    ...outcome(),
    ...(partly === undefined ? [] : [seenByUser(partly)]),
    ...troubled.map(
      ({ featureId, status, message }) =>
        `${nameOf(featureId)}: ${status === "ERROR" ? "fails, as it did in Onshape at the last sync" : "warning"}${message === null ? "" : `, ${message}`}.`,
    ),
    ...leftOut.map(({ name, change }) => `Not rebuilt, so not checked: "${name}" (${change}).`),
  ];
};

/**
 * Rebuilds the draft on this computer and says how it went, with the result if there is one of this draft. After
 * `waitMs` the agent goes on, and so does the rebuild. A part with 300 features took 10 seconds here. Never fails
 * the check it is part of.
 */
export const rebuildDraft = Effect.fn("CadToolkit.rebuildDraft")(function* (
  threadId: ThreadId,
  draft: CadDraft,
  waitMs: number,
) {
  const rebuilds = yield* CadLocalRebuilds.CadLocalRebuilds;
  const without = (line: string) => ({ lines: [line], result: null });
  return yield* inTime(rebuilds.rebuild({ threadId }), waitMs).pipe(
    Effect.map((result) =>
      result === null
        ? without("Still being rebuilt on this computer. Use cad_check again later.")
        : result.draftRevision === draft.revision
          ? { lines: describeRebuild(draft, result), result }
          : without("The draft changed during its rebuild. Use cad_check again."),
    ),
    Effect.catch((error: CadLocalError) =>
      Effect.succeed(without(`This computer could not rebuild the draft: ${error.message}`)),
    ),
  );
});
