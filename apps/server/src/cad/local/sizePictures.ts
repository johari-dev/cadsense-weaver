import type {
  CadDraft,
  CadLocalRebuild,
  CadLocalResult,
  ThreadId,
  CadSizeEstimate,
  CadThreadInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { SecretStoreError } from "../../auth/ServerSecretStore.ts";
import type { CadAssemblies } from "../assembly/CadAssemblies.ts";
import type { CadMirror } from "../mirror/CadMirror.ts";
import { sameJson } from "../mirror/featureList.ts";
import { insertedVariables } from "../mirror/variableChanges.ts";
import type { CadModels } from "../models/CadModels.ts";
import { compareEstimate, type Boxes } from "./estimateFile.ts";
import { literalLength } from "./previewBodies.ts";
import type { BuildRequest } from "./workerMessages.ts";

export interface EstimateInput {
  readonly path: string;
  readonly value: number;
  readonly target: number;
  readonly original: BuildRequest["variables"];
  readonly variables: BuildRequest["variables"];
  readonly features: BuildRequest["features"];
}
export interface EstimateResult {
  readonly file: Uint8Array;
  readonly boxes: Boxes;
}
export type Estimate = (input: EstimateInput) => Effect.Effect<EstimateResult | null>;

type Asset = Pick<CadSizeEstimate, "modelId" | "relativeUrl"> & { release: () => void };
export type WithEstimates = (
  input: CadThreadInput,
  results: Stream.Stream<CadLocalRebuild>,
  issue: (file: Uint8Array) => Effect.Effect<Asset, SecretStoreError>,
) => Stream.Stream<CadLocalRebuild>;

// The panel owns the estimate. It is never written into the state observed by
// the worker, Send, measurements, saved models or non-preview subscriptions.
export const sizePictures = (
  mirror: CadMirror["Service"],
  models: CadModels["Service"],
  assemblies: CadAssemblies["Service"],
  estimate: Estimate,
  warm: Effect.Effect<void>,
  read: (id: string) => Effect.Effect<Uint8Array, PlatformError.PlatformError>,
  scope: Scope.Scope,
) => {
  // A checked preview can replace the image before the local worker finishes.
  // Keep only its bounds until the real rebuild for that edit is available.
  const pending = new Map<ThreadId, { revision: number; key: string; boxes: Boxes }>();
  const disabled = new Set<string>();
  const checking = new Set<string>();
  const check = Effect.fnUntraced(function* (
    threadId: ThreadId,
    revision: number,
    actual: NonNullable<CadLocalResult["partly"]>,
  ) {
    const last = pending.get(threadId);
    if (!last || last.revision !== revision) return;
    pending.delete(threadId);
    const { boxes, key } = last;
    const { modelId, made } = actual;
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
      Effect.ignoreCause,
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
            const [change] = draft.variableChanges;
            if (
              !draft.manifest ||
              !change ||
              draft.variableChanges.length !== 1 ||
              draft.operations.length ||
              draft.partLooks?.length ||
              draft.workingFilesProblem ||
              draft.otherParts?.length ||
              draft.documentHistory ||
              !sameJson(draft.baseFeatures, draft.workingFeatures)
            )
              return null;
            const row = draft.variableStudios
              .find((s) => s.elementId === change.elementId)
              ?.variables.find((v) => v.name === change.name);
            if (row?.type !== "LENGTH") return null;
            const value = literalLength(row.expression);
            const target = literalLength(change.expression);
            if (value === null || target === null || value === target) return null;
            if (yield* assemblies.readFrom(input)) return null;
            const { source, accountId } = draft.manifest;
            const key = [accountId, source.documentId, change.elementId, change.name].join("/");
            if (disabled.has(key) || checking.has(key)) return null;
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
            const drawn = yield* estimate({
              path: base.onshapePath,
              value,
              target,
              features: draft.workingFeatures,
              original: insertedVariables({ ...draft, variableChanges: [] }),
              variables: insertedVariables(draft),
            });
            if (!drawn || disabled.has(key) || checking.has(key)) return null;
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
                };
                if (disabled.has(key) || checking.has(key) || finished >= draft.revision) {
                  release();
                  return null;
                }
                pending.set(input.threadId, { revision: draft.revision, key, boxes });
                shown = { picture, release };
                return picture;
              }),
            );
          },
          Effect.orElseSucceed(() => null),
        );

        // Only edits committed during this subscription can start work. Once a
        // real picture arrives, even a retry of that revision must not undo it.
        let finished = -1;
        const edits = mirror.committedSizes(input).pipe(Stream.prepend([null]));
        return Stream.zipLatestAll(results, edits).pipe(
          Stream.switchMap(([state, draft]) => {
            finished = Math.max(
              finished,
              state.result?.draftRevision ?? -1,
              state.partPicture?.result.draftRevision ?? -1,
              state.drawing?.draftRevision ?? -1,
              state.afterSend?.draftRevision ?? -1,
              state.preview?._tag === "ready" || state.preview?._tag === "failed"
                ? state.preview.draftRevision
                : -1,
              (state.rebuilding ?? 0) - 1,
            );
            if (!draft || draft.revision <= finished || state.rebuilding !== draft.revision) {
              clear();
              return Stream.make(state);
            }
            if (shown?.picture.draftRevision === draft.revision)
              return Stream.make({ ...state, estimate: shown.picture });
            clear();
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
        );
      }),
    );
  return { check, withEstimates };
};
