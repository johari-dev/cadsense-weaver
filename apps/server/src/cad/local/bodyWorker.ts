import * as NodeWorkerThreads from "node:worker_threads";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { hasBuildWork } from "./LocalBuilder.ts";

export interface BodyFile {
  readonly path: string;
  readonly modelId: string;
  readonly origins?: Readonly<Record<string, string>>;
  readonly copies?: Readonly<Record<string, string>>;
  readonly queries?: readonly { readonly faceId: string; readonly part: string }[];
  readonly added?: readonly string[];
  readonly uncertain?: readonly string[];
  readonly unfinished?: boolean;
}
export interface BodyComparison {
  readonly before: BodyFile;
  readonly main?: BodyFile;
  readonly after: BodyFile;
}
export interface DrawingSplit {
  readonly name: string;
  readonly solids: number;
}
export interface BodyWarnings {
  overlaps: { parts: [string, string]; possible: boolean }[];
  splits: DrawingSplit[];
  incomplete: boolean;
  aborted?: boolean;
}
// CadLocalRebuilds interrupts the superseded fiber for its own draft.
// Other drafts keep their place, but never run two advisory workers.
const slot = Semaphore.makeUnsafe(1);
export const checkBodies = Effect.fnUntraced(function* (input: BodyComparison) {
  const failed: BodyWarnings = { overlaps: [], splits: [], incomplete: true, aborted: true };
  // V8's heap limit excludes file buffers and WASM. Drop this optional
  // work on process-wide pressure, even if a different job grew.
  const whenIdle = Effect.gen(function* () {
    while (hasBuildWork()) yield* Effect.sleep("25 millis");
    const ceiling = process.memoryUsage.rss() + 512 * 1024 ** 2;
    const pressure = Effect.gen(function* () {
      while (process.memoryUsage.rss() <= ceiling) {
        if (hasBuildWork()) return null;
        yield* Effect.sleep("25 millis");
      }
      return failed;
    });
    return yield* Effect.raceFirst(run(input, failed), pressure);
  });
  // A rebuild preempts the current check. Requeue only that case, never
  // a timeout, exhausted memory budget or failure to identify a body.
  while (true) {
    const result = yield* slot.withPermits(1)(whenIdle);
    if (result) return result;
  }
});

/** A disposable worker keeps the WASM heap out of both the server and the
 * rebuild worker. Cancelling a subscription also interrupts native work. */
function run(input: BodyComparison, failed: BodyWarnings): Effect.Effect<BodyWarnings | null> {
  const source = import.meta.url.endsWith(".ts");
  const url = new URL(
    source ? "../../cad-body-worker.ts" : "./cad-body-worker.mjs",
    import.meta.url,
  );
  return Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        // A rebuild may have arrived since the idle check. No worker was acquired.
        if (hasBuildWork()) return null;
        return new NodeWorkerThreads.Worker(url, {
          execArgv: source ? ["--experimental-strip-types"] : [],
          resourceLimits: { maxOldGenerationSizeMb: 256 },
          workerData: input,
        });
      },
      catch: () => failed,
    }),
    (worker) => {
      if (!worker) return Effect.succeed(null);
      return Effect.callback<BodyWarnings>((resume) => {
        worker.once("message", (result: BodyWarnings) => resume(Effect.succeed(result)));
        worker.once("error", () => resume(Effect.succeed(failed)));
        worker.once("exit", () => resume(Effect.succeed(failed)));
      });
    },
    (worker) => (worker ? Effect.promise(() => worker.terminate()) : Effect.void),
  ).pipe(
    Effect.timeout("4 seconds"),
    Effect.orElseSucceed(() => failed),
  );
}
