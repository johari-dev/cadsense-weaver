import type { CadLocalStop, OnshapeFeatureId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { BuildAnswer, BuildRequest, CompareRequest } from "./workerMessages.ts";

export type Built = Extract<BuildAnswer, { readonly type: "built" }>;

/** The worker had to be ended, or ended by itself. */
export interface BuildEnded {
  readonly type: "ended";
  readonly reason: Extract<CadLocalStop["reason"], "out-of-time" | "out-of-memory" | "crashed">;
  /** The feature it was building. Null when it was loading or making the model file. */
  readonly featureId: OnshapeFeatureId | null;
}

export interface LocalBuilderOptions {
  /** The worker's file. Defaults to the one this server was built with. */
  readonly worker?: string;
  /** For one feature, for loading the engine, and for making the model file. */
  readonly stepTimeout: Duration.Input;
  /** How long a worker waits for the next draft. It holds hundreds of megabytes. */
  readonly idleTimeout: Duration.Input;
  /** A worker whose engine holds this much is replaced after its build. */
  readonly replaceAtBytes: number;
}

export const DEFAULT_OPTIONS: LocalBuilderOptions = {
  stepTimeout: "1 minute",
  idleTimeout: "5 minutes",
  // The whole process holds about 2.5 GB by then. Large parts add some 140 MB per edit.
  replaceAtBytes: 1.5 * 1024 ** 3,
};
/** Where a built server has the worker and the standard library. Null when it runs from source. */
export const builtEngine = Effect.fnUntraced(function* () {
  if (import.meta.url.endsWith(".ts")) return null;
  const path = yield* Path.Path;
  const beside = (name: string) => path.fromFileUrl(new URL(name, import.meta.url));
  return {
    worker: yield* beside("./cad-local-worker.mjs"),
    library: yield* beside("./featurescript-std"),
  };
});

/** For JavaScript's own memory. The engine's shapes are kept outside of it. */
const MAX_HEAP_MEGABYTES = 2048;

// Count queued requests too, across the draft and comparison builders.
// Advisory work observes this count without taking either builder's permit.
let requests = 0;
export const hasBuildWork = () => requests > 0;
const tracked = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => requests++),
    () => work,
    () => Effect.sync(() => requests--),
  );

/** What the worker process is doing. Null when there is none. */
export type WorkerState = { readonly buildingId: OnshapeFeatureId | null } | null;

/** Escaped, because Node ends a line at these two as well, and a name can have one. */
const toLine = (request: BuildRequest | CompareRequest) =>
  `${JSON.stringify(request).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029")}\n`;
const parseAnswer = (line: string) => JSON.parse(line) as BuildAnswer;
const isOutOfMemory = (text: string) => /out of memory|Cannot enlarge memory/i.test(text);

/**
 * Builds drafts in one worker process, one at a time. It starts with the first draft and keeps what
 * it built, so that the next version of the same draft is quick. Interrupting a build ends the process.
 */
export const make = Effect.fn("LocalBuilder.make")(function* (options: LocalBuilderOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const node = yield* HostProcess.ExecutablePath;
  const scope = yield* Effect.scope;
  const oneAtATime = yield* Semaphore.make(1);

  const fromSource = import.meta.url.endsWith(".ts");
  const beside = (name: string) => path.fromFileUrl(new URL(name, import.meta.url));
  const worker =
    options.worker ??
    (yield* beside(fromSource ? "../../cad-local-worker.ts" : "./cad-local-worker.mjs"));
  const args = [
    `--max-old-space-size=${MAX_HEAP_MEGABYTES}`,
    ...(fromSource ? ["--experimental-strip-types"] : []),
    worker,
    // Bundled, the standard library is a folder beside the server. From source the engine finds it.
    ...(fromSource ? [] : [yield* beside("./featurescript-std")]),
  ];

  const start = Effect.gen(function* () {
    const running = yield* Scope.fork(scope);
    return yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(node, args, {
          env: { ...environment, ELECTRON_RUN_AS_NODE: "1" },
          // It may be inside a feature that never ends, so it cannot be asked to stop.
          killSignal: "SIGKILL",
        }),
      );
      const lines = yield* Queue.unbounded<string>();
      const answers = yield* Queue.unbounded<BuildAnswer | { readonly type: "gone" }>();
      let errors = "";
      let privateInput = false;
      yield* Stream.fromQueue(lines).pipe(
        Stream.encodeText,
        Stream.run(child.stdin),
        Effect.ignore,
        Effect.forkScoped,
      );
      const reading = yield* child.stderr.pipe(
        Stream.decodeText,
        Stream.runForEach((text) => Effect.sync(() => (errors = `${errors}${text}`.slice(-4_000)))),
        Effect.ignore,
        Effect.forkScoped,
      );
      yield* child.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runForEach((line) => Queue.offer(answers, parseAnswer(line))),
        Effect.ignoreCause({ log: true }),
        Effect.andThen(Fiber.await(reading)),
        Effect.andThen(Queue.offer(answers, { type: "gone" })),
        Effect.forkScoped,
      );
      return {
        send: (request: BuildRequest | CompareRequest) => {
          if ("features" in request && (request.customFeatures || request.original?.customFeatures))
            privateInput = true;
          return Queue.offer(lines, toLine(request));
        },
        logErrors: () => (privateInput ? undefined : errors),
        next: Queue.take(answers),
        errors: () => errors,
        close: Scope.close(running, Exit.void),
      };
    }).pipe(
      Scope.provide(running),
      Effect.onError(() => Scope.close(running, Exit.void)),
    );
  });
  type Running = Effect.Success<typeof start>;

  let current: Running | null = null;
  const state = yield* SubscriptionRef.make<WorkerState>(null);
  let idle: Fiber.Fiber<void> | null = null;
  let lastId = 0;
  let lastPartial = 0;

  const stop = Effect.suspend(() => {
    const ending = current;
    current = null;
    if (ending === null) return Effect.void;
    return Effect.andThen(ending.close, SubscriptionRef.set(state, null));
  });

  const run = Effect.fnUntraced(function* (request: Work) {
    const id = ++lastId;
    if ("original" in request && request.original) lastPartial = id;
    let featureId: OnshapeFeatureId | null = null;
    /** A worker from an earlier build may have died since. That says nothing about this draft. */
    let mayBeDead = current !== null;
    let running = (current ??= yield* start);
    yield* SubscriptionRef.set(state, { buildingId: null });
    yield* running.send({ ...request, id });
    while (true) {
      const answer = yield* running.next.pipe(
        Effect.timeoutOrElse({
          duration: options.stepTimeout,
          orElse: () => Effect.succeed({ type: "late" as const }),
        }),
      );
      if (answer.type === "gone" && mayBeDead) {
        mayBeDead = false;
        yield* stop;
        running = current = yield* start;
        yield* SubscriptionRef.set(state, { buildingId: null });
        yield* running.send({ ...request, id });
        continue;
      }
      if (answer.type === "late" || answer.type === "gone") {
        yield* stop;
        const reason =
          answer.type === "late"
            ? "out-of-time"
            : isOutOfMemory(running.errors())
              ? "out-of-memory"
              : "crashed";
        yield* Effect.logWarning("The local CAD rebuild ended early.", {
          reason,
          featureId,
          errors: running.logErrors(),
        });
        return { type: "ended", reason, featureId } satisfies BuildEnded;
      }
      if (answer.type === "ready" || answer.id !== id) continue;
      mayBeDead = false;
      if (answer.type === "drawing") {
        featureId = null;
        yield* SubscriptionRef.set(state, { buildingId: null });
        continue;
      }
      if (answer.type === "feature") {
        featureId = answer.featureId;
        yield* SubscriptionRef.set(state, { buildingId: featureId });
        continue;
      }
      if (answer.memoryBytes >= options.replaceAtBytes) yield* stop;
      return answer;
    }
  });

  const execute = Effect.fn("LocalBuilder.execute")(
    function* (request: Work) {
      if (idle !== null) yield* Fiber.interrupt(idle);
      const result = yield* run(request).pipe(
        // There is no worker at all, or no longer one. The log says why.
        Effect.catch((error) =>
          Effect.logError("The local CAD rebuild could not start.", { error }).pipe(
            Effect.andThen(stop),
            Effect.as<BuildEnded>({
              type: "ended",
              reason: "crashed",
              featureId: null,
            }),
          ),
        ),
      );
      idle = yield* Effect.sleep(options.idleTimeout).pipe(
        Effect.andThen(oneAtATime.withPermits(1)(stop)),
        Effect.forkIn(scope),
      );
      return result;
    },
    Effect.onInterrupt(() => stop),
  );

  // Only a partial preview can use a pending assembly comparison. Strict checks
  // run in another studio and must be able to interrupt it, even in the same chat.
  type Request = Omit<BuildRequest, "id">;
  type Work = Request | Omit<CompareRequest, "id">;
  let warming: {
    comparing: string | undefined;
    whileExists: string | undefined;
    neededBy: (next: Request) => boolean;
    cancel: Deferred.Deferred<void>;
  } | null = null;
  let foreground = 0;
  let quietAt = 0;
  const warm = Effect.fnUntraced(
    function* (request: Request, prepareOnly: NonNullable<Request["prepareOnly"]>) {
      const assembly = prepareOnly === "assembly";
      const cancel = yield* Deferred.make<void>();
      if (foreground || (assembly && (yield* Clock.currentTimeMillis) < quietAt)) return false;
      warming = {
        cancel,
        whileExists: typeof prepareOnly === "object" ? prepareOnly.whileExists : undefined,
        comparing: assembly ? request.original?.onshapePath : undefined,
        neededBy: (next) =>
          request.draft === next.draft &&
          (!assembly || (next.original !== undefined && next.cache?.path === request.cache?.path)),
      };
      return yield* Effect.raceFirst(
        execute({ ...request, prepareOnly }).pipe(
          Effect.map((result) =>
            result.type === "built" && result.yielded ? { worker: current, id: result.id } : true,
          ),
        ),
        Deferred.await(cancel).pipe(Effect.as(false)),
      );
    },
    Effect.ensuring(
      Effect.sync(() => {
        warming = null;
      }),
    ),
  );

  // Rejoin behind queued foreground builds after losing the worker. The caller
  // interrupts this wait too when a different tab or assembly takes priority.
  const prepareAssembly = Effect.fn("LocalBuilder.prepareAssembly")(function* (request: Request) {
    while (!(yield* oneAtATime.withPermit(warm(request, "assembly")))) {
      // An interruption ends the process. Avoid another cold start on every edit in a burst.
      const wait = quietAt - (yield* Clock.currentTimeMillis);
      if (wait > 0) yield* Effect.sleep(wait);
      else yield* Effect.yieldNow;
    }
  }, tracked);

  // Killing a finishing comparison also loses the incremental studio.
  // A live preview may briefly wait for its own shape before taking the
  // base lock. Send can still reach build and preempt it immediately.
  const finishComparison = Effect.fn("LocalBuilder.finishComparison")(function* (path: string) {
    if (warming?.comparing !== path) return;
    yield* oneAtATime.withPermit(Effect.void).pipe(Effect.timeoutOption("2 seconds"));
  });

  // The synchronous worker cannot read stdin mid-build. Remove its private
  // marker to stop optional work between features without losing the studio.
  const prepare = Effect.fn("LocalBuilder.prepare")(function* (
    request: Request,
    closed?: Deferred.Deferred<void>,
  ) {
    const attempt = Effect.gen(function* () {
      // Only a replacement has to start in a fresh process.
      if (foreground || (closed && (current || (yield* Deferred.isDone(closed))))) return;
      const whileExists = yield* fs.makeTempFileScoped({ prefix: "cad-prepare-" });
      const work = warm(request, { whileExists });
      return yield* closed ? Effect.raceFirst(work, Deferred.await(closed)) : work;
    }).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => false),
    );
    const first = yield* oneAtATime.withPermitsIfAvailable(1)(attempt);
    if (first._tag === "None" || typeof first.value !== "object" || closed) return;

    // A strict check uses another studio. Give the original one idle turn
    // behind that check, only while the same worker still holds the prefix.
    const { worker, id } = first.value;
    yield* oneAtATime.withPermit(
      Effect.suspend(() =>
        worker && current === worker && lastPartial === id ? attempt : Effect.void,
      ),
    );
  }, tracked);

  const build = Effect.fn("LocalBuilder.build")(function* (
    request: Work,
    closed?: Deferred.Deferred<void>,
  ) {
    foreground++;
    const result = yield* Effect.gen(function* () {
      if (warming && !("comparePreview" in request) && !warming.neededBy(request))
        yield* Deferred.succeed(warming.cancel, undefined);
      else if (warming?.whileExists) {
        const { whileExists, cancel } = warming;
        yield* fs
          .remove(whileExists, { force: true })
          .pipe(Effect.catch(() => Deferred.succeed(cancel, undefined)));
      }
      return yield* oneAtATime.withPermit(execute(request));
    }).pipe(
      Effect.ensuring(
        Effect.map(Clock.currentTimeMillis, (now) => {
          foreground--;
          quietAt = now + 5000;
        }),
      ),
    );
    if (
      closed &&
      "original" in request &&
      request.original &&
      result.type === "built" &&
      result.memoryBytes >= options.replaceAtBytes
    )
      yield* Effect.forkIn(prepare(request, closed), scope);
    return result;
  }, tracked);

  // Cancelling the queue interrupts an active preparation. An already
  // finished one still holds its geometry until the process exits.
  const releaseAssembly = oneAtATime.withPermit(stop);
  return {
    build,
    prepare,
    prepareAssembly,
    releaseAssembly,
    finishComparison,
    state: SubscriptionRef.changes(state),
  };
});
