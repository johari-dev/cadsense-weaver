// Builds one CAD model file in a process of its own: a large part takes seconds and hundreds of
// megabytes, which the server's process must not spend.
//   faces, edges, details, output: prints the file's hash, or `empty` when there are no parts. The path of
//   the edges is empty when they are to be worked out from the faces.
//   `robot`, request, output: prints a `RobotAnswer`. See `writeRobotFile`.
// Without parts it writes no file.
// oxlint-disable effecttsgo/node-builtin-import -- a plain Node process, without the server's layers.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { pieceId } from "@t3tools/shared/cadAssembly";

import {
  type RobotAnswer,
  type RobotRequest,
  writeRobotFile,
} from "./cad/assembly/writeRobotFile.ts";
import { readEdges, readFaces } from "./cad/models/readTessellation.ts";
import { type ModelDetails, writeModelFile } from "./cad/models/writeModelFile.ts";

/** Writes the file and gives its hash. On disk before the server records that a thread uses it. */
const publish = (file: Uint8Array, outputPath: string) => {
  NodeFS.writeFileSync(outputPath, file, { flush: true });
  return NodeCrypto.createHash("sha256").update(file).digest("hex");
};

const buildPart = ([facesPath, edgesPath, detailsPath, outputPath]: ReadonlyArray<string>) => {
  if (!facesPath || edgesPath === undefined || !detailsPath || !outputPath)
    throw new Error("Missing a path.");
  const bodies = readFaces(facesPath);
  if (bodies.length === 0) return "empty";
  const file = writeModelFile(
    bodies,
    edgesPath === "" ? new Map() : readEdges(edgesPath),
    JSON.parse(NodeFS.readFileSync(detailsPath, "utf8")) as ModelDetails,
  );
  return publish(file, outputPath);
};

const buildRobot = ([requestPath, outputPath]: ReadonlyArray<string>) => {
  if (!requestPath || !outputPath) throw new Error("Missing a path.");
  const { pieces, shapes, movable } = JSON.parse(
    NodeFS.readFileSync(requestPath, "utf8"),
  ) as RobotRequest;
  const { file, missing, own } = writeRobotFile({ pieces }, (source) => {
    const shape = shapes[source];
    return shape ? NodeFS.readFileSync(shape) : null;
  });
  return JSON.stringify({
    modelId: file && publish(file, outputPath),
    missing: missing.map(({ path }) => pieceId(path)),
    own: Object.fromEntries(movable.flatMap((id) => (own.has(id) ? [[id, own.get(id)!]] : []))),
  } satisfies RobotAnswer);
};

const [kind, ...rest] = process.argv.slice(2);
process.stdout.write(kind === "robot" ? buildRobot(rest) : buildPart([kind ?? "", ...rest]));
