import type {
  CadDraft,
  CadDrawingCoverage,
  CadLocalRebuild,
  CadLocalResult,
  ThreadId,
  CadPartStudioRef,
  CadSizeEstimate,
  CadThreadInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { SecretStoreError } from "../../auth/ServerSecretStore.ts";
import type { CadAssemblies } from "../assembly/CadAssemblies.ts";
import type { CadMirror } from "../mirror/CadMirror.ts";
import { sameJson } from "../mirror/featureList.ts";
import { insertedVariables } from "../mirror/variableChanges.ts";
import type { CadModels } from "../models/CadModels.ts";
import { compareEstimate, type Boxes } from "./estimateFile.ts";
import { drawingCoverage } from "./drawingCoverage.ts";
import { bodyEdits, literalLength } from "./previewBodies.ts";
import type { BuildRequest } from "./workerMessages.ts";

export interface EstimateInput {
  readonly path: string;
  readonly value: number;
  readonly target: number;
  readonly original: BuildRequest["variables"];
  readonly variables: BuildRequest["variables"];
  readonly features: BuildRequest["features"];
  readonly edits?: BuildRequest["features"];
}
export interface EstimateResult {
  readonly file: Uint8Array;
  readonly boxes: Boxes;
  readonly omitted?: readonly string[];
}
export type Estimate = (input: EstimateInput) => Effect.Effect<EstimateResult | null>;

type Asset = Pick<CadSizeEstimate, "modelId" | "relativeUrl"> & { release: () => void };
export type WithEstimates = (
  input: CadThreadInput,
  results: Stream.Stream<CadLocalRebuild>,
  issue: (file: Uint8Array) => Effect.Effect<Asset, SecretStoreError>,
) => Stream.Stream<CadLocalRebuild>;

// Only an explicit omission for the same source proves a regression.
// An unrelated missing feature does not invalidate the normal bounds check.
export function losesEdits(before?: CadDrawingCoverage, after?: CadDrawingCoverage) {
  if (!before || !after || !sameJson(before.source, after.source)) return false;
  return (
    before.features.some(
      (f) => f.drawn && after.features.some((g) => g.featureId === f.featureId && !g.drawn),
    ) ||
    before.sizes.some(
      (s) =>
        s.drawn &&
        after.sizes.some((t) => t.elementId === s.elementId && t.name === s.name && !t.drawn),
    )
  );
}

// Inserting a feature changes the next addition's afterFeatureId. Check the
// order of surviving features separately from the edits that created them.
function keepsEdits(
  previous: Pick<CadDraft, "operations" | "workingFeatures" | "variableChanges">,
  draft: CadDraft,
) {
  const positions = new Map(draft.workingFeatures.map((f, i) => [f.featureId, i]));
  let last = -1;
  for (const f of previous.workingFeatures) {
    const index = positions.get(f.featureId);
    if (index === undefined) continue;
    if (index <= last) return false;
    last = index;
  }
  return (
    previous.operations.every((op) =>
      draft.operations.some((now) =>
        op._tag === "add-feature" && now._tag === "add-feature"
          ? sameJson(op.feature, now.feature)
          : sameJson(op, now),
      ),
    ) &&
    previous.variableChanges.every((s) => draft.variableChanges.some((now) => sameJson(s, now)))
  );
}

// The panel owns the estimate. It is never written into the state observed by
// the worker, Send, measurements, saved models or non-preview subscriptions.
export const sizePictures = Effect.fnUntraced(function* (
  mirror: CadMirror["Service"],
  models: CadModels["Service"],
  assemblies: CadAssemblies["Service"],
  estimate: Estimate,
  warm: Effect.Effect<void>,
  read: (id: string) => Effect.Effect<Uint8Array, PlatformError.PlatformError>,
  scope: Scope.Scope,
) {
  // Saving stops new estimates. A picture already shown stays until the
  // same update that delivers its replacement, unless the drawing was rejected.
  type Done = { source: CadPartStudioRef; revision: number };
  type Delivery = "publish" | "withdraw";
  const settled = yield* SubscriptionRef.make(new Map<ThreadId, Done & { delivery: Delivery }>());
  const deliveryFor = (id: ThreadId, draft: CadDraft) => {
    const last = SubscriptionRef.getUnsafe(settled).get(id);
    if (!last || last.revision < draft.revision || !sameJson(last.source, draft.manifest?.source))
      return undefined;
    return last.revision === draft.revision ? last.delivery : "withdraw";
  };
  // A checked preview can replace the image before the local worker finishes.
  // Keep its bounds and drawn edits until the local rebuild is available.
  const pending = new Map<
    ThreadId,
    Done & { key: string; boxes: Boxes; coverage: CadDrawingCoverage | undefined }
  >();
  const disabled = new Set<string>();
  const checking = new Set<string>();
  const settle = Effect.fnUntraced(function* (
    threadId: ThreadId,
    draft: CadDraft,
    delivery: Delivery,
    actual?: NonNullable<CadLocalResult["partly"]>,
    coverage?: CadDrawingCoverage,
  ) {
    if (!draft.manifest || !draft.variableChanges.length) return;
    const { source } = draft.manifest;
    const { revision } = draft;
    yield* SubscriptionRef.update(settled, (map) =>
      new Map(map).set(threadId, { source, revision, delivery }),
    );
    // A rejected retained picture has no saved file to compare. Leave the
    // bounds for the following rebuild against the current reference.
    if (!actual) return;
    const last = pending.get(threadId);
    if (!last || last.revision !== revision || !sameJson(last.source, source)) return;
    pending.delete(threadId);
    const { boxes, key } = last;
    const { modelId, made } = actual;
    // A worker can draw more than the estimate, including only some of
    // the bodies for a second size. Their bounds cannot validate this size.
    if (
      losesEdits(last.coverage, coverage) ||
      losesEdits(coverage, last.coverage) ||
      coverage?.sizes.some((s) => s.missingParts?.length)
    )
      return yield* Effect.logInfo("CAD size estimate comparison skipped", {
        reason: "The local drawing and the estimate show different edits.",
        estimated: boxes.size,
        actual: made.length,
      });
    checking.add(key);
    yield* Effect.gen(function* () {
      const file = yield* read(modelId);
      const diff = compareEstimate(boxes, file, made);
      if (!diff.matches) disabled.add(key);
      yield* Effect.logInfo("CAD size estimate compared", {
        estimated: boxes.size,
        actual: made.length,
        ...diff,
      });
    }).pipe(
      Effect.catchCause(() => {
        disabled.add(key);
        return Effect.logWarning("CAD size estimate comparison unavailable", {
          estimated: boxes.size,
          actual: made.length,
        });
      }),
      // The drawing's span can end before the saved file has been read.
      Effect.withSpan("CadLocalRebuilds.compareEstimate"),
      Effect.ensuring(Effect.sync(() => checking.delete(key))),
      Effect.forkIn(scope),
    );
  });
  const withEstimates: WithEstimates = (input, results, issue) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* warm;
        let shown: { picture: CadSizeEstimate; release: () => void } | undefined;
        const clear = () => {
          shown?.release();
          shown = undefined;
        };
        yield* Effect.addFinalizer(() => Effect.sync(clear));
        const draw = Effect.fn("CadLocalRebuilds.estimate")(
          function* (draft: CadDraft) {
            if (
              !draft.manifest ||
              draft.partLooks?.length ||
              draft.workingFilesProblem ||
              draft.otherParts?.length ||
              !draft.variableChanges.length
            )
              return null;
            const edits = bodyEdits(draft, "estimate");
            if (yield* assemblies.readFrom(input)) return null;
            const { source } = draft.manifest;
            const base = yield* models.shapesOf(input.threadId, source);
            if (
              base.synced !== "same" ||
              base.referencePending ||
              base.partsWithoutShape ||
              !base.shapeModelId ||
              !base.onshapePath
            )
              return null;
            const baseModelId = base.shapeModelId;
            // Estimate one supported height from the synced geometry. Other
            // dimensions and features stay named until the worker draws them.
            for (const change of draft.variableChanges) {
              const row = draft.variableStudios
                .find((s) => s.elementId === change.elementId)
                ?.variables.find((v) => v.name === change.name);
              if (row?.type !== "LENGTH") continue;
              const value = literalLength(row.expression);
              const target = literalLength(change.expression);
              if (value === null || target === null || value === target) continue;
              const key = [source.documentId, change.elementId, change.name].join("/");
              if (disabled.has(key) || checking.has(key)) continue;
              const drawn = yield* estimate({
                path: base.onshapePath,
                value,
                target,
                features: draft.baseFeatures,
                ...(edits && { edits }),
                original: insertedVariables({ ...draft, variableChanges: [] }),
                variables: insertedVariables({ ...draft, variableChanges: [change] }),
              });
              if (!drawn || disabled.has(key) || checking.has(key)) continue;
              const { file, boxes } = drawn;
              const now = yield* mirror.readDraft(input);
              if (
                now.revision !== draft.revision ||
                !sameJson(now.manifest?.source, source) ||
                now.manifest?.accountId !== draft.manifest.accountId ||
                !sameJson(now.variableTables, draft.variableTables)
              )
                return null;
              return yield* Effect.uninterruptible(
                Effect.map(issue(file), ({ release, ...asset }) => {
                  const picture: CadSizeEstimate = {
                    source,
                    draftRevision: draft.revision,
                    baseModelId,
                    byteLength: file.byteLength,
                    ...asset,
                    ...drawingCoverage(draft, undefined, undefined, undefined, {
                      change,
                      edits: edits?.filter((f) => !drawn.omitted?.includes(f.featureId)) ?? [],
                    }),
                  };
                  if (
                    disabled.has(key) ||
                    checking.has(key) ||
                    (prior &&
                      prior.base === baseModelId &&
                      losesEdits(prior.picture.coverage, picture.coverage) &&
                      keepsEdits(prior.edits, draft)) ||
                    finished >= draft.revision ||
                    deliveryFor(input.threadId, draft)
                  ) {
                    release();
                    return null;
                  }
                  pending.set(input.threadId, {
                    source,
                    revision: draft.revision,
                    key,
                    boxes,
                    coverage: picture.coverage,
                  });
                  shown = { picture, release };
                  return picture;
                }),
              );
            }
            return null;
          },
          Effect.orElseSucceed(() => null),
        );

        // Only the current subscriber can still have these pixels. Never
        // reissue the old file or attach the older drawing to the new result.
        let prior:
          | {
              picture: NonNullable<CadLocalRebuild["retained"]>;
              base: string;
              edits: Pick<CadDraft, "operations" | "workingFeatures" | "variableChanges">;
            }
          | undefined;
        const replacedThrough = (state: CadLocalRebuild) =>
          Math.max(
            state.verdict?.draftRevision ?? -1,
            state.partPicture?.result.draftRevision ?? -1,
            state.drawing?.draftRevision ?? -1,
            state.afterSend?.draftRevision ?? -1,
            state.preview?._tag === "ready" || state.preview?._tag === "failed"
              ? state.preview.draftRevision
              : -1,
          );
        const keepPrevious = Effect.fnUntraced(function* (
          state: CadLocalRebuild,
        ): Effect.fn.Return<CadLocalRebuild> {
          const { result, estimate: picture } = state;
          const revision = picture?.draftRevision ?? result?.draftRevision;
          // A replacement or withdrawal can arrive before any worker result.
          const last = SubscriptionRef.getUnsafe(settled).get(input.threadId);
          const visible = prior?.picture;
          const replaced = replacedThrough(state);
          if (
            visible &&
            (replaced >= visible.draftRevision ||
              (last?.delivery === "withdraw" &&
                last.revision === visible.draftRevision &&
                sameJson(last.source, visible.coverage.source)))
          )
            prior = undefined;
          // A synced-body drawing is already visible while the strict pass runs.
          if (state.rebuilding !== null && state.rebuilding !== revision && !picture) return state;
          const coverage = picture?.coverage ?? result?.coverage;
          if (
            revision === undefined ||
            !coverage ||
            state.partPicture ||
            state.drawing ||
            state.afterSend ||
            replaced >= revision
          ) {
            prior = undefined;
            return state;
          }
          const draft = yield* mirror.readDraft(input).pipe(Effect.orElseSucceed(() => null));
          if (!draft || draft.revision !== revision) return state;
          const { source } = coverage;
          const base = yield* models
            .shapesOf(input.threadId, source)
            .pipe(Effect.orElseSucceed(() => null));
          const previous = prior;
          prior = undefined;
          if (
            !sameJson(draft.manifest?.source, source) ||
            base?.synced !== "same" ||
            !base.shapeModelId ||
            draft.workingFilesProblem ||
            draft.partLooks?.length ||
            draft.otherParts?.length ||
            deliveryFor(input.threadId, draft) === "withdraw"
          )
            return state;
          if (
            !picture &&
            previous &&
            previous.picture.draftRevision < revision &&
            previous.base === base.shapeModelId &&
            losesEdits(previous.picture.coverage, coverage) &&
            keepsEdits(previous.edits, draft)
          ) {
            // Undoing an omitted change does not invalidate what is still on screen.
            prior = previous;
            const before = previous.picture.coverage;
            const retained = {
              ...previous.picture,
              coverage: {
                source,
                features: coverage.features.map(
                  (f) =>
                    before.features.find((g) => g.featureId === f.featureId) ?? {
                      featureId: f.featureId,
                      ...(f.name && { name: f.name }),
                      drawn: false,
                    },
                ),
                sizes: coverage.sizes.map(
                  (s) =>
                    before.sizes.find((t) => t.elementId === s.elementId && t.name === s.name) ?? {
                      elementId: s.elementId,
                      name: s.name,
                      drawn: false,
                    },
                ),
              },
            };
            return { ...state, retained };
          }
          const modelId = picture?.modelId ?? result?.partly?.modelId ?? result?.modelId;
          if (modelId && (!picture || picture.baseModelId === base.shapeModelId))
            prior = {
              picture: { modelId, draftRevision: revision, coverage },
              base: base.shapeModelId,
              edits: {
                // A partial drawing can remove a solid even if it cannot
                // certify the entire deletion. Undo must restore that solid.
                operations: draft.operations.filter(
                  (op) =>
                    op._tag === "delete-feature" ||
                    coverage.features.some((f) => f.drawn && f.featureId === op.feature.featureId),
                ),
                workingFeatures: draft.workingFeatures,
                variableChanges: draft.variableChanges.filter((v) =>
                  coverage.sizes.some(
                    (s) =>
                      (s.drawn || s.missingParts?.length) &&
                      s.name === v.name &&
                      s.elementId === v.elementId,
                  ),
                ),
              },
            };
          return state;
        });

        // Only edits committed during this subscription can start work. Once a
        // real picture arrives, even a retry of that revision must not undo it.
        let finished = -1;
        const edits = mirror.committedSizes(input).pipe(Stream.prepend([null]));
        const local = SubscriptionRef.changes(settled).pipe(
          Stream.map((map) => map.get(input.threadId)),
          Stream.changes,
        );
        return Stream.zipLatestAll(results, edits, local).pipe(
          Stream.switchMap(([state, draft, last]) => {
            const replaced = Math.max(replacedThrough(state), (state.rebuilding ?? 0) - 1);
            finished = Math.max(finished, replaced, state.result?.draftRevision ?? -1);
            // Enter reaches us before the worker advances. Removing the estimate
            // from the old building state would tell the viewer it was rejected.
            const visible = shown?.picture;
            if (
              visible &&
              draft &&
              draft.revision > visible.draftRevision &&
              state.rebuilding === visible.draftRevision &&
              finished < visible.draftRevision &&
              sameJson(visible.source, draft.manifest?.source) &&
              !(last?.revision === visible.draftRevision && last.delivery === "withdraw")
            )
              return Stream.make({ ...state, estimate: visible });
            const delivery = draft && deliveryFor(input.threadId, draft);
            // Keep the existing panel lease and its own omissions if the local
            // result lost an edit, including when Enter leads the next rebuild.
            if (
              visible &&
              draft &&
              draft.revision >= visible.draftRevision &&
              finished === visible.draftRevision &&
              replaced < visible.draftRevision &&
              !(last?.revision === visible.draftRevision && last.delivery === "withdraw") &&
              delivery !== "withdraw" &&
              state.rebuilding === null &&
              state.result?.draftRevision === visible.draftRevision &&
              sameJson(visible.source, draft.manifest?.source) &&
              losesEdits(visible.coverage, state.result.coverage)
            )
              return Stream.fromEffect(
                models.shapesOf(input.threadId, visible.source).pipe(
                  Effect.map(
                    (base) => base.synced === "same" && base.shapeModelId === visible.baseModelId,
                  ),
                  Effect.orElseSucceed(() => false),
                  Effect.map((matches) => {
                    if (matches) return { ...state, estimate: visible };
                    clear();
                    return state;
                  }),
                ),
              );
            if (
              !draft ||
              draft.revision <= finished ||
              state.rebuilding !== draft.revision ||
              delivery === "withdraw"
            ) {
              clear();
              return Stream.make(state);
            }
            if (shown?.picture.draftRevision === draft.revision)
              return Stream.make({ ...state, estimate: shown.picture });
            clear();
            if (delivery) return Stream.make(state);
            return Stream.make(state).pipe(
              Stream.concat(
                Stream.fromEffect(draw(draft)).pipe(
                  Stream.filter((picture) => picture !== null),
                  Stream.map((estimate) => ({ ...state, estimate })),
                ),
              ),
            );
          }),
          Stream.changes,
          Stream.mapEffect(keepPrevious),
        );
      }),
    );
  return { settle, withEstimates };
});
