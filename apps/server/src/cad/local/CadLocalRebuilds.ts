// oxlint-disable effecttsgo/node-builtin-import -- sha256 of what a shape is made of, as elsewhere in the server
import * as NodeCrypto from "node:crypto";

import {
  type CadDraft,
  type CadDraftVerdict,
  type CadReadyPreview,
  type CadLocalError,
  type CadLocalFeature,
  type CadLocalRebuild,
  CadLocalResult,
  type CadLocalStop,
  CadRequestError,
  type CadMilestoneId,
  type CadModelBase,
  type CadModelHeader,
  type CadPartStudioRef,
  type CadReadMilestoneInput,
  type CadShapeCheck,
  type CadThreadInput,
  type OnshapeFeature,
  type OnshapeFeatureId,
  type ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { shownName } from "@t3tools/shared/cadNames";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../../config.ts";
import * as CadAssemblies from "../assembly/CadAssemblies.ts";
import { withValues } from "../batch/tables.ts";
import { isEdited } from "../batch/sameFeatureJson.ts";
import { mateQueries } from "../mates/solvePositions.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import { featureSources, studioRoots } from "./featureSources.ts";
import { contentIdOf, sameJson, wordlessReferences } from "../mirror/featureList.ts";
import { hasSameTables, insertedVariables } from "../mirror/variableChanges.ts";
import * as CadModels from "../models/CadModels.ts";
import { cadModelPath } from "../models/modelPath.ts";
import { drawingLooks, looksIn, ownPartsIn } from "../models/partLooks.ts";
import { readShapeFile } from "../models/joinParts.ts";
import { readModelHeader } from "../models/readModelHeader.ts";
import {
  latestPicture,
  originalPicture,
  placePicture,
  type OriginalAssembly,
  type OriginalPicture,
  type Picture,
  type SizePicture,
  type StudioPicture,
} from "./afterSendPicture.ts";
import { estimateWorker } from "./estimateWorker.ts";
import {
  losesEdits,
  sizePictures,
  workerPicture,
  type WithEstimates,
  type Estimate,
} from "./sizePictures.ts";
export type { Estimate } from "./sizePictures.ts";
import { engineIdOf } from "./engineId.ts";
import * as LocalBuilder from "./LocalBuilder.ts";
import type { BuiltPartly } from "./buildDraft.ts";
import { compareDrawing } from "./drawingWarnings.ts";
import { drawingParts, type DrawingPart } from "./drawingParts.ts";
import { drawingCoverage } from "./drawingCoverage.ts";
import { bodyEdits, needsPlacement, previewBodies, SavedDeletion } from "./previewBodies.ts";
import { sentInput } from "./drawingHistory.ts";
import { inverseBodies, uncertainSources, type Inverse } from "./inverseBodies.ts";
import { independentRemovals, withoutBodies, type Removal } from "./removedBodies.ts";
import { previewChecks } from "./previewChecks.ts";
import type { BuildRequest, Comparison } from "./workerMessages.ts";

/** Only the preview scheduler needs to know what was learned about the unedited part. */
export type RebuildState = CadLocalRebuild & {
  readonly picture?: SizePicture;
  readonly partPicture?: StudioPicture & { readonly currentBase?: true };
  readonly original?: "incomplete" | "unknown";
};

/** Only a probable preview can retain missing parts while Onshape checks it. */
export const isIncompleteDrawing = ({ partly, stop }: CadLocalResult) =>
  partly
    ? partly.leftOut.length > 0 ||
      (partly.missesParts && partly.level !== "probable") ||
      (partly.doubtful.length > 0 && !partly.level)
    : !!stop;

// Body previews deliberately hide the size comparison level. Keep its
// evidence for picks on this exact picture only, never for display or Send.
const comparedSizes = new WeakSet<NonNullable<CadLocalResult["partly"]>>();
// A partial rebuild without a level can still account for every saved
// deletion. Keep this positive evidence on the original worker result only.
const knownDeletions = new WeakSet<NonNullable<CadLocalResult["partly"]>>();
export const hasKnownDeletions = (partly: NonNullable<CadLocalResult["partly"]>) =>
  knownDeletions.has(partly);
export const hasSizeComparison = (partly: NonNullable<CadLocalResult["partly"]>) =>
  !!partly.level || comparedSizes.has(partly);

/**
 * Rebuilds each thread's draft on this computer. Only the open panel may fetch pinned code after the synced picture is available. Edits never wait for it.
 * What it says is about this computer only: see `CadLocalResult`.
 */
export class CadLocalRebuilds extends Context.Service<
  CadLocalRebuilds,
  {
    /** Drop the idle engine when opening a different robot. */
    readonly releaseAssembly: Effect.Effect<void>;
    readonly withEstimates: WithEstimates;
    /** Prepare a comparison only, without opening a draft or publishing a result. */
    readonly preparePart: (
      input: CadMirror.PickInputs &
        CadThreadInput & {
          /** Absent on a direct link while the mesh is downloading. */
          readonly shape?: Effect.Effect<string | null, CadLocalError>;
          readonly prime: boolean;
        },
    ) => Effect.Effect<void>;
    /**
     * The current state, then every change. Rebuilds the draft after each edit while anyone listens.
     * Stays open without a local copy, or with one that cannot be read.
     * Observe alone when checking an existing drawing. Never start or retain a rebuild then.
     */
    readonly watch: (input: CadThreadInput, mode?: "observe") => Stream.Stream<RebuildState>;
    /** Only a picture may use the display file. Checks and Send need the worker verdict. */
    readonly current: (
      input: CadThreadInput,
      mode?: "picture",
    ) => Effect.Effect<
      RebuildState & {
        readonly immediateSize?: number;
        readonly immediateFeature?: number;
        readonly pictureUnavailable?: true;
      }
    >;
    /** Read an immutable drawing, or the synced file for a still unedited draft. Never starts a build. */
    readonly drawingFile: (
      threadId: ThreadId,
      model: string | CadModelBase,
    ) => Effect.Effect<Uint8Array | null>;
    readonly partsOfDrawing: (
      threadId: ThreadId,
      model: string | CadModelBase,
    ) => Effect.Effect<readonly DrawingPart[] | null>;
    /** Check a proposed size edit before picking bodies, without publishing a draft or picture. */
    readonly checkSizesForPick: (
      threadId: ThreadId,
      draft: CadDraft,
    ) => Effect.Effect<{ result: CadLocalResult; parts: readonly DrawingPart[] } | null>;
    /** A pick needs a worker result even when Undo already restored a display file. */
    readonly rebuild: (
      input: CadThreadInput,
      purpose?: "pick",
    ) => Effect.Effect<CadLocalResult, CadLocalError>;
    /** Bodies to name or color, built from the click even if the live draft has advanced. */
    readonly headerForSend: (
      input: CadThreadInput & { readonly draft: CadDraft },
    ) => Effect.Effect<CadModelHeader | null, CadLocalError>;
    /** Of the draft that going back to it would give. Ending the call ends the rebuild. */
    readonly rebuildMilestone: (
      input: CadReadMilestoneInput,
    ) => Effect.Effect<CadLocalResult, CadLocalError>;
    /** A later comparison can withdraw an earlier drawing, even after another edit. */
    readonly isBlocked: (partly: NonNullable<CadLocalResult["partly"]>) => boolean;
    /** Advisory only. Keep both saved shapes available to the viewer. */
    readonly compareDraft: (
      input: CadThreadInput & {
        readonly result: CadLocalResult;
        readonly preview: CadReadyPreview & { readonly partIds?: readonly string[] };
      },
    ) => Effect.Effect<CadDraftVerdict | null>;
    /** Check the two saved Part Studios for this preview. Assembly positions are checked separately. */
    readonly comparePreview: (input: {
      readonly threadId: ThreadId;
      readonly draftRevision: number;
      readonly localModelId: string;
      readonly onshapeModelId: string;
      /** The independently solved assembly has already disagreed with Onshape. */
      readonly positionsDiffer?: boolean;
      readonly made: NonNullable<CadLocalResult["partly"]>["made"];
    }) => Effect.Effect<"same" | "differs" | null>;
    /**
     * Holds what Onshape built of a draft that was sent against what this computer builds of the very
     * same one, whatever the draft is by now. Never fails, and ends within `COMPARE_TIMEOUT`.
     */
    readonly compareSent: (input: {
      readonly threadId: ThreadId;
      /** What the draft was made from when it was sent. */
      readonly base: CadModelBase;
      readonly draft: Pick<
        CadDraft,
        "revision" | "workingFeatures" | "variableChanges" | "operations"
      >;
      /** Main had moved on from `base` by then, though with the same features in this Part Studio. */
      readonly isOnNewerMain: boolean;
      /** Onshape's shape of it. `partIds` are all that it lists, also those it may not have drawn. */
      readonly onshape: { readonly modelId: string; readonly partIds: ReadonlyArray<string> };
    }) => Effect.Effect<CadShapeCheck>;
    /**
     * What `compareSent` is going to say of a draft made from this, whatever Onshape's shape turns out to be, because
     * the unedited part was built here already and is not as Onshape has it. Null when that is not known. Builds
     * nothing.
     */
    readonly whyNotCompared: (input: {
      readonly threadId: ThreadId;
      readonly base: CadModelBase;
    }) => Effect.Effect<Extract<CadShapeCheck, { readonly _tag: "not-compared" }> | null>;
  }
>()("t3/cad/local/CadLocalRebuilds") {}

/** Moving the mouse across the sidebar listens to each thread for a moment, and edits come in bursts. */
export const SETTLE_TIME = "400 millis";

/** The user waits for it before they can merge. The preview mostly built it all already. */
const COMPARE_TIMEOUT = "1 minute";

type Features = ReadonlyArray<OnshapeFeature>;

/** Everything the comparison of the unedited part with Onshape's shape depends on. */
type BaseRequest = Pick<
  BuildRequest,
  "features" | "variables" | "mayFail" | "sketchText" | "customFeatures" | "onshape" | "okMoves"
>;

type OnshapeShape = Pick<
  Effect.Success<ReturnType<CadModels.CadModels["Service"]["shapesOf"]>>,
  "onshapePath" | "synced" | "referencePending" | "shapeModelId" | "beforeSend"
>;

/** What a draft was made from. What was found for one request says nothing about any other. */
interface Base {
  readonly beforeSend?: OnshapeShape["beforeSend"];
  extrusions?: Readonly<Record<string, number>>;
  readonly shapeModelId?: string;
  readonly request: BaseRequest;
  readonly referencePending: boolean;
  /** Null while nothing is known. */
  comparison: Comparison | null;
  /** Where the unedited part itself cannot be built any further here. Null while no such place is known. */
  stop: CadLocalStop | null;
  /**
   * The feature at which the worker ended instead, the last time. Null when it was loading or drawing,
   * undefined when it did not end yet.
   */
  endedAt: OnshapeFeatureId | null | undefined;
  /** It ended there twice, so trying again would only cost time. */
  isInVain: boolean;
  /** How often the worker ended while it built a draft of it part by part. After two, it is left at that. */
  endedInParts: number;
}

interface Rebuilding {
  interference?: Fiber.Fiber<void>;
  lastCompared?: CadLocalResult;
  listeners: number;
  checks: number;
  previewClosed?: Deferred.Deferred<void>;
  readonly pictures: Effect.Success<ReturnType<typeof latestPicture>>;
  display?: ReturnType<typeof workerPicture>;
  original?: OriginalPicture & { readonly base: Base };
  owner?: CadPartStudioRef;
  showing?: number;
  /** Survives an empty result after Undo or Send. Only used to discard late notifications. */
  lastStarted?: number;
  preparingSources?: string;
  /** Which kind of edit bypassed the mirror's typing delay for lastStarted. */
  immediate?: "size" | "feature";
  /** Its own, because another thread may be building before this one's is stored. */
  readonly modelPath: string;
  readonly state: SubscriptionRef.SubscriptionRef<RebuildState>;
  base: Base | null;
  selection: { source: CadPartStudioRef; clean: boolean; justSynced: boolean } | null;
  warming: Fiber.Fiber<void> | null;
  /** The last rebuild, which may be done. */
  running: {
    readonly base: Base;
    readonly madeOf: string;
    readonly fiber: Fiber.Fiber<CadLocalResult | null>;
  } | null;
}

const EMPTY: RebuildState = { rebuilding: null, result: null };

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
      const deleted = draft.baseFeatures.find((one) => one.featureId === featureId);
      const name = deleted === undefined ? featureId : shownName(deleted);
      return [{ featureId, name, change: "deleted" }];
    }
    const { featureId } = operation.feature;
    const name = shownName(operation.feature);
    if (hasShape && built.has(featureId)) return [];
    return [{ featureId, name, change: operation._tag === "add-feature" ? "added" : "edited" }];
  });
};

const notBuilt = (featureId: OnshapeFeatureId): CadLocalFeature => ({
  featureId,
  status: "NOT_BUILT",
  message: null,
  parameterId: null,
});

export const OLDER_BASE =
  "The part has changed in Onshape since this milestone, or another part was opened. So this computer cannot check whether it builds the milestone right.";

const ENDED: Record<LocalBuilder.BuildEnded["reason"], string> = {
  "out-of-time": "This took too long to build on this computer, so it was stopped.",
  "out-of-memory": "This needs more memory than a rebuild on this computer may use.",
  crashed: "The rebuild on this computer stopped working here.",
};

/**
 * Whether the draft got past where the unedited part ended, built from the same features up to there.
 * Then it ended by chance. Past loading and drawing means that all of the draft was built.
 */
const isBuiltAsInBase = (
  { baseFeatures, workingFeatures, variableChanges }: CadDraft,
  { features, stop }: Pick<CadLocalResult, "features" | "stop">,
  endedAt: Base["endedAt"],
) => {
  if (endedAt === undefined || endedAt === null) return endedAt === null && stop === null;
  const end = baseFeatures.findIndex(({ featureId }) => featureId === endedAt) + 1;
  return (
    features[end - 1]?.status !== "NOT_BUILT" &&
    variableChanges.length === 0 &&
    sameJson(baseFeatures.slice(0, end), workingFeatures.slice(0, end))
  );
};

/** Why there is no shape. Not what is shown instead, because only its reader knows that. */
const whyNoShape = ({ comparison }: Base) =>
  comparison?.result === "differs"
    ? `This computer does not rebuild the original part as Onshape does: ${comparison.how}.`
    : comparison?.result === "same"
      ? // Then its shape was there, and was dropped again.
        "The part changed while this computer was building it."
      : "This computer could not rebuild the original part completely and compare it with Onshape's.";

/**
 * What keeps every draft of this part without a shape. Null when the next rebuild may have one, or when
 * `draftStop` is a failure that the unedited part does not have.
 */
const originalStopOf = (base: Base, draftStop: CadLocalStop | null): CadLocalStop | null => {
  const isOwnFailure =
    draftStop?.reason === "failed" &&
    (draftStop.featureId !== base.stop?.featureId || draftStop.message !== base.stop?.message);
  if (isOwnFailure) return null;
  const why = whyNoShape(base);
  if (base.comparison?.result === "differs") {
    return { featureId: null, reason: "differs-from-onshape", message: why };
  }
  return base.stop && withoutShape(base, base.stop);
};

/** The stop of a draft of a part that was not found to be the same as in Onshape. */
const withoutShape = (base: Base, draftStop: CadLocalStop | null): CadLocalStop => {
  const why = whyNoShape(base);
  if (draftStop === null) {
    const reason = base.comparison?.result === "differs" ? "differs-from-onshape" : "not-compared";
    return { featureId: null, reason, message: why };
  }
  const own = /[.!?]$/.test(draftStop.message) ? draftStop.message : `${draftStop.message}.`;
  return { ...draftStop, message: `${own} ${why}`, noShapeWhy: why };
};

const decodeResult = Schema.decodeUnknownOption(CadLocalResult);
const encodeParts = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface RebuildOptions extends LocalBuilder.LocalBuilderOptions {
  /** Opt in only in tests until custom code can run outside the interactive worker. */
  readonly loadFeatureStudios?: boolean;
}

const make = Effect.fn("CadLocalRebuilds.make")(function* (
  options: RebuildOptions,
  estimate?: Estimate,
) {
  const mirror = yield* CadMirror.CadMirror;
  const assemblies = yield* Effect.serviceOption(CadAssemblies.CadAssemblies);
  const shapesService = yield* Effect.serviceOption(CadModels.CadShapes);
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

  const checks = yield* previewChecks(path.join(stateDir, "cad", "preview-checks.json"));
  const bridge = options.loadFeatureStudios
    ? yield* Effect.serviceOption(OnshapeBridge.OnshapeBridge)
    : Option.none();
  const readStudios = Option.isSome(bridge)
    ? yield* featureSources(path.join(stateDir, "cad", "feature-studios"), bridge.value)
    : null;
  const worker = yield* estimateWorker();
  const threads = new Map<ThreadId, Rebuilding>();
  const estimates = Option.isSome(assemblies)
    ? yield* sizePictures(
        mirror,
        models,
        assemblies.value,
        estimate ?? worker.estimate,
        estimate ? Effect.void : worker.warm,
        (id) => fs.readFile(cadModelPath(path, stateDir, id)),
        checks.blocked,
        (partly) => {
          const evidence = sources.get(partly.made);
          // An unchecked mesh cannot supply the next size estimate.
          return evidence?.origins &&
            evidence.sketchSigns &&
            !evidence.estimatedParts &&
            !evidence.uncheckedDeletions
            ? {
                path: cadModelPath(path, stateDir, partly.modelId),
                origins: evidence.origins,
                sketchSigns: evidence.sketchSigns,
              }
            : undefined;
        },
        (threadId, result, choice) => {
          const entry = threads.get(threadId);
          // A late panel event must not change the next revision's history.
          if (entry && SubscriptionRef.getUnsafe(entry.state).result === result)
            entry.display = choice;
        },
        scope,
      )
    : undefined;

  const built = yield* LocalBuilder.builtEngine();
  /** From source any edit can change the engine, so no shape from before this start counts. */
  const thisStart = NodeCrypto.randomUUID();
  const engineId = yield* Effect.cached(
    built === null || options.worker !== undefined
      ? Effect.succeed(thisStart)
      : engineIdOf(built).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.catch((cause) =>
            Effect.logWarning("Could not tell which engine builds CAD shapes.", { cause }).pipe(
              Effect.as(thisStart),
            ),
          ),
        ),
  );

  /** Two that ask at once, such as the panel and an agent, start one rebuild. */
  const starting = yield* KeyedLock.make<ThreadId>();
  const judging = yield* KeyedLock.make<Base>();
  const buildingMilestone = yield* KeyedLock.make<ThreadId>();
  const entryOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const known = threads.get(threadId);
    if (known !== undefined) return known;
    const state = yield* SubscriptionRef.make(EMPTY);
    const pictures = yield* latestPicture().pipe(Effect.provideService(Scope.Scope, scope));
    const entry: Rebuilding = threads.get(threadId) ?? {
      listeners: 0,
      checks: 0,
      pictures,
      modelPath: path.join(folder, `${threads.size}.cadm`),
      state,
      base: null,
      selection: null,
      warming: null,
      running: null,
    };
    threads.set(threadId, entry);
    return entry;
  });

  interface ToBuild {
    readonly threadId: ThreadId;
    readonly modelPath: string;
    readonly features: Features;
    readonly variables: BuildRequest["variables"];
    readonly mayFail: ReadonlyArray<OnshapeFeatureId>;
    readonly sketchText: BuildRequest["sketchText"];
    readonly customFeatures?: NonNullable<BuildRequest["customFeatures"]>;
    readonly looks: BuildRequest["looks"];
  }

  /** Builds the unedited part and compares it with Onshape's shape. */
  const compareBase = Effect.fn("CadLocalRebuilds.compareBase")(function* (
    threadId: ThreadId,
    modelPath: string,
    base: Base,
  ) {
    const request = { ...base.request, looks: [], draft: threadId, modelPath };
    const first = yield* builder.build(request);
    // A crash can be chance.
    const last =
      first.type === "ended" && first.reason === "crashed" ? yield* builder.build(request) : first;
    if (last.type === "built") {
      base.comparison = last.comparison;
      if (last.comparison.result === "same" && last.extrusions) base.extrusions = last.extrusions;
      base.stop = last.stop;
      return last;
    }
    base.isInVain = last.featureId === base.endedAt;
    const { featureId, reason } = last;
    base.stop = base.isInVain ? { featureId, reason, message: ENDED[reason] } : null;
    base.endedAt = last.featureId;
  });

  /** Settles, once for each base, whether this computer builds it as Onshape does. */
  const judgeBase = Effect.fnUntraced(
    function* (threadId: ThreadId, modelPath: string, base: Base) {
      const { features, onshape } = base.request;
      yield* fs.makeDirectory(folder, { recursive: true });
      if (features.length === 0) {
        // Nothing is built from no features, here as in Onshape. A part started here begins like this.
        base.comparison = { result: onshape?.path === null ? "same" : "not-compared" };
      }
      if (base.comparison === null && !base.isInVain)
        return yield* compareBase(threadId, modelPath, base);
    },
    (effect, _threadId, _modelPath, base) => judging.withLock(base, effect),
  );

  /** What to build of a draft, for a part whose base is known. */
  const toBuild = (
    threadId: ThreadId,
    modelPath: string,
    { mayFail, sketchText, customFeatures }: BaseRequest,
    draft: CadDraft,
  ): Omit<ToBuild, "looks"> => {
    const inBase = wordlessReferences(draft.baseFeatures);
    const inDraft = wordlessReferences(draft.workingFeatures);
    const changed = changedIds(draft);
    return {
      threadId,
      modelPath,
      features: draft.workingFeatures,
      ...(customFeatures && { customFeatures }),
      variables: insertedVariables(draft),
      mayFail: mayFail.filter((featureId) => !changed.has(featureId)),
      // The text says what the base referred to, which is wrong for a reference that was changed.
      sketchText: sketchText && {
        path: sketchText.path,
        keys: [...inDraft].flatMap(([key, reference]) =>
          isEdited(inBase.get(key), reference) ? [] : [key],
        ),
      },
    };
  };

  /** Builds `features`, and once more without the feature that ended the worker, if one did. */
  const build = Effect.fn("CadLocalRebuilds.build")(function* (input: ToBuild) {
    const { threadId, features, ...rest } = input;
    const request = { ...rest, draft: threadId, onshape: null };
    const first = yield* builder.build({ ...request, features });
    if (first.type === "built") return first;
    const { reason, featureId } = first;
    const ended: CadLocalStop = { featureId, reason, message: ENDED[reason] };
    const notBuiltFrom = (from: number) =>
      features.slice(from).map(({ featureId: id }) => notBuilt(id));
    const nothing = {
      features: notBuiltFrom(0),
      stop: { ...ended, featureId: features[0]?.featureId ?? null },
      modelId: null,
      namedFaces: [],
    };
    const at = features.findIndex((feature) => feature.featureId === featureId);
    if (at <= 0) return at === 0 ? nothing : { ...nothing, stop: ended };
    const before = yield* builder.build({ ...request, features: features.slice(0, at) });
    // It ended before that feature this time, so nothing it says can be relied on.
    if (before.type === "ended") return { ...nothing, stop: { ...ended, featureId: null } };
    return {
      ...before,
      features: [...before.features, ...notBuiltFrom(at)],
      stop: before.stop ?? ended,
    };
  });

  const cacheFor = Effect.fnUntraced(function* (source: CadPartStudioRef | null, restored = false) {
    // An assembly can finish comparing the synced model after the panel
    // has prepared the restored one. Keep the last of each per Part Studio.
    const part = NodeCrypto.createHash("sha256")
      .update(encodeParts([source?.documentId, source?.workspaceId, source?.elementId]))
      .update(restored ? "restored" : "")
      .digest("hex");
    return { path: path.join(stateDir, "cad", "originals", part), engineId: yield* engineId };
  });

  const allowedFailures = (
    features: Features,
    statuses: CadMirror.PickInputs["featureStatuses"] | undefined,
  ) => features.map(({ featureId }) => featureId).filter((id) => statuses?.[id] === "ERROR");

  const okMoves = (
    features: Features,
    statuses: CadMirror.PickInputs["featureStatuses"] | undefined,
  ) =>
    features.flatMap(({ featureId, featureType }) =>
      featureType === "moveFace" && statuses?.[featureId] === "OK" ? [featureId] : [],
    );

  const connectors = Effect.fnUntraced(function* (
    threadId: ThreadId,
    source: CadPartStudioRef | null,
  ) {
    const queries =
      source && Option.isSome(assemblies)
        ? yield* assemblies.value.read({ threadId }).pipe(
            Effect.map(({ assembly }) => mateQueries(assembly, source)),
            Effect.orElseSucceed(() => []),
          )
        : [];
    return queries.length > 0 ? { mateQueries: queries } : {};
  });

  const preparePart: CadLocalRebuilds["Service"]["preparePart"] = Effect.fn(
    "CadLocalRebuilds.preparePart",
  )(
    function* ({
      threadId,
      accountId,
      source,
      features,
      featureStatuses,
      variableTables,
      text,
      shape,
      prime,
      savedModelId,
    }) {
      if (!features.length) return;
      let sketchText: BuildRequest["sketchText"] = null;
      if (text !== null) {
        yield* fs.makeDirectory(folder, { recursive: true });
        const file = yield* fs.makeTempFileScoped({ directory: folder });
        yield* fs.writeFile(file, text);
        sketchText = { path: file, keys: [...wordlessReferences(features).keys()] };
      }
      const customFeatures = readStudios
        ? yield* readStudios({ accountId, source, features }, false)
        : [];
      const inputs = {
        features,
        ...(customFeatures.length && { customFeatures }),
        variables: insertedVariables({ variableTables, variableStudios: [], variableChanges: [] }),
        mayFail: allowedFailures(features, featureStatuses),
        okMoves: okMoves(features, featureStatuses),
        sketchText,
      };
      const request = {
        draft: threadId,
        cache: yield* cacheFor(source),
        features: [],
        variables: [],
        looks: [],
        mayFail: [],
        sketchText: null,
        onshape: null,
        modelPath: "",
      };
      // The list is enough to rebuild. Only the comparison needs the mesh,
      // and a comparison restored from disk carries no incremental history.
      if (!shape) return yield* builder.prepare({ ...request, ...inputs });
      if (prime) yield* builder.prepareAssembly({ ...request, ...inputs });
      // The picked model can have face makers omitted by the assembly.
      // Prefer its exact path so a pick can join the finishing comparison.
      const modelId = savedModelId ?? (yield* shape);
      if (modelId === null) return;
      yield* builder.prepareAssembly({
        ...request,
        original: {
          ...inputs,
          onshapePath: cadModelPath(path, stateDir, modelId),
          ...(yield* connectors(threadId, source)),
        },
      });
    },
    Effect.scoped,
    Effect.ignore({ log: true }),
  );

  const partialRequest = Effect.fnUntraced(function* (
    { threadId, ...request }: ToBuild,
    base: Base,
    source: CadPartStudioRef | null,
  ) {
    const { onshape, ...original } = base.request;
    if (typeof onshape?.path !== "string" || base.endedInParts > 1) return null;
    return {
      ...request,
      draft: threadId,
      onshape: null,
      original: {
        ...original,
        onshapePath: onshape.path,
        ...(yield* connectors(threadId, source)),
      },
      cache: yield* cacheFor(source),
    };
  });

  // Only a new panel or tab can start preparation after a release.
  // A late drawing fallback can renew a live preview but cannot reopen it.
  const closePreview = Effect.fnUntraced(function* (entry: Rebuilding, renew = false) {
    const closed = entry.previewClosed;
    if (!closed) return;
    if (renew && entry.listeners) entry.previewClosed = yield* Deferred.make<void>();
    else delete entry.previewClosed;
    yield* Deferred.succeed(closed, undefined);
  });

  // Keep only the worker's output. Each use still has to pass today's
  // comparison, placement, neighbour and revision checks.
  type PartialRequest = Omit<BuildRequest, "id"> & {
    readonly draft: ThreadId;
    readonly original: OriginalPicture["request"];
    readonly cache: NonNullable<BuildRequest["cache"]>;
  };
  type Recent = { key: string; file: Uint8Array } & (
    | {
        owner: OriginalPicture["visible"];
        answer: LocalBuilder.Built;
        shown?: NonNullable<CadLocalResult["partly"]>;
      }
    | { owner: Base; result: CadLocalResult; sizes: CadDraft["variableChanges"] }
  );
  const recent: Recent[] = [];
  type Parts = NonNullable<CadLocalResult["partly"]>;
  // A saved file may already contain resized and mirrored occurrences. Keep
  // their lineage and size evidence private to the same bounded drawing cache.
  type Evidence = Pick<
    BuiltPartly,
    | "origins"
    | "copies"
    | "sketchSigns"
    | "targets"
    | "uncheckedDeletions"
    | "variablesByBody"
    | "missingParts"
    | "estimatedParts"
    | "estimatedFeatures"
    | "omittedPartIds"
  >;
  const sources = new WeakMap<Parts["made"], Evidence>();
  const comparisonInputs = new WeakMap<
    Parts["made"] | CadLocalResult,
    Pick<BuiltPartly, "origins" | "copies" | "splits">
  >();
  const comparisonOrigins = (
    origins: Readonly<Record<string, string>>,
    inverse?: Inverse | null,
  ) => {
    if (!inverse) return origins;
    const copies = new Map(inverse.made.map((p) => [p.partId, p.copyId]));
    return Object.fromEntries([
      ...copies,
      ...Object.entries(origins).map(([id, key]) => [id, copies.get(key) ?? key]),
    ]);
  };
  type RemovalInput = {
    plan: Removal;
    trimmed?: { modelId: string; file: Uint8Array };
    previous?: {
      file: Uint8Array;
      partly: Parts;
      evidence: Evidence;
    };
  };

  const sizeBudget = 128 * 1024 * 1024;
  const remember = (row: Recent) => {
    recent.unshift(row);
    let bytes = 0;
    for (const [index, item] of recent.entries()) {
      bytes += item.file.byteLength;
      if (bytes > sizeBudget || index >= 8) {
        recent.length = index;
        break;
      }
    }
  };
  const allowRepeat = (shown: NonNullable<CadLocalResult["partly"]>) => {
    const row = recent.find((row) => "answer" in row && row.answer.partly?.made === shown.made);
    if (row && "answer" in row) row.shown = shown;
  };
  const drawParts = Effect.fnUntraced(function* (
    request: PartialRequest,
    closed: Deferred.Deferred<void> | undefined,
    original: OriginalPicture | undefined,
  ) {
    // The retained original pins the input list, mesh, sketch text and
    // account across a checked size-only Send. An ordinary Sync loses it.
    const key =
      original &&
      encodeParts([
        request.cache.engineId,
        request.variables,
        request.mayFail,
        request.sketchText?.keys,
        request.original.mateQueries ?? [],
        request.original.customFeatures,
      ]);
    if (original && key) {
      const hit = recent.find((row) => row.owner === original.visible && row.key === key);
      if (
        hit &&
        "answer" in hit &&
        hit.shown &&
        !checks.blocked(hit.shown) &&
        // The next edit can use this same path as soon as this fiber exits.
        (yield* fs
          .writeFile(request.modelPath, hit.file)
          .pipe(Effect.uninterruptible, Effect.isSuccess))
      ) {
        const index = recent.indexOf(hit);
        if (index >= 0 && !checks.blocked(hit.shown)) {
          recent.splice(index, 1);
          recent.unshift(hit);
          yield* Effect.annotateCurrentSpan("repeated", true);
          return hit.answer;
        }
      }
    }
    const answer = yield* builder.build(request, closed);
    if (original && key && answer.type === "built" && answer.modelId && answer.partly?.level) {
      const file = yield* Effect.gen(function* () {
        if (Number((yield* fs.stat(request.modelPath)).size) > sizeBudget) return null;
        return yield* fs.readFile(request.modelPath);
      }).pipe(Effect.orElseSucceed(() => null));
      if (
        file &&
        threads.get(request.draft)?.original === original &&
        NodeCrypto.createHash("sha256").update(file).digest("hex") === answer.modelId
      ) {
        remember({ owner: original.visible, key, file, answer });
      }
    }
    return answer;
  });

  /** Null when this computer has none of the solids as Onshape does. */
  const buildInParts = Effect.fn("CadLocalRebuilds.buildInParts")(function* (
    request: PartialRequest,
    base: Base,
    closed?: Deferred.Deferred<void>,
    original?: OriginalPicture,
  ) {
    const answer = yield* drawParts(request, closed, original);
    if (answer.type === "ended") {
      base.endedInParts += 1;
      return null;
    }
    base.endedInParts = 0;
    const { modelId, partly } = answer;
    return partly && modelId !== null ? { ...partly, modelId } : null;
  });

  const isCurrent = mirror.isDrawingCurrent;

  // Pin synced row order and added operations through each deletion.
  // Its label and anything added later cannot change what it picked.
  const selectionPrefix = (draft: CadDraft, length: number, features = draft.workingFeatures) => {
    const existing = new Set(draft.baseFeatures.map((f) => f.featureId));
    return features
      .slice(0, length)
      .map(({ name, ...f }) =>
        existing.has(f.featureId)
          ? f.featureId
          : f.featureType === "deleteBodies"
            ? f
            : { ...f, name },
      );
  };
  const selections = Schema.fromJsonString(
    Schema.Struct({ version: Schema.String, picks: Schema.Array(SavedDeletion) }),
  );
  const versionOf = (draft: CadDraft) =>
    contentIdOf(draft.baseFeatures, draft.workingFeatures, draft.variableChanges);
  const selectionFiles = (
    threadId: ThreadId,
    draft: CadDraft,
    base: Base,
    edits: NonNullable<ReturnType<typeof bodyEdits>>,
  ) => {
    const { manifest } = draft;
    if (!base.shapeModelId || !manifest) return [];
    return edits.flatMap(({ featureType, featureId }, index) => {
      if (featureType !== "deleteBodies") return [];
      const prefix = selectionPrefix(
        draft,
        draft.workingFeatures.length - edits.length + index + 1,
      );
      const key = NodeCrypto.createHash("sha256")
        .update(
          encodeParts([
            threadId,
            draft.historySince,
            manifest.accountId,
            manifest.source,
            base.shapeModelId,
            prefix,
          ]),
        )
        .digest("hex");
      return [
        {
          featureId,
          prefix,
          index,
          filePath: path.join(stateDir, "cad", "deletions", key + ".json"),
        },
      ];
    });
  };
  type SelectionFile = ReturnType<typeof selectionFiles>[number];
  const saveSelections = Effect.fnUntraced(function* (
    files: readonly SelectionFile[],
    draft: CadDraft,
    picks: readonly SavedDeletion[],
  ) {
    if (!files.length || !picks.length) return;
    const version = versionOf(draft);
    for (const { featureId, filePath } of files) {
      const own = picks.filter((p) => p.featureId === featureId);
      // Never let a failed drawing prevent a later successful save.
      if (!own.length) continue;
      yield* writeFileStringAtomically({
        filePath,
        contents: encodeParts({ version, picks: own }),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.ignore({ log: true }),
      );
    }
  });

  // Draft appearances are a final header edit. Neither body selection nor the
  // worker should see them, and the content ID must describe the finished file.
  const finishDrawing = (
    bytes: Uint8Array,
    draft: CadDraft,
    synced?: CadModelHeader,
    made?: NonNullable<CadLocalResult["partly"]>["made"],
  ) => {
    const { file, appliedLooks } = drawingLooks(bytes, draft, synced, made);
    const modelId = NodeCrypto.createHash("sha256").update(file).digest("hex");
    return { file, modelId, appliedLooks };
  };

  // This drawing uses Onshape's synced bodies directly. It neither needs a comparison
  // of the original nor supplies one to Send or to a later rebuild.
  const drawBodies = Effect.fn("CadLocalRebuilds.drawBodies")(
    function* (
      threadId: ThreadId,
      draft: CadDraft,
      modelPath: string,
      comparedWith: string,
      base: Base,
      edits: NonNullable<ReturnType<typeof bodyEdits>>,
      reasons: Map<OnshapeFeatureId, string>,
      synced: CadModelHeader | undefined,
      removal?: RemovalInput,
      inverse?: Inverse,
    ): Effect.fn.Return<CadLocalResult | null, PlatformError.PlatformError | CadLocalError> {
      if ((yield* fs.stat(comparedWith)).size > 64 * 1024 ** 2) return null;
      const previous = removal?.previous;
      const file = previous?.file ?? inverse?.file ?? (yield* fs.readFile(comparedWith));
      const preview = yield* Effect.try({
        try: () => {
          if (previous)
            return {
              file,
              made: previous.partly.made,
              doubtful: previous.partly.doubtful,
              ...previous.evidence,
            };
          if (!edits.length) return { file, made: inverse?.made ?? [], doubtful: [] };
          if (inverse) {
            const result = previewBodies(
              file,
              edits,
              inverse.draft.baseFeatures,
              undefined,
              (feature, reason) => reasons.set(feature.featureId, reason),
            );
            if (inverse.replay.some((f) => reasons.has(f.featureId))) return null;
            if (!result)
              return reasons.size === edits.length
                ? { file, made: inverse.made, doubtful: [] }
                : null;
            const left = new Set(readShapeFile(result.file).header.parts.map((p) => p.partId));
            return {
              ...result,
              made: [...inverse.made.filter((p) => left.has(p.partId)), ...result.made],
            };
          }
          return previewBodies(file, edits, draft.baseFeatures, undefined, (feature, reason) =>
            reasons.set(feature.featureId, reason),
          );
        },
        catch: () => ({ _tag: "UnreadableBodyPreview" as const }),
      }).pipe(Effect.orElseSucceed(() => null));
      if (!preview) return null;
      const trimmed = removal ? withoutBodies(preview.file, removal.plan, preview) : null;
      if (removal && !trimmed) return null;
      const geometry = trimmed?.file ?? preview.file;
      const {
        file: bytes,
        modelId,
        appliedLooks,
      } = finishDrawing(geometry, draft, synced, (trimmed ?? preview).made);
      if (removal && trimmed) removal.trimmed = { modelId, file: bytes };
      const features = draft.workingFeatures.map((f) => notBuilt(f.featureId));
      const applied = new Set(
        edits.filter((f) => !reasons.has(f.featureId)).map((f) => f.featureId),
      );
      const kept = new Map(previous?.partly.features.map((f) => [f.featureId, f]));
      const { made, doubtful } = trimmed ?? preview;
      const uncheckedDeletions =
        "uncheckedDeletions" in preview ? preview.uncheckedDeletions : undefined;
      comparisonInputs.set(made, {
        origins: comparisonOrigins("origins" in preview ? (preview.origins ?? {}) : {}, inverse),
        ...("copies" in preview && preview.copies && { copies: preview.copies }),
      });
      if ("origins" in preview && preview.origins && !removal && !inverse)
        sources.set(made, {
          origins: preview.origins,
          ...(preview.copies && { copies: preview.copies }),
          ...(preview.sketchSigns && { sketchSigns: preview.sketchSigns }),
          ...(preview.targets && { targets: preview.targets }),
          ...(uncheckedDeletions && { uncheckedDeletions }),
        });
      const statuses = features.map((f) => {
        if (trimmed?.emptied.has(f.featureId)) return f;
        if (removal?.plan.removed.has(f.featureId) || inverse?.skipped.has(f.featureId))
          return { ...f, status: "OK" as const };
        return (
          kept.get(f.featureId) ?? (applied.has(f.featureId) ? { ...f, status: "OK" as const } : f)
        );
      });
      const there = new Set(
        statuses.filter((f) => f.status !== "NOT_BUILT").map((f) => f.featureId),
      );
      for (const id of previous?.evidence.estimatedFeatures ?? []) there.add(id);
      const result = checks.assess(
        draft,
        base.request,
        yield* engineId,
        {
          draftRevision: draft.revision,
          features,
          modelId: null,
          stop: {
            featureId: null,
            reason: "not-compared",
            message:
              "This drawing uses the synced parts. The feature list has not been rebuilt here.",
          },
          leftOut: leftOutOf(draft, new Set(), false),
          partly: {
            bodyPreview: true,
            modelId,
            made,
            doubtful,
            leftOut: leftOutOf(draft, there, !inverse || edits.length > 0).filter(
              (f) =>
                !removal?.plan.removed.has(f.featureId) &&
                !inverse?.removed.has(f.featureId) &&
                !inverse?.skipped.has(f.featureId),
            ),
            ...(previous?.partly.missesParts && { missesParts: true }),
            ...(previous?.partly.sketchMoves && { sketchMoves: previous.partly.sketchMoves }),
            features: statuses,
          },
        },
        bytes !== geometry
          ? NodeCrypto.createHash("sha256").update(geometry).digest("hex")
          : undefined,
      );
      if (!result.partly) return null;
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* fs.writeFile(modelPath, bytes);
      const source = { _tag: "local", draftRevision: draft.revision, modelId } as const;
      if (
        !(yield* models.saveLocal({
          threadId,
          source,
          modelPath,
          comparedWith,
          base: draft.manifest?.source ?? null,
        }))
      )
        return null;
      if (!(yield* isCurrent(threadId, draft))) {
        yield* models.dropLocal(threadId, source);
        return null;
      }
      if (!removal && result.partly && "deletions" in preview && preview.deletions) {
        yield* saveSelections(
          selectionFiles(threadId, draft, base, edits),
          draft,
          preview.deletions,
        );
      }
      return {
        ...result,
        ...drawingCoverage(draft, result, reasons, {
          ...previous?.evidence,
          ...trimmed,
          appliedLooks,
          ...(uncheckedDeletions && { uncheckedDeletions }),
          ...(inverse && { removed: inverse.removed }),
        }),
      };
    },
    Effect.orElseSucceed(() => null),
  );

  /**
   * Rebuilds what `draft` holds, and keeps its shape, as the one of `of`, if it may be shown. The
   * unedited part is checked against Onshape's shape first.
   */
  const rebuildAs = Effect.fn("CadLocalRebuilds.rebuildAs")(function* (
    threadId: ThreadId,
    of:
      | { readonly _tag: "pick" }
      | { readonly _tag: "local"; readonly draftRevision: number }
      | { readonly _tag: "milestone"; readonly milestoneId: CadMilestoneId },
    modelPath: string,
    base: Base,
    draft: CadDraft,
    /** Names all that the shape is made of, for one that is to stay after another was built. */
    madeOf?: string,
    prepareFor?: Rebuilding,
    hasPicture = false,
    previewClosed?: Deferred.Deferred<void>,
    live?: Rebuilding,
    removal?: RemovalInput,
    previouslySynced?: readonly string[],
  ) {
    const { onshape, features: baseFeatures } = base.request;
    const syncedHeader = yield* Effect.cached(
      typeof onshape?.path === "string"
        ? readModelHeader(onshape.path).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.orElseSucceed(() => null),
          )
        : Effect.undefined,
    );
    const readInverse = Effect.fnUntraced(
      function* () {
        const path = onshape?.path;
        if (
          !path ||
          base.referencePending ||
          draft.workingFilesProblem ||
          draft.otherParts?.length ||
          (!base.beforeSend &&
            (draft.baseFeatures.at(-2)?.featureType !== "mirror" ||
              draft.baseFeatures.at(-1)?.featureType !== "deleteBodies")) ||
          (yield* fs.stat(path)).size > 64 * 1024 ** 2
        )
          return null;
        const bytes = yield* fs.readFile(path);
        const sent = base.beforeSend;
        if (sent && !draft.operations.length && (prepareFor || draft.variableChanges.length)) {
          const replayed = yield* Effect.gen(function* () {
            if ((yield* fs.stat(sent.path)).size > 64 * 1024 ** 2) return null;
            const old = yield* fs.readFile(sent.path);
            return yield* Effect.try({
              try: () =>
                sentInput(draft, draft.baseFeatures.slice(0, sent.prefixLength), old, bytes),
              catch: () => ({ _tag: "UnreadableBodyPreview" as const }),
            });
          }).pipe(Effect.orElseSucceed(() => null));
          if (replayed) return replayed;
        }
        return yield* Effect.try({
          try: () => inverseBodies(draft, bytes),
          catch: () => ({ _tag: "UnreadableBodyPreview" as const }),
        });
      },
      Effect.orElseSucceed(() => null),
    );
    const inverse =
      (live || of._tag === "pick") &&
      !removal &&
      !prepareFor &&
      (draft.variableChanges.length ||
        draft.operations.some(
          (o) =>
            o._tag === "delete-feature" || (o._tag === "update-feature" && o.feature.suppressed),
        ))
        ? yield* readInverse()
        : null;
    const previewDraft = removal?.plan.restored ?? inverse?.draft ?? draft;
    const edits =
      (live || of._tag === "pick") && onshape?.path && !base.referencePending && !prepareFor
        ? bodyEdits(previewDraft)
        : null;
    const reasons = new Map<OnshapeFeatureId, string>();
    const mixed =
      edits &&
      (draft.variableChanges.length ||
        edits.some(needsPlacement) ||
        !sameJson(previewDraft.baseFeatures, previewDraft.workingFeatures.slice(0, -edits.length)))
        ? edits
        : null;
    const looksOnly =
      live &&
      draft.partLooks?.length &&
      !draft.operations.length &&
      !draft.variableChanges.length &&
      !draft.otherParts?.length &&
      !draft.workingFilesProblem &&
      !base.referencePending &&
      sameJson(draft.workingFeatures, draft.baseFeatures);
    const drawing =
      onshape?.path &&
      (looksOnly ||
        removal?.previous ||
        (edits && !mixed) ||
        ((removal || inverse) && !draft.variableChanges.length && !previewDraft.operations.length))
        ? yield* drawBodies(
            threadId,
            draft,
            modelPath,
            onshape.path,
            base,
            edits ?? [],
            reasons,
            draft.partLooks?.length ? ((yield* syncedHeader) ?? undefined) : undefined,
            removal,
            inverse ?? undefined,
          )
        : null;
    // Leave rebuilding set. The viewer can draw immediately while agents,
    // milestones and Send wait for the worker's own result.
    if (live && drawing) {
      live.display = workerPicture(live.display, draft, base.shapeModelId, drawing, checks.blocked);
      yield* SubscriptionRef.update(live.state, ({ original, ...state }) => ({
        ...state,
        ...(original === "incomplete" && { original }),
        result: drawing,
      }));
    }
    if (of._tag === "local" && base.comparison === null && onshape?.path)
      yield* builder.finishComparison(onshape.path);
    const original = yield* judgeBase(threadId, modelPath, base);
    // As Onshape had them at the last sync. Only their look would be missing, so nothing fails for it.
    const synced = yield* syncedHeader;
    const lastLooks = synced
      ? looksIn(
          synced,
          baseFeatures.map((f) => f.featureId),
        )
      : synced;
    const looks = lastLooks ?? [];
    const finishWorker = Effect.fnUntraced(function* (
      made?: NonNullable<CadLocalResult["partly"]>["made"],
    ) {
      const bytes = yield* fs.readFile(modelPath);
      const finished = finishDrawing(bytes, draft, synced ?? undefined, made);
      if (bytes !== finished.file) yield* fs.writeFile(modelPath, finished.file);
      return { modelId: finished.modelId, appliedLooks: finished.appliedLooks };
    });
    const wanted = { ...toBuild(threadId, modelPath, base.request, draft), looks };
    const check = Effect.gen(function* () {
      // For a clean draft with no trusted shape, the original already gives every status.
      // A complete shape still goes through build to apply the synced names and colors.
      const built =
        prepareFor && original && original.comparison.result !== "same"
          ? original
          : yield* build(wanted);

      if (isBuiltAsInBase(draft, built, base.endedAt)) {
        base.endedAt = undefined;
        base.isInVain = false;
        base.stop = null;
      }

      return built;
    });
    // All other edits retain the original order, including retries where
    // the strict run can clear a previous stop on the unedited list.
    const ahead =
      !hasPicture &&
      of._tag === "local" &&
      live?.listeners &&
      draft.manifest &&
      draft.variableChanges.length &&
      base.comparison?.result !== "same" &&
      originalStopOf(base, null) &&
      sizeGeometryOnly(draft)
        ? live
        : null;
    const checked = ahead ? null : yield* check;
    // Only a part that is known to be built here as in Onshape has a shape to show.
    const isWhole = base.comparison?.result === "same";
    const partial =
      !hasPicture && of._tag !== "milestone" && originalStopOf(base, null) !== null
        ? yield* partialRequest(
            removal || inverse
              ? {
                  ...toBuild(threadId, modelPath, base.request, previewDraft),
                  looks: inverse ? [] : looks,
                }
              : wanted,
            base,
            draft.manifest?.source ?? null,
          )
        : null;
    // Preparation and size edits must compare the same feature prefix
    // and mesh. Keep the temporary source alive until its worker returns.
    const withSource = Effect.fnUntraced(function* (
      request: PartialRequest,
      restored: Inverse | null,
    ) {
      if (!restored) return request;
      const onshapePath = yield* fs.makeTempFileScoped({ directory: folder });
      yield* fs.writeFile(onshapePath, restored.file);
      return {
        ...request,
        cache: yield* cacheFor(draft.manifest?.source ?? null, true),
        original: { ...request.original, onshapePath, features: restored.draft.baseFeatures },
      };
    });
    if (partial && prepareFor && !prepareFor.selection?.justSynced)
      prepareFor.warming = yield* Effect.gen(function* () {
        yield* builder.prepare(yield* withSource(partial, yield* readInverse()));
      }).pipe(Effect.scoped, Effect.ignore(), Effect.forkIn(scope));
    const builtParts =
      partial && !prepareFor && !((removal || inverse) && drawing)
        ? yield* Effect.gen(function* () {
            const request = yield* withSource(partial, inverse);
            const files =
              mixed && of._tag === "local" && !removal
                ? selectionFiles(threadId, draft, base, mixed)
                : [];
            const missing = new Set<SelectionFile>();
            const deletions: SavedDeletion[] = [];
            const version = files.length ? versionOf(draft) : null;
            for (const file of files) {
              const saved = yield* fs.readFileString(file.filePath).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(selections)),
                Effect.orElseSucceed(() => null),
              );
              const picks = saved?.picks.filter((p) => p.featureId === file.featureId);
              if (!picks?.length) missing.add(file);
              // Undo and Redo to the original save use the original strict check.
              else if (saved?.version !== version) deletions.push(...picks);
            }
            // Walk older drafts only once, even if several records are missing.
            // Resolve each pick on the synced input through its original edit.
            // The worker checks every sibling again before using it, unchecked.
            const recovered: {
              file: SelectionFile;
              earlier: CadDraft;
              picks: readonly SavedDeletion[];
            }[] = [];
            const recover = Effect.fnUntraced(function* () {
              if (!mixed || !missing.size) return;
              const history = yield* mirror.readHistory({ threadId });
              const pending = new Set(missing);
              let bytes = inverse?.file;
              for (const { revision } of history.toReversed()) {
                if (!pending.size) break;
                if (revision >= draft.revision || revision < draft.historySince) continue;
                const saved = yield* mirror.readDraftVersion({ threadId, revision });
                const earlier = {
                  ...draft,
                  workingFeatures: saved.workingFeatures,
                  variableChanges: saved.variableChanges,
                };
                for (const file of pending) {
                  const { prefix, index, featureId } = file;
                  if (
                    !sameJson(selectionPrefix(draft, prefix.length, saved.workingFeatures), prefix)
                  )
                    continue;
                  pending.delete(file);
                  if (versionOf(earlier) === version) continue;
                  const features = saved.workingFeatures.slice(0, prefix.length - index - 1);
                  if (!sameJson(features, previewDraft.baseFeatures)) continue;
                  bytes ??= yield* fs.readFile(request.original.onshapePath);
                  const picked = previewBodies(bytes, mixed.slice(0, index + 1), features);
                  const picks = picked?.deletions?.filter((p) => p.featureId === featureId);
                  if (!picks?.length) continue;
                  missing.delete(file);
                  recovered.push({ file, earlier, picks });
                  deletions.push(...picks);
                }
              }
            });
            yield* recover().pipe(Effect.ignore({ log: true }));
            const result = yield* buildInParts(
              {
                ...request,
                ...(previouslySynced && !inverse && { previouslySynced }),
                ...(!inverse &&
                  (draft.operations.length || draft.variableChanges.length) && {
                    changesOnly: true,
                  }),
                // Even with no trailing edits, collect the worker's per-body
                // size evidence for the restored drawing.
                ...(inverse && !mixed && { bodyEdits: [] }),
                ...(mixed && {
                  features: previewDraft.workingFeatures.slice(0, -mixed.length),
                  bodyEdits: mixed,
                  ...(deletions?.length && { deletions }),
                }),
              },
              base,
              previewClosed,
              !inverse && ahead?.original?.base === base ? ahead.original : undefined,
            );
            if (
              result &&
              (recovered.length || missing.size) &&
              (yield* isCurrent(threadId, draft))
            ) {
              for (const { file, earlier, picks } of recovered)
                yield* saveSelections([file], earlier, picks);
              yield* saveSelections([...missing], draft, result.deletions ?? []);
            }
            if (!inverse || !result) return result;
            // A normalized base must never escape as the drawing if the
            // worker failed to put the synced mirror back.
            if (
              inverse.replay.some(
                (row) =>
                  !result.features.some((f) => f.featureId === row.featureId && f.status === "OK"),
              )
            )
              return null;
            const built = new Map(result.features.map((f) => [f.featureId, f]));
            return {
              ...result,
              features: draft.workingFeatures.map(({ featureId }): CadLocalFeature =>
                inverse.skipped.has(featureId)
                  ? { ...notBuilt(featureId), status: "OK" }
                  : (built.get(featureId) ?? notBuilt(featureId)),
              ),
              removed: inverse.removed,
              bodyPreview: true as const,
              uncertainParts: uncertainSources(inverse.made, result),
            };
          }).pipe(
            Effect.scoped,
            Effect.orElseSucceed(() => null),
          )
        : null;
    // On a cold start the same drawing must also be possible without a
    // cached predecessor. The worker produced the other edits in their order.
    const geometry =
      removal && builtParts
        ? yield* Effect.gen(function* () {
            const { plan } = removal;
            if ((yield* fs.stat(modelPath)).size > sizeBudget) return null;
            const trimmed = withoutBodies(yield* fs.readFile(modelPath), plan, builtParts);
            if (!trimmed) return null;
            const { file, ...parts } = trimmed;
            yield* fs.writeFile(modelPath, file);
            const modelId = NodeCrypto.createHash("sha256").update(file).digest("hex");
            removal.trimmed = { modelId, file };
            const byId = new Map(builtParts.features.map((f) => [f.featureId, f]));
            for (const id of byId.keys()) if (trimmed.emptied.has(id)) byId.delete(id);
            const {
              level: _,
              centers: _centers,
              baseCenters: _baseCenters,
              ...picture
            } = builtParts;
            return {
              ...picture,
              bodyPreview: true as const,
              ...parts,
              modelId,
              features: draft.workingFeatures.map(({ featureId }): CadLocalFeature =>
                plan.removed.has(featureId)
                  ? { ...notBuilt(featureId), status: "OK" }
                  : (byId.get(featureId) ?? notBuilt(featureId)),
              ),
            };
          }).pipe(Effect.orElseSucceed(() => null))
        : builtParts;
    const painted = geometry && draft.partLooks?.length ? yield* finishWorker(geometry.made) : null;
    const prepared =
      geometry && painted
        ? { ...geometry, modelId: painted.modelId, appliedLooks: painted.appliedLooks }
        : geometry;
    if (prepared) {
      const origins =
        prepared.origins ??
        Object.fromEntries(
          prepared.made.flatMap((p) => (p.syncedPartId ? [[p.partId, p.syncedPartId]] : [])),
        );
      comparisonInputs.set(prepared.made, {
        origins: comparisonOrigins(origins, inverse),
        ...(prepared.copies && { copies: prepared.copies }),
        ...(prepared.splits && { splits: prepared.splits }),
      });
    }
    if (prepared && !removal) {
      const { origins, targets, variablesByBody, missingParts, estimatedParts } = prepared;
      sources.set(prepared.made, {
        ...(origins && { origins }),
        ...(prepared.copies && { copies: prepared.copies }),
        ...(prepared.omittedPartIds && { omittedPartIds: prepared.omittedPartIds }),
        ...(prepared.sketchSigns && { sketchSigns: prepared.sketchSigns }),
        ...(targets && { targets }),
        ...(prepared.uncheckedDeletions && { uncheckedDeletions: prepared.uncheckedDeletions }),
        ...(variablesByBody && { variablesByBody }),
        ...(missingParts && { missingParts }),
        ...(estimatedParts && { estimatedParts }),
        ...(prepared.estimatedFeatures && { estimatedFeatures: prepared.estimatedFeatures }),
      });
    }
    const declined = [
      ...reasons.values(),
      ...(prepared?.features.map((f) => f.message) ?? []),
    ].find((reason) => reason?.startsWith("Query "));
    if (declined) yield* Effect.logInfo("CAD body selection unavailable", { reason: declined });
    const partlyOf = ({
      sketchMoves,
      estimatedFeatures,
      level,
      bodyPreview,
      baseCenters,
      centers,
      features,
      made,
      doubtful,
      missesParts,
      modelId,
    }: NonNullable<typeof builtParts>) => {
      const there = new Set(
        features.flatMap(({ featureId, status }) => (status === "NOT_BUILT" ? [] : [featureId])),
      );
      for (const id of estimatedFeatures ?? []) there.add(id);
      // What a deleted feature did to a part that is not built here is told by that part.
      const leftOut = leftOutOf(draft, there, true).filter(({ change }) => change !== "deleted");
      // A change that is left out tells of it already.
      const isUntold = missesParts && leftOut.length === 0;
      return {
        modelId,
        ...(sketchMoves?.length && { sketchMoves }),
        ...(bodyPreview && { bodyPreview }),
        ...(!bodyPreview && level && !leftOut.length && { level }),
        ...(centers && { centers, baseCenters }),
        features,
        made,
        doubtful,
        leftOut,
        ...(isUntold && { missesParts: true as const }),
      };
    };
    // Publish only a self-contained drawing. The strict pass still owns the
    // verdict for Send and agent checks. It may reuse the worker output path
    // once the partial model has been published under its content id.
    const savePartial = Effect.fnUntraced(function* (modelId: string) {
      if (of._tag !== "local") return false;
      const saved = yield* models.saveLocal({
        threadId,
        source: { ...of, modelId },
        modelPath,
        base: draft.manifest?.source ?? null,
        comparedWith: onshape?.path ?? null,
      });
      if (!saved) return false;
      if (ahead) {
        if (yield* mirror.isCurrentSize(threadId, draft)) return true;
        const now = yield* mirror.readDraft({ threadId });
        if (
          now.revision === draft.revision &&
          sameJson(now.manifest?.source, draft.manifest?.source) &&
          sameJson(now.variableTables, draft.variableTables)
        )
          return true;
      } else if (yield* isCurrent(threadId, draft)) return true;
      yield* models.dropLocal(threadId, of);
      return false;
    });
    // Saving replaces the local file reference. If this rebuild already drew the
    // synced bodies, choose between the two drawings before replacing it.
    const candidate = prepared ? partlyOf(prepared) : undefined;
    // A saved pick can hide a doubtful sibling. The remaining bodies alone
    // cannot establish which part a subsequent position pick would delete.
    if (candidate && !removal && builtParts?.level && !builtParts.deletedDoubtful)
      comparedSizes.add(candidate);
    if (candidate && !removal && builtParts && !builtParts.deletedDoubtful)
      knownDeletions.add(candidate);
    const blocked =
      candidate?.bodyPreview &&
      !checks.assess(
        draft,
        base.request,
        yield* engineId,
        {
          draftRevision: draft.revision,
          modelId: null,
          stop: null,
          features: [],
          leftOut: [],
          partly: candidate,
        },
        geometry?.modelId,
      ).partly;
    // A deletion may produce a valid file without making anything. It
    // only explains an omitted body if the plan identifies that body.
    const losesBodies = (parts: NonNullable<typeof prepared>) => {
      if (parts.omittedPartIds?.some((id) => !removal?.plan.bodies.has(id))) return true;
      if (parts.made.length || removal) return false;
      return !draft.operations.some((op) => {
        if (op._tag === "add-feature")
          return (
            op.feature.featureType === "deleteBodies" &&
            parts.features.some((f) => f.featureId === op.feature.featureId && f.status === "OK")
          );
        if (op._tag === "update-feature" && !op.feature.suppressed) return false;
        const id = op._tag === "delete-feature" ? op.featureId : op.feature.featureId;
        return draft.baseFeatures.some((f) => f.featureId === id && !f.suppressed);
      });
    };
    // A plate can show a size even if another plate missed it. Coverage
    // reports that gap, while the worker tells us which sizes are visible.
    // A known rejection still withdraws the estimate.
    const inParts =
      prepared &&
      !blocked &&
      draft.variableChanges.length &&
      losesBodies(prepared) &&
      !draft.variableChanges.some(({ name, elementId }) => {
        const key = name + "_" + elementId;
        return (
          prepared.estimatedParts?.[key] ||
          (prepared.drawnVariables?.includes(key) ?? !!candidate?.level)
        );
      })
        ? null
        : prepared;
    const published =
      of._tag !== "pick" && inParts && !drawing
        ? !blocked && (yield* savePartial(inParts.modelId))
        : null;
    const partly = inParts && published !== false ? candidate : undefined;
    if (ahead && partly && draft.manifest) {
      const assessed = checks.assess(
        draft,
        base.request,
        yield* engineId,
        {
          draftRevision: draft.revision,
          modelId: null,
          stop: { featureId: null, reason: "not-compared", message: whyNoShape(base) },
          features: [],
          leftOut: [],
          partly,
        },
        geometry?.modelId,
      );
      const covered = drawingCoverage(draft, assessed, reasons, inParts ?? undefined);
      // An incomplete first pass cannot replace the estimate yet. Keep it
      // until the strict result arrives unless the drawing was rejected.
      let delivery: "publish" | "withdraw" = assessed.partly ? "publish" : "withdraw";
      if (assessed.partly?.level && assessed.partly.made.length && !isIncompleteDrawing(assessed)) {
        allowRepeat(assessed.partly);
        const partPicture = {
          currentBase: true as const,
          source: draft.manifest.source,
          draftRevision: draft.revision,
          modelId: partly.modelId,
          partly: assessed.partly,
          result: { ...assessed, ...covered },
        };
        delivery = yield* SubscriptionRef.modify(ahead.state, (state) =>
          state.rebuilding === draft.revision && !isWithdrawn(partPicture)
            ? ["publish" as const, { ...state, partPicture }]
            : ["withdraw" as const, state],
        );
      }
      if (estimates && published)
        yield* estimates.settle(threadId, draft, delivery, partly, covered.coverage);
    }
    if (estimates && published === false) yield* estimates.settle(threadId, draft, "withdraw");

    const built = checked ?? (yield* check);
    let isThere = isWhole || inParts !== null;
    const whole =
      isWhole && built.modelId && draft.partLooks?.length ? yield* finishWorker() : null;
    const modelId = isWhole ? (whole?.modelId ?? built.modelId) : (inParts?.modelId ?? null);
    const evidence = whole ?? inParts ?? undefined;
    // Before the file is given away. Without them only their names cannot be changed, so nothing fails for it.
    const ownParts =
      modelId === null || inParts !== null
        ? []
        : yield* readModelHeader(modelPath).pipe(
            Effect.map((header) => ownPartsIn(header, draft)),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.catch((cause) =>
              Effect.logWarning("Could not read the parts of a draft.", { cause }).pipe(
                Effect.as(null),
              ),
            ),
          );
    const syncedFaces = base.comparison?.result === "same" ? base.comparison.names : undefined;
    const originalStop = originalStopOf(base, built.stop);
    const resultOf = (isThere: boolean): CadLocalResult => {
      const isTrusted = isThere && isWhole;
      const stop = isTrusted ? built.stop : withoutShape(base, built.stop);
      const inShape = new Set(
        built.features.flatMap(({ featureId, status }) =>
          status === "NOT_BUILT" || featureId === stop?.featureId ? [] : [featureId],
        ),
      );
      const result = {
        draftRevision: draft.revision,
        features: built.features,
        stop,
        ...(originalStop !== null && { originalStop }),
        ...(of._tag === "local" &&
          draft.variableChanges.length &&
          base.referencePending &&
          onshape === null &&
          originalStop?.reason === "not-supported" &&
          stop?.reason === "not-supported" &&
          stop.featureId === originalStop.featureId && { referencePending: true }),
        // Without a feature to blame, nothing that was built can be relied on.
        leftOut: built.stop ? leftOutOf(draft, inShape, built.stop.featureId !== null) : [],
        modelId: isTrusted ? modelId : null,
        ...(isTrusted && ownParts !== null && ownParts.length > 0 && { ownParts }),
        ...(isTrusted && modelId !== null && { namedFaces: built.namedFaces }),
        ...(isTrusted && syncedFaces !== undefined && { syncedFaces }),
        ...(isThere && partly && { partly }),
      } satisfies CadLocalResult;
      return {
        ...result,
        ...drawingCoverage(draft, result, reasons, evidence),
      };
    };
    const assess = Effect.fnUntraced(function* (result: CadLocalResult) {
      if (result.partly?.level !== "probable" && !result.partly?.bodyPreview) return result;
      const assessed = checks.assess(
        draft,
        base.request,
        yield* engineId,
        result,
        geometry?.modelId,
      );
      return { ...assessed, ...drawingCoverage(draft, assessed, reasons, evidence) };
    });
    if (of._tag === "pick") return yield* assess(resultOf(isThere && !blocked));
    /** What a milestone has stays to look at once its base is gone, so nothing is changed after that. */
    const inPlace = <A, E>(change: Effect.Effect<A, E>) =>
      of._tag === "local" ? change : mirror.whileRestorable({ threadId, ...of }, change);
    if (drawing?.partly && !isWhole) {
      // A worker drawing may still be missing edits but include everything
      // visible in the early drawing. Only keep the latter if it shows more.
      const verdict = resultOf(isThere);
      if (
        verdict.stop &&
        (!verdict.partly || losesEdits(drawing.coverage, verdict.coverage)) &&
        (yield* isCurrent(threadId, draft)) &&
        !checks.blocked(drawing.partly)
      )
        return {
          ...verdict,
          partly: drawing.partly,
          ...(drawing.coverage && { coverage: drawing.coverage }),
        };
    }
    if (modelId === null) yield* inPlace(models.dropLocal(threadId, of));
    else if (inParts) isThere = published ?? (yield* savePartial(inParts.modelId));
    else {
      const source = { ...of, modelId };
      const save = models.saveLocal({
        threadId,
        source,
        modelPath,
        base: draft.manifest?.source ?? null,
        comparedWith: onshape?.path ?? null,
        // One that a crash or the clock cut short can get further the next time, and one without its
        // names and colors can have them.
        ...(lastLooks !== null &&
          ownParts !== null &&
          isWhole &&
          !(built.stop && built.stop.reason in ENDED) && {
            keep: { madeOf: madeOf ?? "", result: resultOf(true) },
          }),
      });
      isThere = (yield* inPlace(save)) ?? false;
      // Parts without a base are compared with the same nothing, so that cannot tell them apart.
      if (isThere && of._tag === "local" && !(yield* isCurrent(threadId, draft))) {
        yield* models.dropLocal(threadId, of);
        isThere = false;
      }
    }
    let result = resultOf(isThere);
    const savedCoverage = result.coverage;
    result = yield* assess(result);
    if (estimates && !ahead && published && partly)
      yield* estimates.settle(
        threadId,
        draft,
        result.partly ? "publish" : "withdraw",
        partly,
        savedCoverage,
      );
    if (result.modelId && base.extrusions && "extrusions" in built && built.extrusions) {
      const before = base.extrusions;
      const after = built.extrusions;
      const edited = changedIds(draft);
      const splits = draft.workingFeatures.flatMap(({ featureId, name }) => {
        const solids = after[featureId] ?? 0;
        return !edited.has(featureId) && before[featureId] === 1 && solids > 1 && name.trim()
          ? [{ name, solids }]
          : [];
      });
      if (splits.length) comparisonInputs.set(result, { splits });
    }
    return result;
  });

  // Switching parts releases the synced model. Keep only proof of the exact bases
  // already compared here, so a later Send can still check a hidden part's preview.
  const trusted = new Set<string>();
  const proofOf = (threadId: ThreadId, draft: CadDraft, { onshape: _, ...request }: BaseRequest) =>
    NodeCrypto.createHash("sha256")
      .update(encodeParts([threadId, draft.manifest?.source, request]))
      .digest("hex");

  const baseRequest = Effect.fnUntraced(function* (
    threadId: ThreadId,
    draft: CadDraft,
    { onshapePath, synced }: OnshapeShape,
    hidden = false,
  ): Effect.fn.Return<BaseRequest, CadLocalError> {
    const { baseFeatures: features, manifest } = draft;
    const wordless = wordlessReferences(features);
    const textPath =
      wordless.size === 0
        ? null
        : yield* mirror.sketchText({
            threadId,
            ...(manifest && (hidden ? { source: manifest.source } : { selected: manifest.source })),
          });
    const customFeatures =
      readStudios && manifest && (hidden || (onshapePath && synced === "same"))
        ? yield* readStudios({ ...manifest, features }, false)
        : [];
    return {
      features,
      ...(customFeatures.length && { customFeatures }),
      variables: insertedVariables({ ...draft, variableChanges: [] }),
      mayFail: allowedFailures(features, manifest?.featureStatuses),
      okMoves: okMoves(features, manifest?.featureStatuses),
      sketchText: textPath === null ? null : { path: textPath, keys: [...wordless.keys()] },
      // Without features there is nothing that could come out differently.
      onshape: synced !== "other" || features.length === 0 ? { path: onshapePath } : null,
    };
  });

  /** What is known of the draft's base, or a new one when that is another. */
  const baseOf = Effect.fnUntraced(function* (
    threadId: ThreadId,
    { base: known }: Rebuilding,
    draft: CadDraft,
    shape: OnshapeShape,
  ) {
    const request = yield* baseRequest(threadId, draft, shape);
    const referencePending = !!shape.referencePending;
    const beforeSend =
      shape.beforeSend &&
      draft.manifest?.isRolledToEnd &&
      draft.manifest.accountId === shape.beforeSend.accountId &&
      sameJson(draft.manifest.source, shape.beforeSend.source)
        ? shape.beforeSend
        : undefined;
    return known?.referencePending === referencePending &&
      sameJson(known.beforeSend ?? null, beforeSend ?? null) &&
      sameJson(known.request, request)
      ? known
      : ({
          request,
          ...(beforeSend && { beforeSend }),
          ...(shape.shapeModelId && { shapeModelId: shape.shapeModelId }),
          referencePending,
          comparison: null,
          stop: null,
          endedAt: undefined,
          isInVain: false,
          endedInParts: 0,
        } satisfies Base);
  });

  // The base object already identifies the original features, shape and sketch text. The
  // revision alone can repeat after a new import. Keep no second copy of a large feature list.
  const previewKey = (draft: CadDraft) =>
    NodeCrypto.createHash("sha256")
      .update(
        encodeParts([
          draft.manifest?.source,
          draft.revision,
          draft.workingFeatures,
          insertedVariables(draft),
          [...changedIds(draft)],
          draft.partLooks ?? [],
        ]),
      )
      .digest("hex");

  const ofPicture = (picture: Picture) =>
    "robot" in picture ? { picture } : { partPicture: picture };
  const isWithdrawn = (picture: Picture) => !!picture.partly && checks.blocked(picture.partly);

  const forgetPicture = Effect.fnUntraced(function* (entry: Rebuilding) {
    yield* closePreview(entry, true);
    const original = entry.original;
    if (!original) return;
    delete entry.original;
    delete entry.owner;
    delete entry.showing;
    yield* entry.pictures.stop;
    for (let i = recent.length - 1; i >= 0; i--)
      if (recent[i]!.owner === original.visible) recent.splice(i, 1);
    original.visible.modelId = null;
    if (!original.assembly)
      yield* fs.remove(original.request.onshapePath, { force: true }).pipe(Effect.ignore);
    yield* fs.remove(entry.modelPath + ".picture", { force: true }).pipe(Effect.ignore);
    if (original.request.sketchText)
      yield* fs.remove(original.request.sketchText.path, { force: true }).pipe(Effect.ignore);
    yield* SubscriptionRef.update(entry.state, (state) => {
      if (state.rebuilding !== null && !entry.running) return EMPTY;
      if (!state.picture && !state.partPicture) return state;
      const { picture: _, partPicture: _part, ...rest } = state;
      return rest;
    });
  });

  const sizeGeometryOnly = (draft: CadDraft) =>
    !draft.workingFilesProblem &&
    !draft.operations.length &&
    !draft.otherParts?.length &&
    !draft.documentHistory &&
    sameJson(draft.baseFeatures, draft.workingFeatures);

  // A picture carried across Send and a new size pick both require
  // the stricter size-only draft. On the same base we cache geometry before painting.
  const sizesOnly = (draft: CadDraft) => sizeGeometryOnly(draft) && !draft.partLooks?.length;

  // A size-only rebase can reuse the prepared original. Keep links to files
  // that sync or the model cache may retire before the next edit.
  const rememberPicture = Effect.fn("CadLocalRebuilds.rememberPicture")(function* (
    threadId: ThreadId,
    entry: Rebuilding,
    draft: CadDraft,
    base: Base,
    shapes: Effect.Success<ReturnType<CadModels.CadModels["Service"]["shapesOf"]>>,
  ) {
    if (
      entry.original ||
      !entry.listeners ||
      !draft.manifest ||
      !draft.variableChanges.length ||
      !sizeGeometryOnly(draft) ||
      Option.isNone(assemblies) ||
      Option.isNone(shapesService) ||
      !shapes.shapeModelId ||
      shapes.partsWithoutShape ||
      !shapes.onshapePath ||
      (!base.request.sketchText && wordlessReferences(draft.baseFeatures).size)
    )
      return;
    const { source, accountId } = draft.manifest;
    const drawing = yield* assemblies.value.read({ threadId, forDrawing: true }).pipe(
      Effect.catchIf(
        (error) => error._tag === "CadRequestError" && error.reason === "no-assembly",
        () => Effect.succeed(null),
      ),
    );
    const assembly = drawing?.assembly;
    const index =
      assembly?.sources.findIndex(
        (s) =>
          s.documentId === source.documentId &&
          s.elementId === source.elementId &&
          s.microversionId === source.microversionId &&
          s.configuration === "default" &&
          s.versionId === null,
      ) ?? -1;
    if (
      assembly &&
      (assembly.ref.documentId !== source.documentId ||
        assembly.ref.workspaceId !== source.workspaceId ||
        assembly.ref.microversionId !== source.microversionId ||
        index < 0 ||
        drawing?.original?.shapes[index] !== shapes.shapeModelId)
    )
      return;
    const { onshape: _, sketchText, customFeatures: _private, ...inputs } = base.request;
    const link = entry.modelPath + "." + source.microversionId + ".json";
    if (sketchText || !assembly) yield* fs.makeDirectory(folder, { recursive: true });
    if (sketchText) yield* fs.link(sketchText.path, link);
    const onshapePath = assembly ? shapes.onshapePath : entry.modelPath + ".original";
    if (!assembly) yield* fs.link(shapes.onshapePath, onshapePath);
    entry.original = {
      base,
      ...(assembly && drawing?.original
        ? { ...drawing.original, assembly, index }
        : { assembly: null }),
      source,
      account: accountId,
      studio: shapes.shapeModelId,
      tables: draft.variableStudios,
      visible: { modelId: null },
      request: {
        ...inputs,
        sketchText: sketchText && { ...sketchText, path: link },
        onshapePath,
        ...(assembly && { mateQueries: mateQueries(assembly, source) }),
      },
    };
    entry.owner = source;
    yield* Effect.annotateCurrentSpan("retained", true);
  });

  // A table can drive several studios. Even a studio with no visible
  // references can read it through a custom feature. Require the refreshed
  // assembly to confirm every other live mesh by content before substitution.
  const neighboursMatch = Effect.fnUntraced(function* (
    threadId: ThreadId,
    original: OriginalAssembly,
    target: CadPartStudioRef,
  ) {
    const { sources } = original.assembly;
    const siblings = sources.flatMap((s, i) =>
      i !== original.index && s.versionId === null ? [i] : [],
    );
    if (!siblings.length) return true;
    if (Option.isNone(assemblies)) return false;
    const { documentId, microversionId } = target;
    const expected = { ...original.assembly.ref, microversionId };
    const service = assemblies.value;
    // The worker replaces its own studio. Only wait for the other live sources,
    // then check their versions and confirmed files together in one snapshot.
    const ready = yield* service.status({ threadId }).pipe(
      Stream.filter(
        (status) =>
          !status ||
          !status.isLoading ||
          (sameJson(status.ref, expected) && siblings.every((i) => status.shapes[i] !== "waiting")),
      ),
      Stream.runHead,
      Effect.timeoutOption("10 seconds"),
    );
    if (Option.isNone(ready)) return false;
    const { assembly, readyShapes } = yield* service.read({ threadId, forDrawing: true });
    return (
      !!readyShapes &&
      sameJson(assembly.ref, expected) &&
      assembly.sources.length === sources.length &&
      sources.every((source, index) => {
        if (source.versionId !== null) return sameJson(source, assembly.sources[index]);
        return (
          source.documentId === documentId &&
          source.configuration === "default" &&
          source.microversionId === original.source.microversionId &&
          sameJson({ ...source, microversionId }, assembly.sources[index]) &&
          (index === original.index ||
            (source.elementId !== target.elementId &&
              original.shapes[index] === readyShapes[index]))
        );
      })
    );
  });

  const drawSize = Effect.fn("CadLocalRebuilds.drawSize")(function* (
    threadId: ThreadId,
    entry: Rebuilding,
    draft: CadDraft,
    original: OriginalPicture,
    current: () => boolean,
  ) {
    if (Option.isNone(shapesService) || !draft.manifest) return null;
    const modelPath = entry.modelPath + ".picture";
    if (!(yield* fs.exists(original.request.onshapePath))) return null;
    // A size preview can outlive sign-in or precede the final download.
    // Recheck the account's cache at the original pin before replaying it.
    const customFeatures = readStudios
      ? yield* readStudios(
          {
            accountId: original.account,
            source: original.source,
            features: original.request.features,
          },
          false,
        )
      : [];
    const request = customFeatures.length
      ? { ...original.request, customFeatures }
      : original.request;
    const answer = yield* drawParts(
      {
        draft: threadId,
        modelPath,
        original: request,
        cache: yield* cacheFor(original.source),
        features: draft.workingFeatures,
        variables: insertedVariables(draft),
        mayFail: request.mayFail,
        sketchText: request.sketchText,
        onshape: null,
        looks: [],
      },
      entry.previewClosed,
      original,
    );
    if (answer.type !== "built" || !answer.partly || !answer.modelId) return null;
    yield* Effect.annotateCurrentSpan({
      prepared: !!answer.usedOriginal,
      rebuilt: answer.partly.made.length,
      revision: draft.revision,
    });
    if (!current()) return null;
    const { partly, modelId } = answer;
    const { made, missesParts, ...evidence } = partly;
    const values = withValues(draft.variableStudios, draft.variableChanges);
    const sameInputs =
      hasSameTables(values, original.tables) && hasSameTables(original.tables, values);
    // The worker can skip custom features even for the original inputs. In
    // that case require both complete file hashes, including all placements.
    if (!made.length && (!sameInputs || modelId !== original.studio)) return null;
    let assessedParts: SizePicture["partly"];
    if (made.length) {
      if (!partly.level || sameInputs) return null;
      const assessed = checks.assess(
        draft,
        { ...request, onshape: { path: request.onshapePath } },
        yield* engineId,
        {
          modelId: null,
          features: [],
          draftRevision: draft.revision,
          stop: null,
          leftOut: [],
          partly: {
            ...evidence,
            made,
            modelId,
            leftOut: [],
            ...(missesParts && { missesParts: true }),
          },
        },
      );
      if (!assessed.partly?.level || isIncompleteDrawing(assessed)) return null;
      allowRepeat(assessed.partly);
      assessedParts = assessed.partly;
    }
    if (!original.assembly) {
      const picture: StudioPicture = {
        source: draft.manifest.source,
        draftRevision: draft.revision,
        modelId,
        ...(assessedParts && { partly: assessedParts }),
        result: {
          ...(assessedParts && drawingCoverage(draft)),
          draftRevision: draft.revision,
          features: [],
          modelId: null,
          stop: {
            featureId: null,
            reason: "not-compared",
            message: "This drawing uses the part from before Send.",
          },
          leftOut: [],
          partly: assessedParts ?? { ...evidence, made, modelId, leftOut: [] },
        },
      };
      const saved = yield* models.saveLocal({
        threadId,
        source: { _tag: "local", draftRevision: draft.revision, modelId },
        modelPath,
        base: draft.manifest.source,
        comparedWith: null,
        picture: original.visible,
      });
      if (estimates && saved && assessedParts)
        yield* estimates.settle(threadId, draft, "publish", assessedParts, picture.result.coverage);
      return saved ? picture : null;
    }
    const header = yield* readModelHeader(modelPath).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    );
    const placed = placePicture(original, partly, header);
    if (!placed || !current()) return null;
    if (!(yield* neighboursMatch(threadId, original, draft.manifest.source)) || !current())
      return null;
    const { modelId: robot } = yield* shapesService.value.saveAssembly({
      threadId,
      pieces: placed.pieces,
      shapes: [...original.shapes, modelId],
      movable: [],
      isWhole: true,
      picture: { path: modelPath, visible: original.visible },
      whenSaved: () => Effect.void,
    });
    if (
      !robot ||
      (!made.length &&
        !originalPicture(original, {
          sameInputs,
          made,
          moved: placed.moved,
          studio: modelId,
          robot,
        }))
    )
      return null;
    return {
      source: draft.manifest.source,
      robot: original.assembly.ref.elementId,
      draftRevision: draft.revision,
      baseModelId: original.robot,
      partModelId: modelId,
      replacements: placed.replacements,
      positions: placed.pieces,
      ...(assessedParts && { partly: assessedParts }),
      modelId: robot,
    };
  });

  // A restored partial file is for display only. It must never supply the
  // click's drawing to Send, or become a checked base or milestone.
  const restored = new WeakSet<CadLocalResult>();
  const withoutDrawing = ({ partly: _, coverage: _coverage, ...stopped }: CadLocalResult) =>
    stopped;
  const settledPartial = (base: Base) =>
    base.comparison !== null && base.comparison.result !== "same";
  const drawDraft = Effect.fnUntraced(function* (
    threadId: ThreadId,
    entry: Rebuilding,
    draft: CadDraft,
    base: Base,
    buildDraft: (
      removal?: RemovalInput,
      previouslySynced?: readonly string[],
    ) => ReturnType<typeof rebuildAs>,
    allowRestore: boolean,
  ) {
    const { manifest, revision } = draft;
    const comparedWith = base.request.onshape?.path;
    if (
      !manifest ||
      !comparedWith ||
      base.referencePending ||
      base.comparison?.result === "same" ||
      draft.workingFilesProblem ||
      (!draft.operations.length && !draft.variableChanges.length) ||
      draft.otherParts?.length
    )
      return { result: yield* buildDraft() };
    // The base object's identity pins the content-addressed synced file
    // (including any newly filled body answers), feature list and sketch text.
    const picks = yield* connectors(threadId, manifest.source);
    const keyFor = (draft: CadDraft) =>
      NodeCrypto.createHash("sha256")
        .update(
          encodeParts([
            manifest.accountId,
            manifest.source,
            manifest.isRolledToEnd,
            draft.workingFeatures,
            draft.operations,
            draft.variableTables,
            draft.variableStudios,
            draft.variableChanges,
            draft.partLooks ?? [],
            picks,
          ]),
        )
        .digest("hex");
    const key = keyFor(draft);
    const hit = recent.find((row) => row.owner === base && row.key === key);
    if (
      allowRestore &&
      draft.operations.length &&
      settledPartial(base) &&
      hit &&
      "result" in hit &&
      hit.result.partly &&
      !checks.blocked(hit.result.partly)
    ) {
      const { partly } = hit.result;
      const source = { _tag: "local", draftRevision: revision, modelId: partly.modelId } as const;
      const saved = yield* fs.writeFile(entry.modelPath, hit.file).pipe(
        Effect.uninterruptible,
        Effect.andThen(
          models.saveLocal({
            threadId,
            source,
            modelPath: entry.modelPath,
            comparedWith,
            base: manifest.source,
          }),
        ),
        Effect.orElseSucceed(() => false),
      );
      if (saved) {
        if ((yield* isCurrent(threadId, draft)) && !checks.blocked(partly)) {
          const result = { ...hit.result, draftRevision: revision };
          restored.add(result);
          return { result };
        }
        yield* models.dropLocal(threadId, source);
      }
    }
    let removal: RemovalInput | undefined;
    if (
      manifest.isRolledToEnd &&
      draft.operations.some(
        (op) =>
          op._tag === "delete-feature" || (op._tag === "update-feature" && op.feature.suppressed),
      )
    ) {
      const plan = yield* readModelHeader(comparedWith).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.map((header) => independentRemovals(draft, header)),
        Effect.orElseSucceed(() => null),
      );
      if (plan) {
        removal = { plan };
        const previousKey = keyFor({ ...plan.restored, partLooks: [] });
        const prior = recent.find((row) => row.owner === base && row.key === previousKey);
        if (
          prior &&
          "result" in prior &&
          prior.result.partly &&
          !checks.blocked(prior.result.partly) &&
          settledPartial(base)
        ) {
          const evidence = sources.get(prior.result.partly.made);
          if (evidence)
            removal.previous = { file: prior.file, partly: prior.result.partly, evidence };
        }
      }
    }
    // Only additions to the sizes of this exact drawing can use its unchanged
    // solids. A previous replacement, doubtful body or missing mesh proves nothing.
    const prior = recent.find(
      (row) => row.owner === base && "result" in row && row.result.draftRevision === revision - 1,
    );
    let previouslySynced: string[] | undefined;
    if (
      prior &&
      "result" in prior &&
      prior.result.partly &&
      !(removal?.plan.restored ?? draft).operations.length &&
      prior.sizes.length < draft.variableChanges.length &&
      prior.sizes.every((size) => draft.variableChanges.some((now) => sameJson(size, now))) &&
      prior.key === keyFor({ ...draft, variableChanges: prior.sizes }) &&
      !checks.blocked(prior.result.partly)
    ) {
      const { made, doubtful } = prior.result.partly;
      const excluded = new Set([...made, ...doubtful].map((part) => part.partId));
      previouslySynced = readShapeFile(prior.file).header.parts.flatMap(({ partId }) =>
        excluded.has(partId) ? [] : [partId],
      );
    }
    const result = yield* buildDraft(removal, previouslySynced);
    const { partly, stop } = result;
    if (partly && checks.blocked(partly)) return { result: withoutDrawing(result) };
    if (
      settledPartial(base) &&
      partly &&
      !result.modelId &&
      result.coverage &&
      stop &&
      !(stop.reason in ENDED) &&
      !base.endedInParts
    ) {
      // A size edit can interrupt the Undo read immediately after publication.
      // The deletion already produced the exact file and its hash here.
      if (removal?.trimmed?.modelId === partly.modelId) {
        const { file } = removal.trimmed;
        if (file.byteLength <= sizeBudget)
          remember({ owner: base, key, file, result, sizes: draft.variableChanges });
        return { result };
      }
      const cache = Effect.gen(function* () {
        const target = cadModelPath(path, stateDir, partly.modelId);
        if (Number((yield* fs.stat(target)).size) > sizeBudget) return;
        const file = yield* fs.readFile(target);
        if (
          !checks.blocked(partly) &&
          NodeCrypto.createHash("sha256").update(file).digest("hex") === partly.modelId
        )
          remember({ owner: base, key, file, result, sizes: draft.variableChanges });
      }).pipe(Effect.ignoreCause);
      return { result, cache };
    }
    return { result };
  });

  /** Takes `draft` in hand instead of an older one. Does nothing if that is done or under way. */
  const take = Effect.fn("CadLocalRebuilds.take")(function* (
    threadId: ThreadId,
    entry: Rebuilding,
    draft: CadDraft,
    watching: boolean,
    picture?: Picture,
    replace?: CadLocalResult,
  ) {
    const { revision } = draft;
    const shapes = yield* models.shapesOf(threadId, draft.manifest?.source ?? null);
    const { localRevision } = shapes;
    const base: Base = yield* baseOf(threadId, entry, draft, shapes);
    // The initial comparison, assembly preselection and Send cannot start downloads.
    // A late answer must re-enter through the current draft, never a captured edit.
    if (
      readStudios &&
      watching &&
      entry.listeners &&
      shapes.synced === "same" &&
      shapes.onshapePath &&
      draft.manifest &&
      studioRoots(draft.manifest.source, draft.baseFeatures).size > 0
    ) {
      const { accountId, source } = draft.manifest;
      const pin = encodeParts([accountId, source]);
      if (entry.preparingSources !== pin) {
        entry.preparingSources = pin;
        yield* readStudios({ source, accountId, features: draft.baseFeatures }, true).pipe(
          Effect.flatMap((answer): Effect.Effect<void> =>
            entry.listeners &&
            entry.preparingSources === pin &&
            answer.length &&
            !sameJson(answer, base.request.customFeatures)
              ? start(threadId, true).pipe(Effect.ignore)
              : Effect.void,
          ),
          Effect.forkIn(scope),
        );
      }
    }
    if (watching) yield* rememberPicture(threadId, entry, draft, base, shapes).pipe(Effect.ignore);
    const isSameBase = base === entry.base;
    const selected = draft.manifest?.source;
    const clean =
      draft.operations.length === 0 &&
      draft.variableChanges.length === 0 &&
      !draft.partLooks?.length &&
      sameJson(draft.baseFeatures, draft.workingFeatures);
    const previous = entry.selection;
    const sameTab =
      selected &&
      previous &&
      previous.source.documentId === selected.documentId &&
      previous.source.workspaceId === selected.workspaceId &&
      previous.source.elementId === selected.elementId;
    // A sync can publish the version, model and sketch text separately. Skip speculative
    // work for that clean version following an edit, until a new selection or another sync.
    const justSynced = !!(
      clean &&
      sameTab &&
      (previous.source.microversionId === selected.microversionId
        ? previous.justSynced
        : !previous.clean)
    );
    entry.selection = selected ? { source: selected, clean, justSynced } : null;
    // Only a live preview may prepare a replacement. A picture retained across
    // Send still uses its original list while the new base is being checked.
    if (!isSameBase && !picture) yield* closePreview(entry, true);
    if (entry.listeners && selected && !sameTab)
      entry.previewClosed ??= yield* Deferred.make<void>();
    if (!isSameBase && entry.warming) {
      yield* Fiber.interrupt(entry.warming);
      entry.warming = null;
    }
    const { rebuilding } = yield* SubscriptionRef.get(entry.state);
    if (isSameBase && rebuilding === revision) return;
    // Before anything is changed for the new one, or the older could still have the last word.
    if (entry.running !== null) yield* Fiber.interrupt(entry.running.fiber);
    const last = (yield* SubscriptionRef.get(entry.state)).result;
    // Its shape goes when Onshape's is replaced or dropped, and then the rest is of another part.
    const hasFile = Boolean(last?.modelId ?? last?.partly);
    const isKept = !hasFile || localRevision === last?.draftRevision;
    // A pick can recheck the same revision without blanking its Undo drawing.
    const result = isSameBase && isKept ? last : null;
    if (result?.draftRevision === revision && result !== replace) return;
    if (entry.interference) {
      yield* Effect.forkIn(Fiber.interrupt(entry.interference), scope);
      delete entry.interference;
    }

    if (!isSameBase || picture || clean) {
      delete entry.display;
      delete entry.lastCompared;
    }
    entry.base = base;
    if (picture && isWithdrawn(picture)) picture = undefined;
    const mayNeedPreview =
      selected &&
      (draft.operations.length || draft.variableChanges.length) &&
      base.comparison?.result !== "same";
    yield* SubscriptionRef.set(entry.state, {
      rebuilding: revision,
      result,
      ...(picture && ofPicture(picture)),
      ...(mayNeedPreview && {
        original: base.stop || base.comparison?.result === "differs" ? "incomplete" : "unknown",
      }),
    });
    const source = { _tag: "local", draftRevision: revision } as const;
    const rebuildDraft = (removal?: RemovalInput, previouslySynced?: readonly string[]) =>
      rebuildAs(
        threadId,
        source,
        entry.modelPath,
        base,
        draft,
        undefined,
        watching && clean ? entry : undefined,
        !!picture,
        entry.previewClosed,
        entry,
        removal,
        previouslySynced,
      );
    const work = (
      picture || shapes.synced !== "same" || shapes.partsWithoutShape
        ? rebuildDraft().pipe(Effect.map((result) => ({ result })))
        : drawDraft(threadId, entry, draft, base, rebuildDraft, !replace)
    ).pipe(
      Effect.tap(({ result: built }) => {
        if (built.modelId && draft.manifest && base.comparison?.result === "same") {
          const key = proofOf(threadId, draft, base.request);
          trusted.delete(key);
          if (trusted.size >= 128) trusted.delete(trusted.values().next().value!);
          trusted.add(key);
        }
        if (!picture)
          entry.display = workerPicture(
            entry.display,
            draft,
            shapes.shapeModelId,
            built,
            checks.blocked,
          );
        const publish = SubscriptionRef.set(entry.state, {
          rebuilding: null,
          result: built,
          ...(picture &&
            !built.modelId &&
            entry.original?.visible.modelId === picture.modelId &&
            !isWithdrawn(picture) &&
            ofPicture(picture)),
        });
        return Effect.gen(function* () {
          const modelId = built.partly?.modelId ?? built.modelId;
          if (
            clean ||
            picture ||
            !modelId ||
            !shapes.shapeModelId ||
            !shapes.onshapePath ||
            shapes.synced !== "same" ||
            shapes.partsWithoutShape
          )
            return yield* publish;
          const inputs = built.partly
            ? (comparisonInputs.get(built.partly.made) ?? sources.get(built.partly.made))
            : comparisonInputs.get(built);
          const evidence = built.partly && sources.get(built.partly.made);
          const uncertain = [
            ...(built.partly?.doubtful.map((p) => p.name) ?? []),
            ...Object.values(evidence?.estimatedParts ?? {}).map((p) => p.name),
            ...Object.values(evidence?.missingParts ?? {})
              .flat()
              .map((name) => name.replace(/ \(missing .+\)$/, "")),
            ...(built.coverage?.sizes.flatMap((s) => s.uncertainParts ?? []) ?? []),
          ];
          entry.interference = yield* compareDrawing(
            scope,
            built,
            entry.lastCompared ?? null,
            {
              path: shapes.onshapePath,
              modelId: shapes.shapeModelId,
              ...(built.syncedFaces && { queries: built.syncedFaces }),
            },
            {
              path: cadModelPath(path, stateDir, modelId),
              modelId,
              ...(built.namedFaces && { queries: built.namedFaces }),
              ...(built.ownParts && { added: built.ownParts.map((p) => p.madeBy) }),
              ...(uncertain.length && { uncertain }),
              ...((built.partly?.leftOut.length ?? built.leftOut.length) > 0 && {
                unfinished: true,
              }),
              ...(inputs?.origins && { origins: inputs.origins }),
              ...(inputs?.copies && { copies: inputs.copies }),
              ...(inputs && "splits" in inputs && inputs.splits && { splits: inputs.splits }),
            },
            publish,
          );
          entry.lastCompared = built;
        });
      }),
      // Undo is opportunistic. Publish first, then let a newer edit interrupt
      // the read in this same fiber without launching a second background job.
      Effect.flatMap((built) =>
        "cache" in built && built.cache
          ? Effect.as(built.cache, built.result)
          : Effect.succeed(built.result),
      ),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("Could not rebuild a CAD draft on this computer.", { cause }).pipe(
            Effect.andThen(
              SubscriptionRef.update(entry.state, ({ partPicture, ...state }) => ({
                ...state,
                rebuilding: null,
                ...(partPicture && !partPicture.currentBase && { partPicture }),
              })),
            ),
            Effect.as(null),
          ),
      ),
      // Only interruption is left, but its type still names the errors handled above.
      Effect.orDie,
    );
    entry.running = {
      base,
      madeOf: previewKey(draft),
      fiber: yield* Effect.forkIn(Effect.interruptible(work), scope),
    };
  }, Effect.uninterruptible);

  const pictureAfterSend = Effect.fn("CadLocalRebuilds.pictureAfterSend")(function* (
    threadId: ThreadId,
    entry: Rebuilding,
    draft: CadDraft,
  ) {
    const { original, owner } = entry;
    if (!original || !owner || Option.isNone(assemblies)) return false;
    if (!draft.manifest) {
      yield* forgetPicture(entry);
      return false;
    }
    const { source, accountId } = draft.manifest;
    if (
      sameJson(source, original.source) &&
      sameJson(owner, source) &&
      accountId === original.account &&
      sizeGeometryOnly(draft)
    )
      return false;
    // Only the mirror's checked, sizes-only rebase can advance the drawing owner.
    const sent = mirror.sizesBeforeSend(threadId, draft.revision);
    const tab = yield* assemblies.value.readFrom({ threadId });
    if (
      !sent ||
      !sameJson(source, sent.drawingTarget) ||
      !(sameJson(sent.base, owner) || sameJson(source, owner)) ||
      !sameJson({ ...original.source, microversionId: source.microversionId }, source) ||
      (original.assembly
        ? !tab ||
          !sameJson(
            { ...original.assembly.ref, microversionId: tab.ref.microversionId },
            tab.ref,
          ) ||
          (tab.ref.microversionId !== source.microversionId &&
            tab.ref.microversionId !== sent.base.microversionId)
        : tab !== null) ||
      accountId !== original.account ||
      !sizesOnly(draft) ||
      !sameJson(original.request.features, draft.workingFeatures)
    ) {
      yield* forgetPicture(entry);
      return false;
    }
    entry.owner = source;
    const { revision } = draft;
    yield* Effect.annotateCurrentSpan({ retained: true, revision });
    if (entry.showing === revision) {
      // With no base the size worker still owns this revision. Once it
      // hands over, a late or failed mesh read can change the verdict.
      if (entry.base || (!draft.variableChanges.length && entry.checks)) {
        const { picture, partPicture } = yield* SubscriptionRef.get(entry.state);
        yield* take(
          threadId,
          entry,
          draft,
          !entry.checks,
          picture ?? (partPicture?.currentBase ? undefined : partPicture),
        );
      }
      return true;
    }
    entry.showing = revision;
    if (!draft.variableChanges.length) {
      yield* entry.pictures.stop;
      original.visible.modelId = null;
      if (entry.checks || entry.running?.madeOf === previewKey(draft)) {
        yield* take(threadId, entry, draft, false);
        return true;
      }
    }
    if (entry.running) yield* Fiber.interrupt(entry.running.fiber);
    entry.running = null;
    entry.base = null;
    if (!draft.variableChanges.length) {
      yield* SubscriptionRef.set(entry.state, EMPTY);
      return true;
    }
    // A retained Studio drawing alone says nothing about the new base.
    // Give its first comparison the usual cold start before asking Onshape.
    const waiting: RebuildState = {
      rebuilding: revision,
      result: null,
      original: original.assembly || originalStopOf(original.base, null) ? "incomplete" : "unknown",
    };
    yield* SubscriptionRef.set(entry.state, waiting);
    yield* entry.pictures.submit((current) =>
      Effect.gen(function* () {
        const drawn = yield* drawSize(threadId, entry, draft, original, current).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (
          !current() ||
          (yield* mirror.readDraft({ threadId })).revision !== revision ||
          !current()
        ) {
          yield* Effect.annotateCurrentSpan("picture", "superseded");
          return;
        }
        const picture = drawn && !isWithdrawn(drawn) ? drawn : null;
        if (!picture && !original.assembly && estimates)
          yield* estimates.settle(threadId, draft, "withdraw");
        if (picture) {
          yield* Effect.annotateCurrentSpan(
            "picture",
            picture.modelId === (original.assembly ? original.robot : original.studio)
              ? "original"
              : "rebuilt",
          );
          if (!current()) return;
          original.visible.modelId = picture.modelId;
          yield* SubscriptionRef.update(entry.state, (state) =>
            current() && state === waiting && !isWithdrawn(picture)
              ? { ...waiting, ...ofPicture(picture) }
              : state,
          );
        }
        // The usual feature verdict and comparison still come from the actual
        // Send base. Only skip the second partial drawing of this same edit.
        yield* starting.withLock(
          threadId,
          Effect.gen(function* () {
            if (!current() || entry.original !== original) return;
            if (!picture) yield* Effect.annotateCurrentSpan("picture", "fallback");
            yield* take(threadId, entry, draft, true, picture ?? undefined);
          }),
        );
      }).pipe(
        Effect.withSpan("CadLocalRebuilds.publishSize", { attributes: { revision } }),
        Effect.tapError(() =>
          Effect.gen(function* () {
            // A failed disk read must leave this revision eligible for a retry.
            if (!current() || entry.original !== original) return;
            delete entry.showing;
            yield* SubscriptionRef.update(entry.state, (state) =>
              state.rebuilding === revision && !entry.running ? EMPTY : state,
            );
          }),
        ),
        Effect.ignore({ log: true }),
      ),
    );
    return true;
  });

  /** Starts on the draft as it is now, and says which one that is. */
  const start = Effect.fn("CadLocalRebuilds.start")(
    function* (threadId: ThreadId, watching: boolean, saved?: CadMirror.CommittedEdit) {
      const entry = yield* entryOf(threadId);
      const draft = saved?.draft ?? (yield* mirror.readDraft({ threadId }));
      if (saved) {
        if (entry.lastStarted !== undefined && entry.lastStarted > draft.revision)
          return draft.revision;
        // A status read can see this save before its event. Keep its Undo time without restarting.
        entry.immediate = saved.sizes ? "size" : "feature";
        if (entry.lastStarted === draft.revision) return draft.revision;
      } else if (entry.lastStarted !== draft.revision) delete entry.immediate;
      entry.lastStarted = draft.revision;
      if (
        entry.original &&
        (yield* pictureAfterSend(threadId, entry, draft).pipe(Effect.orElseSucceed(() => false)))
      )
        return draft.revision;
      yield* take(threadId, entry, draft, watching);
      return draft.revision;
    },
    (effect, threadId) => starting.withLock(threadId, effect),
  );

  // Sign-in can arrive after the synced model. Re-read the current draft
  // on an account change so an open panel gains or loses its private code.
  if (Option.isSome(bridge)) {
    yield* bridge.value.session.pipe(
      Stream.map((session) => (session._tag === "signed-in" ? session.accountId : null)),
      Stream.changes,
      Stream.drop(1),
      Stream.runForEach(() =>
        Effect.gen(function* () {
          for (const [threadId, entry] of threads) {
            if (!entry.listeners || !entry.preparingSources) continue;
            delete entry.preparingSources;
            yield* start(threadId, true).pipe(Effect.ignore);
          }
        }),
      ),
      Effect.ignore,
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  // An agent can follow a queued edit after the panel closes. Its check
  // keeps the drawing alive, but must not keep preparing new workers.
  const follow = Effect.fnUntraced(function* (threadId: ThreadId, entry: Rebuilding) {
    // A committed edit need not wait for typing or a working-file write to settle.
    yield* mirror.committedEdits({ threadId }).pipe(
      Stream.runForEach((edit) => Effect.ignore(start(threadId, true, edit), { log: true })),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* mirror.status({ threadId }).pipe(
      Stream.tapError((error) => Effect.logWarning("Could not follow a CAD draft.", { error })),
      // An unreadable copy can be imported again, and a full disk passes. Ends with the listener.
      Stream.retry(Schedule.spaced("5 seconds")),
      Stream.debounce(SETTLE_TIME),
      Stream.runForEach(({ copy }) =>
        copy === null
          ? starting.withLock(
              threadId,
              Effect.suspend(() => {
                delete entry.lastStarted;
                delete entry.immediate;
                return forgetPicture(entry);
              }),
            )
          : Effect.ignore(start(threadId, true), { log: true }),
      ),
      Effect.forkScoped,
    );
    return SubscriptionRef.changes(entry.state);
  });

  const watch: CadLocalRebuilds["Service"]["watch"] = ({ threadId }, mode) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const entry = yield* entryOf(threadId);
        if (mode === "observe") return SubscriptionRef.changes(entry.state);
        if (entry.listeners++ === 0) entry.previewClosed = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() =>
          starting.withLock(
            threadId,
            Effect.suspend(() => {
              if (--entry.listeners) return Effect.void;
              delete entry.preparingSources;
              return entry.checks ? closePreview(entry) : forgetPicture(entry);
            }),
          ),
        );
        return yield* follow(threadId, entry);
      }),
    );

  const rebuild: CadLocalRebuilds["Service"]["rebuild"] = Effect.fn("CadLocalRebuilds.rebuild")(
    function* ({ threadId }, purpose) {
      const entry = yield* entryOf(threadId);
      entry.checks++;
      yield* Effect.addFinalizer(() =>
        starting.withLock(
          threadId,
          Effect.suspend(() =>
            --entry.checks === 0 && !entry.listeners ? forgetPicture(entry) : Effect.void,
          ),
        ),
      );
      const revision = yield* start(threadId, false);
      // A newer edit can supersede a queued size even if the panel closes
      // while the agent is waiting. Follow that draft until its verdict.
      const changes = entry.original
        ? yield* follow(threadId, entry)
        : SubscriptionRef.changes(entry.state);
      const done = changes.pipe(
        Stream.filter(
          ({ rebuilding, result }) =>
            rebuilding === null ||
            (result !== null &&
              !restored.has(result) &&
              !result.partly?.bodyPreview &&
              result.draftRevision >= revision),
        ),
        Stream.runHead,
        Effect.map((state) => Option.getOrUndefined(state)?.result),
      );
      const first = yield* done;
      let result = first;
      if (purpose === "pick" && first?.draftRevision === revision && restored.has(first)) {
        // A concurrent pick can already be rebuilding. Join it, and never
        // restart a different revision or pass the display file to a picker.
        yield* starting.withLock(
          threadId,
          Effect.gen(function* () {
            if (SubscriptionRef.getUnsafe(entry.state).result !== first) return;
            const draft = yield* mirror.readDraft({ threadId });
            if (draft.revision === revision)
              yield* take(threadId, entry, draft, false, undefined, first);
          }),
        );
        result = yield* done;
      }
      // It failed for a reason that is in the log, such as a full disk.
      if (
        !result ||
        result.draftRevision < revision ||
        (purpose === "pick" && restored.has(result))
      )
        return yield* new CadRequestError({ reason: "storage-failed" });
      return result;
    },
    Effect.scoped,
  );

  const buildMilestone = Effect.fn("CadLocalRebuilds.buildMilestone")(function* (
    input: CadReadMilestoneInput,
    triesLeft = 3,
  ): Effect.fn.Return<CadLocalResult, CadLocalError | PlatformError.PlatformError> {
    const { threadId, milestoneId } = input;
    const { draft, canRestore } = yield* mirror.milestoneDraft(input);
    if (!canRestore) {
      const old = yield* models.keptMilestone(threadId, milestoneId, null);
      const was = old && decodeResult(old.result);
      // Of another revision, it is of what this message or milestone stood for before.
      if (
        old &&
        was?._tag === "Some" &&
        was.value.modelId === old.modelId &&
        was.value.draftRevision === draft.revision
      )
        return was.value;
      yield* models.dropLocal(threadId, { _tag: "milestone", milestoneId });
      return {
        draftRevision: draft.revision,
        features: draft.workingFeatures.map(({ featureId }) => notBuilt(featureId)),
        stop: { featureId: null, reason: "not-compared", message: OLDER_BASE },
        leftOut: leftOutOf(draft, new Set(), false),
        modelId: null,
      };
    }
    const entry = yield* entryOf(threadId);
    const shape = yield* models.shapesOf(threadId, draft.manifest?.source ?? null);
    const base = yield* baseOf(threadId, entry, draft, shape);
    const source = { _tag: "milestone", milestoneId } as const;
    const madeOf = NodeCrypto.createHash("sha256")
      .update(
        encodeParts([
          yield* engineId,
          base.request,
          draft.workingFeatures,
          insertedVariables(draft),
          draft.partLooks ?? [],
        ]),
      )
      .digest("hex");
    const kept = yield* models.keptMilestone(threadId, milestoneId, madeOf);
    const known = kept && decodeResult(kept.result);
    const modelPath = `${entry.modelPath}.milestone`;
    const result: CadLocalResult =
      kept && known?._tag === "Some" && known.value.modelId === kept.modelId
        ? { ...known.value, draftRevision: draft.revision }
        : yield* rebuildAs(threadId, source, modelPath, base, draft, madeOf);

    // A sync or an import meanwhile can put it on another base or on none.
    const now = yield* mirror.milestoneDraft(input);
    const { source: nowOf = null } = now.draft.manifest ?? {};
    const shapes = yield* models.shapesOf(threadId, nowOf);
    const isStill =
      now.canRestore &&
      sameJson(yield* baseRequest(threadId, now.draft, shapes), base.request) &&
      sameJson(now.draft.workingFeatures, draft.workingFeatures) &&
      // Last, because any of the above can wait for what drops it.
      (result.modelId === null ||
        (yield* models.shapesOf(threadId, nowOf)).milestoneId === milestoneId);
    if (isStill) return result;
    // A shape that goes each time, as a deleted thread's does, would keep this going forever.
    if (triesLeft === 1) return yield* new CadRequestError({ reason: "storage-failed" });
    return yield* buildMilestone(input, triesLeft - 1);
  });

  const rebuildMilestone: CadLocalRebuilds["Service"]["rebuildMilestone"] = (input) =>
    // They write to one file, and the panel shows one at a time.
    buildingMilestone.withLock(input.threadId, buildMilestone(input)).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          Effect.logError("Could not rebuild a CAD milestone on this computer.", { error }).pipe(
            Effect.andThen(new CadRequestError({ reason: "storage-failed" })),
          ),
      }),
    );

  // Send is serialized per thread. Never publish this shape as the live draft or a milestone.
  const headerForSend: CadLocalRebuilds["Service"]["headerForSend"] = Effect.fn(
    "CadLocalRebuilds.headerForSend",
  )(
    function* ({ threadId, draft }) {
      const entry = yield* entryOf(threadId);
      const shape = yield* models.shapesOf(threadId, draft.manifest?.source ?? null);
      const base = yield* baseOf(threadId, entry, draft, shape);
      const modelPath = `${entry.modelPath}.looks`;
      yield* judgeBase(threadId, modelPath, base);
      if (base.comparison?.result === "same") {
        const built = yield* build({
          ...toBuild(threadId, modelPath, base.request, draft),
          looks: [],
        });
        if (built.modelId !== null) return yield* readModelHeader(modelPath);
        if (built.stop === null) return null;
      }
      // As for drawing the part, use the synced shape when this computer could not build it.
      return shape.onshapePath === null ? null : yield* readModelHeader(shape.onshapePath);
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.catch((cause) =>
      Effect.logWarning("Could not read the parts of a send.", { cause }).pipe(
        Effect.andThen(new CadRequestError({ reason: "storage-failed" })),
      ),
    ),
  );

  const notCompared = (
    reason: Extract<CadShapeCheck, { readonly _tag: "not-compared" }>["reason"],
  ): CadShapeCheck => ({ _tag: "not-compared", reason });

  // A surface comparison can take seconds. It must never hold the feature
  // worker's permit when the next local edit arrives.
  const comparisons = yield* LocalBuilder.make({ ...options, idleTimeout: "15 seconds" });
  const compareDraft: CadLocalRebuilds["Service"]["compareDraft"] = Effect.fn(
    "CadLocalRebuilds.compareDraft",
  )(
    function* ({ threadId, result, preview }): Effect.fn.Return<CadDraftVerdict | null> {
      const { draftRevision, partly } = result;
      const localModelId = partly?.modelId ?? (!result.stop ? result.modelId : null);
      if (
        !localModelId ||
        preview.checking ||
        draftRevision !== preview.draftRevision ||
        ![localModelId, preview.modelId].every((id) => /^[0-9a-f]{64}$/.test(id))
      )
        return null;
      const saved = (modelId: string) => ({ modelId, path: cadModelPath(path, stateDir, modelId) });
      // Only compare inventories when this drawing accounts for every edit.
      // A mapped replacement can still be measured when another body was left out.
      const countParts =
        !isIncompleteDrawing(result) &&
        !result.coverage?.features.some((edit) => !edit.drawn) &&
        !result.coverage?.sizes.some((edit) => !edit.drawn);
      const answer = yield* comparisons.build({
        draft: threadId,
        comparePreview: {
          local: saved(localModelId),
          onshape: saved(preview.modelId),
          made: partly?.made ?? [],
          ...(partly?.bodyPreview && { bodyPreview: true }),
          drawn: {
            ...(!partly && { whole: true }),
            ...(partly?.doubtful.length && { doubtful: partly.doubtful.map((p) => p.partId) }),
            ...(countParts && preview.partIds && { partIds: preview.partIds }),
          },
        },
      });
      if (answer.type !== "built") return null;
      const models = { localModelId, onshapeModelId: preview.modelId };
      const { comparison } = answer;
      if (comparison.result === "same") return { _tag: "agrees", draftRevision, models };
      if (comparison.result !== "differs" || !comparison.causes?.length) return null;
      return { _tag: "disagrees", draftRevision, models, causes: comparison.causes };
    },
    Effect.timeoutOrElse({ duration: COMPARE_TIMEOUT, orElse: () => Effect.succeed(null) }),
  );

  const comparePreview: CadLocalRebuilds["Service"]["comparePreview"] = Effect.fn(
    "CadLocalRebuilds.comparePreview",
  )(
    function* ({ threadId, draftRevision, localModelId, onshapeModelId, made, positionsDiffer }) {
      const entry = threads.get(threadId);
      if (!entry || ![localModelId, onshapeModelId].every((id) => /^[0-9a-f]{64}$/.test(id)))
        return null;
      const state = yield* SubscriptionRef.get(entry.state);
      const { result, rebuilding } = state;
      const shown = state.picture ?? state.partPicture;
      const picture = shown?.draftRevision === draftRevision ? shown : undefined;
      const partly = picture ? picture.partly : result?.partly;
      if (
        (!picture &&
          ((rebuilding !== null && !partly?.bodyPreview) ||
            result?.draftRevision !== draftRevision)) ||
        (!partly?.level && !partly?.bodyPreview) ||
        partly.modelId !== localModelId ||
        !sameJson(partly.made, made)
      )
        return null;
      const current = Effect.fnUntraced(function* () {
        const draft = yield* mirror.readDraft({ threadId });
        const now = yield* SubscriptionRef.get(entry.state);
        if (draft.revision !== draftRevision) return false;
        if (picture)
          return (
            ((now.picture ?? now.partPicture) === picture ||
              ("currentBase" in picture &&
                picture.currentBase &&
                now.rebuilding === null &&
                now.result?.draftRevision === draftRevision &&
                now.result.partly?.modelId === partly.modelId &&
                now.result.partly.made === partly.made)) &&
            !isWithdrawn(picture) &&
            sameJson(draft.manifest?.source, picture.source)
          );
        return (
          (now.rebuilding === null || partly.bodyPreview === true) &&
          now.result?.partly === partly &&
          entry.running?.madeOf === previewKey(draft)
        );
      });
      if (!(yield* current())) return null;
      const saved = (modelId: string) => ({ modelId, path: cadModelPath(path, stateDir, modelId) });
      const compare = builder.build({
        draft: threadId,
        comparePreview: {
          local:
            picture && "robot" in picture
              ? { modelId: localModelId, path: entry.modelPath + ".picture" }
              : saved(localModelId),
          onshape: saved(onshapeModelId),
          ...(partly.bodyPreview && { bodyPreview: true as const }),
          made,
        },
      });
      // A full mesh comparison can occupy the worker for seconds. Yield it
      // as soon as another edit, a sync or a better local model replaces us.
      const answer = partly.bodyPreview
        ? yield* Effect.raceFirst(
            compare,
            SubscriptionRef.changes(entry.state).pipe(
              Stream.filter(
                (next) =>
                  (next.rebuilding ?? next.result?.draftRevision) !== draftRevision ||
                  next.result?.partly !== partly,
              ),
              Stream.runHead,
              Effect.as(null),
            ),
          )
        : yield* compare;
      if (!answer || !(yield* current())) return null;
      const geometry =
        answer.type === "ended" || answer.comparison.result === "not-compared"
          ? null
          : answer.comparison.result;
      const verdict = positionsDiffer ? "differs" : geometry;
      if (!verdict) return null;
      if (verdict === "same") {
        yield* checks.remember(partly, verdict);
        return geometry;
      }
      // The panel owns the comparison, but the rejection applies to every
      // chat. Finish recording and withdrawing it even if that panel closes.
      const reject = Effect.gen(function* () {
        yield* checks.remember(partly, verdict);
        if (estimates) yield* estimates.recheck;
        if (partly.bodyPreview)
          yield* Effect.logWarning("Onshape corrected a drawing made from synced bodies.", {
            draftRevision,
          });
        recent.length = 0;
        // A new listener can receive a completed preview without rebuilding.
        for (const item of threads.values()) {
          const state = yield* SubscriptionRef.get(item.state);
          const { result } = state;
          const picture = state.picture ?? state.partPicture;
          if (
            !(picture && isWithdrawn(picture)) &&
            !(result?.partly && checks.blocked(result.partly))
          )
            continue;
          yield* SubscriptionRef.update(item.state, (now) => {
            const { picture: assembly, partPicture, result, ...rest } = now;
            const picture = assembly ?? partPicture;
            const removed = picture && isWithdrawn(picture);
            if (removed && item.original?.visible.modelId === picture.modelId)
              item.original.visible.modelId = null;
            const next = picture && !removed ? { ...rest, ...ofPicture(picture) } : rest;
            if (!result?.partly || !checks.blocked(result.partly)) return { ...next, result };
            return { ...next, result: withoutDrawing(result) };
          });
        }
      });
      yield* Effect.uninterruptible(reject);
      return geometry;
    },
    Effect.timeoutOrElse({ duration: COMPARE_TIMEOUT, orElse: () => Effect.succeed(null) }),
    Effect.orElseSucceed(() => null),
  );

  const compareSent: CadLocalRebuilds["Service"]["compareSent"] = Effect.fn(
    "CadLocalRebuilds.compareSent",
  )(
    function* ({ threadId, base: sentFrom, draft: sent, isOnNewerMain, onshape }) {
      const selected = yield* mirror.readDraft({ threadId });
      const matches = (draft: CadDraft) =>
        draft.manifest?.source.elementId === sentFrom.elementId &&
        draft.manifest.source.microversionId === sentFrom.microversionId;
      const now = matches(selected)
        ? selected
        : selected.documentHistory
          ? (yield* mirror.readDocument({ threadId })).find(matches)
          : undefined;
      if (!now?.manifest) return notCompared("copy-changed");
      const source = now.manifest.source;
      // The new version can have other values in the Variable Studios, and nobody has read those.
      if (isOnNewerMain && now.variableTables.some((table) => table.variableStudioReference))
        return notCompared("newer-main");
      const onshapePath = cadModelPath(path, stateDir, onshape.modelId);
      const { parts } = yield* readModelHeader(onshapePath);
      const drawn = new Set(parts.map(({ partId }) => partId));
      // Without a list, nobody knows whether there are more.
      if (onshape.partIds.length === 0 || onshape.partIds.some((partId) => !drawn.has(partId)))
        return notCompared("no-shape");
      const draft = { ...now, ...sent };
      const entry = yield* entryOf(threadId);
      // Its own, because the live rebuild and a milestone write to theirs at any time.
      const modelPath = `${entry.modelPath}.sent`;
      const shape = yield* models.shapesOf(threadId, source);
      let from: BaseRequest;
      let preview: CadLocalResult | null = null;
      if (now !== selected) {
        from = yield* baseRequest(threadId, draft, shape, true);
        if (!trusted.has(proofOf(threadId, draft, from))) return notCompared("not-built-here");
      } else {
        const base = yield* baseOf(threadId, entry, draft, shape);
        yield* judgeBase(threadId, modelPath, base);
        if (base.comparison?.result !== "same") return notCompared("not-built-here");
        from = base.request;
        // Only the selected tab has a live preview. Join it after the base check passes.
        // If a later edit interrupts the preview, rebuild the sent draft.
        const { running } = entry;
        if (running?.base === base && running.madeOf === previewKey(draft)) {
          const finished = yield* Fiber.await(running.fiber);
          if (Exit.isSuccess(finished)) preview = finished.value;
        }
      }
      const { threadId: _, ...request } = toBuild(threadId, modelPath, from, draft);
      const built = yield* builder.build({
        ...request,
        draft: threadId,
        looks: [],
        onshape: {
          path: onshapePath,
          asksWhere: true,
          ...(preview?.modelId &&
            !preview.stop &&
            !preview.partly && {
              preview: {
                path: cadModelPath(path, stateDir, preview.modelId),
                modelId: preview.modelId,
              },
            }),
        },
      });
      if (built.type === "ended")
        return notCompared(built.reason === "out-of-time" ? "out-of-time" : "not-built-here");
      const { comparison } = built;
      if (comparison.result === "same") return { _tag: "same" as const };
      return (
        (comparison.result === "differs" && comparison.places) || notCompared("not-built-here")
      );
    },
    Effect.timeoutOrElse({
      duration: COMPARE_TIMEOUT,
      orElse: () => Effect.succeed(notCompared("out-of-time")),
    }),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logWarning("Could not compare what Onshape built with the draft.", { cause }).pipe(
          Effect.as(notCompared("not-built-here")),
        ),
    ),
    // Only interruption is left, but its type still names the errors handled above.
    Effect.orDie,
  );

  const whyNotCompared: CadLocalRebuilds["Service"]["whyNotCompared"] = Effect.fn(
    "CadLocalRebuilds.whyNotCompared",
  )(
    function* ({ threadId, base: sentFrom }) {
      const known = threads.get(threadId);
      if (known === undefined || known.base === null) return null;
      const draft = yield* mirror.readDraft({ threadId });
      const source = draft.manifest?.source ?? null;
      const isOfSent =
        source?.elementId === sentFrom.elementId &&
        source.microversionId === sentFrom.microversionId;
      if (!isOfSent) return null;
      const base = yield* baseOf(threadId, known, draft, yield* models.shapesOf(threadId, source));
      // Without Onshape's shape of the unedited part there was nothing to compare with, and it can still come.
      const isJudged = base === known.base && base.request.onshape?.path != null;
      return isJudged && base.comparison !== null && base.comparison.result !== "same"
        ? ({ _tag: "not-compared", reason: "not-built-here" } as const)
        : null;
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not tell whether a shape can be compared.", { cause }).pipe(
        Effect.as(null),
      ),
    ),
  );

  const drawingFile = Effect.fn("CadLocalRebuilds.drawingFile")(
    function* (threadId: ThreadId, model: string | CadModelBase) {
      let file;
      if (typeof model === "string") {
        if (!/^[0-9a-f]{64}$/.test(model)) return null;
        file = cadModelPath(path, stateDir, model);
      } else {
        const shapes = yield* models.shapesOf(threadId, model);
        if (shapes.synced !== "same" || shapes.partsWithoutShape || !shapes.onshapePath)
          return null;
        file = shapes.onshapePath;
      }
      if (Number((yield* fs.stat(file)).size) > sizeBudget) return null;
      return yield* fs.readFile(file);
    },
    Effect.catchCause(() => Effect.succeed(null)),
  );

  return CadLocalRebuilds.of({
    withEstimates: estimates?.withEstimates ?? ((_, states) => states),
    // A different robot gets the engine, while an existing picture can
    // still be needed for a pending check in its own chat.
    releaseAssembly: Effect.forEach(
      threads,
      ([id, entry]) => starting.withLock(id, closePreview(entry)),
      { discard: true },
    ).pipe(Effect.andThen(builder.releaseAssembly)),
    drawingFile,
    checkSizesForPick: Effect.fn("CadLocalRebuilds.checkSizesForPick")(
      function* (threadId, draft) {
        if (!draft.manifest || !draft.variableChanges.length || !sizesOnly(draft)) return null;
        const entry = yield* entryOf(threadId);
        const shape = yield* models.shapesOf(threadId, draft.manifest.source);
        if (!shape.onshapePath || shape.referencePending || shape.synced !== "same") return null;
        const base = yield* baseOf(threadId, entry, draft, shape);
        const file = yield* fs.makeTempFileScoped();
        // Trial timeouts and retries must not change the live base's failure counters.
        const result = yield* rebuildAs(threadId, { _tag: "pick" }, file, { ...base }, draft);
        const id = result.partly?.modelId ?? result.modelId;
        if (!id || Number((yield* fs.stat(file)).size) > sizeBudget) return null;
        const bytes = yield* fs.readFile(file);
        if (NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== id) return null;
        if (!(yield* isCurrent(threadId, draft))) return null;
        return { result, parts: drawingParts(bytes) };
      },
      Effect.scoped,
      Effect.catchCause(() => Effect.succeed(null)),
    ),
    partsOfDrawing: Effect.fn("CadLocalRebuilds.partsOfDrawing")((threadId, model) =>
      drawingFile(threadId, model).pipe(
        Effect.map((file) => file && drawingParts(file)),
        Effect.catchCause(() => Effect.succeed(null)),
      ),
    ),
    current: Effect.fn("CadLocalRebuilds.current")(function* (
      { threadId }: CadThreadInput,
      mode?: "picture",
    ) {
      const entry = threads.get(threadId);
      if (!entry) return EMPTY;
      const state = yield* SubscriptionRef.get(entry.state);
      if (mode === "picture" && state.result && !state.partPicture) {
        const display = entry.display;
        if (display?.kept?.result === state.result) {
          const { picture, kept, partly } = display;
          const base = yield* models
            .shapesOf(threadId, picture.coverage.source)
            .pipe(Effect.orElseSucceed(() => null));
          if (
            base?.shapeModelId !== display.base ||
            (partly && checks.blocked(partly)) ||
            SubscriptionRef.getUnsafe(entry.state).result !== state.result ||
            entry.display !== display
          )
            return { ...state, pictureUnavailable: true as const };
          return { ...state, retained: { ...picture, coverage: kept.coverage } };
        }
      }
      const current =
        state.result && restored.has(state.result)
          ? { ...state, result: withoutDrawing(state.result) }
          : state;
      if (entry.lastStarted === undefined || !entry.immediate) return current;
      return entry.immediate === "size"
        ? { ...current, immediateSize: entry.lastStarted }
        : { ...current, immediateFeature: entry.lastStarted };
    }),
    preparePart,
    watch,
    rebuild,
    headerForSend,
    rebuildMilestone,
    isBlocked: checks.blocked,
    compareDraft,
    comparePreview,
    compareSent,
    whyNotCompared,
  });
});

export const layerWith = (options: RebuildOptions, estimate?: Estimate) =>
  Layer.effect(CadLocalRebuilds, make(options, estimate));
export const layer = layerWith(LocalBuilder.DEFAULT_OPTIONS);
