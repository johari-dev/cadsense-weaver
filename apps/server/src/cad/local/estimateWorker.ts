import * as NodeWorkerThreads from "node:worker_threads";

import * as Effect from "effect/Effect";

import type { Estimate, EstimateResult } from "./sizePictures.ts";

/** One worker for all open panels. Only the latest outstanding caller can receive a file. */
export const estimateWorker = Effect.fn("CadLocalRebuilds.estimateWorker")(function* () {
  let worker: NodeWorkerThreads.Worker | undefined;
  let serial = 0;
  let waiting: ((result: EstimateResult | null) => void) | undefined;
  const finish = (result: EstimateResult | null) => {
    const notify = waiting;
    waiting = undefined;
    notify?.(result);
  };
  const warm = Effect.sync(() => {
    if (worker) return;
    const source = import.meta.url.endsWith(".ts");
    const path = new URL(
      source ? "../../cad-estimate-worker.ts" : "./cad-estimate-worker.mjs",
      import.meta.url,
    );
    const active = new NodeWorkerThreads.Worker(path, {
      execArgv: source ? ["--experimental-strip-types"] : [],
    });
    worker = active;
    active.on("message", ({ id, result }: { id: number; result: EstimateResult | null }) => {
      if (active === worker && id === serial) finish(result);
    });
    active.on("error", () => {
      if (active === worker) finish(null);
    });
    active.on("exit", () => {
      if (active !== worker) return;
      worker = undefined;
      finish(null);
    });
    active.unref();
  }).pipe(Effect.ignoreCause);
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      await worker?.terminate();
    }),
  );
  const estimate: Estimate = (input) =>
    Effect.callback((resume) => {
      if (!worker || waiting) return resume(Effect.succeed(null));
      const id = ++serial;
      waiting = (result) => resume(Effect.succeed(result));
      try {
        worker.postMessage({ id, input }, []);
      } catch {
        finish(null);
      }
      return Effect.sync(() => {
        if (id === serial) waiting = undefined;
      });
    });
  return { estimate, warm };
});
