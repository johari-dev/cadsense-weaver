// Rebuilds drafts in a process of its own: the engine blocks while it works, may never finish, and
// holds hundreds of megabytes that only ending the process gives back. Argument: the standard
// library's folder, when it is not beside the engine's source.
// oxlint-disable effecttsgo/node-builtin-import -- a plain Node process, without the server's layers.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import { FeatureScriptRuntime, sketchReferences } from "@t3tools/featurescript";

import { type BuiltDraft, makeBuilder } from "./cad/local/buildDraft.ts";
import { differingPlaces } from "./cad/local/differingPlaces.ts";
import { endWithParent } from "./cad/local/endWithParent.ts";
import { namesInOnshape } from "./cad/local/namesInOnshape.ts";
import { shapeDifference } from "./cad/local/shapeDifference.ts";
import type { BuildAnswer, BuildRequest, Comparison } from "./cad/local/workerMessages.ts";

// Written at once, or the last line before a feature that never ends would not get out.
const send = (answer: BuildAnswer) => NodeFS.writeSync(1, `${JSON.stringify(answer)}\n`);

endWithParent();

const [stdDir] = process.argv.slice(2);
const runtime = await FeatureScriptRuntime.withGeometry(
  stdDir === undefined ? {} : { stdDir: NodeURL.pathToFileURL(`${stdDir}/`) },
);
/** The last file read. A draft's stays the same from edit to edit. */
let text: { readonly path: string; readonly references: ReadonlyMap<string, string> } | null = null;
const referencesFor = ({ sketchText }: BuildRequest) => {
  if (sketchText === null) return [];
  const { path, keys } = sketchText;
  if (text?.path !== path) {
    // Failing here ends the worker, and it is tried again: a disk can fail by chance, the text cannot.
    const content = NodeFS.readFileSync(path, "utf8");
    let references: ReadonlyMap<string, string> = new Map();
    try {
      references = sketchReferences(JSON.parse(content));
    } catch (error) {
      // The sketches that need it stop, and say so.
      process.stderr.write(`Could not read what the sketches refer to: ${String(error)}\n`);
    }
    text = { path, references };
  }
  const { references } = text;
  return keys.flatMap((key) => {
    const query = references.get(key);
    return query === undefined ? [] : [[key, query] as const];
  });
};

let id = 0;
const { build } = makeBuilder(runtime, {
  onFeature: (featureId) => send({ type: "feature", id, featureId }),
  onDrawing: () => send({ type: "drawing", id }),
});

const compare = (
  { onshape }: BuildRequest,
  { stop, model, namedFaces }: Pick<BuiltDraft, "stop" | "model" | "namedFaces">,
): Comparison => {
  if (onshape === null || stop !== null) return { result: "not-compared" };
  const theirs = onshape.path === null ? null : NodeFS.readFileSync(onshape.path);
  if (onshape.asksWhere) {
    const difference = differingPlaces(model, theirs);
    return difference === null ? { result: "same" } : { result: "differs", ...difference };
  }
  const how = shapeDifference(model, theirs);
  if (how !== null) return { result: "differs", how, places: null };
  return model === null || theirs === null
    ? { result: "same" }
    : { result: "same", names: namesInOnshape(model, theirs, namedFaces) };
};
send({ type: "ready" });

// Ends with stdin, so it never outlives the server.
for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line) as BuildRequest;
  id = request.id;
  const { model, ...built } = build({ ...request, references: referencesFor(request) });
  let modelId: string | null = null;
  if (model !== null) {
    NodeFS.writeFileSync(request.modelPath, model, { flush: true });
    modelId = NodeCrypto.createHash("sha256").update(model).digest("hex");
  }
  send({
    type: "built",
    id,
    ...built,
    modelId,
    comparison: compare(request, { ...built, model }),
    memoryBytes: runtime.memoryBytes(),
  });
}
