// Builds one CAD model file in a process of its own: a large part takes seconds and hundreds of
// megabytes, which the server's process must not spend. Arguments: faces, edges, details, output.
// oxlint-disable effecttsgo/node-builtin-import -- a plain Node process, without the server's layers.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { readEdges, readFaces } from "./cad/models/readTessellation.ts";
import { type ModelDetails, writeModelFile } from "./cad/models/writeModelFile.ts";

const [facesPath, edgesPath, detailsPath, outputPath] = process.argv.slice(2);
if (!facesPath || !edgesPath || !detailsPath || !outputPath) throw new Error("Missing a path.");
const file = writeModelFile(
  readFaces(facesPath),
  readEdges(edgesPath),
  JSON.parse(NodeFS.readFileSync(detailsPath, "utf8")) as ModelDetails,
);
// On disk before the server records that a thread uses it.
NodeFS.writeFileSync(outputPath, file, { flush: true });
process.stdout.write(NodeCrypto.createHash("sha256").update(file).digest("hex"));
