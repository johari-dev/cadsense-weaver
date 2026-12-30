import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type CadAssembly,
  type CadAssemblyPiece,
  type CadAssemblyStatus,
  type CadBoughtPart,
  type CadDraft,
  type CadMateFeature,
  type CadMates,
  type CadPictureRequest,
  type CadPlacedId,
  CadRequestError,
  EnvironmentId,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeFeatureId,
  OnshapeMicroversionId,
  OnshapeUnavailableError,
  OnshapeUserId,
  OnshapeVersionId,
  OnshapeWorkspaceId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";

import * as CadAssemblies from "../../../cad/assembly/CadAssemblies.ts";
import * as CadBoughtParts from "../../../cad/assembly/CadBoughtParts.ts";
import * as CadPartAndRobot from "../../../cad/assembly/CadPartAndRobot.ts";
import * as CadPlacedDrawing from "../../../cad/assembly/CadPlacedDrawing.ts";
import * as CadPlacedParts from "../../../cad/assembly/CadPlacedParts.ts";
import { CanHold } from "../../../cad/enabled.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import * as CadPictures from "../../../cad/pictures/CadPictures.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import { placeOfWords, revisionOf, wordsOfPlace } from "./place.ts";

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

const UNMOVED = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

interface Answer {
  readonly revision: string;
  readonly canPlace: ReadonlyArray<string>;
  readonly placed: ReadonlyArray<string> & {
    readonly revision: string;
    readonly parts: ReadonlyArray<string>;
  };
  readonly where?: ReadonlyArray<string>;
  readonly robot: string;
  readonly mates: ReadonlyArray<string>;
  readonly summary: ReadonlyArray<string>;
  readonly lines: ReadonlyArray<string>;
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
  world: {
    readonly status: CadAssemblyStatus;
    readonly pieces?: CadAssembly["pieces"];
    readonly mates?: CadMates;
    readonly mateDrawing?: (id: string) => { modelId: string; draftRevision: number };
    /** Bodies of the open draft, by name. Those of `shapeless` cannot be drawn. */
    readonly bodies?: ReadonlyArray<string>;
    /** The draft is being rebuilt, and that does not end. */
    readonly isRebuilding?: () => boolean;
    readonly shapeless?: ReadonlyArray<string>;
    readonly bought?: ReadonlyArray<CadBoughtPart>;
    /** The part that is open beside the robot. */
    readonly draft?: CadDraft;
    /** Then the robot's file stays as it is. */
    readonly isSyncing?: () => boolean;
    /** How long it takes to hear about the open part. */
    readonly partLagTakes?: Duration.Input;
    /** The part was synced since the agent asked, and the robot could not be read. */
    readonly fellBehind?: () => boolean;
    /** Drawing waits for a robot that is being read. */
    readonly drawWaits?: () => boolean;
    /** Asking about it brings it up to date, once. */
    readonly isBroughtUpToDate?: boolean;
    /** Why it is older than the open part. */
    readonly lag?: CadPartAndRobot.RobotLag;
    /** Agents can say what a new part is held to. */
    readonly canHold?: boolean;
    /** Asking about the open part can read Onshape. */
    readonly onLags?: () => void;
    /** The robot is synced while the draft is rebuilt. */
    readonly isSyncedMeanwhile?: () => boolean;
    /** Why the open part is older than the robot. */
    readonly partLag?: CadPartAndRobot.PartLag;
  } | null,
  threadId = mine,
) {
  /** Placed parts that are in the robot's file, each lying 10 mm off in its own shape. */
  let inFile: ReadonlyArray<CadPlacedId> = [];
  let list: CadPlacedParts.CadPlacedParts["Service"] | null = null;
  let robotRevision = 7;
  const robotStatus: CadAssemblies.CadAssemblies["Service"]["status"] = ({ threadId }) =>
    Stream.sync(() => {
      const ours = world && { ...world.status, revision: robotRevision };
      const status = threadId === mine ? ours : THEIRS.status;
      const placed = inFile.map((placedId) => ({ placedId, own }));
      return status?.robot ? { ...status, robot: { ...status.robot, placed } } : status;
    });
  const bringUpToDate = Effect.sync(() => {
    if (world?.isBroughtUpToDate && robotRevision === 7) robotRevision += 1;
  });
  const own = UNMOVED.with(12, 0.01);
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
    McpHttpServer.layerMcpTransport(
      Layer.merge(
        McpHttpServer.cadRobotToolkitWith({ canPlace: true }),
        Layer.merge(
          McpHttpServer.cadPlaceToolkitWith({ canHold: world?.canHold === true }),
          McpHttpServer.layerCadMatesToolkit,
        ),
      ),
    ).pipe(
      Layer.provide(
        Layer.effect(
          CadPlacedDrawing.CadPlacedDrawing,
          Effect.map(
            Effect.tap(CadPlacedParts.CadPlacedParts, (placed) => {
              list = placed;
              return Effect.void;
            }),
            (placed) => ({
              inDraft: ({ parts }) => Effect.succeed({ parts, bodies: [], isWhole: true }),
              bodiesAt: () => Effect.die("unused"),
              bodiesIn: () => Effect.die("unused"),
              bodies: () =>
                world?.isRebuilding?.()
                  ? Effect.never
                  : Effect.sync(() => {
                      if (world?.isSyncedMeanwhile?.()) robotRevision += 1;
                      return (world?.bodies ?? []).map((name, nth) => ({
                        partId: name,
                        name,
                        box: { min: [0, 0, 0], max: [1, 1, 1] },
                        part: {
                          _tag: "draft",
                          madeBy: OnshapeFeatureId.make("own-1"),
                          nth,
                          since: 1,
                        } as const,
                      }));
                    }),
              mateTargets: ({ id }) =>
                Effect.map(placed.read({ threadId }), (placing) => {
                  const added = placing.parts.find((part) => part.placedId === id);
                  const place = added?.place ?? UNMOVED;
                  const draft = world?.mateDrawing?.(id);
                  const common = {
                    modelId: draft?.modelId ?? "robot file",
                    ...(draft && {
                      draft: {
                        baseModelId: "robot file",
                        draftRevision: draft.draftRevision,
                        exact: draft.modelId === "exact",
                        replaced: id === "arm p1",
                      },
                    }),
                    placingRevision: placing.revision,
                    place,
                    transform: added ? place.with(12, place[12]! + 0.01) : place,
                    bounds: { min: [-0.05, -0.05, -0.005], max: [0.05, 0.05, 0.005] },
                  };
                  if (id === "arm p1")
                    return {
                      ...common,
                      name: "Arm plate <1>",
                      hasEdges: true,
                      targets: [
                        { kind: "hole", index: 5, radius: 0.004, at: [0, 0, 0.2], z: [0, 0, 1] },
                        { kind: "flat", index: 2, area: 0.001, at: [0, 0, 0.2], z: [0, 0, 1] },
                      ],
                    };
                  if (added || id === "axle" || id === "frame")
                    return {
                      ...common,
                      name: added?.name ?? id,
                      hasEdges: true,
                      targets: [
                        {
                          kind: "shaft",
                          index: 1,
                          radius: 0.005,
                          at: [place[12]!, 0, 0],
                          // A nearly exact half turn must not let mesh rounding set the twist.
                          z: id === "axle" ? [1e-6, 0, 1] : [0, 0, -1],
                        },
                      ],
                    };
                  return id === "nut"
                    ? { ...common, name: "Nut", targets: [], hasEdges: false }
                    : null;
                }),
              whereabouts: ({ ids }) =>
                Effect.succeed(
                  ids
                    .filter((id) => id === "arm p1" || id.startsWith("placed-"))
                    .map((id) => ({
                      id,
                      name: "Arm plate <1>",
                      place: UNMOVED.with(12, 0.138),
                      min: [0.1, 0, -0.0123],
                      max: [0.2, 0.05, 0],
                    })),
                ),
              draw: ({ threadId }) =>
                Effect.map(placed.read({ threadId }), ({ parts }) => {
                  if (world?.isSyncing?.()) return;
                  inFile = parts
                    .filter(({ name }) => !world?.shapeless?.includes(name))
                    .map(({ placedId }) => placedId);
                }).pipe(
                  Effect.andThen(
                    Effect.flatMap(placed.read({ threadId }), ({ parts }) =>
                      world?.lag === "being-read" ||
                      world?.drawWaits?.() ||
                      (world?.isRebuilding?.() && parts.some(({ part }) => part._tag === "draft"))
                        ? Effect.never
                        : Effect.void,
                    ),
                  ),
                ),
              latestDraft: () => Effect.die("unused"),
              withDraft: (_, results) => results,
              follow: () => Stream.never,
            }),
          ),
        ),
      ),
      Layer.provide(CadPlacedParts.layer.pipe(Layer.provide(Layer.succeed(CanHold)(true)))),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "cad-robot-tools-test-" }).pipe(
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(CadPartAndRobot.CadPartAndRobot)({
            preload: () => Effect.die("unused"),
            openRobot: () => Effect.die("An agent opens nothing."),
            syncRobot: () => Effect.die("An agent syncs nothing."),
            openPart: () => Effect.die("An agent opens nothing."),
            syncPart: () => Effect.die("An agent syncs nothing."),
            settled: () => Effect.void,
            followMerge: () => Effect.die("An agent merges nothing."),
            partLag: () =>
              Effect.sleep(world?.partLagTakes ?? 0).pipe(
                Effect.andThen(bringUpToDate),
                Effect.as(world?.partLag ?? null),
              ),
            lags: () =>
              bringUpToDate.pipe(
                Effect.tap(Effect.sync(() => world?.onLags?.())),
                Effect.as({ robot: world?.lag ?? null, part: world?.partLag ?? null }),
              ),
            partStatus: () => Stream.die("unused"),
            robotStatus: (input) =>
              robotStatus(input).pipe(
                Stream.map(
                  (now) =>
                    now && { ...now, ...(world?.fellBehind?.() && { isOlderThanPart: true }) },
                ),
              ),
          }),
          Layer.succeed(CadAssemblies.CadAssemblies)({
            // R7.6
            preload: () => Effect.die("An agent preloads nothing."),
            open: () => Effect.die("An agent opens nothing."),
            readFrom: () => Effect.die("unused"),
            learnTabVersions: () => Effect.die("unused"),
            studioFor: () => Effect.die("unused"),
            sync: () => Effect.die("An agent syncs nothing."),
            cancel: () => Effect.die("An agent cancels nothing."),
            readThumbnail: () => Effect.die("unused"),
            readModel: () => Effect.die("unused"),
            drawWith: () => Effect.die("unused"),
            shapeOf: () => Effect.die("unused"),
            loadShape: () => Effect.die("An agent loads nothing."),
            readDraftDrawing: () => Effect.die("unused"),
            drawDraft: () => Effect.die("unused"),
            holdDrawing: () => null,
            keepSentDrawing: () => Effect.die("An agent sends nothing."),
            expectShape: () => Effect.die("An agent sends nothing."),
            status: robotStatus,
            read: ({ threadId }) =>
              threadId !== mine
                ? Effect.succeed({ revision: 7, assembly: THEIRS.assembly })
                : world === null
                  ? Effect.fail(new CadRequestError({ reason: "no-assembly" }))
                  : Effect.succeed({
                      revision: robotRevision,
                      assembly: {
                        ...assembly,
                        pieces: world.pieces ?? assembly.pieces,
                        ...(world.mates && { mates: world.mates }),
                      },
                    }),
          }),
          Layer.succeed(CadMirror.CadMirror)({
            committedEdits: () => Stream.empty,
            committedSizes: () => Stream.empty,
            isCurrentSize: () => Effect.succeed(false),
            isDrawingCurrent: () => Effect.die("unused"),
            sizesBeforeSend: () => undefined,
            hasPart: () => Effect.die("unused"),
            preparePicks: () => Effect.die("unused"),
            preparedUsers: () => Effect.die("unused"),
            hasSmallPart: () => Effect.die("unused"),
            learnTabVersion: () => Effect.die("unused"),
            resumeShape: () => Effect.die("unused"),
            importPartStudio: () => Effect.die("An agent opens nothing."),
            sync: () => Effect.die("An agent syncs nothing."),
            setTarget: () => Effect.die("An agent sends nothing."),
            startPart: () => Effect.die("unused"),
            updateDraft: () => Effect.die("unused"),
            inSteps: () => Effect.die("unused"),
            settled: () => Effect.die("unused"),
            readHistory: () => Effect.die("unused"),
            readDraftVersion: () => Effect.die("unused"),
            saveMilestone: () => Effect.die("unused"),
            readMilestone: () => Effect.die("unused"),
            milestoneDraft: () => Effect.die("unused"),
            whileRestorable: () => Effect.die("unused"),
            restoreMilestone: () => Effect.die("unused"),
            sketchText: () => Effect.die("unused"),
            status: () => Stream.die("unused"),
            milestones: () => Stream.die("unused"),
            requests: () => Stream.die("unused"),
            wentBackTo: () => Effect.succeed(null),
            noteMerge: () => Effect.void,
            readDocument: () => Effect.die("unused"),
            readDraft: () =>
              world?.draft
                ? Effect.succeed(world.draft)
                : Effect.fail(new CadRequestError({ reason: "no-local-copy" })),
          }),
          Layer.succeed(CadBoughtParts.CadBoughtParts)({
            // L9
            load: () => Effect.die("An agent loads nothing."),
            forget: () => Effect.die("An agent forgets nothing."),
            status: () => Stream.die("unused"),
            read: ({ threadId }) => Effect.succeed(threadId === mine ? (world?.bought ?? []) : []),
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
        const { result, error } = body as unknown as {
          readonly result?: {
            readonly isError: boolean;
            readonly structuredContent: Answer;
            readonly content: ReadonlyArray<{ readonly text: string }>;
          };
          /** Of arguments that do not fit the tool. */
          readonly error?: { readonly message: string };
        };
        if (result === undefined)
          return {
            isError: true,
            structuredContent: null as unknown as Answer,
            content: [],
            text: error?.message ?? "",
          };
        return { ...result, text: result.content.map(({ text }) => text).join("\n") };
      }),
    );
  return {
    /** Everything placed gets into Onshape by a merge, as it was sent, which is where nothing was moved. */
    merge: Effect.suspend(() =>
      Effect.flatMap(list!.read({ threadId }), ({ on, parts }) =>
        list!.settle({ threadId, on, sent: parts.map((one) => ({ ...one, place: UNMOVED })) }),
      ),
    ),
    inFileNow: () => inFile,
    /** As a number, on this chat's robot. */
    place: (revision: number | string, ...edits: ReadonlyArray<object>) =>
      call("cad_place", {
        revision:
          typeof revision === "string"
            ? revision
            : revisionOf({ on: assembly.ref, revision }, assembly),
        edits,
      }),
    read: (args: object = {}) => call("cad_read_robot", args),
    mates: (args: object = {}) => call("cad_read_mates", args),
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
      mates: [
        "What holds the parts was NOT READ, so never say that the assembly has no mates. It comes with the next sync, which only the user can start, in the CAD panel.",
      ],
      parts: [
        `2 x "Arm plate"; in "Arm <1>"; the user's own, Part Studio ${id("4")}; id arm p1, arm p2`,
        '"Motor <1>"; in "Arm <1>" / "Gearbox <1>"; from another document at a fixed version; id arm gear motor',
        `400 x "Bolt"; in "Arm <1>"; the user's own, Part Studio ${id("5")}; id arm b0, arm b1, arm b2, and 397 more`,
        '"Old spacer <1>"; NOT ON SCREEN: its part is gone from the Part Studio; id gone',
        `"Cover <1>"; the user's own, Part Studio ${id("4")}; NOT ON SCREEN: hidden in Onshape; id away`,
      ],
      nextCursor: null,
      canPlace: [],
      placed: { revision: revisionOf({ on: assembly.ref, revision: 0 }, assembly), parts: [] },
      notes: [LEFT_OUT],
    });
  }),
);

live("says of a robot that is older than the open part that it is", () =>
  Effect.gen(function* () {
    const { read, look } = yield* connect({ status, lag: "not-read" });
    const older = "OLDER THAN THE OPEN PART";
    expect((yield* read()).structuredContent.notes.join(" ")).toContain(older);
    expect(JSON.stringify(yield* look())).toContain(older);
  }),
);

live("R7.3 says of every part why it is not on screen, and of the robot what is missing", () =>
  Effect.gen(function* () {
    const { read, look } = yield* connect({
      status: {
        ...status,
        shapes: ["ready", "failed", "waiting"],
        robot: { ...status.robot!, revision: 6, isWhole: false },
        stoppedBy: new OnshapeUnavailableError({ maybeSent: true, answer: "failed" }),
      },
    });
    const notes = [
      "The picture is still of the assembly from before the last sync.",
      "The picture is from before everything was loaded, so it can lack parts that are here by now, or show some as they were.",
      "1 kind of parts is not loaded yet, and only the user can go on, in the CAD panel.",
      "1 kind of parts could not be loaded.",
      "Loading stopped: Onshape answered with an error. It is not the connection. Trying again in a few minutes can help.",
      // The old picture was made when these may still have been there.
      LEFT_OUT.replace(
        "Not in the picture",
        "Not on screen since the last sync, though the picture can still have it",
      ),
    ];
    const list = (yield* read({ search: "o" })).structuredContent;
    expect(list.notes).toEqual(notes);
    expect(list.parts.map((line) => /NOT [A-Z ]+: ([^;]+)/.exec(line)?.[0] ?? null)).toEqual([
      "NOT CONFIRMED: Onshape has not given its shape yet, so the picture has an older one or none",
      "NOT ON SCREEN: could not be loaded",
      "NOT ON SCREEN: its part is gone from the Part Studio",
      "NOT ON SCREEN: hidden in Onshape",
    ]);
    const { drawn, structuredContent } = yield* look();
    expect(structuredContent.notes).toEqual([...notes, "Only 1 of 403 parts are drawn."]);
    // Also in the picture itself, which can end up without its text.
    const caption = drawn!.request.caption;
    expect(caption.slice(1)).toEqual(notes.map((text) => ({ text, warning: true })));
  }),
);

live("says no size of an assembly that Onshape has not confirmed, nor what follows from it", () =>
  Effect.gen(function* () {
    const { look } = yield* connect({
      status: { ...status, robot: { ...status.robot!, isWhole: false, isUnconfirmed: true } },
    });
    const { structuredContent } = yield* look({ views: [{ azimuth: 0, elevation: 0 }] });
    expect(structuredContent).not.toHaveProperty("cameras");
    expect(structuredContent).toMatchObject({
      size: "not known before Onshape has confirmed every shape",
    });
  }),
);

live("the picture says where the cameras were only to who passed one", () =>
  Effect.gen(function* () {
    const { look } = yield* connect({ status });
    for (const args of [{}, { views: ["front"] }])
      expect((yield* look(args)).structuredContent).not.toHaveProperty("cameras");
    const { structuredContent } = yield* look({ views: [{ azimuth: 20, elevation: 10 }] });
    expect(structuredContent).toMatchObject({ cameras: [{ azimuth: 0 }] });
  }),
);

live("R7.5 the picture says that mates and collisions are not checked", () =>
  Effect.gen(function* () {
    const { look } = yield* connect({ status });
    const { drawn } = yield* look();
    expect(drawn!.modelId).toBe("robot file");
    expect(drawn!.request.caption[0]!.text).toBe(
      'The assembly "Practice robot", 405 parts, as in Onshape at the last sync, 2026-03-17T19:12:28.000Z. Mates and collisions are not checked.',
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
    expect(structuredContent.notes).toContain('The assembly has no part or group "Wheel".');
    const nothing = yield* look({ only: ["Wheel"] });
    expect(nothing.isError).toBe(true);
    expect(nothing.text).toContain('The assembly has no part or group "Wheel". Nothing was drawn.');
  }),
);

live("R7.7 without a robot, says what the user can do", () =>
  Effect.gen(function* () {
    const { read, look } = yield* connect(null);
    for (const result of [yield* read(), yield* look()]) {
      expect(result.isError).toBe(true);
      expect(result.text).toContain("No assembly is available");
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
    expect(structuredContent.notes).toContain('The assembly has no part or group "a\\nb".');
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

const idIn = (line: string | undefined) => /; id (placed-[\w-]+);/.exec(line ?? "")![1]!;

live("T1 T5 T6 places, moves and takes back, and shows each at its newest place", () =>
  Effect.gen(function* () {
    const { place, read, look, inFileNow } = yield* connect({ status, bodies: ["Tower brace"] });
    const turn = [{ axis: "Z", degrees: 90 }];
    const first = yield* place(
      0,
      { action: "place", part: "Tower brace", at: [138, 80, 352], turn },
      { action: "place", part: "arm p1", name: "Spare", at: [0, 0, 0] },
    );
    const { revision, placed } = first.structuredContent;
    expect(placed.map((line) => line.replace(/placed-[\w-]+/, "ID"))).toEqual([
      '"Tower brace"; id ID; origin at 138, 80, 352 mm, its X points to (0, 1, 0), its Y to (-1, 0, 0), its Z to (0, 0, 1)',
      '"Spare"; id ID; origin at 0, 0, 0 mm',
    ]);
    expect(first.structuredContent.notes[0]).toContain(
      "2 new parts are in the assembly now, not in",
    );
    const list = (yield* read()).structuredContent;
    expect(list.canPlace).toEqual(['"Tower brace"']);
    expect(list.placed.revision).toBe(revision);
    expect(list.placed.parts.map(idIn)).toEqual(placed.map(idIn));
    // It is none of the robot's own parts.
    expect(list.parts.join()).not.toContain("Tower brace");

    const [brace, spare] = placed.map(idIn) as [string, string];
    const old = yield* place(0, { action: "take_back", id: brace });
    expect(old.text).toContain("The placed parts changed since you last read them.");
    yield* look();
    const moved = yield* place(revision, { action: "move", id: brace, at: [0, 0, 1_000] });
    const { drawn, structuredContent } = yield* look({ highlight: ["Tower brace"] });
    // How it lies in its own shape counts too, and an own turn goes with a move.
    expect(drawn!.request.places![brace]).toEqual(UNMOVED.with(12, 0.01).with(14, 1));
    expect(drawn!.request.highlight.map(({ id }) => id)).toEqual([brace]);
    expect(structuredContent.robot).toContain(", with 2 new parts not in Onshape");
    expect(drawn!.request.caption[0]!.text).toContain("with 2 new parts not in Onshape");
    const last = yield* place(moved.structuredContent.revision, { action: "take_back", id: spare });
    expect(last.structuredContent.placed).toEqual([]);
    expect((yield* read()).structuredContent.placed.parts).toHaveLength(1);
    // The last one leaves the picture as well.
    yield* place(last.structuredContent.revision, { action: "take_back", id: brace });
    const empty = yield* look();
    expect(empty.structuredContent.robot).not.toContain("new part");
    expect(empty.drawn!.request.places ?? {}).toEqual({});
    expect(inFileNow()).toEqual([]);
  }),
);

live(
  "L9 L15 places a part that the user has loaded from a link, and tells its versions apart",
  () =>
    Effect.gen(function* () {
      const source = {
        ...assembly.sources[0]!,
        documentId: OnshapeDocumentId.make("7".repeat(24)),
        versionId: OnshapeVersionId.make("5".repeat(24)),
      };
      const spring = { source, partId: "JHD", name: 'Gas "spring"\nhere', tab: "Springs" };
      const newer = { ...source, versionId: OnshapeVersionId.make("6".repeat(24)) };
      const bought = [
        { ...spring, version: "V4" },
        { ...spring, source: newer, version: "V5" },
        { ...spring, partId: "JHH", name: "Damper", version: "V4" },
        // Loaded before the robot of the same document was opened.
        { ...spring, source: { ...source, documentId: assembly.ref.documentId }, version: "V1" },
      ];
      const { place, read } = yield* connect({ status, bodies: ["Tower brace"], bought });
      const { canPlace } = (yield* read()).structuredContent;
      expect(canPlace.map((one) => JSON.parse(one))).toEqual([
        'Gas "spring"\nhere (Springs, V4)',
        'Gas "spring"\nhere (Springs, V5)',
        "Damper (Springs, V4)",
        "Tower brace",
      ]);
      const at = [0, 0, 0];
      const unclear = yield* place(0, { action: "place", part: spring.name, at });
      expect(unclear.text).toContain("2 different parts are called");
      // The short name does where there is only one.
      const { isError, structuredContent } = yield* place(
        0,
        { action: "place", part: JSON.parse(canPlace[1]!), at },
        { action: "place", part: "Damper", at },
      );
      expect(isError).toBe(false);
      expect(structuredContent.placed.map((line) => line.split(";")[0])).toEqual([
        '"Gas \\"spring\\"\\nhere"',
        '"Damper"',
      ]);
    }),
);

live("offers and places a loaded part while the draft is being rebuilt", () =>
  Effect.gen(function* () {
    const versionId = OnshapeVersionId.make("5".repeat(24));
    const documentId = OnshapeDocumentId.make("7".repeat(24));
    const source = { ...assembly.sources[0]!, documentId, versionId };
    const bought = [{ source, partId: "JHD", name: "Damper", tab: "Springs", version: "V4" }];
    const { place, read } = yield* connect({ status, bought, isRebuilding: () => true });
    const { canPlace, notes } = (yield* passingTime(read())).structuredContent;
    expect(canPlace).toEqual(['"Damper (Springs, V4)"']);
    expect(notes.join()).toContain("what it makes is not in `canPlace` now");
    const part = "Damper (Springs, V4)";
    expect((yield* place(0, { action: "place", part, at: [0, 0, 0] })).isError).toBe(false);
  }),
);

live("L15 long names and long lists hide neither a version nor the draft's own parts", () =>
  Effect.gen(function* () {
    const documentId = OnshapeDocumentId.make("7".repeat(24));
    const long = "Gas spring with a very long name ".repeat(5);
    const bought = Array.from({ length: 45 }, (_, at) => ({
      source: {
        ...assembly.sources[0]!,
        documentId,
        versionId: OnshapeVersionId.make(String(at).padStart(24, "0")),
      },
      partId: "JHD",
      name: long,
      tab: "A tab with a long name too, longer than most",
      version: `V${at}`,
    }));
    const { place, read } = yield* connect({ status, bodies: [long], bought });
    const { canPlace, notes } = (yield* read()).structuredContent;
    expect(new Set(canPlace).size).toBe(41);
    // The newest are the ones that the user has just chosen.
    expect(/, (V\d+)\)"$/.exec(canPlace[39]!)?.[1]).toBe("V44");
    expect(notes.join()).toContain("5 more parts can be placed by their name.");
    const at = [0, 0, 0];
    const one = yield* place(0, { action: "place", part: JSON.parse(canPlace[1]!), at });
    expect(one.isError).toBe(false);
    // All of one name, whoever they are from, are never told apart by a guess.
    const unclear = yield* place(one.structuredContent.revision, {
      action: "place",
      part: JSON.parse(canPlace.at(-1)!),
      at,
    });
    expect(unclear.text).toContain("different parts are called");
  }),
);

live("L15 two bought parts never have one name, however long theirs are", () =>
  Effect.gen(function* () {
    const source = {
      ...assembly.sources[0]!,
      documentId: OnshapeDocumentId.make("7".repeat(24)),
      versionId: OnshapeVersionId.make("5".repeat(24)),
    };
    const newer = { ...source, versionId: OnshapeVersionId.make("6".repeat(24)) };
    const screw = "18-8 Stainless Steel Socket Head Screw, 10-32 x";
    const bought = [
      { source, partId: "JHD", name: "Gas spring", tab: "Springs", version: "Release 2026-01-15" },
      {
        source: newer,
        partId: "JHD",
        name: "Gas spring",
        tab: "Springs",
        version: "Release 2026-01-22",
      },
      {
        source,
        partId: "JHH",
        name: `${screw} 1/2`,
        tab: "Socket head screws, metric and imperial",
        version: "V4",
      },
      {
        source,
        partId: "JHL",
        name: `${screw} 3/4`,
        tab: "Socket head screws, metric and imperial",
        version: "V4",
      },
      // Nothing but their ids is different.
      { source, partId: "JHP", name: "Part 1", tab: "Tab", version: "V4" },
      { source, partId: "JHT", name: "Part 1", tab: "Tab", version: "V4" },
    ];
    const { place, read } = yield* connect({ status, bought });
    const { canPlace } = (yield* read()).structuredContent;
    expect(new Set(canPlace).size).toBe(6);
    // Whole where there is room, and with what tells them apart in any case.
    const names = canPlace.map((line): string => JSON.parse(line));
    expect(names.slice(0, 2)).toEqual([
      "Gas spring (Springs, Release 2026-01-15)",
      "Gas spring (Springs, Release 2026-01-22)",
    ]);
    expect(names[2]).toContain("1/2 (");
    expect(names[3]).toContain("3/4 (");
    expect(canPlace.join()).not.toContain('…"');
    const edits = canPlace.map((line) => ({
      action: "place",
      part: JSON.parse(line),
      at: [0, 0, 0],
    }));
    const { isError, structuredContent } = yield* place(0, ...edits);
    expect(isError).toBe(false);
    expect(structuredContent.placed).toHaveLength(6);
  }),
);

live("T2 T3 T8 refuses to guess, and to touch what is in Onshape", () =>
  Effect.gen(function* () {
    const bodies = ["Arm plate", "Rib", "Rib"];
    const { place, read } = yield* connect({ status, bodies });
    const refusals = [
      [{ action: "place", part: "Arm plate", at: [0, 0, 0] }, '2 different parts are called "Arm'],
      [{ action: "place", part: "Rib", at: [0, 0, 0] }, '2 different parts are called "Rib"'],
      [{ action: "place", part: "Wing\nx", at: [0, 0, 0] }, 'There is no part "Wing\\nx" to place'],
      [{ action: "place", part: "Old spacer", at: [0, 0, 0] }, 'There is no part "Old spacer"'],
      [{ action: "move", id: "arm p1", at: [0, 0, 0] }, '"arm p1" is in Onshape already'],
      [{ action: "take_back", id: "nobody" }, 'No placed part has the id "nobody"'],
      [{ action: "place", part: "arm p1", at: [0, 0, 200_000] }, "at most 100 m away"],
    ] as const;
    for (const [edit, answer] of refusals) {
      // Together with one that would be fine, and that must not be there afterwards.
      const fine = { action: "place", part: "arm p1", at: [0, 0, 0] };
      const { isError, text } = yield* place(0, fine, edit);
      expect(isError).toBe(true);
      expect(JSON.parse(text).message).toContain(answer);
    }
    expect((yield* place(0, { action: "place", part: "arm p1", at: [0, 0, 0] })).isError).toBe(
      false,
    );
    expect((yield* read()).structuredContent.placed.parts).toHaveLength(1);
  }),
);

/** Time passes faster until the call has its answer. */
const passingTime = <A, E, R>(call: Effect.Effect<A, E, R>, step: Duration.Input = "5 seconds") =>
  Effect.raceFirst(
    call,
    TestClock.withLive(Effect.sleep("20 millis")).pipe(
      Effect.andThen(TestClock.adjust(step)),
      Effect.forever,
    ),
  );

live("does not wait for ever for a part that is still being rebuilt", () =>
  Effect.gen(function* () {
    let isRebuilding = false;
    const world = { status, bodies: ["Tower brace"], isRebuilding: () => isRebuilding };
    const { place, read } = yield* connect(world);
    const at = [0, 0, 0];
    const own = yield* place(0, { action: "place", part: "Tower brace", at });
    isRebuilding = true;
    // One of its own parts is on the robot already, and drawing that would wait as well.
    const { revision, placed: mine } = own.structuredContent;
    const [id] = mine.map(idIn);
    const answer = yield* passingTime(read({ ids: [id, "arm p1"] }));
    const { parts, canPlace, placed, where, notes } = answer.structuredContent;
    // The sizes in the picture are those from before the rebuild.
    expect(where!.map((line) => /; id ([^;]+);/.exec(line)![1])).toEqual(["arm p1"]);
    expect(notes.join()).toContain(`is not known before your part is rebuilt: "${id}"`);
    expect(parts.length).toBeGreaterThan(0);
    expect(placed.parts).toHaveLength(1);
    // Nothing would mean that the part makes nothing.
    expect(canPlace).toBeUndefined();
    expect(notes.join()).toContain("Your part is still being rebuilt");
    expect(notes.join()).not.toContain("no longer makes");
    const named = yield* passingTime(place(revision, { action: "place", part: "Tower brace", at }));
    expect(named.text).toContain("Your part is still being rebuilt");
    // Nobody has to wait for a copy of what is on the robot.
    expect((yield* place(revision, { action: "place", part: "arm p1", at })).isError).toBe(false);
  }),
);

live("says that what comes from the open part is older than the robot, and places none of it", () =>
  Effect.gen(function* () {
    const world: {
      status: CadAssemblyStatus;
      bodies: ReadonlyArray<string>;
      partLag?: CadPartAndRobot.PartLag;
    } = { status, bodies: ["Tower brace"], partLag: "not-read" };
    const { place, read, look } = yield* connect(world);
    const brace = { action: "place", part: "Tower brace", at: [0, 0, 0] };
    const OLDER = "The part you have open is OLDER THAN THE ASSEMBLY";
    const refused = yield* place(0, brace);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(OLDER);
    expect(refused.text).toContain("Nothing was changed.");
    const { notes, placed } = (yield* read()).structuredContent;
    expect(notes[0]).toContain(OLDER);
    expect(placed.parts).toEqual([]);
    // The robot's own parts are as new as the robot, by their id and by their name.
    for (const [revision, part] of ["arm p1", "Arm plate"].entries()) {
      const copy = yield* place(revision, { ...brace, part });
      expect(copy.isError).toBe(false);
      expect(copy.text).not.toContain(OLDER);
    }
    expect((yield* look()).text).not.toContain(OLDER);
    // With work in it the user goes on from the old state, and the agent does too.
    world.partLag = "has-work";
    const own = yield* place(2, brace);
    expect(own.isError).toBe(false);
    expect(own.structuredContent.notes[0]).toContain(OLDER);
    const { structuredContent, drawn } = yield* look();
    expect(structuredContent.notes[0]).toContain(OLDER);
    expect(drawn!.request.caption[1]).toMatchObject({ warning: true });
    expect(drawn!.request.caption[1]!.text).toContain(OLDER);
  }),
);

live("takes nothing from the open part when the robot is synced while that is rebuilt", () =>
  Effect.gen(function* () {
    let isSyncedMeanwhile = true;
    const { place, read } = yield* connect({
      status,
      bodies: ["Tower brace"],
      isSyncedMeanwhile: () => isSyncedMeanwhile,
    });
    const brace = { action: "place", part: "Tower brace", at: [0, 0, 0] };
    expect((yield* place(0, brace)).text).toContain("The assembly was synced just now.");
    expect((yield* read()).text).toContain("The assembly was synced just now.");
    isSyncedMeanwhile = false;
    expect((yield* read()).structuredContent.placed.parts).toEqual([]);
    expect((yield* place(0, brace)).isError).toBe(false);
  }),
);

live("shows the old picture, and says so, while the robot is being read", () =>
  Effect.gen(function* () {
    const world: { status: CadAssemblyStatus; lag?: CadPartAndRobot.RobotLag } = { status };
    const { place, look } = yield* connect(world);
    yield* place(0, { action: "place", part: "arm p1", at: [0, 0, 0] });
    expect((yield* look()).isError).toBe(false);
    world.lag = "being-read";
    const { isError, structuredContent } = yield* look();
    expect(isError).toBe(false);
    expect(structuredContent.notes[0]).toContain("The assembly is OLDER THAN THE OPEN PART");
  }),
);

live("shows the old picture, and says so, when that begins only while the agent waits", () =>
  Effect.gen(function* () {
    let isBeingRead = false;
    const is = () => isBeingRead;
    const { place, look } = yield* connect({ status, drawWaits: is, fellBehind: is });
    yield* place(0, { action: "place", part: "arm p1", at: [0, 0, 0] });
    expect((yield* look()).text).not.toContain("drawn anew");
    isBeingRead = true;
    const { isError, structuredContent } = yield* passingTime(look(), "250 millis");
    expect(isError).toBe(false);
    expect(structuredContent.notes[0]).toContain("The assembly is OLDER THAN THE OPEN PART");
    expect(structuredContent.notes[1]).toContain("could not be drawn anew in time");
    expect(yield* Clock.currentTimeMillis).toBeLessThan(55_000);
  }),
);

live("a placement ends within a minute, however often it has to ask about the part", () =>
  Effect.gen(function* () {
    const { place } = yield* connect({
      status,
      bodies: ["Tower brace"],
      isRebuilding: () => true,
      isBroughtUpToDate: true,
      partLagTakes: "15 seconds",
    });
    const brace = { action: "place", part: "Tower brace", at: [0, 0, 0] };
    const { text } = yield* passingTime(place(0, brace), "250 millis");
    expect(text).toContain("Your part is still being rebuilt");
    expect(yield* Clock.currentTimeMillis).toBeLessThan(60_000);
  }),
);

live("says so too when the robot fell behind while the agent waited for something else", () =>
  Effect.gen(function* () {
    let isBehind = false;
    const { read, look } = yield* connect({ status, fellBehind: () => isBehind });
    const OLDER = "The assembly is OLDER THAN THE OPEN PART";
    expect((yield* read()).text).not.toContain(OLDER);
    isBehind = true;
    expect((yield* read()).structuredContent.notes[0]).toContain(OLDER);
    expect((yield* look()).structuredContent.notes[0]).toContain(OLDER);
    // Also when what was asked for is not on the old robot.
    const nothing = yield* look({ only: ["New bracket"] });
    expect(nothing.isError).toBe(true);
    expect(nothing.text).toContain(OLDER);
    expect(nothing.text).toContain("Nothing was drawn.");
  }),
);

live("shows a robot that was brought up to the open part for this very question", () =>
  Effect.gen(function* () {
    const { look } = yield* connect({ status, isBroughtUpToDate: true });
    expect((yield* look()).isError).toBe(false);
  }),
);

live("T4 T6 T7 says where pieces are, which have no shape, and keeps a long list short", () =>
  Effect.gen(function* () {
    const world = { status, bodies: ["Gone brace"], shapeless: ["Gone brace"] };
    const { place, read, look } = yield* connect(world);
    const { where, notes } = (yield* read({ ids: ["arm p1", "gone"] })).structuredContent;
    expect(where).toEqual([
      '"Arm plate <1>"; id arm p1; origin at 138, 0, 0 mm; box X 100..200, Y 0..50, Z -12.3..0 mm',
    ]);
    expect(notes).toContain(
      'Not drawn at the moment, or still to be confirmed by Onshape, so nobody knows where or how large: "gone".',
    );

    const many = Array.from({ length: 50 }, () => ({
      action: "place",
      part: "arm p1",
      at: [0, 0, 0],
    }));
    const one = yield* place(0, { action: "place", part: "Gone brace", at: [0, 0, 0] });
    const two = yield* place(one.structuredContent.revision, ...many);
    yield* place(two.structuredContent.revision, ...many);
    const list = (yield* read()).structuredContent;
    expect(list.placed.parts).toHaveLength(60);
    expect(list.notes).toContain("41 more placed parts are not listed.");
    const { drawn, structuredContent } = yield* look();
    const gone = structuredContent.notes.find((note) => note.includes("no shape now"));
    expect(gone).toMatch(
      /^Not in the picture, because it has no shape now: "Gone brace" \(placed-/,
    );
    expect(drawn!.request.caption).toContainEqual({ text: gone, warning: true });
  }),
);

live(
  "T3 T4 hears of a move that came too late for its merge, which only the user can make up for",
  () =>
    Effect.gen(function* () {
      const { place, read, merge } = yield* connect({ status });
      yield* place(0, { action: "place", part: "arm p1", name: "Spare plate", at: [500, 0, 0] });
      yield* merge;
      const { placed, notes } = (yield* read()).structuredContent;
      expect(placed.parts).toEqual([]);
      expect(notes).toContain(
        '"Spare plate" is in Onshape where it was when the user sent it. It was moved here after that, to: origin at 500, 0, 0 mm. Only the user can move it there, in Onshape.',
      );
    }),
);

live(
  "T6 what is taken back during a sync is not in the picture, although the file still has it",
  () =>
    Effect.gen(function* () {
      let isSyncing = false;
      const world = { status, bodies: ["Tower brace"], isSyncing: () => isSyncing };
      const { place, look, inFileNow } = yield* connect(world);
      const edit = { action: "place", part: "Tower brace", at: [0, 0, 0] };
      const { structuredContent } = yield* place(0, edit);
      yield* look();
      isSyncing = true;
      const brace = idIn(structuredContent.placed[0]!);
      yield* place(structuredContent.revision, { action: "take_back", id: brace });
      const { drawn } = yield* look({ hide: ["Motor"] });
      expect(inFileNow()).toEqual([brace]);
      expect(drawn!.request.hide).toEqual(["arm gear motor", brace]);
    }),
);

live("T5 an old list of another robot is refused, although both count from 0", () =>
  Effect.gen(function* () {
    const { place, read } = yield* connect({ status, bodies: ["Tower brace"] });
    const other = { ...assembly.ref, elementId: OnshapeElementId.make(`${id("a").slice(0, -1)}b`) };
    const edit = { action: "place", part: "Tower brace", at: [0, 0, 0] };
    const { isError, text } = yield* place(revisionOf({ on: other, revision: 0 }, assembly), edit);
    expect(isError).toBe(true);
    expect(text).toContain("The placed parts changed since you last read them.");
    const { placed } = (yield* read()).structuredContent;
    expect(placed.parts).toEqual([]);
    expect((yield* place(placed.revision, edit)).isError).toBe(false);
  }),
);

live(
  "T2 T7 long names that look the same are never told apart by a guess, and a long list ends",
  () =>
    Effect.gen(function* () {
      const long = "x".repeat(79);
      const bodies = [
        `${long}yy`,
        `${long}…`,
        ...Array.from({ length: 50 }, (_, at) => `Rib ${at}`),
      ];
      const { place, read } = yield* connect({ status, bodies });
      const { canPlace, notes } = (yield* read()).structuredContent;
      expect(canPlace).toHaveLength(40);
      expect(notes).toContain("12 more parts can be placed by their name.");
      const edit = { action: "place", part: JSON.parse(canPlace[0]!), at: [0, 0, 0] };
      const { isError, text } = yield* place(0, edit);
      expect(isError).toBe(true);
      expect(text).toContain("2 different parts are called");
    }),
);

live("T5 a chat never places on the robot of another one", () =>
  Effect.gen(function* () {
    const { place } = yield* connect(null);
    const { isError, text } = yield* place(0, { action: "place", part: "arm p1", at: [0, 0, 0] });
    expect(isError).toBe(true);
    expect(text).toContain("No assembly is available");
  }),
);

it("T1 says of a small turn that there is one", () => {
  const place = placeOfWords({ at: [0, 0, 0], turn: [{ axis: "Z", degrees: 0.5 }] });
  expect(wordsOfPlace(place)).toContain("its X points to (1, 0.0087, 0)");
});

it("T1 turns about the robot's axes, one after the other", () => {
  const X = { axis: "X", degrees: 90 } as const;
  const Z = { axis: "Z", degrees: 90 } as const;
  const words = (...turn: Array<typeof X | typeof Z>) =>
    wordsOfPlace(placeOfWords({ at: [1, 2, 3], turn })).replace("origin at 1, 2, 3 mm, its ", "");
  expect(words(Z, X)).toBe("X points to (0, 0, 1), its Y to (-1, 0, 0), its Z to (0, -1, 0)");
  expect(words(X, Z)).toBe("X points to (0, 1, 0), its Y to (0, 0, 1), its Z to (1, 0, 0)");
  // Four of them end exactly where they began.
  expect(placeOfWords({ at: [0, 0, 0], turn: [Z, Z, Z, Z] })).toEqual(UNMOVED);
});

/** A part that was drawn here, or one with a base in a document of this id. */
const draftIn = (
  documentId: string | null,
  isMerged: boolean,
  workspaceId: string = assembly.ref.workspaceId,
): CadDraft => {
  const feature = {
    featureId: OnshapeFeatureId.make("own-1"),
    featureType: "extrude",
    name: "Gusset",
  } as CadDraft["workingFeatures"][number];
  return {
    manifest:
      documentId === null
        ? null
        : {
            formatVersion: 1,
            name: "Gusset",
            source: {
              ...assembly.ref,
              documentId: OnshapeDocumentId.make(documentId),
              workspaceId: OnshapeWorkspaceId.make(workspaceId),
            },
            accountId: OnshapeUserId.make(id("4")),
            apiVersion: "v17",
            serializationVersion: "1.2.26",
            libraryVersion: 3149,
            featureStatuses: {},
            syncedAt: "2026-03-17T19:12:28.000Z",
          },
    baseFeatures: isMerged ? [feature] : [],
    workingFeatures: [feature],
    variableTables: [],
    variableStudios: [],
    variableChanges: [],
    revision: 3,
    operations: [],
    workingFilesProblem: null,
    historySince: 1,
  };
};
const LINK_NOTE = /empty tab in the assembly's document.*together.*Send to Onshape/;

for (const [title, draft, note] of [
  ["drawn from nothing", draftIn(null, false), LINK_NOTE],
  ["linked elsewhere and not merged", draftIn(id("e"), false), LINK_NOTE],
  [
    "of another document",
    draftIn(id("e"), true),
    /another Onshape document.*take them back, then paste the link.*"Add a bought part"/,
  ],
  [
    "of another workspace of the robot's document",
    draftIn(DOCUMENT, true, id("8")),
    /another workspace of the assembly's document.*take them back, then use the copy from the assembly's/,
  ],
  ["of the robot's document", draftIn(DOCUMENT, true), null],
  ["missing", undefined, /Only the user can send them.*No part has to be open/],
] as const)
  live(`F10 tells the agent how the user sends what is placed, with a part ${title}`, () =>
    Effect.gen(function* () {
      const { place } = yield* connect({ status, bodies: ["Gusset"], ...(draft && { draft }) });
      const edit = { action: "place", part: draft ? "Gusset" : "arm p1", at: [0, 0, 0] };
      const { structuredContent } = yield* place(0, edit);
      const { notes } = structuredContent;
      expect(notes).toHaveLength(note === null ? 1 : 2);
      if (note !== null) expect(notes[1]).toMatch(note);
    }),
  );

const frame = { at: [0, 0.31, 0.455], x: [0, 1, 0], z: [-1, 0, 0] };
const mateOf = (
  name: string,
  kind: Extract<CadMateFeature, { readonly _tag: "mate" }>["kind"],
  sides: readonly [string, string],
  more: Partial<Pick<CadMateFeature, "isOff" | "state" | "owner">> = {},
): CadMateFeature => {
  const endOf = (path: string) => ({ path: path === "" ? [] : path.split(" "), frame });
  return {
    _tag: "mate",
    owner: [],
    id: `id-${name}`,
    name,
    isOff: false,
    state: "ok",
    kind,
    ends: [endOf(sides[0]), endOf(sides[1])],
    ...more,
  };
};
const matesWith = (features: ReadonlyArray<CadMateFeature>, more: Partial<CadMates> = {}) => ({
  features,
  patterns: [],
  fixed: [],
  notKnown: { owners: [], fixed: [], unread: 0 },
  ...more,
});
const held = [
  piece("frame", "Frame <1>", PLATE),
  piece("arm", "Arm <1>", null),
  piece("arm p1", "Arm plate <1>", PLATE),
  piece("arm p2", "Arm plate <2>", PLATE),
  piece("nut", "Nut <1>", BOLT),
].map((one) => ({ ...one, transform: UNMOVED }));
const heldMates = matesWith(
  [
    mateOf("Pivot", "revolute", ["arm p1", "frame"]),
    { ...mateOf("Plates", "fastened", ["arm p1", "arm p2"]), owner: ["arm"] },
    mateOf("Stop", "slider", ["arm p2", "frame"], { state: "broken" }),
    mateOf("Old", "fastened", ["nut", "frame"], { isOff: true }),
  ],
  { fixed: [["frame"]] },
);

live("find mate targets on exactly one copy, including its working mate frames", () =>
  Effect.gen(function* () {
    const { mates } = yield* connect({ status, pieces: held, mates: heldMates });
    expect((yield* mates({ only: "targets" })).isError).toBe(true);
    expect((yield* mates({ only: "targets", of: ["arm p1", "nut"] })).isError).toBe(true);
    const { lines } = (yield* mates({ only: "targets", of: ["arm p1"] })).structuredContent;
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('connector of "Pivot"');
    expect(lines[0]).toContain("0, 310, 455 mm");
    expect(lines[2]).toContain("8 mm hole");
    expect(lines[3]).toContain("1000 mm² flat face");
    expect(
      (yield* mates({ only: "targets", of: ["nut"] })).structuredContent.notes.join(" "),
    ).toContain("holes and shafts may be missing");
    expect((yield* mates({ only: "targets", of: ["Arm plate"] })).structuredContent.lines).toEqual(
      [],
    );
  }),
);

live(
  "a mate preview moves just a new shaft in the picture, warns about interference and rejects an old pick",
  () =>
    Effect.gen(function* () {
      const { mates, look, place, read } = yield* connect({
        status,
        pieces: held,
        mates: heldMates,
      });
      const inserted = yield* place(0, {
        action: "place",
        part: "arm p1",
        name: "Shaft",
        at: [140, 0, 0],
      });
      const id = idIn(inserted.structuredContent.placed[0]);
      const target = (id: string, name: string) =>
        Effect.map(mates({ only: "targets", of: [id] }), ({ structuredContent }) => {
          const line = structuredContent.lines.find((line) => line.includes(name))!;
          return { id, pick: /pick ([\w-]+)/.exec(line)![1]! };
        });
      const move = yield* target(id, "shaft");
      const onto = yield* target("arm p1", "8 mm hole");
      const mate = { kind: "revolute", move, onto, offsetMm: 3 };
      const preview = yield* look({ mate });
      expect(preview.isError).toBe(false);
      expect(preview.drawn!.request.places).toEqual({
        [id]: UNMOVED.with(12, expect.closeTo(0.01, 8)).with(14, expect.closeTo(0.203, 8)),
      });
      expect(preview.drawn!.request.caption[0]!.text).toContain("Preview");
      expect(preview.structuredContent.notes.join(" ")).toContain("turn");
      expect(preview.structuredContent.notes.join(" ")).not.toContain("one possible turn");
      expect(preview.structuredContent.notes.join(" ")).toContain("wider");
      expect((yield* read()).structuredContent.placed.revision).toBe(
        inserted.structuredContent.revision,
      );
      expect((yield* look()).drawn!.request.places![id]![12]).toBeCloseTo(0.15);
      yield* place(inserted.structuredContent.revision, { action: "move", id, at: [160, 0, 0] });
      expect((yield* look({ mate })).text).toContain("Pick again");
    }),
);

// A synced connector may have moved. Neither a new model of the same edit nor a new edit of
// the same shape may reuse the picks. A redraw between ends must not produce a mixed picture.
live("mate preview uses one draft drawing for geometry, picks and the rendered picture", () =>
  Effect.gen(function* () {
    let modelId = "local";
    let draftRevision = 7;
    let changeBetweenEnds = false;
    const { mates, look } = yield* connect({
      status,
      pieces: [...held, { ...piece("axle", "Axle", BOLT), transform: UNMOVED }],
      mates: heldMates,
      mateDrawing: (id) => ({
        modelId: changeBetweenEnds && id === "axle" ? "local" : modelId,
        draftRevision,
      }),
    });
    const pick = (id: string) =>
      Effect.map(mates({ only: "targets", of: [id] }), ({ structuredContent }) => {
        expect(structuredContent.lines.join(" ")).not.toContain("connector of");
        return { id, pick: /pick ([\w-]+)/.exec(structuredContent.lines[0]!)![1]! };
      });
    const mate = { kind: "revolute", move: yield* pick("axle"), onto: yield* pick("arm p1") };
    const local = yield* look({ mate });
    expect(local.drawn?.modelId).toBe("local");
    expect(local.structuredContent.notes.join(" ")).toContain("draft");
    modelId = "exact";
    expect((yield* look({ mate })).isError).toBe(true);
    const exact = { ...mate, move: yield* pick("axle"), onto: yield* pick("arm p1") };
    expect((yield* look({ mate: exact })).drawn?.modelId).toBe("exact");
    changeBetweenEnds = true;
    expect((yield* look({ mate: { ...exact, move: mate.move } })).isError).toBe(true);
    changeBetweenEnds = false;
    draftRevision++;
    expect((yield* look({ mate: exact })).isError).toBe(true);
    expect((yield* look()).drawn?.modelId).toBe("robot file");
  }),
);

live(
  "mate preview refuses a fixed or held part and draws a free existing part without committing it",
  () =>
    Effect.gen(function* () {
      const pieces = [...held, { ...piece("axle", "Axle", PLATE), transform: UNMOVED }];
      const { mates, look } = yield* connect({ status, pieces, mates: heldMates });
      const end = (id: string, target = "") =>
        Effect.map(mates({ only: "targets", of: [id] }), ({ structuredContent }) => ({
          id,
          pick: /pick ([\w-]+)/.exec(
            structuredContent.lines.find((line) => line.includes(target))!,
          )![1]!,
        }));
      const move = yield* end("axle");
      const onto = yield* end("arm p1", "8 mm hole");
      const mate = { kind: "slider", move, onto, rangeMm: [-5, 15] };
      const preview = yield* look({ mate });
      expect(preview.structuredContent.notes.join(" ")).toContain("slide");
      expect(preview.drawn!.request.places!.axle![0]).toBeCloseTo(1, 8);
      expect(preview.drawn!.request.places!.axle![10]).toBeCloseTo(-1, 8);
      expect(preview.structuredContent.notes.join(" ")).toContain("one possible turn");
      expect(Object.keys(preview.drawn!.request.places!)).toEqual(["axle"]);
      expect((yield* look({ mate: { ...mate, move: yield* end("frame") } })).isError).toBe(true);
      expect((yield* look({ mate: { ...mate, move: onto, onto: move } })).isError).toBe(true);
      expect((yield* look({ mate: { ...mate, onto: move } })).isError).toBe(true);
      expect((yield* look({ mate: { ...mate, move: { ...move, pick: onto.pick } } })).isError).toBe(
        true,
      );
      expect((yield* look({ mate, hide: ["axle"] })).isError).toBe(true);
      expect((yield* look()).drawn!.request.places).toEqual({});
    }),
);

live("A3 A4 says what each mate allows, where, and what is broken, and never that it moves", () =>
  Effect.gen(function* () {
    const { mates, read } = yield* connect({ status, pieces: held, mates: heldMates });
    const { structuredContent } = yield* mates();
    expect(structuredContent).toEqual({
      summary: [
        "4 mates, 0 groups, 0 relations, as Onshape lists them. Limits were not read.",
        "1 body of several parts that are fastened or grouped. Mates let sides turn (1).",
        '1 broken: "Stop". 1 switched off.',
        "1 piece fixed in place.",
        'Only mates that are off, broken or at rest name 1: "Nut <1>".',
      ],
      lines: [
        '"Stop" lets slide "Arm plate <2>" (arm p2), 2 parts together and "Frame <1>" (frame); axis (-1, 0, 0) through 0, 310, 455 mm; BROKEN in Onshape; id id-Stop',
        '"Old" fastens "Nut <1>" (nut) and "Frame <1>" (frame); SWITCHED OFF; id id-Old',
        '"Pivot" lets turn "Arm plate <1>" (arm p1), 2 parts together and "Frame <1>" (frame); axis (-1, 0, 0) through 0, 310, 455 mm; id id-Pivot',
        '"Plates" fastens "Arm plate <1>" (arm p1), 2 parts together and "Arm plate <2>" (arm p2), 2 parts together; in "Arm <1>" (arm); id arm id-Plates',
        '"Frame <1>" (frame): fixed in place',
      ],
      nextCursor: null,
      notes: [],
    });
    expect((yield* read()).structuredContent.mates).toEqual(structuredContent.summary);
  }),
);

live("A11 answers about one part, by id or name, with what it is fastened to", () =>
  Effect.gen(function* () {
    const { mates } = yield* connect({ status, pieces: held, mates: heldMates });
    const about = (yield* mates({ of: ["Arm plate <2>", "Wheel"] })).structuredContent;
    expect(about.lines[0]).toBe(
      '"Arm plate <2>" (arm p2): its mates lead to something fixed in place or to the origin; fastened or grouped with "Arm plate <1>" (arm p1)',
    );
    expect(about.lines.slice(1).map((line) => /^"(\w+)"/.exec(line)?.[1])).toEqual([
      "Stop",
      "Plates",
    ]);
    expect(about.notes.join(" ")).toContain('no part or group "Wheel"');
    expect((yield* mates({ of: ["Nut"] })).structuredContent.lines).toContain(
      '"Nut <1>" (nut): only mates that are off, broken or at rest name it, and it is not fixed',
    );
    expect((yield* mates({ only: "unnamed" })).structuredContent.lines).toHaveLength(1);
    expect((yield* mates({ only: "joints" })).structuredContent.lines).toHaveLength(2);
    expect((yield* mates({ only: "broken" })).structuredContent.lines).toHaveLength(2);
  }),
);

live("A14 B2 stays short for a large robot, and no name can pass for a line of its own", () =>
  Effect.gen(function* () {
    const pieces = Array.from({ length: 744 }, (_, at) => ({
      ...piece(`k${at}`, `Kind ${at} <1>`, PLATE),
      transform: UNMOVED,
    }));
    const kinds = ["revolute", "slider", "cylindrical", "planar", "ball", "fastened"] as const;
    const features = Array.from({ length: 400 }, (_, at) =>
      mateOf(`M${at}"\nFixed`, kinds[at % 6]!, [`k${at}`, `k${at + 1}`], {
        state: at % 7 === 0 ? "broken" : at % 11 === 0 ? "unknown" : "ok",
      }),
    );
    const { mates, read } = yield* connect({ status, pieces, mates: matesWith(features) });
    const short = (yield* read()).structuredContent.mates;
    expect(short.length).toBeLessThanOrEqual(6);
    expect(short.join("").length).toBeLessThan(900);
    expect(short.join("")).not.toContain("\n");
    const first = (yield* mates()).structuredContent;
    expect([first.lines.length, first.nextCursor]).toEqual([60, 60]);
  }),
);

live("A13 says once that nothing is fixed, and does not list every part for it", () =>
  Effect.gen(function* () {
    const free = matesWith([mateOf("Pivot", "revolute", ["arm p1", "frame"])]);
    const { mates } = yield* connect({ status, pieces: held, mates: free });
    expect((yield* mates()).structuredContent.summary).toContain(
      "Nothing was found that is fixed in place or held to the assembly's origin.",
    );
  }),
);

live("H1 says what it does not know instead of that there is none", () =>
  Effect.gen(function* () {
    const unsaid = matesWith([], { notKnown: { owners: [[]], fixed: [], unread: 2 } });
    const { mates } = yield* connect({ status, pieces: held, mates: unsaid });
    const { summary } = (yield* mates()).structuredContent;
    expect(summary).toContain("Weaver does not know whether anything is fixed in place.");
    expect(summary.join(" ")).not.toContain("No mate or group names");
    expect(summary[0]).toMatch(
      /^NOT KNOWN COMPLETELY: no mate, group or relation could be read\. 2 entries could not be read\. There can be more/,
    );
    const { lines } = (yield* mates({ only: "unnamed" })).structuredContent;
    expect(lines).toContain('"Nut <1>" (nut): Weaver could not determine what holds it');
    expect(lines.join(" ")).not.toContain("no mate");
  }),
);

live("A10 a robot from an older Weaver has not read them, and that is not none", () =>
  Effect.gen(function* () {
    const { mates } = yield* connect({ status, pieces: held });
    const { summary, lines } = (yield* mates()).structuredContent;
    expect(summary[0]).toMatch(/^What holds the parts was NOT READ, so never say/);
    expect(lines).toEqual([]);
  }),
);

live("says that something is held to the origin only when a working mate does it", () =>
  Effect.gen(function* () {
    const toOrigin = mateOf("Ground", "fastened", ["frame", ""], { isOff: true, state: "broken" });
    const { mates } = yield* connect({ status, pieces: held, mates: matesWith([toOrigin]) });
    const { summary } = (yield* mates()).structuredContent;
    expect(summary).toContain(
      "Nothing was found that is fixed in place or held to the assembly's origin.",
    );
    expect(summary).toContain('1 broken: "Ground". 1 switched off, 1 of them broken too.');
  }),
);

live("says so when Onshape did not say whether the only mate to the origin works", () =>
  Effect.gen(function* () {
    const toOrigin = mateOf("Ground", "fastened", ["frame", ""], { state: "unknown" });
    const { mates } = yield* connect({ status, pieces: held, mates: matesWith([toOrigin]) });
    expect((yield* mates()).structuredContent.summary).toContain(
      "A mate names the assembly's origin, and Onshape did not say whether it works.",
    );
    expect((yield* mates({ of: ["frame"] })).structuredContent.lines[0]).toContain(
      "only by a mate of which Onshape did not say whether it works",
    );
  }),
);

live("tells apart mates of one name, and says when a joint cannot do what it allows", () =>
  Effect.gen(function* () {
    const pieces = ["left", "right"].flatMap((one) => [
      { ...piece(one, `Module <${one}>`, null), transform: UNMOVED },
      { ...piece(`${one} plate`, "Plate <1>", PLATE), transform: UNMOVED },
      { ...piece(`${one} shaft`, "Shaft <1>", PLATE), transform: UNMOVED },
    ]);
    const pivots = ["left", "right"].map((one) => ({
      ...mateOf("Pivot", "revolute", [`${one} shaft`, `${one} plate`], { owner: [one] }),
      id: "pivot",
    }));
    const gear: CadMateFeature = {
      _tag: "relation",
      owner: [],
      id: "gear",
      name: 'Gear"\n; id other',
      isOff: false,
      state: "ok",
      kind: "gear",
      mates: pivots.map(({ owner, id }) => ({ owner, id })),
      ratio: 0.5,
      length: null,
      isReversed: true,
    };
    const stiff = { ...mateOf("Weld", "fastened", ["left shaft", "left plate"]), owner: ["left"] };
    const hold = mateOf("Hold", "fastened", ["left", ""]);
    const { mates } = yield* connect({
      status,
      pieces,
      mates: matesWith([...pivots, gear, stiff, hold], {
        patterns: [
          {
            owner: [],
            id: "pattern",
            name: "Linear 1",
            isOff: false,
            state: "ok",
            from: [{ seed: ["left"], copies: [["right"]] }],
          },
        ],
      }),
    });
    const { lines } = (yield* mates()).structuredContent;
    expect(lines).toContain(
      '"Gear\\"\\n; id other" gear relation of "Pivot" (left pivot) and "Pivot" (right pivot); ratio 0.5; reversed; id gear',
    );
    const [left, right] = ["left", "right"].map((one) =>
      lines.find((line) => line.endsWith(`id ${one} pivot`))!,
    );
    expect(left).toContain("but both sides are fastened or grouped together as well");
    expect(right).not.toContain("but both sides");
    expect(lines.at(-1)).toBe(
      'The pattern "Linear 1" copies "Module <left>" (left) to "Module <right>" (right); the pattern alone does not say what holds the copies',
    );
    // What holds the module says something about the shaft in it, and is not said to hold that.
    const shaft = (yield* mates({ of: ["left shaft"] })).structuredContent.lines;
    expect(shaft.find((line) => line.includes('"Hold"'))).toMatch(
      /^Names a group around what you asked about: /,
    );
  }),
);

live("reading the mates never asks Onshape", () =>
  Effect.gen(function* () {
    let asked = 0;
    const onLags = () => void (asked += 1);
    const { mates } = yield* connect({
      status,
      pieces: held,
      mates: heldMates,
      onLags,
      fellBehind: () => true,
    });
    const { notes } = (yield* mates()).structuredContent;
    expect(asked).toBe(0);
    expect(notes.join(" ")).toContain("OLDER THAN THE OPEN PART");
  }),
);

live("says of a part in a fixed or patterned module what is said of the module", () =>
  Effect.gen(function* () {
    const pieces = ["left", "right"].flatMap((one) => [
      { ...piece(one, `Module <${one}>`, null), transform: UNMOVED },
      { ...piece(`${one} shaft`, "Shaft <1>", PLATE), transform: UNMOVED },
    ]);
    const pattern = { owner: [], id: "pattern", name: "Linear 1", isOff: false } as const;
    const { mates } = yield* connect({
      status,
      pieces,
      mates: matesWith([mateOf("Old", "fastened", ["left", ""], { isOff: true })], {
        fixed: [["left"]],
        patterns: [
          { ...pattern, state: "broken", from: [{ seed: ["left"], copies: [["right"]] }] },
        ],
      }),
    });
    const copied =
      'The pattern "Linear 1" copies "Module <left>" (left) to "Module <right>" (right); BROKEN in Onshape; the pattern alone does not say what holds the copies';
    expect((yield* mates({ of: ["left shaft"] })).structuredContent.lines).toEqual([
      '"Shaft <1>" (left shaft): a group around it is fixed in place, and of the part itself no mate was found that leads to anything fixed',
      'Names a group around what you asked about: "Old" fastens "Module <left>" (left) and the assembly\'s origin; SWITCHED OFF; id id-Old',
      copied,
    ]);
    expect((yield* mates({ only: "broken" })).structuredContent.lines).toContain(copied);
    expect((yield* mates({ only: "joints" })).structuredContent.lines).toEqual([]);
  }),
);

live("an answer without a list of mates never looks like a robot without mates", () =>
  Effect.gen(function* () {
    // What is fixed is said apart from the mates, so it can be known without them.
    const unsaid = matesWith([], {
      fixed: [["frame"]],
      notKnown: { owners: [[]], fixed: [], unread: 0 },
    });
    const { mates, read } = yield* connect({ status, pieces: held, mates: unsaid });
    for (const args of [{}, { of: ["arm p1"] }, { only: "joints" }, { only: "broken" }]) {
      const { summary, lines } = (yield* mates(args)).structuredContent;
      expect(summary[0]).toMatch(
        /^NOT KNOWN COMPLETELY: no mate, group or relation could be read\./,
      );
      expect(lines.length).toBeGreaterThan(0);
      // The count of nothing was what agents took for the answer.
      expect([...summary, ...lines].join(" ")).not.toMatch(/\b0 (mates|bodies|groups)/);
    }
    expect((yield* read()).structuredContent.mates[0]).toContain(
      "never say that the assembly has no",
    );
  }),
);

live("an incomplete list with some mates says so before it counts them", () =>
  Effect.gen(function* () {
    const some = { ...heldMates, notKnown: { owners: [["arm"]], fixed: [], unread: 0 } };
    const { mates } = yield* connect({ status, pieces: held, mates: some });
    const { summary, lines } = (yield* mates()).structuredContent;
    expect(summary[0]).toMatch(/^NOT KNOWN COMPLETELY: so far 4 mates\. There can be more/);
    expect(lines.join(" ")).toContain('"Pivot" lets turn');
    const nut = (yield* mates({ of: ["nut"], only: "joints" })).structuredContent.lines;
    expect(nut).toEqual([
      "Of what could be read, nothing is about this. There can be more that was not read.",
    ]);
    expect((yield* mates({ cursor: 60 })).structuredContent.lines).toEqual([
      "There are no more lines.",
    ]);
  }),
);

live("never counts no mates while there are some it does not know", () =>
  Effect.gen(function* () {
    const common = { owner: [], isOff: false, state: "ok" } as const;
    const features: ReadonlyArray<CadMateFeature> = [
      { _tag: "group", ...common, id: "G", name: "Group 1", members: [["frame"], ["nut"]] },
      {
        _tag: "other",
        ...common,
        id: "T",
        name: "Tangent 1",
        type: "geometryMate",
        names: [["nut"]],
      },
    ];
    const { mates } = yield* connect({ status, pieces: held, mates: matesWith(features) });
    expect((yield* mates()).structuredContent.summary[0]).toBe(
      "1 group, 1 of a kind that Weaver does not know, as Onshape lists them. Limits were not read.",
    );
  }),
);

live("says of an incomplete list that has only a group that it is incomplete, and no zero", () =>
  Effect.gen(function* () {
    const only: CadMateFeature = {
      _tag: "group",
      owner: [],
      id: "G",
      name: "Group 1",
      isOff: false,
      state: "ok",
      members: [["frame"], ["nut"]],
    };
    const { mates } = yield* connect({
      status,
      pieces: held,
      mates: matesWith([only], { notKnown: { owners: [["arm"]], fixed: [], unread: 1 } }),
    });
    const { summary, notes } = (yield* mates()).structuredContent;
    expect(summary[0]).toMatch(
      /^NOT KNOWN COMPLETELY: so far 1 group\. 1 entry could not be read\./,
    );
    expect(summary.join(" ")).not.toMatch(/\b0 (mates|relations)/);
    expect(notes).toEqual([]);
  }),
);

const nutTo = (id: string) => ({
  action: "place",
  part: "Nut <1>",
  at: [0, 0, 10],
  hold_to: { id },
});
const free = matesWith([mateOf("Pivot", "revolute", ["arm p1", "frame"])]);

live("holds a new part in the same step that places it, and keeps that when it is moved", () =>
  Effect.gen(function* () {
    const { place, read } = yield* connect({ status, pieces: held, mates: free, canHold: true });
    const { placed } = (yield* place(0, nutTo("frame"))).structuredContent;
    expect(placed[0]).toMatch(
      /origin at 0, 0, 10 mm; to be held together with "Frame <1>" \(frame\)$/,
    );
    const id = /id (placed-[^;]+)/.exec(placed[0]!)![1]!;
    const move = { action: "move", id, at: [0, 0, 20] };
    expect((yield* place(1, move)).structuredContent.placed[0]).toMatch(
      /0, 0, 20 mm; to be held together with "Frame <1>" \(frame\)$/,
    );
    const said = (yield* read()).structuredContent.placed.parts[0]!;
    expect(said).toContain('placed by the agent; to be held together with "Frame <1>"');
    const loose = { action: "hold", id, hold_to: { nothing: "It only shows where it could go." } };
    expect((yield* place(2, loose)).structuredContent.placed[0]).toMatch(/20 mm$/);
  }),
);

live("says why a part cannot hold a new one, and then changes nothing", () =>
  Effect.gen(function* () {
    const pattern = { owner: [], id: "P", name: "P", isOff: false, state: "ok" } as const;
    const mates = matesWith(
      [
        {
          _tag: "group",
          owner: [],
          id: "G",
          name: "Group 1",
          isOff: true,
          state: "ok",
          members: [["both"], ["frame"]],
        },
        mateOf("Doubt", "fastened", ["doubt", "nut"], { state: "unknown" }),
      ],
      { patterns: [{ ...pattern, from: [{ seed: ["nut"], copies: [["copy"]] }] }] },
    );
    const more = ["both", "copy", "doubt"].map((one) => ({
      ...piece(one, `Part ${one} <1>`, PLATE),
      transform: UNMOVED,
    }));
    const hidden = { ...piece("away", "Cover <1>", PLATE, "hidden"), transform: UNMOVED };
    const pieces = [...held, ...more, hidden];
    const { place, read } = yield* connect({ status, pieces, mates, canHold: true });
    for (const [id, why] of [
      ["wheel", "no part of the assembly"],
      ["arm", "a group of parts"],
      ["arm p1", "inside a group"],
      ["away", "not shown"],
      ["both", "in a group with other parts"],
      ["copy", "a pattern made it"],
      ["doubt", "did not say enough"],
    ] as const) {
      const refused = yield* place(0, nutTo(id));
      expect(refused.isError, id).toBe(true);
      expect(refused.text, id).toContain(why);
      expect(refused.text, id).toContain("Nothing was changed.");
    }
    expect((yield* read()).structuredContent.placed.parts).toEqual([]);
    const without = yield* place(0, { ...nutTo("frame"), hold_to: undefined });
    expect(without.isError).toBe(true);
  }),
);

live("holds nothing to a part of a robot that was synced since it was read", () =>
  Effect.gen(function* () {
    const { place } = yield* connect({ status, pieces: held, mates: free, canHold: true });
    const before = { ...assembly.ref, microversionId: OnshapeMicroversionId.make(id("9")) };
    const asRead = revisionOf({ on: assembly.ref, revision: 0 }, { ref: before });
    const refused = yield* place(asRead, nutTo("frame"));
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("changed since you last read them");
    const loose = { ...nutTo("frame"), hold_to: { nothing: "It only shows where it could go." } };
    const { revision, placed } = (yield* place(asRead, loose)).structuredContent;
    // Nor after another edit, which says nothing about the robot.
    const nut = /id (placed-[^;]+)/.exec(placed[0]!)![1]!;
    const late = yield* place(revision, { action: "hold", id: nut, hold_to: { id: "frame" } });
    expect(late.text).toContain("changed since you last read them");
  }),
);

live("agents cannot hold anything while that is switched off", () =>
  Effect.gen(function* () {
    const { place } = yield* connect({ status, pieces: held, mates: free });
    const { hold_to: _, ...loose } = nutTo("frame");
    const { placed } = (yield* place(0, loose)).structuredContent;
    expect(placed[0]).toMatch(/10 mm$/);
    const id = /id (placed-[^;]+)/.exec(placed[0]!)![1]!;
    const hold = { action: "hold", id, hold_to: { id: "frame" } };
    expect((yield* place(1, hold)).isError).toBe(true);
  }),
);
