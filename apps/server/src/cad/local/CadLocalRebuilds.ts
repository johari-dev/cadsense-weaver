import {
  type CadDraft,
  type CadLocalError,
  type CadLocalFeature,
  type CadLocalRebuild,
  type CadLocalResult,
  type CadLocalStop,
  CadRequestError,
  type CadThreadInput,
  type OnshapeFeature,
  type OnshapeFeatureId,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../../config.ts";
import { isEdited, sameFeatureJson } from "../batch/sameFeatureJson.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import { wordlessReferences } from "../mirror/featureList.ts";
import * as CadModels from "../models/CadModels.ts";
import * as LocalBuilder from "./LocalBuilder.ts";
import type { BuildRequest, Comparison } from "./workerMessages.ts";

/**
 * Rebuilds each thread's draft on this computer. Never contacts Onshape and never changes the draft.
 * What it says is about this computer only: see `CadLocalResult`.
 */
export class CadLocalRebuilds extends Context.Service<
  CadLocalRebuilds,
  {
    /**
     * The current state, then every change. Rebuilds the draft after each edit while anyone listens.
     * Stays open without a local copy, or with one that cannot be read.
     */
    readonly watch: (input: CadThreadInput) => Stream.Stream<CadLocalRebuild>;
    /** The result for the draft as it is now, or a newer one if it is edited meanwhile. */
    readonly rebuild: (input: CadThreadInput) => Effect.Effect<CadLocalResult, CadLocalError>;
  }
>()("t3/cad/local/CadLocalRebuilds") {}

/** Moving the mouse across the sidebar listens to each thread for a moment, and edits come in bursts. */
const SETTLE_TIME = "400 millis";

type Features = ReadonlyArray<OnshapeFeature>;

interface Rebuilding {
  /** Its own, because another thread may be building before this one's is stored. */
  readonly modelPath: string;
  readonly state: SubscriptionRef.SubscriptionRef<CadLocalRebuild>;
  /** What the draft was made from, and what is known of its shape. */
  base: {
    readonly features: Features;
    /** Null before it was tried. */
    readonly verdict: {
      /** Null when the worker ended before it could say. */
      readonly comparison: Comparison | null;
      /** Onshape's shape and the sketch text it was made with. Another sync can bring others. */
      readonly madeWith: string;
    } | null;
  } | null;
  /** The last rebuild, which may be done. */
  running: Fiber.Fiber<void> | null;
}

const EMPTY: CadLocalRebuild = { rebuilding: null, result: null };

const changedIds = ({ operations }: CadDraft) =>
  new Set(
    operations.map((operation) =>
      operation._tag === "delete-feature" ? operation.featureId : operation.feature.featureId,
    ),
  );

/** The draft's changes that a shape with only `built` in it does not show. See `CadLocalResult`. */
const leftOutOf = (draft: CadDraft, built: ReadonlySet<OnshapeFeatureId>, hasShape: boolean) => {
  const kept = new Set(draft.workingFeatures.map(({ featureId }) => featureId));
  const isAfterMissing = (deleted: OnshapeFeatureId) =>
    draft.baseFeatures
      .slice(
        0,
        draft.baseFeatures.findIndex(({ featureId }) => featureId === deleted),
      )
      .some(({ featureId }) => kept.has(featureId) && !built.has(featureId));

  return draft.operations.flatMap((operation): Array<CadLocalResult["leftOut"][number]> => {
    if (operation._tag === "delete-feature") {
      const { featureId } = operation;
      if (hasShape && !isAfterMissing(featureId)) return [];
      const name = draft.baseFeatures.find((one) => one.featureId === featureId)?.name ?? featureId;
      return [{ featureId, name, change: "deleted" }];
    }
    const { featureId, name } = operation.feature;
    if (hasShape && built.has(featureId)) return [];
    return [{ featureId, name, change: operation._tag === "add-feature" ? "added" : "edited" }];
  });
};

const ENDED: Record<LocalBuilder.BuildEnded["reason"], string> = {
  "out-of-time": "This took too long to build on this computer, so it was stopped.",
  "out-of-memory": "This needs more memory than a rebuild on this computer may use.",
  crashed: "The rebuild on this computer stopped working here.",
};

const NOT_COMPARED =
  "Without your changes, this computer could not build the whole part and compare it with Onshape's. So no shape is shown.";

/** Why there is no shape, for a draft of a part that was not found to be the same as in Onshape. */
const withoutShape = (comparison: Comparison | null, stop: CadLocalStop | null): CadLocalStop => {
  if (comparison?.result === "differs")
    return {
      featureId: null,
      reason: "differs-from-onshape",
      message: `Without your changes, this computer does not build the part as Onshape does: ${comparison.how}. So no shape is shown.`,
    };
  if (stop === null) return { featureId: null, reason: "not-compared", message: NOT_COMPARED };
  const message = /[.!?]$/.test(stop.message) ? stop.message : `${stop.message}.`;
  return { ...stop, message: `${message} ${NOT_COMPARED}` };
};

const make = Effect.fn("CadLocalRebuilds.make")(function* (
  options: LocalBuilder.LocalBuilderOptions,
) {
  const mirror = yield* CadMirror.CadMirror;
  const models = yield* CadModels.CadModels;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const builder = yield* LocalBuilder.make(options);
  const { stateDir } = yield* ServerConfig.ServerConfig;
  // On the disk the models are kept on, so that a finished file can be renamed into place.
  const folder = path.join(stateDir, "cad", "local-builds");
  // What a server that was killed left behind. Without it, nothing is lost but some space.
  yield* fs.remove(folder, { recursive: true, force: true }).pipe(Effect.ignore({ log: true }));

  /** Two that ask at once, such as the panel and an agent, start one rebuild. */
  const starting = yield* KeyedLock.make<ThreadId>();
  const threads = new Map<ThreadId, Rebuilding>();
  const entryOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const known = threads.get(threadId);
    if (known !== undefined) return known;
    const state = yield* SubscriptionRef.make(EMPTY);
    const entry = threads.get(threadId) ?? {
      modelPath: path.join(folder, `${threads.size}.cadm`),
      state,
      base: null,
      running: null,
    };
    threads.set(threadId, entry);
    return entry;
  });

  interface ToBuild {
    readonly threadId: ThreadId;
    readonly modelPath: string;
    readonly features: Features;
    readonly mayFail: ReadonlyArray<OnshapeFeatureId>;
    readonly sketchText: BuildRequest["sketchText"];
  }

  /** Builds the unedited part and compares it with Onshape's shape. Null when the worker ended. */
  const compareBase = Effect.fn("CadLocalRebuilds.compareBase")(function* (
    { threadId, ...rest }: ToBuild,
    onshape: NonNullable<BuildRequest["onshape"]>,
  ): Effect.fn.Return<Comparison | null> {
    const request = { ...rest, draft: threadId, onshape };
    const first = yield* builder.build(request);
    // A crash can be chance.
    const last =
      first.type === "ended" && first.reason === "crashed" ? yield* builder.build(request) : first;
    return last.type === "built" ? last.comparison : null;
  });

  /** Builds `features`, and once more without the feature that ended the worker, if one did. */
  const build = Effect.fn("CadLocalRebuilds.build")(function* (input: ToBuild) {
    const { threadId, features, ...rest } = input;
    const request = { ...rest, draft: threadId, onshape: null };
    const first = yield* builder.build({ ...request, features });
    if (first.type === "built") return first;
    const { reason, featureId } = first;
    const ended: CadLocalStop = { featureId, reason, message: ENDED[reason] };
    const notBuilt = (from: number) =>
      features.slice(from).map((feature): CadLocalFeature => ({
        featureId: feature.featureId,
        status: "NOT_BUILT",
        message: null,
        parameterId: null,
      }));
    const nothing = {
      features: notBuilt(0),
      stop: { ...ended, featureId: features[0]?.featureId ?? null },
      modelId: null,
    };
    const at = features.findIndex((feature) => feature.featureId === featureId);
    if (at <= 0) return at === 0 ? nothing : { ...nothing, stop: ended };
    const before = yield* builder.build({ ...request, features: features.slice(0, at) });
    // It ended before that feature this time, so nothing it says can be relied on.
    if (before.type === "ended") return { ...nothing, stop: { ...ended, featureId: null } };
    return {
      ...before,
      features: [...before.features, ...notBuilt(at)],
      stop: before.stop ?? ended,
    };
  });

  /** Rebuilds what `draft` holds. The unedited part is checked against Onshape's shape first. */
  const rebuildDraft = Effect.fn("CadLocalRebuilds.rebuildDraft")(function* (
    threadId: ThreadId,
    entry: Rebuilding,
    draft: CadDraft,
  ) {
    const { baseFeatures, workingFeatures, manifest, revision } = draft;
    const { modelPath } = entry;
    const inBase = wordlessReferences(baseFeatures);
    const inDraft = wordlessReferences(workingFeatures);
    const textPath = inBase.size === 0 ? null : yield* mirror.sketchText({ threadId });
    const textFor = (keys: Iterable<string>) =>
      textPath === null ? null : { path: textPath, keys: [...keys] };
    const changed = changedIds(draft);
    const failing = baseFeatures
      .map(({ featureId }) => featureId)
      .filter((featureId) => manifest?.featureStatuses[featureId] === "ERROR");

    yield* fs.makeDirectory(folder, { recursive: true });
    const onshapePath = yield* models.onshapeShape(threadId);
    const madeWith = `${onshapePath ?? "no shape"} ${textPath ?? "no text"}`;
    const known = entry.base?.verdict;
    let comparison: Comparison | null;
    if (baseFeatures.length === 0) {
      // Nothing is built from no features, here as in Onshape. A part started here begins like this.
      comparison = { result: onshapePath === null ? "same" : "not-compared" };
    } else if (known?.madeWith === madeWith) {
      comparison = known.comparison;
    } else {
      // An older shape was compared with something else.
      yield* SubscriptionRef.update(entry.state, (state) => ({ ...state, result: null }));
      comparison = yield* compareBase(
        {
          threadId,
          modelPath,
          features: baseFeatures,
          mayFail: failing,
          sketchText: textFor(inBase.keys()),
        },
        { path: onshapePath },
      );
      entry.base = { features: baseFeatures, verdict: { comparison, madeWith } };
    }
    const built = yield* build({
      threadId,
      modelPath,
      features: workingFeatures,
      mayFail: failing.filter((featureId) => !changed.has(featureId)),
      // The text says what the base referred to, which is wrong for a reference that was changed.
      sketchText: textFor(
        [...inDraft].flatMap(([key, reference]) =>
          isEdited(inBase.get(key), reference) ? [] : [key],
        ),
      ),
    });

    const states = new Map(built.features.map(({ featureId, status }) => [featureId, status]));
    // The draft got past every feature of the base, so the base may be built the next time.
    if (
      comparison === null &&
      baseFeatures.every(({ featureId }) => states.get(featureId) !== "NOT_BUILT")
    )
      entry.base = { features: baseFeatures, verdict: null };

    // Only a part that is known to be built here as in Onshape has a shape to show.
    const isTrusted = comparison?.result === "same";
    const stop = isTrusted ? built.stop : withoutShape(comparison, built.stop);
    const modelId = isTrusted ? built.modelId : null;
    /** Without a feature to blame, every change is left out, unless it was built all the same. */
    const isShapeKnown = stop === null || stop.featureId !== null || stop.reason === "not-compared";
    const inShape = new Set(
      built.features.flatMap(({ featureId, status }) =>
        status === "NOT_BUILT" || featureId === stop?.featureId ? [] : [featureId],
      ),
    );
    if (modelId === null) yield* models.dropLocal(threadId);
    else yield* models.saveLocal({ threadId, draftRevision: revision, modelPath, modelId });
    const result: CadLocalResult = {
      draftRevision: revision,
      features: built.features,
      stop,
      leftOut: stop === null ? [] : leftOutOf(draft, inShape, isShapeKnown),
      hasModel: modelId !== null,
    };
    yield* SubscriptionRef.set(entry.state, { rebuilding: null, result });
  });

  /** Takes `draft` in hand instead of an older one. Does nothing if that is done or under way. */
  const take = Effect.fn("CadLocalRebuilds.take")(function* (
    threadId: ThreadId,
    entry: Rebuilding,
    draft: CadDraft,
  ) {
    const { revision, baseFeatures } = draft;
    const isSameBase = entry.base !== null && sameFeatureJson(entry.base.features, baseFeatures);
    const { rebuilding } = yield* SubscriptionRef.get(entry.state);
    if (isSameBase && rebuilding === revision) return;
    // Before anything is changed for the new one, or the older could still have the last word.
    if (entry.running !== null) yield* Fiber.interrupt(entry.running);
    const { result } = yield* SubscriptionRef.get(entry.state);
    if (isSameBase && result?.draftRevision === revision) return;

    if (!isSameBase) entry.base = { features: baseFeatures, verdict: null };
    yield* SubscriptionRef.set(entry.state, {
      rebuilding: revision,
      // A shape made from another base would pass for this part.
      result: isSameBase ? result : null,
    });
    const work = rebuildDraft(threadId, entry, draft).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("Could not rebuild a CAD draft on this computer.", { cause }).pipe(
            Effect.andThen(
              SubscriptionRef.update(entry.state, (state) => ({ ...state, rebuilding: null })),
            ),
          ),
      ),
      // Only interruption is left, but its type still names the errors handled above.
      Effect.orDie,
    );
    entry.running = yield* Effect.forkIn(Effect.interruptible(work), scope);
  }, Effect.uninterruptible);

  /** Starts on the draft as it is now, and says which one that is. */
  const start = Effect.fn("CadLocalRebuilds.start")(
    function* (threadId: ThreadId) {
      const entry = yield* entryOf(threadId);
      const draft = yield* mirror.readDraft({ threadId });
      yield* take(threadId, entry, draft);
      return draft.revision;
    },
    (effect, threadId) => starting.withLock(threadId, effect),
  );

  const watch: CadLocalRebuilds["Service"]["watch"] = ({ threadId }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const entry = yield* entryOf(threadId);
        yield* mirror.status({ threadId }).pipe(
          Stream.tapError((error) => Effect.logWarning("Could not follow a CAD draft.", { error })),
          // An unreadable copy can be imported again, and a full disk passes. Ends with the listener.
          Stream.retry(Schedule.spaced("5 seconds")),
          Stream.debounce(SETTLE_TIME),
          Stream.runForEach(({ copy }) =>
            copy === null ? Effect.void : Effect.ignore(start(threadId), { log: true }),
          ),
          Effect.forkScoped,
        );
        return SubscriptionRef.changes(entry.state);
      }),
    );

  const rebuild: CadLocalRebuilds["Service"]["rebuild"] = Effect.fn("CadLocalRebuilds.rebuild")(
    function* ({ threadId }) {
      const revision = yield* start(threadId);
      const { state } = yield* entryOf(threadId);
      const done = yield* SubscriptionRef.changes(state).pipe(
        Stream.filter(
          ({ rebuilding, result }) =>
            rebuilding === null || (result !== null && result.draftRevision >= revision),
        ),
        Stream.runHead,
      );
      const result = Option.getOrUndefined(done)?.result;
      // It failed for a reason that is in the log, such as a full disk.
      if (!result || result.draftRevision < revision)
        return yield* new CadRequestError({ reason: "storage-failed" });
      return result;
    },
  );

  return CadLocalRebuilds.of({ watch, rebuild });
});

export const layerWith = (options: LocalBuilder.LocalBuilderOptions) =>
  Layer.effect(CadLocalRebuilds, make(options));
export const layer = layerWith(LocalBuilder.DEFAULT_OPTIONS);
