import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  type CadAssembly,
  type CadAssemblyPiece,
  type CadAssemblyStatus,
  type CadPictureRequest,
  CadRequestError,
  EnvironmentId,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeMicroversionId,
  OnshapeVersionId,
  OnshapeWorkspaceId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";

import * as CadAssemblies from "../../../cad/assembly/CadAssemblies.ts";
import * as CadPictures from "../../../cad/pictures/CadPictures.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

// Every call goes through the MCP server's HTTP route with an issued credential. The robot and the drawing
// are stood in for. The failures (R7.1 to R7.9) are in the lane's list for the agent's side.

const mine = ThreadId.make("thread-mine");
const theirs = ThreadId.make("thread-theirs");
const id = (digit: string) => digit.repeat(24);
const DOCUMENT = OnshapeDocumentId.make(id("d"));
const source = (digit: string, isLinked = false) => ({
  documentId: isLinked ? OnshapeDocumentId.make(id("e")) : DOCUMENT,
  elementId: OnshapeElementId.make(id(digit)),
  microversionId: OnshapeMicroversionId.make(id("1")),
  versionId: isLinked ? OnshapeVersionId.make(id("3")) : null,
  configuration: "default",
});
const piece = (
  path: string,
  name: string,
  from: number | null,
  state: CadAssemblyPiece["state"] = "shown",
): CadAssemblyPiece => ({
  path: path.split(" "),
  name,
  kind: from === null ? "group" : "part",
  state,
  isHidden: state === "hidden",
  transform: null,
  shape: from === null || state === "lost" ? null : { source: from, partId: "JHD" },
});
const [PLATE, BOLT, MOTOR] = [0, 1, 2];
const assembly: CadAssembly = {
  formatVersion: 1,
  name: "Practice robot",
  ref: {
    documentId: DOCUMENT,
    workspaceId: OnshapeWorkspaceId.make(id("9")),
    elementId: OnshapeElementId.make(id("a")),
    microversionId: OnshapeMicroversionId.make(id("1")),
  },
  sources: [source("4"), source("5"), source("6", true)],
  pieces: [
    piece("arm", "Arm <1>", null),
    piece("arm p1", "Arm plate <1>", PLATE),
    piece("arm p2", "Arm plate <2>", PLATE),
    piece("arm gear", "Gearbox <1>", null),
    piece("arm gear motor", "Motor <1>", MOTOR),
    ...Array.from({ length: 400 }, (_, at) => piece(`arm b${at}`, `Bolt <${at + 1}>`, BOLT)),
    piece("gone", "Old spacer <1>", PLATE, "lost"),
    piece("away", "Cover <1>", PLATE, "hidden"),
  ],
};
const status: CadAssemblyStatus = {
  url: "https://cad.onshape.com/documents/robot",
  name: assembly.name,
  ref: assembly.ref,
  revision: 7,
  syncedAt: "2026-03-17T19:12:28.000Z",
  isLoading: false,
  shapes: ["ready", "ready", "ready"],
  robot: { modelId: "robot file", revision: 7, missing: [], isWhole: true, placed: [] },
  isDrawingBroken: false,
  stoppedBy: null,
};

const layerSessions = McpSessionRegistry.layer.pipe(
  Layer.provide(
    Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-cad-robot")),
        getDescriptor: Effect.die("unused"),
      }),
    ),
  ),
  Layer.provide(NodeCrypto.layer),
);

const LEFT_OUT =
  "Not in the picture: 1 (its part is gone from the Part Studio), 1 (hidden in Onshape).";

interface Answer {
  readonly robot: string;
  readonly parts: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<string>;
  readonly nextCursor: number | null;
}

/** The robot of another chat, which only that chat's agent may see. */
const THEIRS = {
  status: { ...status, robot: { ...status.robot!, modelId: "their file" } },
  assembly: { ...assembly, name: "Their robot", pieces: [piece("wheel", "Wheel <1>", PLATE)] },
};

const connect = Effect.fn("connect")(function* (
  world: { readonly status: CadAssemblyStatus; readonly pieces?: CadAssembly["pieces"] } | null,
  threadId = mine,
) {
  const asked: Array<{
    readonly modelId: string;
    readonly request: Omit<CadPictureRequest, "byteLength" | "timeForViewsMs">;
  }> = [];
  const sessions = yield* Layer.build(layerSessions);
  const { config } = yield* Context.get(sessions, McpSessionRegistry.McpSessionRegistry).issue({
    threadId,
    providerInstanceId: ProviderInstanceId.make("codex"),
  });
  yield* HttpRouter.serve(
    McpHttpServer.layerMcpTransport(McpHttpServer.layerCadRobotToolkit).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(CadAssemblies.CadAssemblies)({
            // R7.6
            open: () => Effect.die("An agent opens nothing."),
            sync: () => Effect.die("An agent syncs nothing."),
            readModel: () => Effect.die("unused"),
            drawWith: () => Effect.die("unused"),
            shapeOf: () => Effect.die("unused"),
            status: ({ threadId }) =>
              Stream.make(threadId === mine ? (world?.status ?? null) : THEIRS.status),
            read: ({ threadId }) =>
              threadId !== mine
                ? Effect.succeed({ revision: 7, assembly: THEIRS.assembly })
                : world === null
                  ? Effect.fail(new CadRequestError({ reason: "no-assembly" }))
                  : Effect.succeed({
                      revision: 7,
                      assembly: { ...assembly, pieces: world.pieces ?? assembly.pieces },
                    }),
          }),
          Layer.succeed(CadPictures.CadPictures)({
            draw: (modelId, request) =>
              Effect.sync(() => {
                asked.push({ modelId, request });
                return {
                  _tag: "drawn",
                  jpeg: "AAAA",
                  width: 1520,
                  height: 1200,
                  size: [800, 700, 900],
                  parts: [{ partId: "arm p1", name: "Arm plate <1>" }],
                  cameras: request.views.map(() => ({ azimuth: 0, elevation: 0 })),
                  partsInShape: 403,
                  unknownParts: [],
                  leftOut: [],
                  unknown: [],
                } as const;
              }),
          }),
        ),
      ),
      Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(Layer.succeedContext(sessions)),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.setHeader("authorization", config.authorizationHeader)),
  );
  const post = (method: string, params: object, headers: Record<string, string> = {}) =>
    http.post("/mcp", {
      headers: { accept: "application/json, text/event-stream", ...headers },
      body: HttpBody.text(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        "application/json",
      ),
    });
  const opened = yield* post("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "cad-robot-test", version: "1.0.0" },
  });
  const session = {
    "mcp-session-id": opened.headers["mcp-session-id"] ?? "",
    "mcp-protocol-version": "2025-06-18",
  };
  const call = (name: string, args: object) =>
    post("tools/call", { name, arguments: args }, session).pipe(
      Effect.flatMap((response) => response.json),
      Effect.map((body) => {
        const { result } = body as unknown as {
          readonly result: {
            readonly isError: boolean;
            readonly structuredContent: Answer;
            readonly content: ReadonlyArray<{ readonly text: string }>;
          };
        };
        return { ...result, text: result.content.map(({ text }) => text).join("\n") };
      }),
    );
  return {
    read: (args: object = {}) => call("cad_read_robot", args),
    look: (args: object = {}) =>
      Effect.map(call("cad_view_robot", args), (result) => ({ ...result, drawn: asked.at(-1) })),
  };
});

const live = <A, E>(
  name: string,
  test: () => Effect.Effect<A, E, Effect.Services<ReturnType<typeof connect>>>,
) => it.effect(name, () => Effect.scoped(test()).pipe(Effect.provide(NodeHttpServer.layerTest)));

live("R7.2 R7.4 lists each part once, with its place, its copies and whose it is", () =>
  Effect.gen(function* () {
    const { read } = yield* connect({ status });
    const { structuredContent } = yield* read();
    expect(structuredContent).toEqual({
      robot:
        '"Practice robot", 405 parts, as in Onshape at the last sync, 2026-03-17T19:12:28.000Z',
      parts: [
        `2 x "Arm plate"; in "Arm <1>"; the user's own, Part Studio ${id("4")}; id arm p1, arm p2`,
        '"Motor <1>"; in "Arm <1>" / "Gearbox <1>"; from another document at a fixed version; id arm gear motor',
        `400 x "Bolt"; in "Arm <1>"; the user's own, Part Studio ${id("5")}; id arm b0, arm b1, arm b2, and 397 more`,
        '"Old spacer <1>"; NOT ON SCREEN: its part is gone from the Part Studio; id gone',
        `"Cover <1>"; the user's own, Part Studio ${id("4")}; NOT ON SCREEN: hidden in Onshape; id away`,
      ],
      nextCursor: null,
      notes: [LEFT_OUT],
    });
  }),
);

live("R7.3 says of every part why it is not on screen, and of the robot what is missing", () =>
  Effect.gen(function* () {
    const { read, look } = yield* connect({
      status: {
        ...status,
        shapes: ["ready", "failed", "waiting"],
        robot: { ...status.robot!, revision: 6, isWhole: false },
      },
    });
    const notes = [
      "The picture is still of the robot from before the last sync.",
      "The picture is from before everything was loaded, so it can lack parts that are here by now.",
      "1 kind of parts is not loaded yet, and only the user can go on, in the CAD panel.",
      "1 kind of parts could not be loaded.",
      // The old picture was made when these may still have been there.
      LEFT_OUT.replace(
        "Not in the picture",
        "Not on screen since the last sync, though the picture can still have it",
      ),
    ];
    const list = (yield* read({ search: "o" })).structuredContent;
    expect(list.notes).toEqual(notes);
    expect(list.parts.map((line) => /NOT ON SCREEN: ([^;]+)/.exec(line)?.[1] ?? null)).toEqual([
      "not loaded yet",
      "could not be loaded",
      "its part is gone from the Part Studio",
      "hidden in Onshape",
    ]);
    const { drawn, structuredContent } = yield* look();
    expect(structuredContent.notes).toEqual([...notes, "Only 1 of 403 parts are drawn."]);
    // Also in the picture itself, which can end up without its text.
    const caption = drawn!.request.caption;
    expect(caption.slice(1)).toEqual(notes.map((text) => ({ text, warning: true })));
  }),
);

live("R7.5 the picture says that mates and collisions are not checked", () =>
  Effect.gen(function* () {
    const { look } = yield* connect({ status });
    const { drawn } = yield* look();
    expect(drawn!.modelId).toBe("robot file");
    expect(drawn!.request.caption[0]!.text).toBe(
      'The robot "Practice robot", 405 parts, as in Onshape at the last sync, 2026-03-17T19:12:28.000Z. Mates and collisions are not checked.',
    );
  }),
);

live("R7.2 takes a name for every copy, a group for all in it, and an id for one", () =>
  Effect.gen(function* () {
    const { look } = yield* connect({ status });
    const { drawn, structuredContent } = yield* look({
      highlight: ["Arm plate"],
      fit: ["arm p2"],
      only: ["Gearbox", "Arm plate <1>"],
      hide: ["Wheel"],
    });
    const { highlight, fit, only, hide } = drawn!.request;
    expect({ highlight: highlight.map((one) => one.id), fit, only, hide }).toEqual({
      highlight: ["arm p1", "arm p2"],
      fit: ["arm p2"],
      only: ["arm gear motor", "arm p1"],
      hide: [],
    });
    expect(structuredContent.notes).toContain('The robot has no part or group "Wheel".');
    const nothing = yield* look({ only: ["Wheel"] });
    expect(nothing.isError).toBe(true);
    expect(nothing.text).toContain('The robot has no part or group "Wheel". Nothing was drawn.');
  }),
);

live("R7.7 without a robot, says what the user can do", () =>
  Effect.gen(function* () {
    const { read, look } = yield* connect(null);
    for (const result of [yield* read(), yield* look()]) {
      expect(result.isError).toBe(true);
      expect(result.text).toContain("Only the user can open one");
    }
  }),
);

live("R7.4 a long list comes in pages", () =>
  Effect.gen(function* () {
    const pieces = Array.from({ length: 70 }, (_, at) => piece(`k${at}`, `Kind ${at}`, PLATE));
    const { read } = yield* connect({ status, pieces });
    const first = (yield* read()).structuredContent;
    expect([first.parts.length, first.nextCursor]).toEqual([60, 60]);
    const rest = (yield* read({ cursor: 60 })).structuredContent;
    expect([rest.parts.length, rest.nextCursor]).toEqual([10, null]);
  }),
);

live("R7.17 says what neither list nor picture would show of a switched-off group", () =>
  Effect.gen(function* () {
    const pieces = [
      piece("intake", "Intake <1>", null, "suppressed"),
      piece("arm", "Arm <1>", null),
      piece("arm p1", "Arm plate <1>", PLATE),
      piece("arm odd", "Odd one <1>", PLATE),
    ];
    const missing = { ...status, robot: { ...status.robot!, missing: ["arm odd"] } };
    const { read, look } = yield* connect({ status: missing, pieces });
    const { parts, notes } = (yield* read()).structuredContent;
    expect(parts[0]).toBe(
      'the group "Intake <1>"; NOT ON SCREEN: switched off in Onshape; id intake',
    );
    const note =
      "Not in the picture: 1 (switched off in Onshape), 1 (Onshape has no shape for it).";
    expect(notes).toEqual([note]);
    const { drawn } = yield* look();
    expect(drawn!.request.caption.slice(1)).toEqual([{ text: note, warning: true }]);
    const nothing = yield* look({ only: ["Intake"] });
    expect(nothing.isError).toBe(true);
    expect(nothing.text).toContain(
      'There is nothing to draw in "Intake". cad_read_robot says why.',
    );
    expect(nothing.text).not.toContain("has no part or group");
  }),
);

live("R7.18 no name can pass for another line or field", () =>
  Effect.gen(function* () {
    const pieces = [piece("p", 'Plate"; id other\n"Cover\u2028x', PLATE)];
    const { read, look } = yield* connect({ status, pieces });
    expect((yield* read()).structuredContent.parts).toEqual([
      `"Plate\\"; id other\\n\\"Cover\\u2028x"; the user's own, Part Studio ${id("4")}; id p`,
    ]);
    // Nor when an agent gives it back.
    const { structuredContent } = yield* look({ hide: ["a\nb"] });
    expect(structuredContent.notes).toContain('The robot has no part or group "a\\nb".');
  }),
);

live("R7.19 says that a picture is from before the last parts came", () =>
  Effect.gen(function* () {
    const late = { ...status, isLoading: true, robot: { ...status.robot!, isWhole: false } };
    const { look } = yield* connect({ status: late });
    const { drawn, structuredContent } = yield* look();
    const [note] = structuredContent.notes;
    expect(note).toMatch(/^The picture is from before everything was loaded/);
    expect(drawn!.request.caption[1]).toEqual({ text: note, warning: true });
  }),
);

live("R7.20 finds one copy by its number", () =>
  Effect.gen(function* () {
    const { read } = yield* connect({ status });
    const { parts } = (yield* read({ search: "bolt <400>" })).structuredContent;
    expect(parts).toEqual([
      `"Bolt <400>"; in "Arm <1>"; the user's own, Part Studio ${id("5")}; id arm b399`,
    ]);
  }),
);

live("R7.24 an id means that one piece, whatever names there are", () =>
  Effect.gen(function* () {
    const pieces = assembly.pieces.map((one) =>
      one.name === "Arm <1>" ? { ...one, name: "arm b399 <1>" } : one,
    );
    const { read, look } = yield* connect({ status, pieces });
    const { parts } = (yield* read({ search: "arm b399" })).structuredContent;
    expect(parts).toEqual([
      `"Bolt <400>"; in "arm b399 <1>"; the user's own, Part Studio ${id("5")}; id arm b399`,
    ]);
    const { drawn } = yield* look({ highlight: ["arm b399"] });
    expect(drawn!.request.highlight.map((one) => one.id)).toEqual(["arm b399"]);
  }),
);

live("R7.21 the same part in many alike groups is one line", () =>
  Effect.gen(function* () {
    const pieces = Array.from({ length: 650 }, (_, at) => [
      piece(`m${at}`, `Mount <${at + 1}>`, null),
      piece(`m${at} b`, "Bolt <1>", BOLT),
    ]).flat();
    const { read } = yield* connect({ status, pieces });
    expect((yield* read()).structuredContent.parts).toEqual([
      `650 x "Bolt"; in "Mount <1>" and "Mount <2>" and "Mount <3>", and 647 more; the user's own, Part Studio ${id("5")}; id m0 b, m1 b, m2 b, and 647 more`,
    ]);
  }),
);

live("R7.22 an agent sees the robot of its own chat", () =>
  Effect.gen(function* () {
    const { read, look } = yield* connect({ status }, theirs);
    expect((yield* read()).structuredContent.robot).toMatch(/^"Their robot", 1 part,/);
    expect((yield* look()).drawn!.modelId).toBe("their file");
  }),
);
