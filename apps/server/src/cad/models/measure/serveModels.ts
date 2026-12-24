// The server half of apps/web/src/cad/store/measure/measure.ts, which says how to run it. Prints one
// line of JSON when it is ready: where it listens, and what building the models took.
// oxlint-disable effecttsgo/node-builtin-import -- a script run by hand that writes model files directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { OnshapeElementId, OnshapeMicroversionId, ThreadId } from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as AssetSigner from "../../../assets/AssetSigner.ts";
import * as NativeAppIconResolver from "../../../assets/NativeAppIconResolver.ts";
import * as WorkspacePreviewRevisions from "../../../assets/WorkspacePreviewRevisions.ts";
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import { layerAssetRoute, layerHttpCompression } from "../../../http.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as CadModels from "../CadModels.ts";
import { syntheticGlb, syntheticTessellation } from "../syntheticTessellation.ts";
import { writeModelFile } from "../writeModelFile.ts";
import { addCopies, robotBodies } from "./syntheticRobot.ts";

const base = {
  elementId: OnshapeElementId.make("89abcdef0123456789abcdef"),
  microversionId: OnshapeMicroversionId.make("0123456789abcdef01234567"),
};
const synced = { _tag: "synced", base } as const;
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** Saves a small part through the app, and puts a robot-sized file where a save would. */
const prepareModels = Effect.fn("measure.prepareModels")(function* (extra: string | undefined) {
  const models = yield* CadModels.CadModels;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const save = Effect.fn(function* (id: string, holes: number, copies: number) {
    const raw = syntheticTessellation(
      Array.from({ length: copies }, (_, index) => ({
        id: `P${String(index).padStart(5, "0")}`,
        size: [0.12, 0.08, 0.01] as const,
        holes,
        segments: 72,
        position: [(index % 40) * 0.15, Math.floor(index / 40) * 0.1, 0] as const,
        angle: index * 0.1,
        shuffle: index,
      })),
    );
    const facesGlb = syntheticGlb(raw.faces);
    const edgesJson = Buffer.from(yield* encodeJson(raw.edges));
    const start = performance.now();
    const file = yield* models.save({
      threadId: ThreadId.make(id),
      source: synced,
      microversionId: base.microversionId,
      facesGlb,
      edgesJson,
      partColors: new Map(),
      solidParts: new Map(),
      faceFeatureIds: new Map(),
    });
    if (file === null) return yield* Effect.die("The model has no parts.");
    return {
      parts: copies,
      inputBytes: facesGlb.length + edgesJson.length,
      fileBytes: file.byteLength,
      milliseconds: performance.now() - start,
    };
  });
  const imports = {
    small: yield* save("small-1", 4, 1),
    "small, other": yield* save("small-2", 5, 1),
    "1,200 copies of one part": yield* save("many-copies", 6, 1_200),
  };

  // Larger than one Part Studio's answer may be, so no import can make it. Only the switch is timed.
  const place = Effect.fn(function* (id: string, content: Uint8Array | { readonly path: string }) {
    const linked = "path" in content;
    const hash = (of: string | Uint8Array) =>
      NodeCrypto.createHash("sha256").update(of).digest("hex");
    const modelId = hash(linked ? content.path : content);
    const modelPath = NodePath.join(stateDir, "cad-models", `${modelId}.cadm`);
    // A model named on the command line may be private, so it is read where it is and never copied.
    if (linked) NodeFS.symlinkSync(NodePath.resolve(content.path), modelPath);
    else NodeFS.writeFileSync(modelPath, content);
    const record = {
      threadId: id,
      synced: { modelId, microversionId: base.microversionId },
      batch: null,
    };
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "cad-models/threads", `${hash(id)}.json`),
      yield* encodeJson(record),
    );
    return NodeFS.statSync(modelPath).size;
  });
  const { bodies, edges } = robotBodies();
  const details = { partColors: {}, solidParts: {}, faceFeatureIds: {} };
  const robot = addCopies(writeModelFile(bodies, edges, details));
  const robotBytes = yield* place("robot-1", robot);
  // Otherwise the same model with padding, which makes it another file.
  const other = extra ? { path: extra } : Buffer.concat([robot, Buffer.alloc(4)]);
  return { imports, robotBytes: [robotBytes, yield* place("robot-2", other)] };
});

const layerRoutes = (pageFolder: string) =>
  Layer.mergeAll(
    layerAssetRoute,
    HttpRouter.add(
      "GET",
      "/read-model/:id",
      Effect.gen(function* () {
        const { id = "" } = yield* HttpRouter.params;
        const models = yield* CadModels.CadModels;
        const file = yield* models.read({ threadId: ThreadId.make(id), source: synced });
        return HttpServerResponse.jsonUnsafe(file);
      }),
    ),
    HttpRouter.add(
      "GET",
      "/*",
      Effect.gen(function* () {
        const { url } = yield* HttpServerRequest.HttpServerRequest;
        const file = url === "/" ? "index.html" : url;
        return yield* HttpServerResponse.file(NodePath.join(pageFolder, file));
      }),
    ),
  ).pipe(Layer.provide(layerHttpCompression));

const layerModels = CadModels.layer.pipe(
  // The asset route needs these for other kinds of files.
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.mock(NativeAppIconResolver.NativeAppIconResolver)({}),
      Layer.mock(Orchestrator.OrchestratorV2)({}),
      Layer.mock(WorkspacePaths.WorkspacePaths)({}),
    ),
  ),
  Layer.provideMerge(AssetSigner.layer),
  Layer.provideMerge(WorkspacePreviewRevisions.layer),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "cad-measure-" }),
  ),
  Layer.provideMerge(EffectNodeCrypto.layer),
  Layer.provideMerge(
    NodeHttpServer.layer(() => NodeHttp.createServer(), { host: "127.0.0.1", port: 0 }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const [pageFolder = "", extraModel] = process.argv.slice(2);
const main = Effect.gen(function* () {
  const models = yield* prepareModels(extraModel);
  yield* Layer.build(HttpRouter.serve(layerRoutes(pageFolder), { disableLogger: true }));
  const { address } = yield* HttpServer.HttpServer;
  const port = typeof address === "object" && "port" in address ? address.port : 0;
  yield* Console.log(yield* encodeJson({ origin: `http://127.0.0.1:${port}`, models }));
  return yield* Effect.never;
});

main.pipe(Effect.scoped, Effect.provide(layerModels), NodeRuntime.runMain);
