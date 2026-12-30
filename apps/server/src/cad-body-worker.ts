// oxlint-disable effecttsgo/node-builtin-import -- isolated CPU worker with no server services
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeWorkerThreads from "node:worker_threads";
import Module from "manifold-3d";

import type { BodyComparison } from "./cad/local/bodyWorker.ts";
import { interference } from "./cad/local/interference.ts";

const { parentPort, workerData } = NodeWorkerThreads;
const input: BodyComparison = workerData;
try {
  const kernel = await Module();
  kernel.setup();
  const sources = [input.before, input.after, ...(input.main ? [input.main] : [])];
  if (sources.reduce((size, f) => size + NodeFS.statSync(f.path).size, 0) > 96 * 1024 ** 2)
    throw new Error("Comparison too large");
  parentPort?.postMessage(
    interference(kernel, input, ({ path, modelId }) => {
      if (NodeFS.statSync(path).size > 100 * 1024 ** 2) throw new Error("Model too large");
      const file = NodeFS.readFileSync(path);
      if (NodeCrypto.createHash("sha256").update(file).digest("hex") !== modelId)
        throw new Error("Picture changed");
      return file;
    }),
    [],
  );
} catch {
  parentPort?.postMessage({ overlaps: [], splits: [], incomplete: true, aborted: true }, []);
}
