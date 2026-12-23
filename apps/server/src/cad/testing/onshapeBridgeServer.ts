// oxlint-disable effecttsgo/node-builtin-import -- the main script of a bare server process
/**
 * A server with nothing in it but the Onshape bridge. The desktop app's test starts it the way the app
 * starts the real server, then asks for calls over HTTP: POST a call,
 * or GET the sessions seen so far. It picks its own port and prints it, since one that was free when the
 * test looked may be taken by now.
 */
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeReadline from "node:readline";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { DesktopBackendBootstrap, type OnshapeSession } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";

const line = await new Promise<string>((resolve) =>
  NodeReadline.createInterface({ input: NodeFS.createReadStream("", { fd: 3 }) }).once(
    "line",
    resolve,
  ),
);
const bootstrap = Schema.decodeSync(Schema.fromJsonString(DesktopBackendBootstrap))(line);

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.map(ServerConfig.ServerConfig, (config) => ({
    ...config,
    desktopOnshapeFd: bootstrap.desktopOnshapeFd,
    desktopOnshapeControlFd: bootstrap.desktopOnshapeControlFd,
  })),
).pipe(Layer.provide(ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "onshape-" })));

const runtime = ManagedRuntime.make(
  OnshapeBridge.layer.pipe(Layer.provide(layerConfig), Layer.provide(NodeServices.layer)),
);
const bridge = await runtime.runPromise(OnshapeBridge.OnshapeBridge);

const sessions: Array<OnshapeSession> = [];
runtime.runFork(
  bridge.session.pipe(
    Stream.runForEach((session) => Effect.sync(() => sessions.push(session))),
    Effect.ignore,
  ),
);

const server = NodeHttp.createServer(async (request, response) => {
  if (request.method === "GET") return response.end(JSON.stringify(sessions));
  const chunks: Array<Buffer> = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const result = await runtime.runPromise(
    bridge.call(JSON.parse(Buffer.concat(chunks).toString())).pipe(Effect.result),
  );
  if (Result.isSuccess(result)) {
    const { bytes, ...answer } = result.success;
    const base64 = bytes === undefined ? {} : { bytes: Buffer.from(bytes).toString("base64") };
    return response.end(JSON.stringify({ ...answer, ...base64 }));
  }
  const { _tag, ...details } = result.failure;
  response.end(JSON.stringify({ error: _tag, ...details }));
}).listen(0, "127.0.0.1", () => {
  const { port } = server.address() as NodeNet.AddressInfo;
  NodeFS.writeSync(1, `port ${port}\n`);
  NodeFS.writeSync(5, `${JSON.stringify({ version: 1, type: "serverReady" })}\n`);
});
