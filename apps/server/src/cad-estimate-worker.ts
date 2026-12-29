// oxlint-disable effecttsgo/node-builtin-import -- separate CPU worker, no server services
import * as NodeFS from "node:fs";
import * as NodeWorkerThreads from "node:worker_threads";

import { estimateSketches } from "./cad/local/estimateSketches.ts";
import { fullEstimate } from "./cad/local/estimateFile.ts";
import type { EstimateInput } from "./cad/local/sizePictures.ts";

const { parentPort } = NodeWorkerThreads;
parentPort?.on("message", ({ id, input }: { id: number; input: EstimateInput }) => {
  try {
    const { path, value, target } = input;
    const file = NodeFS.readFileSync(path);
    const result = input.previous
      ? estimateSketches(file, NodeFS.readFileSync(input.previous.path), {
          ...input,
          origins: input.previous.origins,
        })
      : fullEstimate(file, value, target, input);
    parentPort!.postMessage(
      { id, result },
      result?.file.buffer instanceof ArrayBuffer ? [result.file.buffer] : [],
    );
  } catch {
    parentPort!.postMessage({ id, result: null }, []);
  }
});
