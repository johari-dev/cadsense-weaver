import {
  CadAssembly,
  type CadAssemblyStatus,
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
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { pieceId } from "@t3tools/shared/cadAssembly";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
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
    readonly close: (input: CadThreadInput) => Effect.Effect<void, CadLocalError>;
    /** Fails with `no-assembly` when there is none. */
    readonly read: (
      input: CadThreadInput,
    ) => Effect.Effect<
      { readonly revision: number; readonly assembly: CadAssembly },
      CadLocalError
    >;
    readonly status: (
      input: CadThreadInput,
    ) => Stream.Stream<CadAssemblyStatus | null, CadLocalError>;
  }
>()("t3/cad/assembly/CadAssemblies") {}

const Saved = Schema.Struct({
  formatVersion: Schema.Literal(1),
  threadId: ThreadId,
  url: Schema.String,
  revision: NonNegativeInt,
  syncedAt: IsoDateTime,
  assembly: CadAssembly,
  /** By source. While one is `waiting`, `modelId` is the shape it had before the sync, if any. */
  shapes: Schema.Array(
    Schema.Struct({ state: CadShapeState, modelId: Schema.NullOr(Schema.String) }),
  ),
  robot: Schema.NullOr(
    Schema.Struct({ modelId: Schema.String, missing: Schema.Array(Schema.String) }),
  ),
  isDrawingBroken: Schema.Boolean,
  stoppedBy: Schema.NullOr(OnshapeError),
});
type Saved = typeof Saved.Type;
type Shape = Saved["shapes"][number];
const WAITING: Shape = { state: "waiting", modelId: null };

const SavedJson = Schema.fromJsonString(Saved);
const decodeSaved = Schema.decodeUnknownEffect(SavedJson);
const encodeSaved = Schema.encodeEffect(SavedJson);
/** Which model file a source was drawn as, for every thread. */
const KnownShape = Schema.fromJsonString(Schema.Struct({ modelId: Schema.String }));
const decodeKnown = Schema.decodeUnknownEffect(KnownShape);
const encodeKnown = Schema.encodeEffect(KnownShape);

interface Opened {
  saved: Saved | null;
  isLoading: boolean;
  loading: Fiber.Fiber<void> | null;
}

/** The same Part Studio in the same configuration, at whatever version. */
const studioOf = ({ documentId, elementId, configuration }: CadShapeSource) =>
  [documentId, elementId, configuration].join(" ");

/** The user's own first, because those are what they work on, then what most pieces need. */
const orderOf = ({ ref, sources, pieces }: CadAssembly) => {
  const uses = sources.map(() => 0);
  for (const { shape } of pieces) if (shape) uses[shape.source]! += 1;
  const isOwn = ({ documentId, versionId }: CadShapeSource) =>
    documentId === ref.documentId && versionId === null;
  return sources
    .map((source, index) => ({ index, rank: isOwn(source) ? 0 : 1, uses: uses[index]! }))
    .toSorted((a, b) => a.rank - b.rank || b.uses - a.uses)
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
  /** Held for a whole open, sync or close, so that only one at a time decides what is loaded. */
  const threadLock = yield* KeyedLock.make<ThreadId>();
  /** Two threads that need the same source wait for one read of it. */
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

  /** What the thread has open. The file is read once, and is only as new as the last robot. */
  const find = Effect.fnUntraced(
    function* (threadId: ThreadId) {
      const known = threads.get(threadId);
      if (known) return known;
      const filePath = yield* fileOf("threads", threadId);
      const saved = (yield* fs.exists(filePath))
        ? yield* fs.readFileString(filePath).pipe(Effect.flatMap(decodeSaved))
        : null;
      const opened: Opened = { saved, isLoading: false, loading: null };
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

  /** Reads every shape that is waiting, and puts the robot together from what is here now and then. */
  const load = Effect.fn("CadAssemblies.load")(function* (
    threadId: ThreadId,
    accountId: OnshapeUserId,
    opened: Opened & { saved: Saved },
  ) {
    const { assembly } = opened.saved;
    const drawing = yield* Semaphore.make(1);
    let lastDrawn: ReadonlyArray<string | null> | null = null;
    let doneAtLast = 0;
    /** What ends it all, unlike a single shape that Onshape refuses. */
    let stoppedBy: OnshapeError | null = null;
    const persistent: OnshapeBridge.OnshapeBridge["Service"] = {
      ...bridge,
      call: (call) =>
        bridge.call(call).pipe(
          Effect.retry({ ...REPEATS, while: ({ _tag }) => _tag === "OnshapeUnavailableError" }),
          Effect.tapError((error) =>
            Effect.sync(() => {
              if (error._tag !== "OnshapeTooLargeError") stoppedBy ??= error;
            }),
          ),
        ),
    };

    const change = (next: Partial<Saved>) =>
      Effect.sync(() => {
        opened.saved = { ...opened.saved, ...next };
      }).pipe(Effect.andThen(announce(threadId)));
    const setShape = (index: number, shape: Shape) =>
      Effect.suspend(() => change({ shapes: opened.saved.shapes.with(index, shape) }));

    const draw = drawing.withPermit(
      Effect.gen(function* () {
        const { shapes } = opened.saved;
        const modelIds = shapes.map(({ modelId }) => modelId);
        if (lastDrawn !== null && sameJson(lastDrawn, modelIds)) return;
        lastDrawn = modelIds;
        const { pieces } = assembly;
        const answer = yield* models.saveAssembly({ threadId, pieces, shapes: modelIds });
        // A shape from before the sync does not say what the new one lacks.
        const isReady = new Set(
          pieces.flatMap(({ path: at, shape }) =>
            shape && shapes[shape.source]?.state === "ready" ? pieceId(at) : [],
          ),
        );
        const missing = answer.missing.filter((id) => isReady.has(id));
        yield* change({
          robot: answer.modelId === null ? null : { modelId: answer.modelId, missing },
          isDrawingBroken: false,
        });
        yield* save(opened.saved);
      }).pipe(
        Effect.catch((cause) =>
          Effect.logError("Could not put a CAD assembly together.", { cause }).pipe(
            Effect.andThen(change({ isDrawingBroken: true })),
          ),
        ),
      ),
    );
    /** A large robot is a large file, so there is a new one only when twice as much is here. */
    const drawIfWorthIt = Effect.suspend(() => {
      const done = opened.saved.shapes.filter(({ state }) => state !== "waiting").length;
      if (done < 2 * doneAtLast) return Effect.void;
      doneAtLast = Math.max(done, 1);
      return draw;
    });

    const readShape = Effect.fnUntraced(
      function* (source: CadShapeSource) {
        const known = yield* knownShape(threadId, source);
        if (known !== null) return known;
        const geometry = yield* readGeometry({ bridge: persistent, accountId, source });
        const modelId = geometry && (yield* models.saveShape({ threadId, ...geometry }));
        if (modelId === null) return { state: "empty", modelId: null } satisfies Shape;
        yield* write(yield* fileOf("shapes", keyOf(source)), yield* encodeKnown({ modelId })).pipe(
          Effect.ignore({ log: true }),
        );
        return { state: "ready", modelId } satisfies Shape;
      },
      (effect, source) => sourceLock.withLock(keyOf(source), effect),
      Effect.catch((cause) =>
        stoppedBy === null
          ? Effect.logWarning("Could not read a shape of a CAD assembly.", { cause }).pipe(
              Effect.as<Shape>({ state: "failed", modelId: null }),
            )
          : Effect.fail(stoppedBy),
      ),
    );

    const isWaiting = (index: number) => opened.saved.shapes[index]?.state === "waiting";
    const order = orderOf(assembly).filter(isWaiting);
    for (const index of order) {
      const known = yield* knownShape(threadId, assembly.sources[index]!);
      if (known !== null) yield* setShape(index, known);
    }
    if (opened.saved.shapes.some(({ modelId }) => modelId !== null)) yield* drawIfWorthIt;
    yield* Effect.forEach(
      order.filter(isWaiting),
      (index) =>
        readShape(assembly.sources[index]!).pipe(
          Effect.flatMap((shape) => setShape(index, shape)),
          Effect.andThen(drawIfWorthIt),
        ),
      { concurrency: SOURCES_AT_ONCE, discard: true },
    ).pipe(Effect.catch((error) => change({ stoppedBy: error })));
    yield* draw;
    yield* save(opened.saved).pipe(Effect.ignore);
  });

  const stopLoading = (opened: Opened) =>
    Effect.suspend(() => (opened.loading ? Fiber.interrupt(opened.loading) : Effect.void));

  const start = Effect.fn("CadAssemblies.start")(function* (threadId: ThreadId, url: string) {
    const tab = Option.getOrNull(parseTabUrl(url));
    if (tab === null) return yield* refuse("not-an-assembly");
    const accountId = yield* OnshapeBridge.signedInAccount(bridge);
    const assembly = yield* readAssembly({ bridge, tab, accountId });
    const opened = yield* find(threadId);
    yield* stopLoading(opened);
    const before = opened.saved;
    const { microversionId: _now, ...place } = assembly.ref;
    const { microversionId: _before, ...placeBefore } = before?.assembly.ref ?? {};
    const old = sameJson(place, placeBefore) ? before : null;
    if (before !== null && old === null) yield* models.dropAssembly({ threadId });

    const shapeBefore = new Map(
      old?.assembly.sources.flatMap((source, index) => {
        const shape = old.shapes[index]!;
        return [[keyOf(source), shape] as const, [studioOf(source), shape] as const];
      }),
    );
    const shapes = assembly.sources.map((source): Shape => {
      const same = shapeBefore.get(keyOf(source));
      if (same?.state === "ready") return same;
      return { ...WAITING, modelId: shapeBefore.get(studioOf(source))?.modelId ?? null };
    });
    const isUnchanged = old !== null && sameJson(old.assembly, assembly);
    const now = yield* Clock.currentTimeMillis;
    const saved: Saved = {
      formatVersion: 1,
      threadId,
      url,
      revision: isUnchanged ? old.revision : Math.max(now, (before?.revision ?? 0) + 1),
      syncedAt: DateTime.formatIso(yield* DateTime.now),
      assembly,
      shapes,
      robot: old?.robot ?? null,
      isDrawingBroken: false,
      stoppedBy: null,
    };
    yield* save(saved);
    const next = Object.assign(opened, { saved, isLoading: true });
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

  const close: CadAssemblies["Service"]["close"] = Effect.fn("CadAssemblies.close")(
    function* ({ threadId }) {
      const opened = yield* find(threadId);
      yield* stopLoading(opened);
      if (opened.saved === null) return;
      yield* fs
        .remove(yield* fileOf("threads", threadId), { force: true })
        .pipe(Effect.catch(storageFailed));
      opened.saved = null;
      yield* models.dropAssembly({ threadId });
      yield* announce(threadId);
    },
    (effect, { threadId }) => threadLock.withLock(threadId, effect),
  );

  const read: CadAssemblies["Service"]["read"] = Effect.fn("CadAssemblies.read")(function* ({
    threadId,
  }) {
    const { saved } = yield* find(threadId);
    if (saved === null) return yield* refuse("no-assembly");
    return { revision: saved.revision, assembly: saved.assembly };
  });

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

  return CadAssemblies.of({ open, sync, close, read, status });
});

export const layer = Layer.effect(CadAssemblies, make);
