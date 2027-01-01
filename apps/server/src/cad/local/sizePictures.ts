import type {
  CadDraft,
  CadDrawingCoverage,
  CadLocalRebuild,
  CadLocalResult,
  ThreadId,
  CadPartStudioRef,
  CadSizeEstimate,
  CadThreadInput,
  OnshapeFeatureId,
  OnshapeFeature,
} from "@t3tools/contracts";
import { sourceFile, tokenize } from "@t3tools/featurescript";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as Schema from "effect/Schema";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { SecretStoreError } from "../../auth/ServerSecretStore.ts";
import type { CadAssemblies } from "../assembly/CadAssemblies.ts";
import { isJsonObject } from "../batch/sameFeatureJson.ts";
import type { CadMirror, CommittedSizes } from "../mirror/CadMirror.ts";
import { sameJson } from "../mirror/featureList.ts";
import { insertedVariables } from "../mirror/variableChanges.ts";
import type { CadModels } from "../models/CadModels.ts";
import { compareEstimate, type Boxes } from "./estimateFile.ts";
import { inversePlan, type MirrorPair } from "./inverseBodies.ts";
import { drawingLooks } from "../models/partLooks.ts";
import { readModelHeader } from "../models/readModelHeader.ts";
import { drawingCoverage, uncheckedDeletion } from "./drawingCoverage.ts";
import { bodyEdits, deletionKind, literalLength } from "./previewBodies.ts";
import type { BuildRequest } from "./workerMessages.ts";

export interface EstimateInput {
  readonly path: string;
  readonly previous?: {
    path: string;
    origins: Readonly<Record<string, string>>;
    sketchSigns: Readonly<Record<string, readonly [number, number]>>;
  };
  readonly value: number;
  readonly target: number;
  readonly original: BuildRequest["variables"];
  readonly variables: BuildRequest["variables"];
  readonly features: BuildRequest["features"];
  readonly edits?: BuildRequest["features"];
  readonly restore?: MirrorPair;
  readonly omitted?: readonly string[];
}
export interface EstimateResult {
  readonly file: Uint8Array;
  readonly boxes: Boxes;
  readonly made?: readonly { partId: string; syncedPartId?: string }[];
  readonly omitted?: readonly string[];
  readonly uncheckedDeletions?: readonly OnshapeFeatureId[];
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

type Previous = {
  picture: NonNullable<CadLocalRebuild["retained"]>;
  kept?: { result: CadLocalResult; coverage: CadDrawingCoverage };
  base: string;
  estimate: boolean;
  partly: CadLocalResult["partly"];
  edits: Pick<
    CadDraft,
    "operations" | "workingFeatures" | "variableChanges" | "variableTables" | "partLooks"
  >;
};

// A sketch edge can have the same name as the feature. In query text only
// the argument to makeId names the feature, never the edge name beside it.
function sameDefinition(
  old: OnshapeFeature,
  current: OnshapeFeature,
  ids: ReadonlyMap<string, string>,
) {
  const visit = (value: Schema.Json, key: string): Schema.Json => {
    if (Array.isArray(value)) return value.map((item: Schema.Json) => visit(item, key));
    if (isJsonObject(value))
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v, k)]));
    if (typeof value !== "string") return value;
    if (key === "featureId" || key === "featureIds") return ids.get(value) ?? value;
    if (key !== "queryString" && key !== "queryStatement") return value;
    const { tokens, diagnostics } = tokenize(sourceFile("pick", value));
    if (diagnostics.length) return value;
    let text = value;
    for (let i = tokens.length - 2; i >= 2; --i) {
      const t = tokens[i]!;
      if (
        t.kind !== "string" ||
        tokens[i - 2]?.value !== "makeId" ||
        tokens[i - 1]?.value !== "(" ||
        tokens[i + 1]?.value !== ")"
      )
        continue;
      const id = ids.get(t.value);
      if (id) text = text.slice(0, t.start) + JSON.stringify(id) + text.slice(t.end);
    }
    return text;
  };
  const renamed = { ...old, featureId: current.featureId, name: current.name };
  return sameJson(ids.size ? visit(renamed, "") : renamed, current);
}

// Describe the pixels we already have against the current edits. A removed
// edit needs a notice, but never counts against a new drawing. A replacement
// under the same id or size name must not inherit the old edit's status.
function retainedCoverage(previous: Previous, draft: CadDraft) {
  const before = previous.picture.coverage;
  const current = drawingCoverage(draft).coverage;
  if (!current || !sameJson(before.source, current.source)) return undefined;

  // Inserting a feature changes the next addition's afterFeatureId. Compare
  // its definition and the relative order of surviving features instead.
  const positions = new Map(draft.workingFeatures.map((f, i) => [f.featureId, i]));
  // A rewrite can give each addition a fresh id. Walk in definition order
  // so the plane's new id is known when comparing its mirror, and so on.
  const additions = previous.edits.operations.flatMap((op) =>
    op._tag === "add-feature" ? [op.feature] : [],
  );
  const mapped = new Map<OnshapeFeatureId, OnshapeFeatureId>();
  const original = new Map<OnshapeFeatureId, OnshapeFeatureId>();
  const uncertain = new Set<OnshapeFeatureId>();
  const drawn = new Set(before.features.filter((f) => f.drawn).map((f) => f.featureId));
  for (const op of draft.operations) {
    if (op._tag !== "add-feature") continue;
    const { feature } = op;
    const survives = additions.some((old) => old.featureId === feature.featureId);
    const candidates = additions.filter(
      (old) =>
        old.featureType === feature.featureType &&
        (survives
          ? old.featureId === feature.featureId
          : !positions.has(old.featureId) && !mapped.has(old.featureId)),
    );
    const matches = candidates.filter((old) => sameDefinition(old, feature, mapped));
    if (matches.length === 1) {
      const id = matches[0]!.featureId;
      original.set(feature.featureId, id);
      if (feature.featureId !== id) mapped.set(id, feature.featureId);
    } else if (candidates.some((f) => drawn.has(f.featureId) && !positions.has(f.featureId))) {
      // Do not label an uncertain match drawn, or discard the old picture
      // in favor of one that explicitly leaves that operation out.
      uncertain.add(feature.featureId);
    }
  }
  const unresolved = additions.some((f) => !positions.has(f.featureId) && !mapped.has(f.featureId));
  let last = -1;
  const ordered = previous.edits.workingFeatures.every((f) => {
    const index = positions.get(mapped.get(f.featureId) ?? f.featureId);
    if (index === undefined) return true;
    if (index <= last) return false;
    last = index;
    return true;
  });
  const features = current.features.map(({ featureId, name }, index) => {
    const op = draft.operations[index]!;
    const id =
      op._tag === "add-feature"
        ? original.get(featureId)
        : previous.edits.operations.some((old) =>
              op._tag === "update-feature" &&
              old._tag === "update-feature" &&
              old.feature.featureId === featureId
                ? sameDefinition(old.feature, op.feature, mapped)
                : sameJson(op, old),
            )
          ? featureId
          : undefined;
    // If we cannot pair the old definitions, a surviving edit may only
    // differ because a pick now refers to one of the rewritten additions.
    if ((id && !ordered && drawn.has(id)) || (!id && unresolved && drawn.has(featureId)))
      uncertain.add(featureId);
    const old = ordered && id && before.features.find((f) => f.featureId === id);
    const deletion =
      op._tag !== "delete-feature" ? deletionKind(draft.baseFeatures, op.feature) : undefined;
    return old
      ? {
          ...old,
          featureId,
          ...(name && { name }),
          ...(deletion === "handwritten" && { unchecked: true as const }),
        }
      : {
          featureId,
          ...(name && { name }),
          drawn: false,
          ...(deletion &&
            deletion !== "generated" && {
              unchecked: true as const,
              reason: `The deletion “${name || featureId}” couldn't be checked. Its parts may still be shown.`,
            }),
        };
  });
  const sizes = current.sizes.map(({ elementId, name }, index) => {
    const unchanged = previous.edits.variableChanges.some((old) =>
      sameJson(old, draft.variableChanges[index]),
    );
    const old = unchanged && before.sizes.find((s) => s.elementId === elementId && s.name === name);
    return old || { elementId, name, drawn: false };
  });
  for (const { featureId, name, drawn } of before.features) {
    // An uncertain deletion can still have removed a solid from the worker
    // drawing. An estimate records every removal it applied as drawn.
    const deleted =
      !previous.estimate &&
      previous.edits.operations.some(
        (op) => op._tag === "delete-feature" && op.featureId === featureId,
      );
    if (
      (drawn || deleted) &&
      !(ordered && mapped.has(featureId)) &&
      !features.some((f) => f.featureId === featureId)
    )
      features.push({ featureId, ...(name && { name }), drawn: false, removed: true });
  }
  for (const { elementId, name, drawn, missingParts, uncertainParts } of before.sizes)
    if (
      (drawn || missingParts?.length || uncertainParts?.length) &&
      !sizes.some((s) => s.elementId === elementId && s.name === name)
    )
      sizes.push({ elementId, name, drawn: false, removed: true });
  // The older pixels contain exactly the looks applied then, even when
  // only the color changed or Undo removed a name.
  const looks: Array<NonNullable<CadDrawingCoverage["looks"]>[number]> = (current.looks ?? []).map(
    (look, index) => {
      const old = previous.edits.partLooks?.findIndex((l) => sameJson(l, draft.partLooks?.[index]));
      return (old !== undefined && before.looks?.[old]) || look;
    },
  );
  for (const old of before.looks ?? []) {
    if (old.drawn && !looks.some((l) => l.madeBy === old.madeBy && l.nth === old.nth))
      looks.push({ ...old, drawn: false, removed: true });
  }
  // A later feature cannot affect an earlier pick. Check removed edits
  // in the old order, and keep the warning when either position is unknown.
  const missingSize = sizes.some((s) => !s.drawn);
  const missing = features.filter((f) => !f.drawn);
  if (missingSize || missing.length) {
    const prior = new Map(previous.edits.workingFeatures.map((f, i) => [f.featureId, i]));
    for (const [index, op] of draft.operations.entries()) {
      const f = features[index]!;
      if (
        !f.drawn ||
        op._tag === "delete-feature" ||
        op.feature.featureType !== "deleteBodies" ||
        op.feature.suppressed
      )
        continue;
      const affects = missing.some((edit) => {
        const order = edit.removed ? prior : positions;
        const deletion = edit.removed ? (original.get(f.featureId) ?? f.featureId) : f.featureId;
        const at = order.get(deletion);
        const changed = order.get(edit.featureId);
        return at === undefined || changed === undefined || changed < at;
      });
      if (missingSize || affects)
        features[index] = {
          ...f,
          ...uncheckedDeletion(f.name || f.featureId, deletionKind(draft.baseFeatures, op.feature)),
        };
    }
  }
  const coverage = { source: current.source, features, sizes, ...(looks.length && { looks }) };
  return {
    coverage,
    loses: (next?: CadDrawingCoverage) =>
      losesEdits(coverage, next) ||
      next?.features.some((f) => !f.drawn && uncertain.has(f.featureId)),
  };
}

/** The same saved drawings are available to cad_view with or without a panel.
 * Estimates belong only to the subscriber that received their temporary file. */
export function workerPicture(
  previous: Previous | undefined,
  draft: CadDraft,
  base: string | undefined,
  result: CadLocalResult,
  blocked: (partly: NonNullable<CadLocalResult["partly"]>) => boolean,
): Previous | undefined {
  const { coverage, partly, draftRevision } = result;
  if (
    !base ||
    !draft.manifest ||
    draftRevision !== draft.revision ||
    (!draft.operations.length && !draft.variableChanges.length && !draft.partLooks?.length) ||
    draft.workingFilesProblem ||
    draft.otherParts?.length ||
    (coverage && !sameJson(coverage.source, draft.manifest.source))
  )
    return undefined;
  const modelId = partly?.modelId ?? result.modelId;
  if (
    previous &&
    !previous.estimate &&
    previous.picture.draftRevision < draftRevision &&
    previous.base === base &&
    !(previous.partly && blocked(previous.partly))
  ) {
    const held = retainedCoverage(previous, draft);
    if (held && (!modelId || held.loses(coverage)))
      return { ...previous, kept: { result, coverage: held.coverage } };
  }
  if (!modelId || !coverage || (partly && blocked(partly))) return undefined;
  const { operations, workingFeatures, variableChanges, variableTables } = draft;
  return {
    picture: { modelId, draftRevision, coverage },
    base,
    partly,
    estimate: false,
    edits: {
      operations,
      workingFeatures,
      variableChanges,
      variableTables,
      ...(draft.partLooks && { partLooks: draft.partLooks }),
    },
  };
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
  blocked: (partly: NonNullable<CadLocalResult["partly"]>) => boolean,
  previousFile: (partly: NonNullable<CadLocalResult["partly"]>) => EstimateInput["previous"],
  select: (threadId: ThreadId, result: CadLocalResult, choice: Previous | undefined) => void,
  scope: Scope.Scope,
) {
  const fs = yield* FileSystem.FileSystem;
  // Saving stops new estimates. A picture already shown stays until the
  // same update that delivers its replacement, unless the drawing was rejected.
  type Done = { source: CadPartStudioRef; revision: number };
  type Delivery = "publish" | "withdraw";
  // Another chat can reject the same custom feature and size even after
  // the original drawing has disappeared from this thread's worker state.
  const rejections = yield* SubscriptionRef.make(0);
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
    Done & {
      key: string;
      incremental: boolean;
      boxes: Boxes;
      coverage: CadDrawingCoverage | undefined;
    }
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
      !last.incremental &&
      (losesEdits(last.coverage, coverage) ||
        losesEdits(coverage, last.coverage) ||
        coverage?.sizes.some((s) => s.missingParts?.length || s.uncertainParts?.length))
    )
      return yield* Effect.logInfo("CAD size estimate comparison skipped", {
        reason: "The local drawing and the estimate show different edits.",
        estimated: boxes.size,
        actual: made.length,
      });
    checking.add(key);
    yield* Effect.gen(function* () {
      const file = yield* read(modelId);
      // An incremental picture changes only these occurrences in the
      // previous worker file, retaining their public drawing ids.
      const comparable = last.incremental
        ? made.filter((p) => boxes.has(p.partId)).map(({ partId }) => ({ partId }))
        : made;
      const diff = compareEstimate(boxes, file, comparable);
      if (!diff.matches) disabled.add(key);
      yield* Effect.logInfo("CAD size estimate compared", {
        estimated: boxes.size,
        actual: comparable.length,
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
  // The worker repeats the same result object while its successor builds.
  // A new subscription has no previous pixels and must skip a rejected file.
  const rejected = new WeakSet<CadLocalResult>();
  // Two viewers may disagree when only one has the earlier file. Prefer
  // that drawing while its viewer is open. The last choice survives closing.
  type Views = Map<symbol, Previous | undefined>;
  const panels = new WeakMap<CadLocalResult, Views>();
  const withEstimates: WithEstimates = (input, results, issue) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* warm;
        // Retain the source through a late rejection, even if this stream
        // has already moved on to another lease or a retained picture.
        const derived = new WeakMap<CadSizeEstimate, NonNullable<CadLocalResult["partly"]>>();
        let shown: { picture: CadSizeEstimate; release: () => void } | undefined;
        const clear = () => {
          shown?.release();
          shown = undefined;
        };
        yield* Effect.addFinalizer(() => Effect.sync(clear));
        const draw = Effect.fn("CadLocalRebuilds.estimate")(
          function* ({ draft, before }: CommittedSizes) {
            if (
              !draft.manifest ||
              draft.workingFilesProblem ||
              draft.otherParts?.length ||
              draft.documentHistory ||
              !draft.variableChanges.length ||
              (draft.variableChanges.length > 1 && before.variableChanges.length > 0)
            )
              return null;
            const synced = new Set(draft.baseFeatures.map((f) => f.featureId));
            const kept = draft.workingFeatures.filter((f) => synced.has(f.featureId));
            const changed = !sameJson(kept, draft.baseFeatures);
            const plan = changed ? inversePlan(draft) : null;
            // A quick picture can undo the complete pair, but cannot replay
            // an altered prefix or just one of the two saved operations.
            if (changed && (!plan || plan.keptTail.length || !sameJson(plan.kept, plan.prefix)))
              return null;
            const preview = plan
              ? { ...draft, baseFeatures: plan.prefix, workingFeatures: plan.preview }
              : draft;
            const edits = bodyEdits(preview, "estimate");
            // A checked preview can replace our previous local picture. Only
            // newly added features may be pending, and never a change of hand.
            const earlierIds = new Set(before.workingFeatures.map((f) => f.featureId));
            const required = preview.workingFeatures.filter(
              (f) =>
                !synced.has(f.featureId) &&
                (earlierIds.has(f.featureId) ||
                  f.featureType === "mirror" ||
                  f.featureType === "transform" ||
                  f.featureType === "deleteBodies"),
            );
            if (required.some((f) => !edits?.includes(f))) return null;
            // A full estimate applies one size. Another change can alter the
            // winning body of a ranked pick just as a skipped addition can.
            const skipped = preview.workingFeatures
              .filter(
                (f) =>
                  !synced.has(f.featureId) &&
                  !edits?.includes(f) &&
                  (!f.suppressed || f.suppressionConfigured),
              )
              .map((f) => f.featureId);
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
            // For an additional size, start with the actual worker picture.
            // The current edits still need a rebuild, including any associated cuts.
            const last = prior;
            const earlier = last?.edits.variableChanges ?? [];
            const extra = draft.variableChanges.filter((c) => !earlier.some((v) => sameJson(c, v)));
            const previous =
              !plan &&
              // A sketch-only estimate reuses the previous coverage without
              // replaying deletions. Use the full estimate for those edits.
              !edits?.some((f) => f.featureType === "deleteBodies" && !f.suppressed) &&
              last?.partly?.bodyPreview &&
              !last.estimate &&
              last.base === baseModelId &&
              last.picture.draftRevision === draft.revision - 1 &&
              !blocked(last.partly) &&
              earlier.length &&
              extra.length === 1 &&
              earlier.length + 1 === draft.variableChanges.length &&
              sameJson(last.edits.partLooks ?? [], draft.partLooks ?? []) &&
              sameJson(last.edits.variableTables, draft.variableTables) &&
              sameJson(last.picture.coverage.source, source) &&
              last.edits.workingFeatures.length === draft.workingFeatures.length &&
              last.edits.workingFeatures.every(
                (f, i) => f.featureId === draft.workingFeatures[i]?.featureId,
              ) &&
              last.edits.operations.every((op) => draft.operations.some((now) => sameJson(op, now)))
                ? previousFile(last.partly)
                : undefined;
            const incremental = previous && last && retainedCoverage(last, draft)?.coverage;
            const attempts = incremental
              ? [...extra, ...draft.variableChanges]
              : draft.variableChanges;
            for (const [index, change] of attempts.entries()) {
              const held = index === 0 ? incremental : undefined;
              const row = draft.variableStudios
                .find((s) => s.elementId === change.elementId)
                ?.variables.find((v) => v.name === change.name);
              if (row?.type !== "LENGTH") continue;
              const value = literalLength(row.expression);
              const target = literalLength(change.expression);
              if (value === null || target === null || value === target) continue;
              const key = [
                source.documentId,
                change.elementId,
                change.name,
                held ? "sketch" : "height",
              ].join("/");
              if (disabled.has(key) || checking.has(key)) continue;
              const omitted = [
                ...skipped,
                ...draft.variableChanges.filter((v) => v !== change).map((v) => "#" + v.name),
              ];
              const drawn = yield* estimate({
                path: base.onshapePath,
                value,
                target,
                features: held
                  ? draft.baseFeatures.filter((f) =>
                      draft.workingFeatures.some(
                        (g) => g.featureId === f.featureId && sameJson(f, g),
                      ),
                    )
                  : preview.baseFeatures,
                ...(plan && { restore: plan.tail }),
                ...(held && previous ? { previous } : edits ? { edits, omitted } : {}),
                original: insertedVariables({ ...draft, variableChanges: held ? earlier : [] }),
                variables: insertedVariables({
                  ...draft,
                  variableChanges: held ? draft.variableChanges : [change],
                }),
              });
              if (!drawn || disabled.has(key) || checking.has(key)) continue;
              if (required.some((f) => drawn.omitted?.includes(f.featureId))) continue;
              const { boxes } = drawn;
              const { file, appliedLooks } = drawingLooks(
                drawn.file,
                draft,
                draft.partLooks?.length
                  ? yield* readModelHeader(base.onshapePath).pipe(
                      Effect.provideService(FileSystem.FileSystem, fs),
                    )
                  : undefined,
                drawn.made,
              );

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
                    ...(held &&
                      last && {
                        sourceDrawing: {
                          draftRevision: last.picture.draftRevision,
                          modelId: last.picture.modelId,
                        },
                      }),
                    ...(held
                      ? { coverage: held }
                      : drawingCoverage(
                          draft,
                          undefined,
                          undefined,
                          { ...drawn, appliedLooks },
                          {
                            change,
                            edits: [
                              ...(plan?.tail ?? []),
                              ...(edits?.filter((f) => !drawn.omitted?.includes(f.featureId)) ??
                                []),
                            ],
                          },
                        )),
                  };
                  if (
                    (held && (prior !== last || !last?.partly || blocked(last.partly))) ||
                    disabled.has(key) ||
                    checking.has(key) ||
                    (prior &&
                      !(prior.partly && blocked(prior.partly)) &&
                      prior.base === baseModelId &&
                      retainedCoverage(prior, draft)?.loses(picture.coverage)) ||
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
                    incremental: !!held,
                    coverage: picture.coverage,
                  });
                  if (held && last?.partly) derived.set(picture, last.partly);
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
        let prior: Previous | undefined;
        // Another panel may have kept an older drawing instead of the
        // result this one already received. Each keeps its own choice.
        let accepted: CadLocalResult | null = null;
        const viewer = Symbol();
        let showing: CadLocalResult | undefined;
        const share = (result: CadLocalResult, views: Views) => {
          const choices = [...views.values()];
          select(input.threadId, result, choices.find((p) => p?.kept) ?? choices[0]);
        };
        const choose = (result?: CadLocalResult, choice?: Previous) => {
          if (showing && showing !== result) {
            const others = panels.get(showing);
            if (others?.delete(viewer) && others.size) share(showing, others);
          }
          showing = result;
          if (!result) return;
          const views = panels.get(result) ?? new Map<symbol, Previous | undefined>();
          views.set(viewer, choice);
          panels.set(result, views);
          share(result, views);
        };
        yield* Effect.addFinalizer(() => Effect.sync(() => choose()));
        const replacedThrough = (state: CadLocalRebuild) =>
          Math.max(
            state.verdict?.models ? state.verdict.draftRevision : -1,
            state.partPicture?.result.draftRevision ?? -1,
            state.drawing?.draftRevision ?? -1,
            state.afterSend?.draftRevision ?? -1,
            state.preview?._tag === "ready" ||
              (state.preview?._tag === "failed" && state.preview.partial)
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
              (prior?.partly && blocked(prior.partly)) ||
              (prior?.estimate &&
                last?.delivery === "withdraw" &&
                last.revision === visible.draftRevision &&
                sameJson(last.source, visible.coverage.source)))
          )
            prior = undefined;
          const repeat = !picture && result && result !== accepted && rejected.has(result);
          // A synced-body drawing is already visible while the strict pass runs.
          if (state.rebuilding !== null && state.rebuilding !== revision && !picture && !repeat)
            return state;
          if (
            revision === undefined ||
            state.partPicture ||
            state.drawing ||
            state.afterSend ||
            replaced >= revision
          ) {
            prior = undefined;
            return state;
          }
          const draft = yield* mirror.readDraft(input).pipe(Effect.orElseSucceed(() => null));
          // The save can reach this stream before the worker starts. Keep
          // the decision for the repeated result, including its own labels.
          if (!draft || draft.revision !== revision) {
            if (!repeat) return state;
            if (
              !draft?.manifest ||
              (!draft.operations.length &&
                !draft.variableChanges.length &&
                !draft.partLooks?.length) ||
              draft.workingFilesProblem ||
              draft.otherParts?.length ||
              !sameJson(draft.manifest.source, prior?.picture.coverage.source)
            )
              prior = undefined;
            return prior?.kept?.result === result
              ? { ...state, retained: { ...prior.picture, coverage: prior.kept.coverage } }
              : { ...state, result: null };
          }
          const coverage = picture?.coverage ?? result?.coverage;
          const source = draft.manifest?.source;
          if (
            !source ||
            (!draft.operations.length && !draft.variableChanges.length && !draft.partLooks?.length)
          ) {
            prior = undefined;
            return state;
          }
          const base = yield* models
            .shapesOf(input.threadId, source)
            .pipe(Effect.orElseSucceed(() => null));
          const previous = prior;
          prior = undefined;
          if (
            (coverage && !sameJson(coverage.source, source)) ||
            base?.synced !== "same" ||
            !base.shapeModelId ||
            draft.workingFilesProblem ||
            draft.otherParts?.length
          )
            return state;
          if (!picture) {
            if (!result) return state;
            prior = workerPicture(previous, draft, base.shapeModelId, result, blocked);
            if (!prior?.kept) return state;
            rejected.add(result);
            return { ...state, retained: { ...prior.picture, coverage: prior.kept.coverage } };
          }
          const partly = derived.get(picture);
          if (
            coverage &&
            !(partly && blocked(partly)) &&
            picture.baseModelId === base.shapeModelId &&
            deliveryFor(input.threadId, draft) !== "withdraw"
          )
            prior = {
              picture: { modelId: picture.modelId, draftRevision: revision, coverage },
              base: base.shapeModelId,
              partly,
              estimate: true,
              edits: {
                operations: draft.operations,
                ...(draft.partLooks && { partLooks: draft.partLooks }),
                workingFeatures: draft.workingFeatures,
                variableChanges: draft.variableChanges,
                variableTables: draft.variableTables,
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
        const states = Stream.zipLatestAll(results, edits, local).pipe(
          Stream.switchMap(([state, saved, last]) => {
            const draft = saved?.draft;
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
            // Keep the panel's lease only when there is no worker file and
            // the result explicitly missed the size this picture draws.
            // A real file wins even if it could not attribute every change.
            const result = state.result;
            if (
              visible &&
              draft &&
              state.rebuilding === null &&
              result?.draftRevision === visible.draftRevision &&
              !result.modelId &&
              !result.partly &&
              replaced < visible.draftRevision &&
              finished === visible.draftRevision &&
              draft.revision >= visible.draftRevision &&
              delivery !== "withdraw" &&
              !(last?.revision === visible.draftRevision && last.delivery === "withdraw") &&
              sameJson(visible.source, draft.manifest?.source) &&
              sameJson(visible.source, result.coverage?.source) &&
              visible.coverage?.sizes.some(
                (s) =>
                  s.drawn &&
                  result.coverage?.sizes.some(
                    (t) => t.elementId === s.elementId && t.name === s.name && !t.drawn,
                  ),
              )
            )
              return Stream.fromEffect(
                models.shapesOf(input.threadId, visible.source).pipe(
                  Effect.orElseSucceed(() => null),
                  Effect.map((base) => {
                    if (base?.synced === "same" && base.shapeModelId === visible.baseModelId)
                      return { ...state, estimate: visible };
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
                Stream.fromEffect(draw(saved)).pipe(
                  Stream.filter((picture) => picture !== null),
                  Stream.map((estimate) => ({ ...state, estimate })),
                ),
              ),
            );
          }),
          Stream.changes,
        );
        return Stream.zipLatestAll(states, SubscriptionRef.changes(rejections)).pipe(
          Stream.mapEffect(([state]) => keepPrevious(state)),
          Stream.map((state) => {
            // A checked preview may retire the previous file while the
            // worker is still busy. Carry that choice forward without
            // treating the repeated older result as newly accepted.
            const { result, rebuilding, retained } = state;
            if (result && state.estimate) {
              // A settled estimate replaces the old drawing, but its
              // temporary file is only available to this panel.
              if (rebuilding === null && result.draftRevision === state.estimate.draftRevision)
                choose(result);
            } else if (result) {
              const current = rebuilding === null || rebuilding === result.draftRevision;
              if (retained || current || replacedThrough(state) >= result.draftRevision)
                choose(result, prior);
              if (current && !retained) accepted = result;
            }
            // Recheck after the async draft and model reads. A different
            // subscriber may have rejected the source while we waited.
            const source = state.estimate && derived.get(state.estimate);
            if (!source || !blocked(source)) return state;
            if (shown?.picture === state.estimate) clear();
            const { estimate: _, ...without } = state;
            return without;
          }),
          Stream.changes,
        );
      }),
    );
  return {
    settle,
    withEstimates,
    recheck: SubscriptionRef.update(rejections, (n) => n + 1),
  };
});
