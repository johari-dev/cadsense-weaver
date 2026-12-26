import type {
  CadDraft,
  CadLocalResult,
  CadLocalStop,
  CadOperation,
  OnshapeFeatureId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import * as CadLocalRebuilds from "../local/CadLocalRebuilds.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import * as CadModels from "../models/CadModels.ts";
import { type LatestShape, refusedEdits } from "./latestShape.ts";

/** A picture is worth a short wait. Past this the rebuild goes on, and the next look finds it done. */
const WAIT = "15 seconds";
const MAX_NAMES = 5;

/** `draft` is what this is about, which can be newer than what the caller has read. */
type LocalShape = {
  /** Where the rebuild ended, or why there is none, for an agent. Null when it built everything. */
  readonly reason: string | null;
} & (
  | { readonly shape: LatestShape; readonly draft: CadDraft }
  | { readonly shape: null; readonly draft: CadDraft | null }
);
const none = (reason: string, draft: CadDraft | null = null): LocalShape => ({
  reason,
  shape: null,
  draft,
});

const namesOf = ({ workingFeatures }: CadDraft) => {
  const names = new Map(workingFeatures.map(({ featureId, name }) => [featureId, `"${name}"`]));
  return (featureId: OnshapeFeatureId) => names.get(featureId) ?? featureId;
};

/** A stop is never called the draft's mistake, because it can be this computer's limit. */
export const reasonOf = (draft: CadDraft, stop: CadLocalStop | null) => {
  if (stop === null) return null;
  const at = stop.featureId === null ? "" : ` at ${namesOf(draft)(stop.featureId)}`;
  switch (stop.reason) {
    case "differs-from-onshape":
    case "not-compared":
      return stop.message;
    case "failed":
      return `The rebuild on this computer failed${at} (only Onshape can tell whether it fails there too): ${stop.message}`;
    default:
      return `The rebuild on this computer ended${at} (Onshape may still build it${stop.isFinal ? "; writing it another way does not help here" : ""}): ${stop.message}`;
  }
};

/** What the local shape lacks, which can be more than the draft's changes. */
const gapsOf = (draft: CadDraft, { features, stop }: CadLocalResult): ReadonlyArray<string> => {
  const nameOf = namesOf(draft);
  const list = (ids: ReadonlyArray<OnshapeFeatureId>, what: string) => {
    if (ids.length === 0) return [];
    const more = ids.length > MAX_NAMES ? ", and more" : "";
    const count = `${ids.length} feature${ids.length === 1 ? "" : "s"}`;
    return [`${what}, ${count}: ${ids.slice(0, MAX_NAMES).map(nameOf).join(", ")}${more}`];
  };
  const idsWith = (wanted: CadLocalResult["features"][number]["status"]) =>
    features.flatMap(({ featureId, status }) =>
      status === wanted && featureId !== stop?.featureId ? [featureId] : [],
    );
  const at = stop?.featureId ? [stop.featureId] : [];
  return [
    ...list([...at, ...idsWith("NOT_BUILT")], "NOT BUILT, so not in this shape"),
    // The rebuild goes on past what already failed in Onshape at the last sync.
    ...list(idsWith("ERROR"), "FAILED, as in Onshape before, so not in this shape"),
    ...list(idsWith("WARNING"), "Rebuilt with a warning"),
  ];
};

/** `draft` as this computer rebuilt it into `modelId`. */
export const shapeFrom = (
  draft: CadDraft,
  result: CadLocalResult,
  modelId: string,
): LatestShape => {
  const reason = reasonOf(draft, result.stop);
  const absent = new Set(result.leftOut.map(({ featureId }) => featureId));
  const isShown = (operation: CadOperation) =>
    !absent.has(
      operation._tag === "delete-feature" ? operation.featureId : operation.feature.featureId,
    );
  return {
    modelId,
    source: "local",
    missing: draft.operations.filter((one) => !isShown(one)),
    included: draft.operations.filter(isShown),
    outdated: [],
    // The rebuild starts from them.
    missingValues: [],
    outdatedValues: [],
    doubts: [
      ...refusedEdits(draft),
      ...(reason === null ? [] : [reason]),
      ...gapsOf(draft, result),
    ],
    idInShape: (featureId) => featureId,
  };
};

/**
 * The draft as it is now, rebuilt on this computer. Never fails, because there is always the last
 * shape that Onshape built to show instead.
 */
export const localShape = Effect.fn("cad.localShape")(
  function* (threadId: ThreadId) {
    const rebuilds = yield* CadLocalRebuilds.CadLocalRebuilds;
    const mirror = yield* CadMirror.CadMirror;
    const models = yield* CadModels.CadModels;
    // On its own, because parts of it cannot be interrupted, and a wait for it must be.
    const rebuilding = yield* Effect.forkDetach(rebuilds.rebuild({ threadId }));
    const result = yield* Fiber.join(rebuilding);
    const draft = yield* mirror.readDraft({ threadId });
    const { draftRevision, modelId } = result;
    if (draftRevision !== draft.revision)
      return none(
        "The draft was edited while this computer rebuilt it. Look again to see it.",
        draft,
      );
    const reason = reasonOf(draft, result.stop);
    if (modelId === null)
      return none(reason ?? "Rebuilt on this computer, the draft makes no solid part yet.", draft);

    yield* models.read({ threadId, source: { _tag: "local", draftRevision, modelId } });
    return { reason, draft, shape: shapeFrom(draft, result, modelId) } satisfies LocalShape;
  },
  Effect.timeoutOption(WAIT),
  Effect.map(
    Option.getOrElse(() =>
      none("This computer is still rebuilding the draft. Look again in a moment to see it."),
    ),
  ),
  Effect.catch((error) =>
    Effect.succeed(none(`This computer could not rebuild the draft: ${error.message}`)),
  ),
);
