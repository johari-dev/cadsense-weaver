import type {
  CadDraft,
  CadDrawingCoverage,
  CadLocalResult,
  CadLocalStop,
  CadOperation,
  OnshapeFeatureId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { undrawnReferences } from "../../mcp/toolkits/cad/check.ts";
import { partialSize } from "../../mcp/toolkits/cad/sizeNotes.ts";
import * as CadLocalRebuilds from "../local/CadLocalRebuilds.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import { sameJson } from "../mirror/featureList.ts";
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

/** A strict rebuild contains only the features it built. A partial drawing also
 * carries synced bodies, so its worker statuses cannot tell us what is missing. */
const gapsOf = (draft: CadDraft, result: CadLocalResult): ReadonlyArray<string> => {
  if (result.partly) return [];
  const { features, stop } = result;
  const reason = reasonOf(draft, stop);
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
    ...(reason === null ? [] : [reason]),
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
  return localDrawing(draft, modelId, result.coverage, result);
};

const localDrawing = (
  draft: CadDraft,
  modelId: string,
  coverage: CadDrawingCoverage | undefined,
  result?: CadLocalResult,
): LatestShape => {
  const absent = new Set(result?.leftOut.map(({ featureId }) => featureId));
  const isShown = (operation: CadOperation) => {
    const id =
      operation._tag === "delete-feature" ? operation.featureId : operation.feature.featureId;
    return coverage
      ? coverage.features.some((one) => one.featureId === id && one.drawn)
      : !absent.has(id);
  };
  return {
    modelId,
    source: "local",
    missing: draft.operations.filter((one) => !isShown(one)),
    included: draft.operations.filter(isShown),
    outdated: [],
    partialSizes: coverage?.sizes.filter(partialSize) ?? [],
    missingValues: coverage
      ? draft.variableChanges.filter(
          ({ elementId, name }) =>
            !coverage.sizes.some(
              (size) =>
                size.elementId === elementId &&
                size.name === name &&
                (size.drawn || partialSize(size)),
            ),
        )
      : [],
    outdatedValues: [],
    doubts: [
      ...refusedEdits(draft),
      ...(coverage ? undrawnReferences(draft, coverage) : []),
      ...(result ? gapsOf(draft, result) : []),
      ...(coverage?.features
        .filter((f) => f.removed)
        .map((f) => `Still shown from an earlier draft: ${f.name ?? f.featureId}.`) ?? []),
      ...(coverage?.sizes
        .filter((s) => s.removed)
        .map((s) => `Still shown from an earlier draft: #${s.name}.`) ?? []),
      ...(coverage
        ? [...coverage.features, ...coverage.sizes.filter((size) => !partialSize(size))].flatMap(
            (one) =>
              // Coverage can fall back to the full rebuild's stop, even for a later edit.
              (!one.drawn || ("unchecked" in one && one.unchecked)) &&
              one.reason &&
              one.reason !== result?.stop?.message
                ? [one.reason]
                : [],
          )
        : []),
    ],
    idInShape: (featureId) => featureId,
  };
};

/** Only a saved result can be drawn. The panel can also hold estimates and older display files. */
const matches = (draft: CadDraft, result: CadLocalResult) =>
  result.draftRevision === draft.revision &&
  result.coverage !== undefined &&
  sameJson(result.coverage.source, draft.manifest?.source);

const savedResult = (draft: CadDraft, saved: CadLocalRebuilds.RebuildState) =>
  [saved.partPicture?.result, saved.result].find(
    (one): one is CadLocalResult =>
      !!one && matches(draft, one) && !!(one.modelId ?? one.partly?.modelId),
  );

export const localShape = Effect.fn("cad.localShape")(
  function* (threadId: ThreadId, initial?: CadDraft) {
    const rebuilds = yield* CadLocalRebuilds.CadLocalRebuilds;
    const mirror = yield* CadMirror.CadMirror;
    const models = yield* CadModels.CadModels;
    const before = initial ?? (yield* mirror.readDraft({ threadId }));
    const picture = () => rebuilds.current({ threadId }, "picture");
    const initialState = yield* picture();
    const ready =
      initialState.retained && initialState.result?.draftRevision === before.revision
        ? initialState.result
        : savedResult(before, initialState);
    // A rebuild can outlive the caller's wait. It never asks Onshape.
    const result =
      ready ?? (yield* Fiber.join(yield* Effect.forkDetach(rebuilds.rebuild({ threadId }))));
    const draft = ready ? before : yield* mirror.readDraft({ threadId });
    const state = ready ? initialState : yield* picture();
    const { draftRevision } = result;
    if (draftRevision !== draft.revision)
      return none(
        "The draft was edited while this computer rebuilt it. Look again to see it.",
        draft,
      );
    if (state.pictureUnavailable)
      return none("The previous drawing is no longer available.", draft);
    const kept = state.retained;
    if (kept) {
      if (
        state.result?.draftRevision !== draftRevision ||
        kept.draftRevision >= draftRevision ||
        !sameJson(kept.coverage.source, draft.manifest?.source)
      )
        return none("The previous drawing is not from this draft.", draft);
      // Only the rebuild service can vouch for this older file. The local
      // model slot already belongs to the worker result the panel declined.
      const isWithdrawn = Effect.gen(function* () {
        const now = yield* picture();
        return now.result?.draftRevision !== draftRevision || !sameJson(now.retained, kept);
      });
      return {
        draft,
        reason: null,
        shape: {
          ...localDrawing(draft, kept.modelId, kept.coverage),
          retainedRevision: kept.draftRevision,
          isWithdrawn,
        },
      } satisfies LocalShape;
    }
    const reason = reasonOf(draft, result.stop);
    const modelId = result.modelId ?? result.partly?.modelId;
    if (!modelId) {
      const references =
        result.coverage && matches(draft, result) ? undrawnReferences(draft, result.coverage) : [];
      if (references.length && result.stop?.reason === "not-supported")
        return none(references.join(" "), draft);
      return none(reason ?? "Rebuilt on this computer, the draft makes no solid part yet.", draft);
    }

    // A new, unlinked part has no source to compare. Only its fresh rebuild can be used.
    if (draft.manifest ? !matches(draft, result) : result.coverage || result.partly)
      return none("There is no drawing evidence for this revision of this part.", draft);
    const shape = shapeFrom(draft, result, modelId);
    if (!shape.included.length && shape.missingValues.length === draft.variableChanges.length)
      return none(shape.doubts.join(" ") || "No current edit is in the drawing.", draft);
    const source = { _tag: "local", draftRevision, modelId } as const;
    yield* models.read({ threadId, source });
    // A strict rebuild may replace an interim file at the same revision. A retained
    // Studio file can even remain readable after a different result takes over.
    const isWithdrawn = Effect.gen(function* () {
      if (yield* Effect.isFailure(models.read({ threadId, source }))) return true;
      if (result.partly && rebuilds.isBlocked(result.partly)) return true;
      const latest = yield* picture();
      if (latest.retained || latest.pictureUnavailable) return true;
      if (!ready && (!draft.manifest || !state.result?.coverage)) return false;
      const current = savedResult(draft, latest);
      return (
        !current ||
        (current.modelId ?? current.partly?.modelId) !== modelId ||
        !sameJson(current.coverage, result.coverage)
      );
    });
    return { reason, draft, shape: { ...shape, isWithdrawn } } satisfies LocalShape;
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
