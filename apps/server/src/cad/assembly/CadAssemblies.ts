import {
  CadAssembly,
  type CadAssemblyModelFile,
  CadAssemblyStatus,
  type CadError,
  type CadLocalError,
  CadRequestError,
  type CadShapeSource,
  CadShapeState,
  IsoDateTime,
  NonNegativeInt,
  OnshapeError,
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
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { sameJson } from "../mirror/featureList.ts";
import { parseTabUrl } from "../mirror/PartStudioReads.ts";
import * as CadModels from "../models/CadModels.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import { readGeometry } from "../readGeometry.ts";
import { keyOf, readAssembly } from "./readAssembly.ts";

/** More would only wait for each other, and leave the user's own calls waiting too. */
const SOURCES_AT_ONCE = 3;
/** For a call that Onshape never answered. Reading is safe to repeat. */
const REPEATS = { times: 2, schedule: Schedule.spaced("2 seconds") };
/** Far longer than the store takes to write a thread's record. */
const MOMENT = { times: 20, schedule: Schedule.spaced("50 millis") };

/**
 * The assembly each thread has open, for looking at. It never changes Onshape, and leaves the thread's open
 * part alone. Reads Onshape only when asked to open or sync, then goes on until every shape is here.
 */
export class CadAssemblies extends Context.Service<
  CadAssemblies,
  {
    /** Replaces the thread's assembly. Ends once the pieces are known. Their shapes follow. */
    readonly open: (
      input: CadThreadInput & { readonly url: string },
    ) => Effect.Effect<void, CadError>;
    /** Reads it again as it is in the workspace now, and every shape that is not here yet. */
    readonly sync: (input: CadThreadInput) => Effect.Effect<void, CadError>;
    /** Fails with `no-assembly` when there is none. */
    readonly read: (
      input: CadThreadInput,
    ) => Effect.Effect<
      { readonly revision: number; readonly assembly: CadAssembly },
      CadLocalError
    >;
    /**
     * Draws these pieces too from now on, until the server restarts or they are replaced. They are none of
     * the assembly's own, so `read` never has them, and `CadAssemblyStatus.robot` says which of them are in
     * its file. Makes a new file when others come or go, or have another shape, and not when one only moves.
     * While a sync still shows the assembly from before, they follow with the new one.
     */
    readonly drawWith: (
      input: CadThreadInput & { readonly extra: ExtraPieces },
    ) => Effect.Effect<void, CadLocalError>;
    /** The file of `CadAssemblyStatus.robot`. Fails with `no-model` when that is null. */
    readonly readModel: (
      input: CadThreadInput,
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

const Saved = Schema.Struct({
  formatVersion: Schema.Literal(1),
  threadId: ThreadId,
  url: Schema.String,
  revision: NonNegativeInt,
  syncedAt: IsoDateTime,
  assembly: CadAssembly,
  /** By source. Only one that is `ready` has a file. */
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

/** What one read is for. Two of the same content are equal. */
class Reading extends Data.Class<{
  readonly accountId: OnshapeUserId;
  readonly source: CadShapeSource;
}> {}

interface Opened {
  saved: Saved | null;
  extra: ExtraPieces;
  readonly drawing: Semaphore.Semaphore;
  /** What the file on disk was put together from, null when that is not known. */
  drawn: unknown;
  isLoading: boolean;
  loading: Fiber.Fiber<void> | null;
}

/** Ends a whole load, unlike one shape that Onshape refuses. */
class LoadStopped extends Schema.TaggedError<LoadStopped>()("LoadStopped", {
  error: OnshapeError,
}) {}

/**
 * The user's own first, because those are what they work on. Then those with few copies: a robot has one
 * frame and hundreds of bolts, and the frame is what makes it look like one.
 */
const orderOf = ({ ref, sources, pieces }: CadAssembly) => {
  const uses = sources.map(() => 0);
  for (const { shape } of pieces) if (shape) uses[shape.source]! += 1;
  const isOwn = ({ documentId, versionId }: CadShapeSource) =>
    documentId === ref.documentId && versionId === null;
  return sources
    .map((source, index) => ({ index, rank: isOwn(source) ? 0 : 1, uses: uses[index]! }))
    .toSorted((a, b) => a.rank - b.rank || a.uses - b.uses)
    .map(({ index }) => index);
};

const refuse = (reason: CadRequestError["reason"]) => new CadRequestError({ reason });

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const bridge = yield* OnshapeBridge.OnshapeBridge;
  const models = yield* CadModels.CadShapes;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const scope = yield* Effect.scope;
  /** Held for a whole open or sync, so that only one at a time decides what is loaded. */
  const threadLock = yield* KeyedLock.make<ThreadId>();
  /** Two threads that need the same source keep it one after the other. */
  const sourceLock = yield* KeyedLock.make<string>();
  const readLock = yield* KeyedLock.make<ThreadId>();
  const changes = yield* PubSub.unbounded<ThreadId>();
  const threads = new Map<ThreadId, Opened>();

  const announce = (threadId: ThreadId) => PubSub.publish(changes, threadId);
  // Hashed, because ids can hold characters that file names cannot.
  const fileOf = (folder: "threads" | "shapes", id: string) =>
    digest
      .digestHex(Digest.sha256, new TextEncoder().encode(id))
      .pipe(Effect.map((hash) => path.join(stateDir, "cad-assemblies", folder, `${hash}.json`)));
  const write = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  const storageFailed = (cause: unknown) =>
    Effect.logError("Could not keep a CAD assembly.", { cause }).pipe(
      Effect.andThen(Effect.fail(refuse("storage-failed"))),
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
    const { modelId } = yield* models
      .readAssembly({ threadId })
      .pipe(Effect.orElseSucceed(() => ({ modelId: null })));
    return modelId === saved.robot.modelId ? saved : { ...saved, robot: null };
  });
  /** What the thread has open now. Its file is read once, and is only as new as the last robot. */
  const find = Effect.fnUntraced(
    function* (threadId: ThreadId) {
      const known = threads.get(threadId);
      if (known) return known;
      const saved = yield* restore(threadId);
      const opened: Opened = {
        saved,
        extra: NO_EXTRA,
        drawing: yield* Semaphore.make(1),
        drawn: null,
        isLoading: false,
        loading: null,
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
    function* (threadId: ThreadId, source: CadShapeSource) {
      const filePath = yield* fileOf("shapes", keyOf(source));
      if (!(yield* fs.exists(filePath))) return null;
      const { modelId } = yield* fs.readFileString(filePath).pipe(Effect.flatMap(decodeKnown));
      const isHere = yield* models.keepShape({ threadId, modelId });
      return isHere ? ({ state: "ready", modelId } satisfies Shape) : null;
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not look for a kept CAD shape.", { cause }).pipe(Effect.as(null)),
    ),
  );

  /** Onshape's answers for one source, shared by everybody who waits for them, for as long as somebody does. */
  const readings = yield* RcMap.make({
    lookup: Effect.fnUntraced(function* (key: Reading) {
      const ended: Array<OnshapeError> = [];
      const persistent: OnshapeBridge.OnshapeBridge["Service"] = {
        ...bridge,
        call: (call) =>
          bridge.call(call).pipe(
            Effect.retry({ ...REPEATS, while: ({ _tag }) => _tag === "OnshapeUnavailableError" }),
            Effect.tapError((error) =>
              Effect.sync(() => {
                if (error._tag !== "OnshapeTooLargeError") ended.push(error);
              }),
            ),
          ),
      };
      const geometry = yield* Effect.result(readGeometry({ bridge: persistent, ...key }));
      // Also when only the parts list is missing, or its shape would be kept without colors for ever.
      const [error] = ended;
      if (error !== undefined) return yield* new LoadStopped({ error });
      return yield* Effect.fromResult(geometry);
    }),
  });

  /** One shape, from before or from Onshape. Fails only with what ends the whole load. */
  const findShape = Effect.fn("CadAssemblies.findShape")(
    function* (threadId: ThreadId, accountId: OnshapeUserId, source: CadShapeSource) {
      // Another thread may have it by now: this one waited for its turn.
      const kept = yield* knownShape(threadId, source);
      if (kept !== null) return kept;
      const geometry = yield* RcMap.get(readings, new Reading({ accountId, source }));
      if (geometry === null) return { state: "empty", modelId: null } satisfies Shape;
      return yield* Effect.gen(function* () {
        const known = yield* knownShape(threadId, source);
        if (known !== null) return known;
        const modelId = yield* models.saveShape({ threadId, ...geometry });
        if (modelId === null) return { state: "empty", modelId } satisfies Shape;
        const filePath = yield* fileOf("shapes", keyOf(source));
        yield* write(filePath, yield* encodeKnown({ modelId })).pipe(Effect.ignore({ log: true }));
        return { state: "ready", modelId } satisfies Shape;
      }).pipe((effect) => sourceLock.withLock(keyOf(source), effect));
    },
    Effect.scoped,
    Effect.catchIf(
      (error) => error._tag !== "LoadStopped",
      (cause) =>
        Effect.logWarning("Could not read a shape of a CAD assembly.", { cause }).pipe(
          Effect.as<Shape>({ state: "failed", modelId: null }),
        ),
    ),
  );

  const changeSaved = (threadId: ThreadId, opened: Opened, next: Partial<Saved>) =>
    Effect.sync(() => {
      if (opened.saved !== null) opened.saved = { ...opened.saved, ...next };
    }).pipe(Effect.andThen(announce(threadId)));

  /** Puts together what is here now. One at a time, and each draws the newest state. */
  const draw = Effect.fn("CadAssemblies.draw")(
    function* (threadId: ThreadId, opened: Opened) {
      const { saved } = opened;
      if (saved === null) return;
      const { assembly, revision, robot } = saved;
      const own = saved.shapes.map(({ modelId }) => modelId);
      const isWhole = saved.shapes.every(({ state }) => state !== "waiting");
      const { pieces, shapes: wanted } = opened.extra;
      const wantedNow = [revision, own, wanted, pieces.map(({ path, shape }) => [path, shape])];
      if (opened.drawn !== null && sameJson(opened.drawn, wantedNow)) {
        // The last sources can have had nothing to draw.
        return isWhole && robot !== null
          ? yield* changeSaved(threadId, opened, { robot: { ...robot, isWhole } })
          : undefined;
      }
      const extra = yield* Effect.forEach(wanted, (modelId) =>
        Effect.map(models.keepShape({ threadId, modelId }), (isHere) => (isHere ? modelId : null)),
      );
      yield* models.saveAssembly({
        threadId,
        pieces: [
          ...assembly.pieces,
          ...pieces.map((piece) => ({
            ...piece,
            shape: piece.shape && { ...piece.shape, source: own.length + piece.shape.source },
          })),
        ],
        shapes: [...own, ...extra],
        movable: pieces.map(({ path }) => pieceId(path)),
        whenSaved: ({ modelId, missing, own }) => {
          opened.drawn = wantedNow;
          const placed = Object.entries(own).map(([placedId, own]) => ({ placedId, own }));
          const robot = modelId && { modelId, revision, missing, isWhole, placed };
          return changeSaved(threadId, opened, { robot: robot || null, isDrawingBroken: false });
        },
      });
      yield* save(opened.saved ?? saved);
    },
    (effect, threadId, opened) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logError("Could not put a CAD assembly together.", { cause }).pipe(
            Effect.andThen(changeSaved(threadId, opened, { isDrawingBroken: true })),
          ),
        ),
        opened.drawing.withPermit,
      ),
  );

  /** Finds every shape, and puts the robot together from what is here now and then. */
  const load = Effect.fn("CadAssemblies.load")(function* (
    threadId: ThreadId,
    accountId: OnshapeUserId,
    opened: Opened & { saved: Saved },
  ) {
    const { assembly, revision, robot: before } = opened.saved;
    /** The robot there is stays on screen until there is a whole new one, unless it is still growing. */
    const keepsRobot = before !== null && (before.isWhole || before.revision !== revision);
    const order = orderOf(assembly);
    // The file can still be of the assembly before this one.
    opened.drawn = null;
    let doneAtLast = 0;

    const change = (next: Partial<Saved>) => changeSaved(threadId, opened, next);
    const setShape = (index: number, shape: Shape) =>
      Effect.suspend(() => change({ shapes: opened.saved.shapes.with(index, shape) }));
    const isWaiting = (index: number) => opened.saved.shapes[index]?.state === "waiting";

    /** A large robot is a large file, so there is a new one only when twice as much is here. */
    const drawIfWorthIt = Effect.suspend(() => {
      const done = opened.saved.shapes.filter(({ state }) => state !== "waiting").length;
      if (keepsRobot || done === 0 || done < 2 * doneAtLast) return Effect.void;
      doneAtLast = done;
      return draw(threadId, opened);
    });

    for (const index of order) {
      const known = yield* knownShape(threadId, assembly.sources[index]!);
      if (known !== null) yield* setShape(index, known);
    }
    yield* drawIfWorthIt;
    yield* Effect.forEach(
      order.filter(isWaiting),
      (index) =>
        findShape(threadId, accountId, assembly.sources[index]!).pipe(
          Effect.flatMap((shape) => setShape(index, shape)),
          Effect.andThen(drawIfWorthIt),
        ),
      { concurrency: SOURCES_AT_ONCE, discard: true },
    ).pipe(Effect.catch(({ error }) => change({ stoppedBy: error })));
    if (!keepsRobot || !order.some(isWaiting)) yield* draw(threadId, opened);
    yield* save(opened.saved).pipe(Effect.ignore);
  });

  const start = Effect.fn("CadAssemblies.start")(function* (threadId: ThreadId, url: string) {
    const tab = Option.getOrNull(parseTabUrl(url));
    if (tab === null) return yield* refuse("not-an-assembly");
    const accountId = yield* OnshapeBridge.signedInAccount(bridge);
    const assembly = yield* readAssembly({ bridge, tab, accountId });
    const opened = yield* find(threadId);
    if (opened.loading !== null) yield* Fiber.interrupt(opened.loading);

    const before = opened.saved;
    const { microversionId: _now, ...place } = assembly.ref;
    const { microversionId: _before, ...placeBefore } = before?.assembly.ref ?? {};
    const isUnchanged = before !== null && sameJson(before.assembly, assembly);
    const isSamePlace = before !== null && sameJson(place, placeBefore);
    const robot = isSamePlace ? before.robot : null;
    const now = yield* Clock.currentTimeMillis;
    const saved: Saved = {
      formatVersion: 1,
      threadId,
      url,
      revision: isUnchanged ? before.revision : Math.max(now, (before?.revision ?? 0) + 1),
      syncedAt: DateTime.formatIso(yield* DateTime.now),
      assembly,
      shapes: assembly.sources.map(() => ({ state: "waiting", modelId: null })),
      robot,
      isDrawingBroken: false,
      stoppedBy: null,
    };
    yield* save(saved);
    const next = Object.assign(opened, {
      saved,
      isLoading: true,
      extra: isSamePlace ? opened.extra : NO_EXTRA,
    });
    opened.loading = yield* load(threadId, accountId, next).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          opened.isLoading = false;
          return announce(threadId);
        }),
      ),
      Effect.forkIn(scope),
    );
    yield* announce(threadId);
  });

  const open: CadAssemblies["Service"]["open"] = ({ threadId, url }) =>
    threadLock.withLock(threadId, start(threadId, url));

  const sync: CadAssemblies["Service"]["sync"] = ({ threadId }) =>
    find(threadId).pipe(
      Effect.flatMap(({ saved }) =>
        saved === null ? Effect.fail(refuse("no-assembly")) : start(threadId, saved.url),
      ),
      (effect) => threadLock.withLock(threadId, effect),
    );

  const read: CadAssemblies["Service"]["read"] = Effect.fn("CadAssemblies.read")(function* ({
    threadId,
  }) {
    const { saved } = yield* find(threadId);
    if (saved === null) return yield* refuse("no-assembly");
    return { revision: saved.revision, assembly: saved.assembly };
  });

  const drawWith: CadAssemblies["Service"]["drawWith"] = Effect.fn("CadAssemblies.drawWith")(
    function* ({ threadId, extra }) {
      const opened = yield* find(threadId);
      const { saved } = opened;
      if (saved === null) return yield* refuse("no-assembly");
      opened.extra = extra;
      const { robot, revision } = saved;
      const isEmpty = extra.pieces.length === 0 && !robot?.placed.length;
      // The robot from before a sync stays until the new one is whole, and a load draws its first parts itself.
      const isLater = robot === null ? opened.isLoading : robot.revision !== revision;
      if (!isEmpty && !isLater) yield* draw(threadId, opened);
    },
    // Or it could end after another assembly was opened, and be taken for that one.
    (effect, { threadId }) => threadLock.withLock(threadId, effect),
  );

  const readModel: CadAssemblies["Service"]["readModel"] = Effect.fn("CadAssemblies.readModel")(
    function* ({ threadId }) {
      const opened = yield* find(threadId);
      // The store can still have the file of the assembly before this one.
      if (!opened.saved?.robot) return yield* refuse("no-model");
      return yield* models.readAssembly({ threadId }).pipe(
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

  return CadAssemblies.of({ open, sync, read, drawWith, readModel, status });
});

export const layer = Layer.effect(CadAssemblies, make);
