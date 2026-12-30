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
import { compareDrawn, comparePreview } from "./cad/local/comparePreview.ts";
import { keepOriginal } from "./cad/local/keepOriginal.ts";
import { differingPlaces } from "./cad/local/differingPlaces.ts";
import { endWithParent } from "./cad/local/endWithParent.ts";
import { namesInOnshape } from "./cad/local/namesInOnshape.ts";
import { shapeDifference } from "./cad/local/shapeDifference.ts";
import type {
  BuildAnswer,
  BuildRequest,
  CompareRequest,
  Comparison,
} from "./cad/local/workerMessages.ts";

// Written at once, or the last line before a feature that never ends would not get out.
const send = (answer: BuildAnswer) => NodeFS.writeSync(1, `${JSON.stringify(answer)}\n`);

endWithParent();

const [stdDir] = process.argv.slice(2);
const runtime = await FeatureScriptRuntime.withGeometry(
  stdDir === undefined ? {} : { stdDir: NodeURL.pathToFileURL(`${stdDir}/`) },
);
/** The last file read. A draft's stays the same from edit to edit. */
let text: { readonly path: string; readonly references: ReadonlyMap<string, string> } | null = null;
const referencesFor = ({ sketchText }: Pick<BuildRequest, "sketchText">) => {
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
const { build, buildPartly, prepare, prime } = makeBuilder(runtime, {
  onFeature: (featureId) => send({ type: "feature", id, featureId }),
  onDrawing: () => send({ type: "drawing", id }),
});

const judge = keepOriginal(prepare);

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
const modelIdOf = (model: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(model).digest("hex");

const savedModel = ({ path, modelId }: CompareRequest["comparePreview"]["local"]) => {
  try {
    const model = NodeFS.readFileSync(path);
    return modelIdOf(model) === modelId ? model : null;
  } catch {
    // A newer preview or a sync can retire the file while this request is in the queue.
    return null;
  }
};

const compareSaved = (request: CompareRequest["comparePreview"]): Comparison => {
  const local = savedModel(request.local);
  const exact = savedModel(request.onshape);
  if (local && exact) {
    try {
      if (request.drawn)
        return compareDrawn(local, exact, {
          ...request.drawn,
          made: request.made,
          ...(request.bodyPreview && { bodyPreview: true }),
        });
      return comparePreview(local, exact, request.made, request.bodyPreview);
    } catch {
      // An unreadable mesh cannot establish agreement or a mismatch.
    }
  }
  return { result: "not-compared" };
};

send({ type: "ready" });

// Ends with stdin, so it never outlives the server.
for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line) as BuildRequest | CompareRequest;
  id = request.id;
  if ("comparePreview" in request) {
    send({
      type: "built",
      id,
      features: [],
      stop: null,
      namedFaces: [],
      reused: 0,
      modelId: null,
      comparison: compareSaved(request.comparePreview),
      memoryBytes: runtime.memoryBytes(),
    });
    continue;
  }
  const save = (model: Uint8Array | null) => {
    if (model === null) return null;
    NodeFS.writeFileSync(request.modelPath, model, { flush: true });
    return modelIdOf(model);
  };
  if (request.original !== undefined) {
    const { onshapePath, ...original } = request.original;
    const base = {
      ...original,
      references: referencesFor(original),
      onshape: NodeFS.readFileSync(onshapePath),
    };
    const marker = request.prepareOnly;
    const keepGoing =
      typeof marker === "object" ? () => NodeFS.existsSync(marker.whileExists) : undefined;
    const { judged, usedOriginal } = judge(
      request.draft,
      base,
      request.cache,
      marker === "assembly",
      keepGoing,
    );
    // A comparison from disk has no incremental studio. Rebuild precisely
    // its checked list, including any accepted corrections to face moves.
    if (keepGoing && usedOriginal && judged) {
      prime(base, judged, keepGoing);
    } else if (marker === "assembly" && base.okMoves?.length && judged) {
      prime(base, judged);
    }
    const partly =
      request.prepareOnly || !judged
        ? null
        : buildPartly({ ...request, references: referencesFor(request) }, base, judged);
    const { file = null, ...rest } = partly ?? {};
    send({
      type: "built",
      id,
      features: partly?.features ?? [],
      stop: null,
      namedFaces: [],
      reused: 0,
      modelId: save(file),
      comparison: { result: "not-compared" },
      usedOriginal,
      ...(!judged && { yielded: true as const }),
      partly: partly && (rest as Omit<typeof partly, "file">),
      memoryBytes: runtime.memoryBytes(),
    });
    continue;
  }
  if (request.prepareOnly === "assembly" || typeof request.prepareOnly === "object") {
    const marker = request.prepareOnly;
    prime(
      { ...request, references: referencesFor(request) },
      undefined,
      marker === "assembly" ? undefined : () => NodeFS.existsSync(marker.whileExists),
    );
    send({
      type: "built",
      id,
      features: [],
      stop: null,
      namedFaces: [],
      reused: 0,
      modelId: null,
      comparison: { result: "not-compared" },
      memoryBytes: runtime.memoryBytes(),
    });
    continue;
  }
  const preview =
    request.onshape?.asksWhere && request.onshape.preview
      ? savedModel(request.onshape.preview)
      : null;
  if (preview !== null) {
    send({
      type: "built",
      id,
      features: [],
      stop: null,
      namedFaces: [],
      reused: request.features.length,
      modelId: null,
      comparison: compare(request, { model: preview, stop: null, namedFaces: [] }),
      memoryBytes: runtime.memoryBytes(),
    });
    continue;
  }
  const { model, ...built } = build({ ...request, references: referencesFor(request) });
  const modelId = save(model);
  send({
    type: "built",
    id,
    ...built,
    modelId,
    comparison: compare(request, { ...built, model }),
    memoryBytes: runtime.memoryBytes(),
  });
}
