import {
  CadAssembly,
  CadVariableStudio,
  type CadAssemblyModelFile,
  type CadCancelAssemblyInput,
  type CadOpenAssemblyInput,
  type CadPreloadAssemblyInput,
  CadAssemblyStatus,
  CadDraftDrawing,
  type CadError,
  type CadLocalError,
  CadPartStudioRef,
  type CadPlacedOn,
  CadRequestError,
  type CadShapeSource,
  CadShapeState,
  IsoDateTime,
  NonNegativeInt,
  OnshapeElementId,
  OnshapeError,
  OnshapeFeature,
  OnshapeMicroversionId,
  OnshapeUnavailableError,
  type OnshapeUserId,
  ThreadId,
  type CadThreadInput,
} from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { sameJson } from "../mirror/featureList.ts";
import * as PartStudioReads from "../mirror/PartStudioReads.ts";
import type { SizePicture } from "../local/afterSendPicture.ts";
import * as CadModels from "../models/CadModels.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import { cadModelPath } from "../models/modelPath.ts";
import { readModelHeader } from "../models/readModelHeader.ts";
import { GeometryCalls, geometryCalls, readGeometry } from "../readGeometry.ts";
import { standsAlone } from "../variableUsers.ts";
import * as PreloadAssembly from "./preloadAssembly.ts";
import {
  keyOf,
  placeOf,
  previewPositions,
  readAssembly,
  readTabs,
  type AssemblyTabs,
  type TabVersions,
} from "./readAssembly.ts";

/** With recorded answer times, more bring nothing: by then it is the largest one that everybody waits for. */
const SOURCES_AT_ONCE = 4;
/** With answers that wait for their file to be built, which can be tens of megabytes each. */
const SOURCES_IN_HAND = 2 * SOURCES_AT_ONCE;
/** Longer than any shape has taken. One that never comes must not keep the others from the screen for ever. */
const SHAPE_WAIT = "3 minutes";
/** For the features of one tab, which take a moment. Without them its shape is read again. */
const FEATURES_WAIT = "30 seconds";
/** For a call that Onshape never answered. Reading is safe to repeat. */
const REPEATS = { times: 2, schedule: Schedule.spaced("2 seconds") };
/** Far longer than the store takes to write a thread's record. */
const MOMENT = { times: 20, schedule: Schedule.spaced("50 millis") };

/** Only available for a merge of the checked branch onto its original base. */
export interface CheckedMerge {
  readonly source: CadPartStudioRef;
  readonly checked: {
    readonly base: CadPartStudioRef;
    readonly microversionId: OnshapeMicroversionId;
    readonly modelId?: string;
    readonly pendingModel?: Effect.Effect<string | null>;
    readonly draftRevision: number;
    readonly variableStudios: readonly CadVariableStudio[];
    readonly unaffected: readonly OnshapeElementId[];
  };
}

/** Automatic recovery may only follow this user's own merge, never a later Main. */
interface ResumeMerge {
  readonly base: CadPartStudioRef;
  readonly microversionId: OnshapeMicroversionId;
  readonly accountId: OnshapeUserId;
}

interface MergedFrom {
  readonly revision: number;
  readonly draftRevision: number;
  readonly base: CadPartStudioRef;
}

interface PendingShape {
  readonly key: string;
  readonly ready: Effect.Effect<void>;
}

/**
 * The assembly each thread has open, for looking at. It never changes Onshape, and leaves the thread's open
 * part alone. Opening and syncing read every shape. A preload only fills the cache.
 */
export class CadAssemblies extends Context.Service<
  CadAssemblies,
  {
    readonly preload: (
      input: CadPreloadAssemblyInput,
      prepareLast?: PreloadAssembly.PrepareLast,
    ) => Effect.Effect<void>;
    /**
     * Replaces the thread's assembly. Ends once the pieces are known. Their shapes follow. `onSaved` hears its
     * revision as soon as it is there, also when the caller is interrupted in that moment.
     */
    readonly open: (
      input: CadOpenAssemblyInput,
      onSaved?: (revision: number) => void,
    ) => Effect.Effect<void, CadError>;
    /**
     * Reads it again as it is in the workspace now, and every shape that is not here yet. That of a tab which
     * has not changed is, unless the tab has something from another one. `seen` is for a caller that found this
     * revision too old: does nothing when somebody else has read another one since, so look again then.
     * A load for this same state and account continues unless something has already failed.
     */
    readonly sync: (
      input: CadThreadInput & {
        readonly seen?: number;
        readonly merged?: CheckedMerge;
        readonly resume?: ResumeMerge;
      },
    ) => Effect.Effect<void, CadError>;
    /**
     * Closes the assembly that has this revision or opening id, as if it had never been opened, if it has nothing to show
     * yet. Its shapes stay on this computer for a while, for whoever opens it again. Else does nothing.
     */
    readonly cancel: (input: CadCancelAssemblyInput) => Effect.Effect<void, CadLocalError>;
    /** Local snapshot. Shared edits can join the current size load without waiting for shapes. */
    readonly read: (
      input: CadThreadInput & { readonly waitForSizes?: boolean; readonly forDrawing?: boolean },
    ) => Effect.Effect<
      {
        readonly revision: number;
        readonly assembly: CadAssembly;
        readonly studios?: ReadonlyArray<CadVariableStudio>;
        readonly sizes?: "loading" | "incomplete";
        /** Only for shared size edits crossing the last checked merge. */
        readonly mergedFrom?: MergedFrom;
        /** A complete, unmodified assembly. Only local drawing can ask for the file ids. */
        readonly original?: { readonly robot: string; readonly shapes: readonly string[] };
        /** Confirmed at this revision. A waiting shape can still have an older file on screen. */
        readonly readyShapes?: readonly (string | null)[];
      },
      CadLocalError
    >;
    /**
     * What it was read from, null when there is none. It is at least as new as `askedAt`, while
     * `syncedAt` of its status is when all of it was here. `tabs` are its own Part Studios, each with the version
     * of the tab alone, or null when that is not known.
     */
    readonly readFrom: (input: CadThreadInput) => Effect.Effect<
      {
        readonly ref: CadAssembly["ref"];
        /** Another one whenever a sync found another state. */
        readonly revision: number;
        readonly askedAt: string;
        readonly tabs: ReadonlyMap<string, OnshapeMicroversionId | null>;
      } | null,
      CadLocalError
    >;
    /**
     * The best Part Studio of its own document to send what is placed through, other than `tried`: of those it
     * has parts of the one with the fewest, or else any tab that Onshape has now. Null when there is none.
     * Fails with `places-changed` when another assembly is open than `on`.
     */
    readonly studioFor: (
      input: CadThreadInput & {
        readonly on: CadPlacedOn;
        readonly tried: ReadonlyArray<OnshapeElementId>;
      },
    ) => Effect.Effect<OnshapeElementId | null, CadError>;
    /** Asks for the versions of the `tabs` of `readFrom` as of the last sync, for a robot saved without them. */
    readonly learnTabVersions: (input: CadThreadInput) => Effect.Effect<void, CadError>;
    /**
     * Draws these pieces too, until they are replaced or the server restarts. `read` never has them, and
     * `CadAssemblyStatus.robot` says which are in its file. One that only moves makes no new file. Fails
     * with `places-changed` when another assembly is open than the one they are `on`.
     */
    readonly drawWith: (
      input: CadThreadInput & { readonly on: CadPlacedOn; readonly extra: ExtraPieces },
    ) => Effect.Effect<void, CadLocalError>;
    /**
     * The model id of a source's shape, null when it is not on this computer. An own Part Studio counts as it
     * was at the last sync, whatever version is asked for, because its pieces follow it in Onshape too.
     */
    readonly shapeOf: (
      input: CadThreadInput & { readonly source: CadShapeSource },
    ) => Effect.Effect<string | null, CadLocalError>;
    /**
     * Reads one shape from Onshape, unless it is here already, and keeps it for the thread whichever assembly
     * is open, so that `shapeOf` always has it. For a part that is not of the assembly. False when Onshape
     * gave no shape for this part.
     */
    readonly loadShape: (
      input: CadThreadInput & {
        readonly accountId: OnshapeUserId;
        readonly source: CadShapeSource;
        readonly partId: string;
      },
    ) => Effect.Effect<boolean, CadError>;
    /**
     * What a tab most likely looks like in the version that a merge made, after a send that has seen it on its branch.
     * A sync of that version shows it at once, not `isWhole`, and asks Onshape all the same. Does nothing when no
     * assembly with this tab is on screen.
     */
    readonly expectShape: (
      input: CadThreadInput & { readonly tab: CadPartStudioRef; readonly modelId: string },
    ) => Effect.Effect<void, CadLocalError>;
    /** The drawing approved at the click, before a later edit can replace its file. */
    readonly holdDrawing: (
      input: Omit<DraftInput, "baseModelId"> & {
        readonly picture?: SizePicture;
        readonly localModelId: string | null;
        readonly isBlocked: () => boolean;
      },
    ) => HeldDrawing | null;
    /** Keep the matching branch or local drawing for display if a verified Send outlives the app. */
    readonly keepSentDrawing: (
      input: Omit<DraftInput, "baseModelId"> & {
        readonly preview: OnshapeMicroversionId;
        readonly localModelId: string | null;
        readonly checkedModelId?: string;
        readonly held?: HeldDrawing;
      },
    ) => Effect.Effect<void, CadLocalError>;
    /** A drawing already made for this tab, edit and assembly, while its file is still here. */
    readonly readDraftDrawing: (
      input: DraftInput & { readonly preview?: OnshapeMicroversionId },
    ) => Effect.Effect<CadDraftDrawing | null, CadLocalError>;
    /** A separate drawing with the draft meshes and, for previews, solved assembly positions. */
    readonly drawDraft: (
      input: DraftInput & {
        readonly modelId: string;
        /** Part id as last synced to the id of its replacement in the draft model. */
        readonly partIds: ReadonlyMap<string, string>;
        readonly changed?: ReadonlySet<string>;
        /** Provisional positions only, for this exact assembly. Never a checked solution. */
        readonly local?: {
          readonly assembly: CadAssembly;
          readonly moved: NonNullable<CadDraftDrawing["moved"]>;
        };
        /** A missing solid must never be filled in from the sync in an exact drawing. */
        readonly exact?: boolean;
        readonly preview?: OnshapeMicroversionId;
      },
    ) => Effect.Effect<CadDraftDrawing | null, CadLocalError>;
    /** Optional, shared by everyone watching this first load. */
    readonly readThumbnail: (
      input: CadThreadInput & { readonly revision: number },
    ) => Effect.Effect<string | null, CadLocalError>;
    /** The file of `CadAssemblyStatus.robot`. Fails with `no-model` when that is null. */
    readonly readModel: (
      input: CadThreadInput & { readonly draftModelId?: string },
    ) => Effect.Effect<CadAssemblyModelFile, CadLocalError>;
    readonly status: (
      input: CadThreadInput,
    ) => Stream.Stream<CadAssemblyStatus | null, CadLocalError>;
  }
>()("t3/cad/assembly/CadAssemblies") {}

export interface ExtraPieces {
  /** A shape's `source` counts into `shapes`. */
  readonly pieces: CadAssembly["pieces"];
  /** Model ids. */
  readonly shapes: ReadonlyArray<string>;
}
const NO_EXTRA: ExtraPieces = { pieces: [], shapes: [] };

const KeptDrawing = Schema.fromJsonString(
  Schema.Struct({
    ref: CadAssembly.fields.ref,
    tab: CadPartStudioRef,
    drawing: CadDraftDrawing,
  }),
);
const decodeDrawing = Schema.decodeUnknownEffect(KeptDrawing);
const encodeDrawing = Schema.encodeEffect(KeptDrawing);

const Saved = Schema.Struct({
  formatVersion: Schema.Literal(1),
  threadId: ThreadId,
  url: Schema.String,
  revision: NonNegativeInt,
  syncedAt: IsoDateTime,
  /** Absent in what an older Weaver saved. */
  askedAt: Schema.optionalKey(IsoDateTime),
  assembly: CadAssembly,
  studios: Schema.optionalKey(Schema.Array(CadVariableStudio)),
  missingSizes: Schema.optionalKey(Schema.Boolean),
  /** Of each tab of its document, by id. Absent in what an older Weaver saved. */
  tabVersions: Schema.optionalKey(Schema.Record(Schema.String, OnshapeMicroversionId)),
  /**
   * By source. Only one that is `ready` has a file, or one that is still `waiting` for Onshape to say whether this is
   * it. Then it most likely is, and is drawn until then.
   */
  shapes: Schema.Array(
    Schema.Struct({ state: CadShapeState, modelId: Schema.NullOr(Schema.String) }),
  ),
  robot: CadAssemblyStatus.fields.robot,
  isDrawingBroken: Schema.Boolean,
  stoppedBy: Schema.NullOr(OnshapeError),
});
type Saved = typeof Saved.Type;
type Shape = Saved["shapes"][number];

const SavedJson = Schema.fromJsonString(Saved);
const decodeSaved = Schema.decodeUnknownEffect(SavedJson);
const encodeSaved = Schema.encodeEffect(SavedJson);
/** Which model file a source was drawn as, for every thread. */
const KnownShape = Schema.fromJsonString(Schema.Struct({ modelId: Schema.String }));
const decodeKnown = Schema.decodeUnknownEffect(KnownShape);
const encodeKnown = Schema.encodeEffect(KnownShape);
/** The same for one version of a tab, whichever version of the document that is in. */
const KnownTab = Schema.fromJsonString(
  Schema.Struct({
    modelId: Schema.String,
    /** Whether that version always has this shape. Null until it was needed. */
    standsAlone: Schema.NullOr(Schema.Boolean),
    /** Hash of the `surroundingsOf` it had this shape in. Absent when they were not known. */
    among: Schema.optionalKey(Schema.String),
  }),
);
const decodeKnownTab = Schema.decodeUnknownEffect(KnownTab);
const encodeKnownTab = Schema.encodeEffect(KnownTab);
const NOT_KNOWN: { readonly modelId: string | null; readonly standsAlone: boolean | null } = {
  modelId: null,
  standsAlone: null,
};
const decodeFeatures = Schema.decodeUnknownEffect(
  Schema.Struct({ features: Schema.Array(OnshapeFeature), isComplete: Schema.Literal(true) }),
);

/** One version of a tab, and the hash of `surroundingsOf` in that version of the document. */
interface TabState {
  readonly version: OnshapeMicroversionId;
  readonly among: string | null;
}

/** What one read is for. Two of the same content are equal. */
class Reading extends Data.Class<{
  readonly accountId: OnshapeUserId;
  readonly source: CadShapeSource;
}> {}

interface DraftInput extends CadThreadInput {
  readonly baseModelId: string;
  readonly tab: CadPartStudioRef;
  readonly draftRevision: number;
}

interface HeldDrawing {
  readonly fromOriginal: boolean;
  draft: NonNullable<Opened["draft"]>;
  file: ReturnType<CadModels.CadShapes["Service"]["holdDraft"]>;
  readonly isBlocked: () => boolean;
  readonly release: () => void;
}

interface Opened {
  held?: HeldDrawing;
  draft?: {
    readonly assembly: CadAssembly;
    readonly tab: CadPartStudioRef;
    readonly drawing: CadDraftDrawing;
    readonly solved?: Fiber.Fiber<Pick<CadAssembly, "pieces" | "sources" | "mates">>;
    readonly robot: Saved["robot"];
  };
  /** Remember even a cancelled list, so an older reopen of the same tab cannot bring it back. */
  lastRead: {
    readonly order: number;
    readonly tab: CadPlacedOn;
    readonly mergedFrom?: MergedFrom;
  } | null;
  saved: Saved | null;
  openingId: string | undefined;
  thumbnail: Effect.Effect<string | null> | null;
  extra: ExtraPieces;
  readonly drawing: Semaphore.Semaphore;
  /** What the file on disk was put together from, null when that is not known. */
  drawn: unknown;
  /** As in `expectShape`, the last one. */
  expected: { readonly tab: CadPartStudioRef; readonly modelId: string } | null;
  isLoading: boolean;
  loading: Fiber.Fiber<void> | null;
  /** Null once no more shapes will be requested, even while the last ones are still being built. */
  asksFor: OnshapeUserId | null;
  sizesReady: Latch.Latch;
}

/** Ends a whole load, unlike one shape that Onshape refuses. */
class LoadStopped extends Schema.TaggedError<LoadStopped>()("LoadStopped", {
  error: OnshapeError,
}) {}

/**
 * Those with the most different parts first. They take Onshape longest, and nothing is shown before the last
 * one is here, so a long one must not begin when all others are done.
 */
export const orderOf = ({ sources, pieces }: Pick<CadAssembly, "sources" | "pieces">) => {
  const parts = sources.map(() => new Set<string>());
  for (const { shape } of pieces) if (shape) parts[shape.source]!.add(shape.partId);
  return sources.map((_, index) => index).toSorted((a, b) => parts[b]!.size - parts[a]!.size);
};

/** The document's tab versions only describe live references at that exact revision. */
const follows = (source: CadShapeSource, ref: CadAssembly["ref"]) =>
  source.documentId === ref.documentId &&
  source.microversionId === ref.microversionId &&
  source.versionId === null;

const hasSomethingForAll = ({ shapes }: Saved) =>
  shapes.every(({ state, modelId }) => state !== "waiting" || modelId !== null);
const isMissingShapes = ({ shapes }: Saved) => shapes.some(({ state }) => state === "waiting");
/**
 * Nobody sees a robot with holes that is still being read. One that lacks shapes, because the reading was stopped, is
 * better than none, but could lack more than a whole one, or one from before that reading.
 */
const staysAsItIs = (saved: Saved) =>
  isMissingShapes(saved) &&
  // With something likely for all that is missing, it lacks nothing.
  !hasSomethingForAll(saved) &&
  (saved.stoppedBy === null ||
    (saved.robot !== null &&
      (saved.robot.isWhole ||
        saved.robot.isUnconfirmed ||
        saved.robot.revision !== saved.revision)));

const refuse = (reason: CadRequestError["reason"]) => new CadRequestError({ reason });

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const bridge = yield* OnshapeBridge.OnshapeBridge;
  const sharedGeometry = yield* GeometryCalls;
  const models = yield* CadModels.CadShapes;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const scope = yield* Effect.scope;
  /** Serializes publication with local redraws and cancellation, never a read from Onshape. */
  const threadLock = yield* KeyedLock.make<ThreadId>();
  // Drafts still build in order, but a queued worker must not hold up a receipt.
  const draftLock = yield* KeyedLock.make<ThreadId>();
  /** Only a second Sync waits for the first, so it can check `seen` again. */
  const syncing = yield* KeyedLock.make<ThreadId>();
  let readNumber = 0;
  /** Two threads that need the same source keep it one after the other. */
  const sourceLock = yield* KeyedLock.make<string>();
  const readLock = yield* KeyedLock.make<ThreadId>();
  const changes = yield* PubSub.unbounded<ThreadId>();
  const threads = new Map<ThreadId, Opened>();

  const announce = (threadId: ThreadId) => PubSub.publish(changes, threadId);
  const hashOf = (text: string) => digest.digestHex(Digest.sha256, new TextEncoder().encode(text));
  // Hashed, because ids can hold characters that file names cannot.
  const fileOf = (folder: "threads" | "shapes" | "tabs" | "drafts" | "missing-fine", id: string) =>
    hashOf(id).pipe(
      Effect.map((hash) => path.join(stateDir, "cad-assemblies", folder, `${hash}.json`)),
    );
  const write = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  const storageFailed = (cause: unknown) =>
    Effect.logError("Could not keep a CAD assembly.", { cause }).pipe(
      Effect.andThen(Effect.fail(refuse("storage-failed"))),
    );

  // During a merge refresh the visible robot can still be in the draft slot.
  // The ordinary assembly replaces it as soon as the final drawing is saved.
  const readRobot = (threadId: ThreadId, robot: NonNullable<Saved["robot"]>) =>
    models.readAssembly({ threadId }).pipe(
      Effect.filterOrElse(
        (file) => !robot.isUnconfirmed || file.modelId === robot.modelId,
        () => models.readAssembly({ threadId, draftModelId: robot.modelId }),
      ),
    );

  /** What was open when the server last ran. It can always be read again, so a damaged file is none. */
  const restore = Effect.fnUntraced(function* (threadId: ThreadId) {
    const filePath = yield* fileOf("threads", threadId);
    if (!(yield* fs.exists(filePath))) return null;
    const saved = yield* fs.readFileString(filePath).pipe(
      Effect.flatMap(decodeSaved),
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.logWarning("A kept CAD assembly could not be read.", { cause }).pipe(
            Effect.as(null),
          ),
      }),
    );
    if (!saved?.robot) return saved;
    // The server may have ended after putting together the next one, and before it was noted here.
    const { modelId } = yield* readRobot(threadId, saved.robot).pipe(
      Effect.orElseSucceed(() => ({ modelId: null })),
    );
    return modelId === saved.robot.modelId ? saved : { ...saved, robot: null };
  });
  /** What the thread has open now. Its file is read once, and is only as new as the last robot. */
  const find = Effect.fnUntraced(
    function* (threadId: ThreadId) {
      const known = threads.get(threadId);
      if (known) return known;
      const saved = yield* restore(threadId);
      const opened: Opened = {
        lastRead: null,
        saved,
        openingId: undefined,
        thumbnail: null,
        extra: NO_EXTRA,
        drawing: yield* Semaphore.make(1),
        drawn: null,
        expected: null,
        isLoading: false,
        loading: null,
        asksFor: null,
        sizesReady: yield* Latch.make(true),
      };
      threads.set(threadId, opened);
      return opened;
    },
    (effect, threadId) => readLock.withLock(threadId, effect),
    Effect.catch(storageFailed),
  );
  const save = Effect.fnUntraced(function* (saved: Saved) {
    yield* write(yield* fileOf("threads", saved.threadId), yield* encodeSaved(saved));
  }, Effect.catch(storageFailed));

  /** The shape from before, for this thread or another one. Null when there is none any more. */
  const knownShape = Effect.fnUntraced(
    function* (threadId: ThreadId | null, source: CadShapeSource) {
      const filePath = yield* fileOf("shapes", keyOf(source));
      if (!(yield* fs.exists(filePath))) return null;
      const { modelId } = yield* fs.readFileString(filePath).pipe(Effect.flatMap(decodeKnown));
      const isHere =
        threadId === null
          ? yield* fs.exists(cadModelPath(path, stateDir, modelId))
          : yield* models.keepShape({ threadId, modelId });
      return isHere ? ({ state: "ready", modelId } satisfies Shape) : null;
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not look for a kept CAD shape.", { cause }).pipe(Effect.as(null)),
    ),
  );

  const tabFile = (
    { documentId, elementId, configuration }: CadShapeSource,
    version: OnshapeMicroversionId,
  ) => fileOf("tabs", [documentId, elementId, version, configuration].join(" "));
  const noteTab = Effect.fnUntraced(
    function* (
      source: CadShapeSource,
      version: OnshapeMicroversionId,
      known: typeof KnownTab.Type,
    ) {
      yield* write(yield* tabFile(source, version), yield* encodeKnownTab(known));
    },
    Effect.ignore({ log: true }),
  );
  /**
   * The shape that this version of the tab had in an earlier version of the document, and whether it always
   * has that. The shape is null when there is none, or when it could have changed all the same because the
   * tab has something from another one, and one that it can be from has changed.
   */
  const shapeOfTab = Effect.fnUntraced(
    function* (
      threadId: ThreadId,
      accountId: OnshapeUserId,
      source: CadShapeSource,
      { version, among }: TabState,
    ) {
      const filePath = yield* tabFile(source, version);
      if (!(yield* fs.exists(filePath))) return NOT_KNOWN;
      const known = yield* fs.readFileString(filePath).pipe(Effect.flatMap(decodeKnownTab));
      const { modelId } = known;
      const without = { modelId: null, standsAlone: known.standsAlone };
      const isAsThen = among !== null && known.among === among;
      if (known.standsAlone === false && !isAsThen) return without;
      if (!(yield* models.keepShape({ threadId, modelId }))) return without;
      if (known.standsAlone === true || isAsThen) return known;
      const { documentId, microversionId, elementId } = source;
      const { status, body } = yield* bridge
        .call({
          route: "read",
          method: "GET",
          path: `/partstudios/d/${documentId}/m/${microversionId}/e/${elementId}/features`,
          accountId,
        })
        .pipe(Effect.timeout(FEATURES_WAIT));
      if (status !== 200) return without;
      const isAlone = standsAlone((yield* decodeFeatures(body)).features);
      yield* noteTab(source, version, { ...known, standsAlone: isAlone });
      return { modelId: isAlone ? modelId : null, standsAlone: isAlone };
    },
    // Reading the shape again is always right.
    Effect.catch((cause) =>
      Effect.logWarning("Could not tell whether a tab still has its shape.", { cause }).pipe(
        Effect.as(NOT_KNOWN),
      ),
    ),
  );

  /** The shape that this version of the tab had the last time, whatever has changed around it. */
  const lastShapeOfTab = Effect.fnUntraced(
    function* (threadId: ThreadId, source: CadShapeSource, version: OnshapeMicroversionId) {
      const filePath = yield* tabFile(source, version);
      if (!(yield* fs.exists(filePath))) return null;
      const { modelId } = yield* fs.readFileString(filePath).pipe(Effect.flatMap(decodeKnownTab));
      return (yield* models.keepShape({ threadId, modelId })) ? modelId : null;
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not look for the last shape of a tab.", { cause }).pipe(
        Effect.as(null),
      ),
    ),
  );

  const expectShape: CadAssemblies["Service"]["expectShape"] = Effect.fn(
    "CadAssemblies.expectShape",
  )(function* ({ threadId, tab, modelId }) {
    const opened = yield* find(threadId);
    const { ref, sources } = opened.saved?.assembly ?? { ref: null, sources: [] };
    const isOnScreen =
      opened.saved?.robot != null &&
      ref?.documentId === tab.documentId &&
      ref.workspaceId === tab.workspaceId &&
      sources.some(({ elementId, versionId }) => elementId === tab.elementId && versionId === null);
    // In use from now on, because whoever made it lets go of it.
    if (isOnScreen && (yield* models.keepShape({ threadId, modelId })))
      opened.expected = { tab, modelId };
  });
  /** What to show of a tab until Onshape has confirmed it, null when there is nothing. */
  const likelyShape = Effect.fnUntraced(function* (
    threadId: ThreadId,
    { expected }: Opened,
    source: CadShapeSource,
    version: OnshapeMicroversionId,
  ) {
    const isExpected =
      expected !== null &&
      expected.tab.documentId === source.documentId &&
      expected.tab.elementId === source.elementId &&
      expected.tab.microversionId === source.microversionId &&
      source.configuration === "default";
    return isExpected
      ? yield* models.keepShape({ threadId, modelId: expected.modelId }).pipe(
          Effect.map((isHere) => (isHere ? expected.modelId : null)),
          // The real one is asked for in any case.
          Effect.catch((cause) =>
            Effect.logWarning("Could not look for a shape seen on a branch.", { cause }).pipe(
              Effect.as(null),
            ),
          ),
        )
      : yield* lastShapeOfTab(threadId, source, version);
  });

  /** Onshape's answers for one source, shared by everybody who waits for them, for as long as somebody does. */
  const readings = yield* RcMap.make({
    lookup: Effect.fnUntraced(
      function* (key: Reading) {
        const shared = yield* sharedGeometry;
        const terminal = yield* Deferred.make<never, LoadStopped>();
        let missingLevel: OnshapeUnavailableError | undefined;
        const persistent: OnshapeBridge.OnshapeBridge["Service"] = {
          ...bridge,
          call: (call) =>
            shared.call(call).pipe(
              Effect.retry({ ...REPEATS, while: ({ _tag }) => _tag === "OnshapeUnavailableError" }),
              Effect.tapError((error) => {
                // Without the edges or a shape by tolerance, readGeometry has another way.
                const isExtra =
                  error._tag === "OnshapeUnavailableError" &&
                  (call.path.endsWith("/tessellatededges") ||
                    call.query?.["angleTolerance"] !== undefined);
                if (error._tag === "OnshapeTooLargeError" || isExtra) return Effect.void;
                // A fallback can exhaust its retries while the original faces are still coming.
                if (error._tag === "OnshapeUnavailableError" && call.path.endsWith("/gltf")) {
                  missingLevel = error;
                  return Effect.void;
                }
                return Deferred.fail(terminal, new LoadStopped({ error }));
              }),
            ),
        };
        const { documentId, elementId, configuration } = key.source;
        const hint = yield* fileOf(
          "missing-fine",
          [documentId, elementId, configuration].join(" "),
        );
        const fine = {
          missing: yield* fs.exists(hint).pipe(Effect.orElseSucceed(() => false)),
          note: (missing: boolean) =>
            (missing ? write(hint, "true") : fs.remove(hint, { force: true })).pipe(
              Effect.ignore({ log: true }),
            ),
        };
        // A refusal on the edges stops the request even if the faces never arrive.
        const geometry = yield* Effect.result(
          readGeometry({ bridge: persistent, ...key, fine }),
        ).pipe(Effect.raceFirst(Deferred.await(terminal)));
        // Even a missing parts list can win the race with a shape without colors.
        if (yield* Deferred.isDone(terminal)) return yield* Deferred.await(terminal);
        if (Result.isFailure(geometry) && missingLevel)
          return yield* new LoadStopped({ error: missingLevel });
        return yield* Effect.fromResult(geometry);
      },
      Effect.timeoutOrElse({
        duration: SHAPE_WAIT,
        orElse: () =>
          Effect.fail(new LoadStopped({ error: new OnshapeUnavailableError({ maybeSent: true }) })),
      }),
    ),
  });

  const geometryOf = (accountId: OnshapeUserId, source: CadShapeSource) =>
    RcMap.get(readings, new Reading({ accountId, source }));
  // Both phases share one limit. Only the requests race the stop signal, so
  // building a shape that arrived before a refusal can still finish.
  const beginReads = Effect.gen(function* () {
    const turns = yield* Semaphore.make(SOURCES_AT_ONCE);
    const stop = yield* Deferred.make<never, LoadStopped>();
    const ask = <A, E, R>(read: Effect.Effect<A, E, R>) =>
      Effect.flatMap(Deferred.isDone(stop), (done): Effect.Effect<A, E | LoadStopped, R> =>
        done ? Deferred.await(stop) : read,
      ).pipe(turns.withPermit, Effect.raceFirst(Deferred.await(stop)));
    const begin = Effect.fnUntraced(function* (accountId: OnshapeUserId, source: CadShapeSource) {
      const one = yield* Scope.make();
      const lease = yield* Scope.fork(one);
      const answer = yield* ask(geometryOf(accountId, source)).pipe(
        Effect.provideService(Scope.Scope, lease),
        // Access can be refused before the tab list arrives. A timeout still
        // needs the normal load's decision about one or two silent sources.
        Effect.tapError((failure) =>
          failure._tag === "LoadStopped" && failure.error._tag !== "OnshapeUnavailableError"
            ? Deferred.fail(stop, failure)
            : Effect.void,
        ),
        Effect.onError(() => Scope.close(lease, Exit.void)),
        Effect.forkIn(one, { startImmediately: true }),
      );
      return { answer, close: Scope.close(one, Exit.void) };
    });
    const early = new Map<number, Effect.Success<ReturnType<typeof begin>>>();
    const close = Effect.suspend(() =>
      Effect.forEach(early.values(), (read) => read.close, { discard: true }),
    );
    return { ask, stop, begin, early, close };
  });
  type Reads = Effect.Success<typeof beginReads>;
  interface Opening {
    reads?: Reads;
    readonly openingId: string | undefined;
    readonly onSaved: ((revision: number) => void) | undefined;
  }
  const opening = new Map<ThreadId, Opening>();

  /** Whatever Onshape has to say about a shape. What it gives makes the shape from that, on this computer. */
  const askForShape = Effect.fnUntraced(function* (
    threadId: ThreadId | null,
    accountId: OnshapeUserId,
    source: CadShapeSource,
    /** Null when that is not known. */
    tab: TabState | null,
    early?: ReturnType<typeof geometryOf>,
  ) {
    // Another thread may have it by now: this one waited for its turn.
    if (!early) {
      const kept = yield* knownShape(threadId, source);
      if (kept !== null) return Effect.succeed(kept);
    }
    const note = Effect.fnUntraced(function* (modelId: string) {
      const filePath = yield* fileOf("shapes", keyOf(source));
      yield* write(filePath, yield* encodeKnown({ modelId })).pipe(Effect.ignore({ log: true }));
      return { state: "ready", modelId } satisfies Shape;
    });
    const same =
      early || tab === null || threadId === null
        ? NOT_KNOWN
        : yield* shapeOfTab(threadId, accountId, source, tab);
    if (same.modelId !== null) return note(same.modelId);
    const geometry = yield* early ?? geometryOf(accountId, source);
    if (geometry.shape === null) return Effect.succeed<Shape>({ state: "empty", modelId: null });
    return Effect.gen(function* () {
      const known = yield* knownShape(threadId, source);
      if (known !== null) return known;
      const modelId = yield* models.saveShape({ threadId, ...geometry.shape });
      if (modelId === null) return { state: "empty", modelId } satisfies Shape;
      if (tab !== null) {
        const { standsAlone } = same;
        const among = tab.among !== null && { among: tab.among };
        yield* noteTab(source, tab.version, { modelId, standsAlone, ...among });
      }
      return yield* note(modelId);
    }).pipe((effect) => sourceLock.withLock(keyOf(source), effect));
  });
  /** For a shape that cannot be had, while the others still can. */
  const asFailed = (cause: unknown) =>
    Effect.logWarning("Could not read a shape of a CAD assembly.", { cause }).pipe(
      Effect.as<Shape>({ state: "failed", modelId: null }),
    );

  const changeSaved = (threadId: ThreadId, opened: Opened, next: Partial<Saved>) =>
    Effect.sync(() => {
      if (opened.saved !== null) opened.saved = { ...opened.saved, ...next };
    }).pipe(Effect.andThen(announce(threadId)));

  /** The pieces keep their paths and transforms, including the ones placed by hand. */
  const withPlaced = (pieces: CadAssembly["pieces"], extra: ExtraPieces, offset: number) => [
    ...pieces,
    ...extra.pieces.map((piece) => ({
      ...piece,
      shape: piece.shape && { ...piece.shape, source: offset + piece.shape.source },
    })),
  ];

  const holdDrawing: CadAssemblies["Service"]["holdDrawing"] = ({
    threadId,
    tab,
    draftRevision,
    localModelId,
    picture,
    isBlocked,
  }) => {
    const opened = threads.get(threadId);
    if (!opened?.saved?.robot) return null;
    const { robot, assembly } = opened.saved;
    // A picture made from the retained original occupies no draft slot.
    // Bind only its file to this click, never its bodies to the current part.
    const fromOriginal =
      picture &&
      !(opened.draft?.drawing.exact && opened.draft.drawing.draftRevision === draftRevision) &&
      picture.robot === assembly.ref.elementId &&
      picture.draftRevision === draftRevision &&
      sameJson(picture.source, tab) &&
      tab.documentId === assembly.ref.documentId &&
      tab.workspaceId === assembly.ref.workspaceId &&
      tab.microversionId === assembly.ref.microversionId &&
      robot.isWhole &&
      !robot.isUnconfirmed &&
      robot.revision === opened.saved.revision;
    const draft = fromOriginal
      ? {
          tab,
          robot,
          assembly,
          drawing: {
            draftRevision,
            baseModelId: robot.modelId,
            modelId: picture.modelId,
            partModelId: picture.partModelId,
            replacements: picture.replacements,
            exact: false,
          },
        }
      : opened.draft;
    if (
      !draft ||
      opened.isLoading ||
      opened.saved.isDrawingBroken ||
      draft.robot !== opened.saved.robot ||
      draft.assembly !== opened.saved.assembly ||
      opened.saved.robot.placed.length ||
      opened.extra.pieces.length ||
      !sameJson(draft.tab, tab) ||
      draft.drawing.draftRevision !== draftRevision ||
      !draft.drawing.replacements.length ||
      (!draft.drawing.exact && draft.drawing.partModelId !== localModelId)
    )
      return null;
    const held: HeldDrawing = {
      fromOriginal: !!fromOriginal,
      draft,
      file: models.holdDraft(threadId, draft.drawing.baseModelId, draft.drawing.modelId),
      isBlocked,
      release: () => {
        held.file.release();
        if (opened.held === held) delete opened.held;
      },
    };
    opened.held = held;
    return held;
  };

  const keepSentDrawing: CadAssemblies["Service"]["keepSentDrawing"] = Effect.fn(
    "CadAssemblies.keepSentDrawing",
  )(function* ({ threadId, tab, draftRevision, preview, localModelId, checkedModelId, held }) {
    const keep = Effect.gen(function* () {
      const opened = threads.get(threadId);
      const saved = opened?.saved;
      if (
        !opened ||
        !saved?.robot ||
        opened.isLoading ||
        saved.isDrawingBroken ||
        saved.robot.placed.length ||
        opened.extra.pieces.length
      )
        return;
      // Only a newer edit can displace the clicked drawing. A replacement of
      // the same revision must still pass the live approval check.
      const draft =
        held?.fromOriginal || (opened.draft && opened.draft.drawing.draftRevision > draftRevision)
          ? held?.draft
          : opened.draft;
      if (
        !draft ||
        draft.robot !== saved.robot ||
        draft.assembly !== saved.assembly ||
        !sameJson(draft.tab, tab) ||
        draft.drawing.draftRevision !== draftRevision ||
        !draft.drawing.replacements.length ||
        (draft.drawing.exact
          ? draft.drawing.preview !== preview ||
            (checkedModelId !== undefined && draft.drawing.partModelId !== checkedModelId)
          : draft.drawing.partModelId !== localModelId && draft !== held?.draft)
      )
        return;
      if (!draft.drawing.exact && draft === held?.draft && held.isBlocked()) return;
      if (draft !== opened.draft && (!held || !(yield* held.file.restore))) return;
      // Only the displayed file changes. Neither the studio shapes nor the positions
      // are evidence of Main until the normal assembly read has finished.
      const robot = {
        ...saved.robot,
        modelId: draft.drawing.modelId,
        isWhole: false,
        isUnconfirmed: true as const,
      };
      yield* save({ ...saved, robot });
      yield* changeSaved(threadId, opened, { robot });
    }).pipe(Effect.uninterruptible, Effect.ensuring(Effect.sync(() => held?.release())));
    // A sync can have the first placement redraw queued behind it. Never
    // delay a receipt for either. Recheck under the lock when it is free.
    if (Option.isNone(yield* threadLock.tryWithLock(threadId, keep))) {
      yield* threadLock.withLock(threadId, keep).pipe(
        Effect.ignore({ log: true }),
        Effect.onInterrupt(() => Effect.sync(() => held?.release())),
        Effect.interruptible,
        Effect.forkIn(scope, { startImmediately: true }),
      );
    }
  });

  const readDraftDrawing: CadAssemblies["Service"]["readDraftDrawing"] = Effect.fn(
    "CadAssemblies.readDraftDrawing",
  )(function* ({ threadId, baseModelId, tab, draftRevision, preview }) {
    const opened = yield* find(threadId);
    const { saved } = opened;
    let draft = opened.draft;
    // A local revision can repeat after an import. Only restore after the preview
    // has matched the whole draft and supplied its immutable Onshape version.
    if (preview && saved?.robot && !draft) {
      const kept = yield* fileOf("drafts", threadId).pipe(
        Effect.flatMap((file) => fs.readFileString(file)),
        Effect.flatMap(decodeDrawing),
        Effect.orElseSucceed(() => null),
      );
      if (kept?.drawing.preview !== preview || !sameJson(kept.ref, saved.assembly.ref)) return null;
      draft = { ...kept, robot: saved.robot, assembly: saved.assembly };
    }
    if (
      !draft?.drawing.replacements.length ||
      !saved?.robot ||
      isMissingShapes(saved) ||
      opened.isLoading ||
      saved.isDrawingBroken ||
      saved.robot !== draft.robot ||
      saved.robot.revision !== saved.revision ||
      draft.drawing.baseModelId !== baseModelId ||
      draft.drawing.draftRevision !== draftRevision ||
      !sameJson(tab, draft.tab)
    )
      return null;
    const file = yield* models
      .readAssembly({ threadId, draftModelId: draft.drawing.modelId })
      .pipe(Effect.orElseSucceed(() => null));
    if (
      !file ||
      opened.saved !== saved ||
      opened.isLoading ||
      (opened.draft && opened.draft !== draft)
    )
      return null;
    opened.draft = draft;
    return draft.drawing;
  });

  type Draft = Parameters<CadAssemblies["Service"]["drawDraft"]>[0];
  const drawDraft: CadAssemblies["Service"]["drawDraft"] = Effect.fn("CadAssemblies.drawDraft")(
    function* (input) {
      const { threadId, preview } = input;
      if (!input.exact) return yield* saveDraft({ ...input, solved: input.local });
      const { saved, draft } = yield* find(threadId);
      if (!preview || !saved || saved.robot?.modelId !== input.baseModelId) return null;
      const assembly = saved.assembly;
      // Local placements change the drawing, but not the mates solved for this pair of versions.
      if (draft?.assembly === assembly && draft.drawing.exact && draft.drawing.preview === preview)
        return yield* saveDraft({
          ...input,
          solved: { assembly, moved: draft.drawing.moved ?? [], next: draft.solved },
        });
      const solved = yield* OnshapeBridge.signedInAccount(bridge).pipe(
        Effect.flatMap((accountId) =>
          previewPositions({ bridge, accountId, tab: assembly.ref }, assembly, preview),
        ),
        Effect.retry({ times: 1, while: (error) => error._tag === "OnshapeUnavailableError" }),
        Effect.timeout("12 seconds"),
        Effect.orElseSucceed(() => null),
      );
      if (!solved) return null;
      const next = yield* Effect.forkIn(solved.nextWithStates, scope);
      return yield* saveDraft({ ...input, solved: { assembly, moved: solved.moved, next } });
    },
  );

  const saveDraft = Effect.fn("CadAssemblies.saveDraft")(
    function* ({
      threadId,
      tab,
      baseModelId,
      modelId,
      partIds,
      changed,
      exact = false,
      draftRevision,
      preview,
      solved,
    }: Draft & {
      solved?:
        | {
            assembly: CadAssembly;
            moved: NonNullable<CadDraftDrawing["moved"]>;
            next?: NonNullable<Opened["draft"]>["solved"];
          }
        | undefined;
    }) {
      const opened = yield* find(threadId);
      const { saved, extra } = opened;
      if (
        !saved?.robot ||
        (solved && saved.assembly !== solved.assembly) ||
        opened.isLoading ||
        saved.robot.modelId !== baseModelId ||
        saved.robot.revision !== saved.revision ||
        saved.robot.isUnconfirmed ||
        isMissingShapes(saved) ||
        saved.isDrawingBroken ||
        // After a restart the shape of a placed part can still be on its way.
        saved.robot.placed.some(
          ({ placedId }) => !extra.pieces.some(({ path }) => pieceId(path) === placedId),
        ) ||
        saved.assembly.ref.documentId !== tab.documentId ||
        saved.assembly.ref.workspaceId !== tab.workspaceId ||
        saved.assembly.ref.microversionId !== tab.microversionId
      )
        return null;
      const { sources, pieces } = saved.assembly;
      const source = sources.findIndex(
        (one) =>
          one.documentId === tab.documentId &&
          one.elementId === tab.elementId &&
          one.microversionId === tab.microversionId &&
          one.versionId === null &&
          one.configuration === "default",
      );
      if (source === -1) return null;
      if (
        exact &&
        pieces.some(
          (piece) =>
            piece.state === "shown" &&
            piece.shape?.source === source &&
            !partIds.has(piece.shape.partId),
        )
      )
        return null;
      const shapes = [...saved.shapes.map((s) => s.modelId), ...extra.shapes];
      const replacements: Array<CadDraftDrawing["replacements"][number]> = [];
      const positions = new Map(solved?.moved.map(({ id, place }) => [id, place]));
      const shown = pieces.map((original) => {
        const transform = positions.get(pieceId(original.path));
        const piece = transform ? { ...original, transform } : original;
        if (piece.shape?.source !== source || piece.state !== "shown" || !piece.transform)
          return piece;
        const partId = partIds.get(piece.shape.partId);
        if (!partId) return piece;
        replacements.push({
          id: pieceId(piece.path),
          partId,
          ...(changed?.has(partId) && { changed: true as const }),
        });
        return { ...piece, shape: { source: shapes.length, partId } };
      });
      if (!replacements.length) return null;
      const answer = yield* models.saveAssembly({
        threadId,
        draftOf: {
          modelId: saved.robot.modelId,
          missing: saved.robot.missing,
          whileCurrent: (commit) =>
            threadLock.withLock(
              threadId,
              Effect.suspend(() =>
                opened.saved?.robot === saved.robot &&
                opened.saved.assembly === saved.assembly &&
                sameJson(opened.extra, extra) &&
                !opened.isLoading
                  ? Effect.as(commit, true)
                  : Effect.succeed(false),
              ),
            ),
        },
        pieces: withPlaced(shown, extra, sources.length),
        shapes: [...shapes, modelId],
        movable: replacements.map(({ id }) => id),
        isWhole: true,
        whenSaved: Effect.fnUntraced(function* ({ modelId: drawn, own }) {
          if (!drawn) return;
          const drawnParts = replacements.filter(({ id }) => Object.hasOwn(own, id));
          opened.draft = {
            assembly: saved.assembly,
            tab,
            robot: saved.robot,
            ...(solved?.next && { solved: solved.next }),
            drawing: {
              draftRevision,
              baseModelId,
              exact,
              modelId: drawn,
              partModelId: modelId,
              replacements: drawnParts,
              ...(preview && { preview }),
              ...(solved?.moved.length && { moved: solved.moved }),
            },
          };
          // Keep the exact solution in place of the click's local prediction.
          // The receipt still checks its immutable branch and part file.
          const held = opened.held;
          if (
            exact &&
            preview &&
            drawnParts.length &&
            held &&
            held.draft.robot === saved.robot &&
            held.draft.assembly === saved.assembly &&
            held.draft.drawing.draftRevision === draftRevision &&
            sameJson(held.draft.tab, tab)
          ) {
            held.file.release();
            held.file = models.holdDraft(threadId, baseModelId, drawn);
            held.draft = opened.draft;
          }
          if (exact && preview)
            yield* encodeDrawing({
              ref: saved.assembly.ref,
              tab,
              drawing: opened.draft.drawing,
            }).pipe(
              Effect.flatMap((contents) =>
                fileOf("drafts", threadId).pipe(Effect.flatMap((file) => write(file, contents))),
              ),
              Effect.ignore({ log: true }),
            );
        }),
      });
      return answer.modelId && opened.draft?.drawing.replacements.length
        ? opened.draft.drawing
        : null;
    },
    (effect, { threadId }) => draftLock.withLock(threadId, effect),
  );

  /** One file of what is here now, unless that is on screen already. */
  const drawOnce = Effect.fn("CadAssemblies.drawOnce")(function* (
    threadId: ThreadId,
    opened: Opened,
  ) {
    const drawnExtra = opened.extra;
    const { pieces, shapes } = drawnExtra;
    // First, because a shape of the assembly that arrives meanwhile has to be among those below.
    const extra = yield* Effect.forEach(shapes, (modelId) =>
      Effect.map(models.keepShape({ threadId, modelId }), (isHere) => (isHere ? modelId : null)),
    );
    const { saved } = opened;
    if (saved === null || staysAsItIs(saved)) return;
    const { assembly, revision } = saved;
    const own = saved.shapes.map(({ modelId }) => modelId);
    const isWhole = !isMissingShapes(saved);
    const isUnconfirmed = saved.shapes.some(
      ({ state, modelId }) => state === "waiting" && modelId !== null,
    );
    // Whether it is whole counts too: the store keeps more shapes as long as it is not.
    const wanted = [revision, isWhole, own, extra, pieces.map(({ path, shape }) => [path, shape])];
    if (sameJson(opened.drawn, wanted)) return;
    yield* models.saveAssembly({
      threadId,
      pieces: withPlaced(assembly.pieces, drawnExtra, own.length),
      shapes: [...own, ...extra],
      isWhole,
      isUnconfirmed,
      movable: pieces.map(({ path }) => pieceId(path)),
      whenSaved: Effect.fnUntraced(function* ({ modelId, missing, own }) {
        // The first one appears once, so it waits for what was placed meanwhile. `draw` goes on with that.
        if (opened.saved?.robot === null && opened.extra !== drawnExtra) return;
        opened.drawn = wanted;
        const placed = Object.entries(own).map(([placedId, own]) => ({ placedId, own }));
        const robot =
          modelId === null
            ? null
            : {
                modelId,
                revision,
                missing,
                isWhole,
                placed,
                ...(isUnconfirmed && { isUnconfirmed }),
              };
        yield* changeSaved(threadId, opened, { robot, isDrawingBroken: false });
        // In the same step, or a restart would not know the file that is there now. `draw` tells of a failure.
        if (opened.saved !== null) yield* save(opened.saved).pipe(Effect.ignore({ log: true }));
      }),
    });
  });

  /**
   * Until the newest state is drawn, because the extra pieces can change while a file is put together. Saves
   * the record before the next one may draw, so that an older record never lands on a newer one.
   */
  const draw = Effect.fn("CadAssemblies.draw")(
    function* (threadId: ThreadId, opened: Opened) {
      let drawn: ExtraPieces;
      do {
        drawn = opened.extra;
        yield* drawOnce(threadId, opened);
      } while (opened.extra !== drawn);
      // The last failure can have been the record alone.
      if (opened.saved?.isDrawingBroken && opened.drawn !== null)
        yield* changeSaved(threadId, opened, { isDrawingBroken: false });
      if (opened.saved !== null) yield* save(opened.saved);
    },
    (effect, threadId, opened) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logError("Could not put a CAD assembly together.", { cause }).pipe(
            Effect.andThen(changeSaved(threadId, opened, { isDrawingBroken: true })),
            // A restart has to know it too, unless it is the disk that fails.
            Effect.andThen(Effect.suspend(() => (opened.saved ? save(opened.saved) : Effect.void))),
            Effect.ignore({ log: true }),
          ),
        ),
        opened.drawing.withPermit,
      ),
  );

  /**
   * Finds every shape, and then puts the robot together, once. Before that, it is put together with the shapes
   * that it most likely still has, where somebody looks at it already.
   */
  const load = Effect.fn("CadAssemblies.load")(function* (
    threadId: ThreadId,
    accountId: OnshapeUserId,
    opened: Opened & { saved: Saved },
    { tabVersions, among }: { readonly tabVersions: TabVersions; readonly among: string | null },
    reads: Reads,
    pending?: PendingShape,
  ) {
    const { assembly } = opened.saved;
    /** The versions are of the tabs in this version of this document, and say nothing about any other. */
    const tabOf = (source: CadShapeSource): TabState | null => {
      const version = follows(source, assembly.ref) ? tabVersions.get(source.elementId) : undefined;
      return version === undefined ? null : { version, among };
    };
    const order = orderOf(assembly);
    const { ask, stop, early } = reads;
    // The file can still be of the assembly before this one.
    opened.drawn = null;
    /** Why a shape never came, and whether none has come since. */
    let silence: OnshapeError | null = null;
    /** Why nothing more is asked for. */
    let ended: OnshapeError | null = null;
    let isSilent = false;

    const change = (next: Partial<Saved>) => changeSaved(threadId, opened, next);
    const setShape = (index: number, shape: Shape) =>
      Effect.suspend(() => change({ shapes: opened.saved.shapes.with(index, shape) }));
    const isWaiting = (index: number) => opened.saved.shapes[index]?.state === "waiting";
    const readShape = Effect.fn("CadAssemblies.readShape")(function* (index: number) {
      const source = assembly.sources[index]!;
      // The display download already running for this exact merge owns just
      // this source. The other tabs can verify their cached shapes meanwhile.
      if (pending?.key === keyOf(source)) yield* pending.ready;
      // A completed answer survives a later stop, even during the disk checks.
      const started = early.get(index);
      if (started) yield* Effect.addFinalizer(() => started.close);
      const read = started
        ? askForShape(threadId, accountId, source, tabOf(source), Fiber.join(started.answer))
        : ask(askForShape(threadId, accountId, source, tabOf(source)));
      const made = yield* read.pipe(
        Effect.catchIf(
          (error) => error._tag !== "LoadStopped",
          (cause) => Effect.succeed(asFailed(cause)),
        ),
        // Also after a refusal, which is an answer.
        Effect.tap(() => Effect.sync(() => (isSilent = false))),
      );
      early.delete(index);
      yield* setShape(index, yield* made.pipe(Effect.catch(asFailed)));
    }, Effect.scoped);
    /** One large part can be too much for Onshape. Two in a row are Onshape itself, or the connection. */
    const goOnOrStop = (index: number) => (stopped: LoadStopped) => {
      const { error } = stopped;
      // It was still being asked for, or waited for its turn, when another one ended it.
      if (ended !== null) return Effect.void;
      // The robot on screen can still have the part, so it stays until all of the next one is here.
      if (error._tag !== "OnshapeUnavailableError" || isSilent || opened.saved.robot !== null) {
        ended = error;
        opened.asksFor = null;
        return Deferred.fail(stop, stopped);
      }
      isSilent = true;
      silence = error;
      return setShape(index, { state: "failed", modelId: null });
    };

    const kept = yield* Effect.forEach(assembly.sources, (source) => knownShape(threadId, source), {
      concurrency: SOURCES_IN_HAND,
    });
    if (kept.some(Boolean))
      yield* change({ shapes: opened.saved.shapes.map((shape, index) => kept[index] ?? shape) });
    // Whoever has an assembly on screen sees the new one at once, if there is something to draw for all of it.
    if (opened.saved.robot !== null && order.some(isWaiting)) {
      for (const index of order.filter(isWaiting)) {
        const source = assembly.sources[index]!;
        if (pending?.key === keyOf(source)) continue;
        const tab = tabOf(source);
        if (tab === null) continue;
        const modelId = yield* likelyShape(threadId, opened, source, tab.version);
        yield* setShape(index, { state: "waiting", modelId });
      }
      if (hasSomethingForAll(opened.saved)) yield* draw(threadId, opened);
    }
    // A missing model file behind an existing record can add earlier misses.
    // Count the answers already in hand before taking more.
    for (const [index, started] of early) {
      if (isWaiting(index)) continue;
      yield* started.close;
      early.delete(index);
    }
    const waiting = order.filter(isWaiting);
    yield* Effect.forEach(
      [
        ...waiting.filter((index) => early.has(index)),
        ...waiting.filter((index) => !early.has(index)),
      ],
      (index) => readShape(index).pipe(Effect.catch(goOnOrStop(index))),
      { concurrency: SOURCES_IN_HAND, discard: true },
    );
    // Not before, because this says that no more will come.
    const stoppedBy = ended ?? silence;
    if (stoppedBy !== null) yield* change({ stoppedBy });
    yield* draw(threadId, opened);
  });

  // Only a panel asks for this. Keep a single read alive across remounts, independent of the model.
  const thumbnailFor = Effect.fnUntraced(function* (
    accountId: OnshapeUserId,
    { documentId, workspaceId, elementId }: CadAssembly["ref"],
  ) {
    const picture = bridge
      .call({
        route: "read",
        method: "GET",
        accountId,
        path: `/thumbnails/d/${documentId}/w/${workspaceId}/e/${elementId}/s/300x300`,
        query: { skipDefaultImage: "true", rejectEmpty: "true" },
        accept: "image/*",
      })
      .pipe(
        Effect.timeout("5 seconds"),
        Effect.map(({ status, bytes }) => {
          if (status !== 200 || !bytes) return null;
          const data = Buffer.from(bytes).toString("base64");
          if (data.startsWith("iVBORw0KGgo")) return `data:image/png;base64,${data}`;
          if (data.startsWith("/9j/")) return `data:image/jpeg;base64,${data}`;
          return null;
        }),
        Effect.orElseSucceed(() => null),
      );
    const once = yield* Effect.cached(Effect.forkIn(picture, scope));
    return Effect.flatMap(once, Fiber.join);
  });

  const readThumbnail: CadAssemblies["Service"]["readThumbnail"] = Effect.fn(
    "CadAssemblies.readThumbnail",
  )(function* ({ threadId, revision }) {
    const opened = yield* find(threadId);
    const { thumbnail, saved } = opened;
    if (!thumbnail || saved?.revision !== revision || saved.robot !== null) return null;
    const picture = yield* thumbnail;
    return opened.thumbnail === thumbnail && opened.saved?.robot === null ? picture : null;
  });

  /** A merged document has a new id. Only its own live references follow it. */
  const afterMerge = Effect.fn("CadAssemblies.afterMerge")(
    function* (threadId: ThreadId, accountId: OnshapeUserId, { source, checked }: CheckedMerge) {
      const { saved, draft } = yield* find(threadId);
      const { base, modelId, unaffected, variableStudios } = checked;
      const { documentId, workspaceId, elementId, microversionId } = source;
      if (
        !saved ||
        !sameJson({ ...base, microversionId }, source) ||
        saved.assembly.ref.documentId !== documentId ||
        saved.assembly.ref.workspaceId !== workspaceId ||
        saved.assembly.ref.microversionId !== base.microversionId
      )
        return null;

      // Index the proven meshes by the immutable merge version. A later Sync at
      // any other version still goes through the ordinary dependency checks.
      let pending: PendingShape | undefined;
      let needsVersions = false;
      for (const [index, from] of saved.assembly.sources.entries()) {
        if (
          from.documentId !== documentId ||
          from.versionId !== null ||
          from.configuration !== "default" ||
          from.microversionId !== base.microversionId
        )
          continue;
        const key = keyOf({ ...from, microversionId });
        const keep = Effect.fnUntraced(
          function* (modelId: string | null) {
            if (!modelId || !(yield* models.keepShape({ threadId, modelId }))) return;
            yield* write(yield* fileOf("shapes", key), yield* encodeKnown({ modelId }));
          },
          Effect.ignore({ log: true }),
        );
        if (from.elementId === elementId && checked.pendingModel) {
          pending = { key, ready: checked.pendingModel.pipe(Effect.flatMap(keep)) };
          continue;
        }
        const shape =
          from.elementId === elementId
            ? modelId
            : unaffected.includes(from.elementId) &&
              saved.shapes[index]?.state === "ready" &&
              saved.shapes[index]?.modelId;
        if (shape) yield* keep(shape);
        else needsVersions = true;
      }
      // Without an exact solution (e.g. Send beat the first drawing), read
      // positions normally. The checked mesh above is still reusable.
      if (
        !draft?.solved ||
        draft.assembly !== saved.assembly ||
        !sameJson(draft.tab, base) ||
        draft.drawing.preview !== checked.microversionId ||
        draft.drawing.draftRevision !== checked.draftRevision ||
        draft.drawing.partModelId !== modelId ||
        !saved.studios ||
        saved.missingSizes
      )
        return { pending, read: null };
      const solved = yield* Fiber.join(draft.solved);
      const sources = solved.sources.map((from) =>
        from.documentId === documentId &&
        from.versionId === null &&
        from.microversionId === checked.microversionId
          ? { ...from, microversionId }
          : from,
      );
      const studios = new Map(saved.studios.map((studio) => [studio.elementId, studio]));
      for (const studio of variableStudios) studios.set(studio.elementId, studio);
      const tab = { ...saved.assembly.ref, microversionId };
      // The merge version alone cannot identify an independent sibling's
      // cached shape. Use the normal per-tab proof for unverified neighbours.
      const tabVersions = needsVersions
        ? yield* readTabs({ bridge, tab, accountId }, microversionId).pipe(
            Effect.map(({ versions }) => versions),
            Effect.orElseSucceed(() => new Map<string, OnshapeMicroversionId>()),
          )
        : new Map<string, OnshapeMicroversionId>();
      return {
        pending,
        draft,
        read: {
          assembly: {
            ...saved.assembly,
            ...solved,
            sources,
            ref: tab,
          },
          askedAt: yield* DateTime.now,
          tabVersions,
          surroundings: null,
          readStudios: Effect.succeed({ studios: [...studios.values()], incomplete: false }),
        },
      };
    },
    Effect.catch((error) =>
      Effect.logWarning("Could not keep the merged CAD drawing.", { error }).pipe(Effect.as(null)),
    ),
  );

  // Look for exact hits alongside the tab list. Start only the first four misses,
  // without pinning or saving anything for a thread until its opening wins.
  const warmShapes = (threadId: ThreadId, accountId: OnshapeUserId, request: Opening) =>
    Effect.fnUntraced(function* (
      found: Pick<CadAssembly, "sources" | "pieces" | "ref">,
      tabs: Effect.Effect<AssemblyTabs>,
    ) {
      const missing = yield* Effect.filter(
        orderOf(found),
        (index) =>
          fileOf("shapes", keyOf(found.sources[index]!)).pipe(
            Effect.flatMap(fs.exists),
            Effect.map((exists) => !exists),
            Effect.orElseSucceed(() => false),
          ),
        { concurrency: SOURCES_IN_HAND },
      );
      if (opening.get(threadId) !== request) return;
      const reads = yield* beginReads;
      request.reads = reads;
      yield* Effect.forEach(
        missing.slice(0, SOURCES_AT_ONCE),
        (index) =>
          Effect.gen(function* () {
            const source = found.sources[index]!;
            if (follows(source, found.ref)) {
              const version = (yield* tabs).versions.get(source.elementId);
              if (version && (yield* fs.exists(yield* tabFile(source, version)))) return;
            }
            // A second opening may have saved the shape while the list was on its way.
            if (yield* fs.exists(yield* fileOf("shapes", keyOf(source)))) return;
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                if (opening.get(threadId) !== request) return;
                reads.early.set(index, yield* reads.begin(accountId, source));
              }),
            );
          }).pipe(Effect.ignore({ log: true })),
        { concurrency: SOURCES_AT_ONCE, discard: true },
      );
    });

  const ahead = yield* PreloadAssembly.make((accountId, found, tabs, canContinue) =>
    Effect.forEach(
      orderOf(found),
      (index) =>
        Effect.gen(function* () {
          if (!canContinue()) return;
          const source = found.sources[index]!;
          if (yield* knownShape(null, source)) return;
          // Leave ambiguous siblings to the normal load. Never pay for extra
          // feature reads to speculate about a tab whose own version is unchanged.
          const own = follows(source, found.ref) ? yield* tabs : null;
          const version = own?.versions.get(source.elementId);
          if (version && (yield* fs.exists(yield* tabFile(source, version)))) return;
          if (!canContinue()) return;
          const among = own?.surroundings ? yield* hashOf(own.surroundings) : null;
          const tab = version ? { version, among } : null;
          yield* askForShape(null, accountId, source, tab).pipe(Effect.flatten);
        }).pipe(Effect.scoped),
      { concurrency: SOURCES_AT_ONCE, discard: true },
    ).pipe(Effect.ignore),
  );

  const start = Effect.fn("CadAssemblies.start")(function* (
    input: CadOpenAssemblyInput,
    request?: Opening,
    merged?: CheckedMerge,
    resume?: ResumeMerge,
  ) {
    const tab = Option.getOrNull(PartStudioReads.parseTabUrl(input.url));
    if (tab === null) return yield* refuse("not-an-assembly");
    const order = ++readNumber;
    const accountId = yield* OnshapeBridge.signedInAccount(bridge);
    if (resume && accountId !== resume.accountId) return;
    const known = merged && (yield* afterMerge(input.threadId, accountId, merged));
    const prepared = request && (yield* ahead.join(accountId, tab));
    if (request && prepared) {
      const reads = yield* beginReads;
      request.reads = { ...reads, close: Effect.andThen(reads.close, prepared.close) };
    }
    const read =
      known?.read ??
      prepared?.read ??
      (yield* readAssembly(
        { bridge, tab, accountId },
        request && warmShapes(input.threadId, accountId, request),
      ));
    if (resume && read.assembly.ref.microversionId !== resume.microversionId) return;
    // Save and tell the caller together even if cancellation crosses the reply.
    yield* threadLock.withLock(
      input.threadId,
      Effect.uninterruptible(
        replaceWith(
          input,
          request,
          order,
          accountId,
          read,
          known?.pending,
          known ? merged : undefined,
          known?.draft,
        ),
      ),
    );
  });
  const stopLoading = Effect.fnUntraced(function* (opened: Opened) {
    if (opened.loading === null) return;
    yield* Fiber.interrupt(opened.loading);
    // A fork interrupted before it starts never installs the size read's finalizer.
    yield* opened.sizesReady.open;
  });
  const replaceWith = Effect.fnUntraced(function* (
    { threadId, url, openingId }: CadOpenAssemblyInput,
    request: Opening | undefined,
    order: number,
    accountId: OnshapeUserId,
    {
      assembly,
      readStudios,
      tabVersions,
      surroundings,
      askedAt,
    }: Effect.Success<ReturnType<typeof readAssembly>>,
    pending?: PendingShape,
    merged?: CheckedMerge,
    checkedDraft?: Opened["draft"],
  ) {
    const opened = yield* find(threadId);
    const tab = placeOf(assembly);
    const { saved: current, lastRead } = opened;
    const sameTab = current !== null && sameJson(placeOf(current.assembly), tab);
    const stale = lastRead !== null && order < lastRead.order && sameJson(lastRead.tab, tab);
    if (request) {
      // A newer Sync of the old tab must not prevent opening a different tab.
      if (opening.get(threadId) !== request || stale) return yield* refuse("no-assembly");
    } else if (!sameTab || stale) return;

    // Sync still reads the list. When the shapes on their way are exactly the ones it needs,
    // keep the work and the visible revision. A newer list still supersedes an older Open.
    if (
      !request &&
      current !== null &&
      opened.asksFor === accountId &&
      !current.isDrawingBroken &&
      !current.missingSizes &&
      !current.shapes.some(({ state }) => state === "failed") &&
      sameJson(current.assembly, assembly) &&
      sameJson(current.tabVersions, Object.fromEntries(tabVersions))
    ) {
      opened.lastRead = { order, tab };
      opened.openingId = undefined;
      yield* changeSaved(threadId, opened, {
        syncedAt: DateTime.formatIso(yield* DateTime.now),
        askedAt: DateTime.formatIso(askedAt),
      });
      // A drawing may still be saving the earlier timestamps.
      return yield* Effect.suspend(() => (opened.saved ? save(opened.saved) : Effect.void)).pipe(
        opened.drawing.withPermit,
      );
    }
    yield* stopLoading(opened);
    const among = surroundings && (yield* hashOf(surroundings));

    const before = opened.saved;

    // Only after a whole robot. One that has shown nothing yet is cancelled by its revision, and one that
    // lacks shapes must be told from the next reading, which can lack others.
    const isUnchanged = before?.robot?.isWhole === true && sameJson(before.assembly, assembly);
    const now = yield* Clock.currentTimeMillis;
    const revision = isUnchanged ? before.revision : Math.max(now, (before?.revision ?? 0) + 1);
    const previous = sameTab ? (before?.robot ?? null) : null;
    // A quit can interrupt the other studios' checks. Keep the exact picture
    // that supplied these positions, never as evidence for measurements.
    const robot =
      previous &&
      checkedDraft &&
      checkedDraft === opened.draft &&
      checkedDraft.robot === previous &&
      !previous.placed.length &&
      !opened.extra.pieces.length
        ? {
            ...previous,
            modelId: checkedDraft.drawing.modelId,
            revision,
            isUnconfirmed: true,
            isWhole: false,
          }
        : previous;
    const saved: Saved = {
      formatVersion: 1,
      threadId,
      url,
      revision,
      syncedAt: DateTime.formatIso(yield* DateTime.now),
      askedAt: DateTime.formatIso(askedAt),
      assembly,
      ...(isUnchanged &&
        before.studios && { studios: before.studios, missingSizes: !!before.missingSizes }),
      tabVersions: Object.fromEntries(tabVersions),
      shapes: assembly.sources.map(() => ({ state: "waiting", modelId: null })),
      robot,
      isDrawingBroken: false,
      stoppedBy: null,
    };
    yield* save(saved);
    const sizesReady = yield* Latch.make();
    const mergedFrom =
      merged &&
      before &&
      sameTab &&
      before.assembly.ref.microversionId === merged.checked.base.microversionId &&
      assembly.ref.microversionId === merged.source.microversionId
        ? {
            revision: before.revision,
            draftRevision: merged.checked.draftRevision,
            base: merged.checked.base,
          }
        : undefined;
    const next = Object.assign(opened, {
      saved,
      sizesReady,
      lastRead: { order, tab, ...(mergedFrom && { mergedFrom }) },
      openingId,
      thumbnail: robot === null ? yield* thumbnailFor(accountId, assembly.ref) : null,
      isLoading: true,
      asksFor: accountId,
      extra: sameTab ? opened.extra : NO_EXTRA,
    });
    // Publish the bounded size read before queuing its disk write behind any drawing in progress.
    // A later sync interrupts both. Only the same assembly can receive the answer.
    const sizes = readStudios.pipe(
      Effect.map(({ studios, incomplete }) => {
        if (opened.saved?.assembly !== assembly) return false;
        if (incomplete && opened.saved.studios && !opened.saved.missingSizes) return false;
        opened.saved = { ...opened.saved, studios, missingSizes: incomplete };
        return true;
      }),
      Effect.ensuring(sizesReady.open),
      Effect.flatMap((updated) =>
        updated
          ? Effect.suspend(() => (opened.saved ? save(opened.saved) : Effect.void)).pipe(
              opened.drawing.withPermit,
              Effect.ignore({ log: true }),
            )
          : Effect.void,
      ),
    );
    const reads = request?.reads ?? (yield* beginReads);
    opened.loading = yield* Effect.all(
      [
        load(threadId, accountId, next, { tabVersions, among }, reads, pending).pipe(
          Effect.tap(() =>
            // A limited opening with a drawing is also the user's robot.
            // "Load the rest" continues it through Sync, even after a restart.
            opened.saved?.assembly === assembly && opened.saved.robot?.revision === saved.revision
              ? ahead.remember(order, threadId, accountId, assembly.ref, request !== undefined)
              : Effect.void,
          ),
        ),
        sizes,
      ],
      { concurrency: 2, discard: true },
    ).pipe(
      // Install cleanup before handing off the early reads, but still give an
      // immediate cancellation a chance to stop the size request.
      (work) => Effect.andThen(Effect.yieldNow, work),
      Effect.ensuring(
        Effect.suspend(() => {
          opened.isLoading = false;
          opened.asksFor = null;
          opened.thumbnail = null;
          return announce(threadId);
        }),
      ),
      Effect.ensuring(reads.close),
      Effect.interruptible,
      Effect.forkIn(scope, { startImmediately: true }),
    );
    if (request) delete request.reads;
    yield* announce(threadId);
    request?.onSaved?.(saved.revision);
  });

  const open: CadAssemblies["Service"]["open"] = (input, onSaved) => {
    const { threadId, openingId } = input;
    return Effect.acquireUseRelease(
      threadLock.withLock(
        threadId,
        Effect.gen(function* () {
          const request: Opening = { openingId, onSaved };
          const previous = opening.get(threadId);
          opening.set(threadId, request);
          if (previous?.reads) yield* previous.reads.close;
          return request;
        }),
      ),
      (request) => start(input, request),
      (request) =>
        Effect.suspend(() => {
          if (opening.get(threadId) === request) opening.delete(threadId);
          return request.reads?.close ?? Effect.void;
        }),
    );
  };

  const sync: CadAssemblies["Service"]["sync"] = ({ threadId, seen, merged, resume }) =>
    find(threadId).pipe(
      Effect.flatMap(({ saved }) => {
        if (!saved) return resume ? Effect.void : Effect.fail(refuse("no-assembly"));
        if (resume) {
          const { base, microversionId } = resume;
          const { ref, sources } = saved.assembly;
          const waiting =
            ref.microversionId === microversionId &&
            (isMissingShapes(saved) || saved.robot?.isUnconfirmed || saved.isDrawingBroken);
          if (
            ref.documentId !== base.documentId ||
            ref.workspaceId !== base.workspaceId ||
            (ref.microversionId !== base.microversionId && !waiting) ||
            !sources.some((from) => follows(from, ref) && from.elementId === base.elementId)
          )
            return Effect.void;
        }
        if (seen !== undefined && seen !== saved.revision) return Effect.void;
        return start({ threadId, url: saved.url }, undefined, merged, resume);
      }),
      (effect) => syncing.withLock(threadId, effect),
    );

  const cancel: CadAssemblies["Service"]["cancel"] = Effect.fn("CadAssemblies.cancel")(
    function* (input) {
      const { threadId } = input;
      const opened = yield* find(threadId);
      const pending = opening.get(threadId);
      if ("openingId" in input && pending?.openingId === input.openingId) {
        opening.delete(threadId);
        if (pending?.reads) yield* pending.reads.close;
      }
      // Another one can have been opened since the click, or the last shape have come.
      if (opened.saved?.robot !== null) return;
      if (
        "revision" in input
          ? opened.saved.revision !== input.revision
          : opened.openingId !== input.openingId
      )
        return;
      // First, so that nobody hears of an assembly that is no longer read and still there.
      Object.assign(opened, { saved: null, extra: NO_EXTRA, expected: null });
      yield* announce(threadId);
      yield* stopLoading(opened);
      yield* models.dropAssembly({ threadId }).pipe(Effect.ignore({ log: true }));
      yield* fileOf("threads", threadId).pipe(
        Effect.flatMap((filePath) => fs.remove(filePath, { force: true })),
        Effect.catch(storageFailed),
      );
    },
    Effect.uninterruptible,
    (effect, { threadId }) => threadLock.withLock(threadId, effect),
  );

  const read: CadAssemblies["Service"]["read"] = Effect.fn("CadAssemblies.read")(function* ({
    threadId,
    waitForSizes,
    forDrawing,
  }) {
    const opened = yield* find(threadId);
    if (waitForSizes && opened.saved && (!opened.saved.studios || opened.saved.missingSizes))
      yield* opened.sizesReady.await;
    const { saved } = opened;
    if (saved === null) return yield* refuse("no-assembly");
    const drawing =
      forDrawing &&
      !opened.extra.pieces.length &&
      !saved.isDrawingBroken &&
      !saved.robot?.placed.length
        ? saved.robot
        : null;
    return {
      revision: saved.revision,
      ...(drawing && {
        readyShapes: saved.shapes.map((s) => (s.state === "ready" ? s.modelId : null)),
      }),
      ...(drawing &&
        !opened.isLoading &&
        drawing.isWhole &&
        !drawing.isUnconfirmed &&
        drawing.revision === saved.revision &&
        !drawing.missing.length &&
        saved.shapes.every((s) => s.state === "ready" && s.modelId) && {
          original: { robot: drawing.modelId, shapes: saved.shapes.map((s) => s.modelId!) },
        }),
      ...(waitForSizes &&
        opened.lastRead?.mergedFrom && { mergedFrom: opened.lastRead.mergedFrom }),
      ...((!saved.studios || saved.missingSizes) && {
        sizes: opened.sizesReady.isOpen() ? ("incomplete" as const) : ("loading" as const),
      }),
      assembly: saved.assembly,
      ...(saved.studios && { studios: saved.studios }),
    };
  });

  const readFrom: CadAssemblies["Service"]["readFrom"] = Effect.fn("CadAssemblies.readFrom")(
    function* ({ threadId }) {
      const { saved } = yield* find(threadId);
      if (saved === null) return null;
      const { assembly, revision, syncedAt, askedAt = syncedAt, tabVersions = {} } = saved;
      const tabs = new Map(
        assembly.sources.flatMap(({ documentId, versionId, elementId }) =>
          documentId === assembly.ref.documentId && versionId === null
            ? [[elementId, tabVersions[elementId] ?? null] as const]
            : [],
        ),
      );
      return { ref: assembly.ref, revision, askedAt, tabs };
    },
  );

  const studioFor: CadAssemblies["Service"]["studioFor"] = Effect.fn("CadAssemblies.studioFor")(
    function* ({ threadId, on, tried }) {
      const { saved } = yield* find(threadId);
      if (saved === null) return yield* refuse("no-assembly");
      const { ref, sources, pieces } = saved.assembly;
      if (!sameJson(placeOf(saved.assembly), on)) return yield* refuse("places-changed");
      const kinds = new Map<OnshapeElementId, Set<string>>();
      for (const { shape } of pieces) {
        const source = shape && sources[shape.source];
        if (!source || source.documentId !== ref.documentId || source.versionId !== null) continue;
        const known = kinds.get(source.elementId) ?? new Set();
        kinds.set(source.elementId, known.add(shape.partId));
      }
      for (const id of tried) kinds.delete(id);
      const [own] = [...kinds].toSorted(([, a], [, b]) => a.size - b.size);
      if (own !== undefined) return own[0];
      // As they are now: the user may just have added one because none was there.
      const accountId = yield* OnshapeBridge.signedInAccount(bridge);
      const { microversion } = PartStudioReads.make(bridge, ref, accountId);
      const { tabs } = yield* readTabs({ bridge, tab: ref, accountId }, yield* microversion);
      const isLeft = ({ id, elementType }: (typeof tabs)[number]) =>
        elementType === "PARTSTUDIO" && !tried.some((one) => one === id);
      const other = tabs.find(isLeft);
      return other === undefined ? null : OnshapeElementId.make(other.id);
    },
  );

  const learnTabVersions: CadAssemblies["Service"]["learnTabVersions"] = Effect.fn(
    "CadAssemblies.learnTabVersions",
  )(function* ({ threadId }) {
    const opened = yield* find(threadId);
    if (opened.saved === null) return;
    const { ref } = opened.saved.assembly;
    const accountId = yield* OnshapeBridge.signedInAccount(bridge);
    const { versions } = yield* readTabs({ bridge, tab: ref, accountId }, ref.microversionId);
    // Another state of it, or another robot, can be here by now. The next change to it is saved with them.
    if (opened.saved !== null && sameJson(opened.saved.assembly.ref, ref))
      opened.saved = { ...opened.saved, tabVersions: Object.fromEntries(versions) };
  });

  const drawWith: CadAssemblies["Service"]["drawWith"] = Effect.fn("CadAssemblies.drawWith")(
    function* ({ threadId, on, extra }) {
      const opened = yield* find(threadId);
      const { saved } = opened;
      if (saved === null) return yield* refuse("no-assembly");
      if (!sameJson(placeOf(saved.assembly), on)) return yield* refuse("places-changed");
      opened.extra = extra;
      // After a failure also without any, because the last file may not be noted yet.
      if (extra.pieces.length > 0 || saved.robot?.placed.length || saved.isDrawingBroken)
        yield* draw(threadId, opened);
    },
    // Or it could end after another assembly was opened, and be taken for that one.
    (effect, { threadId }) => threadLock.withLock(threadId, effect),
  );

  const shapeOf: CadAssemblies["Service"]["shapeOf"] = Effect.fn("CadAssemblies.shapeOf")(
    function* ({ threadId, source }) {
      const { saved } = yield* find(threadId);
      const { elementId, configuration, versionId } = source;
      const now = saved?.assembly.sources.findIndex(
        (one) =>
          versionId === null &&
          one.versionId === null &&
          one.elementId === elementId &&
          one.configuration === configuration,
      );
      const current = saved?.shapes[now ?? -1];
      // Known to be without a shape by now, it must not get back the one from before.
      return current && current.state !== "waiting"
        ? current.modelId
        : ((yield* knownShape(threadId, source))?.modelId ?? null);
    },
  );

  const loadShape: CadAssemblies["Service"]["loadShape"] = Effect.fn("CadAssemblies.loadShape")(
    function* ({ threadId, accountId, source, partId }) {
      const { modelId } = yield* askForShape(threadId, accountId, source, null).pipe(
        Effect.flatten,
        Effect.scoped,
        Effect.catchTags({
          LoadStopped: ({ error }) => Effect.fail(error),
          SchemaError: storageFailed,
        }),
      );
      if (modelId === null) return false;
      const { parts } = yield* readModelHeader(cadModelPath(path, stateDir, modelId)).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.catch(storageFailed),
      );
      if (!parts.some((part) => part.partId === partId)) {
        return false;
      }
      // Gone already only if the disk is full of others.
      if (!(yield* models.pinShape({ threadId, modelId }))) return yield* refuse("no-model");
      return true;
    },
  );

  const readModel: CadAssemblies["Service"]["readModel"] = Effect.fn("CadAssemblies.readModel")(
    function* ({ threadId, draftModelId }) {
      const opened = yield* find(threadId);
      // The store can still have the file of the assembly before this one.
      if (!opened.saved?.robot) return yield* refuse("no-model");
      if (draftModelId !== undefined) return yield* models.readAssembly({ threadId, draftModelId });
      return yield* Effect.suspend(() =>
        opened.saved?.robot
          ? readRobot(threadId, opened.saved.robot)
          : Effect.fail(refuse("no-model")),
      ).pipe(
        Effect.filterOrFail(
          ({ modelId }) => modelId === opened.saved?.robot?.modelId,
          () => refuse("no-model"),
        ),
        // The store has a new one a moment before the status says so.
        Effect.retry(MOMENT),
      );
    },
  );

  const readStatus = (threadId: ThreadId) =>
    find(threadId).pipe(
      Effect.map(({ saved, isLoading }): CadAssemblyStatus | null => {
        if (saved === null) return null;
        const { url, revision, syncedAt, assembly, robot, isDrawingBroken, stoppedBy } = saved;
        const { name, ref } = assembly;
        const shapes = saved.shapes.map(({ state }) => state);
        const progress = { isLoading, shapes, robot, isDrawingBroken, stoppedBy };
        return { url, name, ref, revision, syncedAt, ...progress };
      }),
    );
  const status: CadAssemblies["Service"]["status"] = ({ threadId }) =>
    Stream.unwrap(
      PubSub.subscribe(changes).pipe(
        Effect.map((announced) =>
          Stream.make(threadId).pipe(
            Stream.concat(
              Stream.fromSubscription(announced).pipe(
                Stream.filter((changed) => changed === threadId),
              ),
            ),
            Stream.mapEffect(readStatus),
            Stream.changesWith<CadAssemblyStatus | null>(sameJson),
          ),
        ),
      ),
    );

  return CadAssemblies.of({
    preload: ahead.preload,
    open,
    sync,
    cancel,
    read,
    readFrom,
    learnTabVersions,
    studioFor,
    drawWith,
    drawDraft,
    holdDrawing,
    keepSentDrawing,
    readDraftDrawing,
    shapeOf,
    loadShape,
    expectShape,
    readThumbnail,
    readModel,
    status,
  });
});

export const layer = Layer.effect(CadAssemblies, make).pipe(Layer.provide(geometryCalls));
