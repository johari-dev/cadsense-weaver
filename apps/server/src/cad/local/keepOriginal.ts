// oxlint-disable effecttsgo/node-builtin-import -- inside the synchronous local worker
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeV8 from "node:v8";

import { readShapeFile } from "../models/joinParts.ts";
import { yieldToEdit, type JudgedOriginal, type Original, type makeBuilder } from "./buildDraft.ts";
import type { BuildRequest } from "./workerMessages.ts";

// The digest binds the file to the exact version of the engine, the resolved inputs and the
// synced model. A damaged file or an interrupted write must cost only a fresh comparison.
const digest = (key: string, data: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(key).update(data).digest();

const read = (path: string, key: string) => {
  try {
    const file = NodeFS.readFileSync(path);
    const data = file.subarray(32);
    if (file.subarray(0, 32).equals(digest(key, data)))
      return NodeV8.deserialize(data) as JudgedOriginal;
  } catch {
    // Missing, unreadable or written by an incompatible version of V8.
  }
  return null;
};

const write = (path: string, key: string, judged: JudgedOriginal) => {
  try {
    const data = NodeV8.serialize(judged);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true, mode: 0o700 });
    const temp = path + ".tmp";
    NodeFS.writeFileSync(temp, Buffer.concat([digest(key, data), data]), { mode: 0o600 });
    NodeFS.renameSync(temp, path);
  } catch {
    // Still usable for this worker's lifetime, even on a full disk.
  }
};

export const keepOriginal = (prepare: ReturnType<typeof makeBuilder>["prepare"]) => {
  let last: { key: string; judged: JudgedOriginal } | undefined;
  return (
    draft: string,
    original: Original,
    cache: BuildRequest["cache"],
    assembly: boolean,
    keepGoing?: () => boolean,
  ) => {
    // The assembly has the same geometry without face makers. knownParts only pairs
    // geometry and part ids. partByPart always uses the newly synced makers for trust.
    const { features, variables, mayFail, references, onshape } = original;
    const {
      header: { bodyQueries: _queries, ...header },
      data,
    } = readShapeFile(onshape);
    const parts = header.parts.map(({ faceFeatureIds: _, ...part }) => part);
    const key = NodeCrypto.createHash("sha256")
      .update(
        JSON.stringify([
          cache?.engineId,
          features,
          variables,
          mayFail,
          references,
          original.mateQueries,
          original.okMoves,
          original.customFeatures,
          { ...header, parts },
        ]),
      )
      .update(data)
      .digest("hex");
    const saved = last?.key === key ? last.judged : cache && read(cache.path, key);
    // The studio retains its finished prefix. Only a complete comparison
    // can be used as evidence for another edit or saved for another worker.
    let judged: JudgedOriginal;
    try {
      judged = saved ?? prepare(draft, original, assembly, keepGoing);
    } catch (error) {
      if (error !== yieldToEdit) throw error;
      return { judged: null, usedOriginal: false };
    }
    if (!saved && cache) write(cache.path, key, judged);
    last = { key, judged };
    return { judged, usedOriginal: !!saved };
  };
};
