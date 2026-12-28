import {
  CadAssembly,
  type CadPlacedOn,
  type CadPreloadAssemblyInput,
  OnshapeUserId,
  ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { parseLink } from "../links/CadLinks.ts";
import { sameJson } from "../mirror/featureList.ts";
import * as PartStudioReads from "../mirror/PartStudioReads.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import { placeOf, readAssembly, type AssemblyTabs } from "./readAssembly.ts";

const Last = Schema.fromJsonString(
  Schema.Struct({
    accountId: OnshapeUserId,
    ref: CadAssembly.fields.ref,
    threadId: Schema.optionalKey(ThreadId),
  }),
);
export type PrepareLast = (
  last: {
    readonly threadId: ThreadId;
    readonly accountId: OnshapeUserId;
    readonly ref: CadAssembly["ref"];
  },
  signedOut: Effect.Effect<void>,
) => Effect.Effect<void>;
const encode = Schema.encodeEffect(Last);
const decode = Schema.decodeUnknownEffect(Last);
type Read = Effect.Success<ReturnType<typeof readAssembly>>;
interface Ahead {
  readonly accountId: OnshapeUserId;
  readonly tab: CadPlacedOn;
  readonly ready: Deferred.Deferred<Read | null>;
  readonly stop: Deferred.Deferred<void>;
  readonly startedAt: number;
  running: boolean;
}

/** One speculative opening for this desktop. It owns no thread, drawing or edit state. */
export const make = Effect.fnUntraced(function* (
  warm: (
    accountId: OnshapeUserId,
    found: Pick<CadAssembly, "sources" | "pieces" | "ref">,
    tabs: Effect.Effect<AssemblyTabs>,
    canContinue: () => boolean,
  ) => Effect.Effect<void>,
) {
  const bridge = yield* OnshapeBridge.OnshapeBridge;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, "cad-assemblies", "last.json");
  const serial = yield* Semaphore.make(1);
  let last = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decode),
    Effect.orElseSucceed(() => null),
  );
  let lastOpen = 0;
  let lastOrder = 0;
  let checkedAt = -Infinity;
  let ahead: Ahead | null = null;

  // Finishing an older opening last must not make it the next startup's choice.
  const remember = Effect.fnUntraced(
    function* (
      order: number,
      threadId: ThreadId,
      accountId: OnshapeUserId,
      ref: CadAssembly["ref"],
      isOpen: boolean,
    ) {
      const same = last?.accountId === accountId && sameJson(placeOf(last), placeOf({ ref }));
      if (isOpen) {
        if (order < lastOpen) return;
        lastOpen = order;
      } else if (!same) return;
      // A sync of the old tab may finish during a newer opening of another one.
      if (same && order < lastOrder) return;
      lastOrder = order;
      if (last?.accountId === accountId && last.threadId === threadId && sameJson(last.ref, ref))
        return;
      last = { threadId, accountId, ref };
      yield* writeFileStringAtomically({ filePath, contents: yield* encode(last) }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
    },
    serial.withPermit,
    Effect.ignore({ log: true }),
  );

  const matches = (job: Ahead, accountId: OnshapeUserId, tab: CadPlacedOn) =>
    job.accountId === accountId && sameJson(job.tab, tab);

  const stop = Effect.suspend(() => {
    const previous = ahead;
    ahead = null;
    return previous ? Deferred.succeed(previous.stop, undefined).pipe(Effect.asVoid) : Effect.void;
  });
  yield* bridge.session.pipe(
    Stream.runForEach((session) =>
      ahead && (session._tag !== "signed-in" || session.accountId !== ahead.accountId)
        ? stop
        : Effect.void,
    ),
    Effect.ignore,
    Effect.forkScoped,
  );

  const prepare = Effect.fnUntraced(function* (job: Ahead, prepared: Read | null) {
    const { tab, accountId } = job;
    const canContinue = () => ahead === job && bridge.canReadAhead?.() !== false;
    const remembered =
      last?.accountId === accountId && sameJson(placeOf(last), tab) ? last.ref : null;
    if (remembered || prepared) {
      const version = yield* PartStudioReads.make(bridge, tab, accountId).microversion;
      if (prepared?.assembly.ref.microversionId === version) {
        yield* Deferred.succeed(job.ready, prepared);
        return;
      }
      // A Sync can have advanced past a still-unused preload.
      if (remembered?.microversionId === version) {
        if (last?.threadId && last.ref === remembered && canContinue())
          return { threadId: last.threadId, ref: remembered, accountId };
        return;
      }
    }
    if (!canContinue()) return;
    const scope = yield* Effect.scope;
    let shapes: Fiber.Fiber<void> | undefined;
    const read = yield* readAssembly({ bridge, accountId, tab }, (found, tabs) =>
      Effect.gen(function* () {
        shapes = yield* Effect.forkIn(warm(accountId, found, tabs, canContinue), scope);
      }),
    );
    yield* Deferred.succeed(job.ready, read);
    if (shapes) yield* Fiber.join(shapes);
  }, Effect.scoped);

  const preload = Effect.fn("CadAssemblies.preload")(function* (
    { url }: CadPreloadAssemblyInput,
    prepareLast?: PrepareLast,
  ) {
    if (bridge.canReadAhead?.() === false) return;
    const accountId = yield* OnshapeBridge.signedInAccount(bridge);
    const now = yield* Clock.currentTimeMillis;
    let tab: CadPlacedOn;
    if (url === undefined) {
      if (last?.accountId !== accountId) return;
      if (now - checkedAt < 30 * 60_000) return;
      checkedAt = now;
      tab = placeOf(last);
    } else {
      const { documentId, workspaceId, elementId } = yield* parseLink(url);
      if (!workspaceId || !elementId) return;
      tab = { documentId, workspaceId, elementId };
    }
    let prepared: Read | null = null;
    const current = ahead;
    if (current && matches(current, accountId, tab)) {
      // Multiple paste handlers can see the same link. A later paste checks
      // against the version we already loaded, even if nobody opened it yet.
      if (current.running || (url && now - current.startedAt < 30_000)) return;
      prepared = yield* Deferred.await(current.ready);
    }
    const job: Ahead = {
      accountId,
      tab,
      ready: yield* Deferred.make<Read | null>(),
      stop: yield* Deferred.make<void>(),
      startedAt: now,
      running: true,
    };
    if (ahead !== current) return;
    ahead = job;
    if (current) yield* Deferred.succeed(current.stop, undefined);
    const saved = yield* prepare(job, prepared).pipe(
      Effect.raceFirst(Deferred.await(job.stop)),
      Effect.ensuring(
        Effect.gen(function* () {
          job.running = false;
          if (yield* Deferred.succeed(job.ready, null)) {
            if (ahead === job) ahead = null;
          }
        }),
      ),
    );
    // The opening can join or replace the preload without waiting for the engine.
    if (!url && saved && prepareLast) {
      const signedOut = bridge.session.pipe(
        Stream.filter((session) => session._tag !== "signed-in" || session.accountId !== accountId),
        Stream.runHead,
        Effect.flatMap((ended) => (Option.isSome(ended) ? Effect.void : Effect.never)),
        Effect.ignore,
      );
      yield* prepareLast(saved, signedOut);
    }
  }, Effect.ignore());

  const join = Effect.fnUntraced(function* (accountId: OnshapeUserId, tab: CadPlacedOn) {
    const job = ahead;
    if (!job) return null;
    if (!matches(job, accountId, tab)) {
      yield* stop;
      return null;
    }
    // A paste or app launch may be much older than this click. Only a fresh
    // workspace answer lets the opening reuse its immutable definition.
    const askedAt = yield* DateTime.now;
    const [version, read] = yield* Effect.all(
      [PartStudioReads.make(bridge, tab, accountId).microversion, Deferred.await(job.ready)],
      { concurrency: 2 },
    ).pipe(Effect.orElseSucceed(() => [null, null] as const));
    if (ahead !== job) return null;
    if (!read || version !== read.assembly.ref.microversionId) {
      yield* stop;
      return null;
    }
    ahead = null;
    return {
      read: { ...read, askedAt },
      close: Deferred.succeed(job.stop, undefined).pipe(Effect.asVoid),
    };
  });

  return { preload, join, remember };
});
