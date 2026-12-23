/// <reference lib="dom" />
// `test` for the scenarios: e2e's web test plus `t3`, which seeds state and opens the signed-in app.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { test as base, type Cookie } from "@e2e-dev/web";
import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  type ClientSettings,
  CommandId,
  EnvironmentHttpApi,
  MessageId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import {
  Cookies,
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientResponse,
} from "effect/http";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

import { T3_HOME } from "../e2e.config.ts";
import { ScenarioError } from "./shell.ts";

export interface T3Thread {
  readonly threadId: string;
}

export interface T3 {
  /** Creates a folder holding `files` and adds it as a project. Returns its path. */
  readonly project: (
    title: string,
    files?: Readonly<Record<string, string | Uint8Array>>,
  ) => Promise<string>;
  /** Adds an existing folder as a project. */
  readonly addProject: (title: string, folder: string) => Promise<void>;
  /**
   * Starts a thread in a project and plays one turn per message before returning. A turn also
   * ends when it waits for an answer, which a scenario may want to start from.
   * `model` is a dev replay recording unless `provider` names another provider instance:
   * showcase, todo-list, approval, question, multi-turn, command-output.
   */
  readonly thread: (input: {
    readonly project: string;
    readonly title: string;
    readonly messages: ReadonlyArray<string>;
    readonly model?: string;
    readonly provider?: string;
  }) => Promise<T3Thread>;
  /** Sends a message without waiting for its turn: it queues behind a turn that is still open. */
  readonly send: (thread: T3Thread, text: string) => Promise<void>;
  /** The thread as the server has it now. */
  readonly read: (thread: T3Thread) => Promise<OrchestrationV2ThreadProjection>;
  /** Registers a project created through the UI for deletion during fixture teardown. */
  readonly trackProject: (id: string) => void;
  /**
   * Opens the app, signed in, at a path or on a thread `t3.thread` returned. Opening the thread
   * by its link is the reliable way to reach it: a sidebar row covers its own title text.
   */
  readonly open: (target?: string | T3Thread, settings?: Partial<ClientSettings>) => Promise<void>;
}

/** e2e's fixtures are promise functions; this is the one place an Effect becomes a promise. */
export const runPromise = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));

const uuid = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.uuidV4()),
  Effect.provide(NodeCrypto.layer),
);

/** The credential `start-app.ts` gave the dev server. It can be used any number of times. */
const devCredential = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(T3_HOME, "browser-dev-token"));
});

/** A bearer token for the server at `origin`, which the desktop app uses in place of cookies. */
export const bearerToken = Effect.fn("scenario.bearerToken")(function* (origin: string) {
  const client = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: origin });
  const session = yield* client.auth.token({
    payload: {
      grant_type: AuthTokenExchangeGrantType,
      subject_token: yield* devCredential,
      subject_token_type: AuthEnvironmentBootstrapTokenType,
      requested_token_type: AuthAccessTokenType,
      client_label: "scenario",
    },
  });
  return session.access_token;
}, Effect.provide(FetchHttpClient.layer));

/** The app's typed RPC client for the server at `origin`, signed in with the dev credential or `token`. */
export const rpcClient = Effect.fn("scenario.rpcClient")(function* (
  origin: string,
  givenToken?: string,
) {
  const { ticket } = yield* Effect.gen(function* () {
    const client = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: origin });
    const token = givenToken ?? (yield* bearerToken(origin));
    return yield* client.auth.webSocketTicket({
      headers: { authorization: `Bearer ${token}` },
    });
  }).pipe(Effect.provide(FetchHttpClient.layer));
  // Built into the caller's scope: `Effect.provide` would close the socket once `make` returns.
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(
        Socket.layerWebSocket(
          `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(Redacted.value(ticket))}`,
        ),
      ),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeWS.layerWebSocketConstructor),
    ),
  );
  return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
});
type Client = Effect.Success<ReturnType<typeof rpcClient>>;

/** A run that will change without anyone answering it. */
const isUnsettled = (run: OrchestrationV2ThreadProjection["runs"][number]) =>
  ["preparing", "queued", "starting", "running"].includes(run.status);

/** State for the server at `origin`, made through the app's own API: real events, not inserted rows. */
function makeState(origin: string) {
  const projects = new Map<string, ProjectId>();
  const withClient = <A, E, R>(use: (client: Client) => Effect.Effect<A, E, R>) =>
    rpcClient(origin).pipe(Effect.flatMap(use), Effect.scoped);

  const read = (client: Client, threadId: ThreadId) =>
    client["orchestration.getThreadProjection"]({ threadId });
  const settled = (client: Client, threadId: ThreadId) =>
    read(client, threadId).pipe(
      Effect.filterOrFail(
        ({ runs, runtimeRequests }) =>
          runtimeRequests.some((request) => request.status === "pending") ||
          runs.some((run) => run.status === "waiting") ||
          !runs.some(isUnsettled),
        () => new ScenarioError({ message: `Thread ${threadId} is still working.` }),
      ),
      Effect.retry({
        schedule: Schedule.spaced("100 millis"),
        times: 1200,
        while: (error) => error._tag === "ScenarioError",
      }),
    );
  const send = Effect.fn("scenario.send")(function* (
    client: Client,
    threadId: ThreadId,
    text: string,
  ) {
    const { runs } = yield* read(client, threadId);
    const open = runs.some((run) => isUnsettled(run) || run.status === "waiting");
    yield* client["orchestration.dispatchCommand"]({
      type: "message.dispatch",
      commandId: CommandId.make(yield* uuid),
      threadId,
      messageId: MessageId.make(yield* uuid),
      text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: open ? "queue_after_active" : "start_immediately" },
    });
  });

  const addProject = Effect.fn("scenario.addProject")(function* (title: string, folder: string) {
    const projectId = ProjectId.make(yield* uuid);
    const commandId = CommandId.make(yield* uuid);
    const created = yield* withClient((client) =>
      client["projects.mutate"]({
        type: "project.create",
        commandId,
        projectId,
        title,
        workspaceRoot: folder,
      }),
    );
    projects.set(folder, created.id);
  });
  const project = Effect.fn("scenario.project")(function* (
    title: string,
    files: Readonly<Record<string, string | Uint8Array>>,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Its own folder per test: the server and this home outlive one test.
    const workspaces = path.join(T3_HOME, "workspaces");
    yield* fs.makeDirectory(workspaces, { recursive: true });
    const folder = path.join(
      yield* fs.makeTempDirectory({ directory: workspaces, prefix: "w-" }),
      title,
    );
    for (const [file, content] of Object.entries({ "README.md": "", ...files })) {
      yield* fs.makeDirectory(path.dirname(path.join(folder, file)), { recursive: true });
      yield* typeof content === "string"
        ? fs.writeFileString(path.join(folder, file), content)
        : fs.writeFile(path.join(folder, file), content);
    }
    yield* addProject(title, folder);
    return folder;
  });

  const thread = Effect.fn("scenario.thread")(function* (
    client: Client,
    input: Parameters<T3["thread"]>[0],
  ) {
    const projectId = projects.get(input.project);
    if (projectId === undefined) {
      return yield* new ScenarioError({ message: `${input.project} is not a project here.` });
    }
    const instanceId = ProviderInstanceId.make(input.provider ?? "devReplay");
    const model = input.model ?? "multi-turn";
    // A provider lists its models only after its first check, or after the settings change that
    // turned it on.
    const { settings } = yield* client["server.getConfig"]({}).pipe(
      Effect.filterOrFail(
        ({ providers }) =>
          providers.some(
            (provider) =>
              provider.instanceId === instanceId &&
              provider.models.some((candidate) => candidate.slug === model),
          ),
        () => new ScenarioError({ message: `Provider ${instanceId} does not offer ${model}.` }),
      ),
      Effect.retry({
        schedule: Schedule.spaced("250 millis"),
        times: 120,
        while: (error) => error._tag === "ScenarioError",
      }),
    );
    const [first = "Start", ...rest] = input.messages;
    const { threadId } = yield* client["orchestration.launchThread"]({
      commandId: CommandId.make(yield* uuid),
      projectId,
      title: input.title,
      modelSelection: { instanceId, model },
      runtimeMode: settings.defaultRuntimeMode,
      interactionMode: "default",
      initialMessage: { text: first, attachments: [] },
    });
    yield* settled(client, threadId);
    for (const message of rest) {
      yield* send(client, threadId, message);
      yield* settled(client, threadId);
    }
    return { threadId } satisfies T3Thread;
  });

  return {
    state: {
      project: (title, files = {}) => runPromise(project(title, files)),
      addProject: (title, folder) => runPromise(addProject(title, folder)),
      thread: (input) => runPromise(withClient((client) => thread(client, input))),
      send: ({ threadId }, text) =>
        runPromise(withClient((client) => send(client, ThreadId.make(threadId), text))),
      read: ({ threadId }) =>
        runPromise(withClient((client) => read(client, ThreadId.make(threadId)))),
      trackProject: (id) => {
        projects.set(id, ProjectId.make(id));
      },
    } satisfies Omit<T3, "open">,
    // The server outlives the test, so the next one must not see this one's projects.
    cleanup: Effect.suspend(() =>
      projects.size === 0
        ? Effect.void
        : withClient((client) =>
            Effect.forEach(
              projects.values(),
              (projectId) =>
                Effect.flatMap(uuid, (commandId) =>
                  client["projects.mutate"]({
                    type: "project.delete",
                    commandId: CommandId.make(commandId),
                    projectId,
                    force: true,
                  }),
                ),
              { discard: true },
            ),
          ),
    ),
  };
}

const sameSite = { lax: "Lax", strict: "Strict", none: "None" } as const;

/**
 * Signs in the way the pairing page does and returns the session cookies. Opening the page
 * instead races its reload after sign-in against the test's next `app.open`.
 */
const signIn = Effect.fn("scenario.signIn")(function* (baseUrl: string) {
  const credential = yield* devCredential;
  const client = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl });
  // Only the cookies are read: a proof runs this against a base server whose body may differ.
  const response = yield* client.auth
    .browserSession({ payload: { credential }, responseMode: "response-only" })
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.retry({
        schedule: Schedule.spaced("500 millis"),
        while: (error) => {
          if (!HttpClientError.isHttpClientError(error)) return false;
          const status = error.response?.status;
          return (
            error.reason._tag === "TransportError" ||
            status === 502 ||
            status === 503 ||
            status === 504
          );
        },
      }),
      Effect.timeout("15 seconds"),
    );
  // Drops the expired cookies that only clear an older session.
  const cookies = Cookies.mergeIntoArray(
    [],
    baseUrl,
    response.cookies,
    yield* Clock.currentTimeMillis,
  );
  return cookies.map(({ name, value, options = {} }): Cookie => ({
    name,
    value,
    // The server sets no Domain and `Path=/`, which is what a cookie for the origin gets.
    url: baseUrl,
    ...(options.expires && { expires: Math.floor(options.expires.getTime() / 1000) }),
    ...(options.httpOnly !== undefined && { httpOnly: options.httpOnly }),
    ...(options.secure !== undefined && { secure: options.secure }),
    ...(options.sameSite && { sameSite: sameSite[options.sameSite] }),
  }));
}, Effect.provide(FetchHttpClient.layer));

/** The id every thread link starts with, asked of the server the app talks to. */
export const environmentId = (baseUrl: string) =>
  HttpClient.get(`${baseUrl}/.well-known/t3/environment`).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(
      HttpClientResponse.schemaBodyJson(Schema.Struct({ environmentId: Schema.String })),
    ),
    Effect.map((environment) => environment.environmentId),
    Effect.provide(FetchHttpClient.layer),
  );

export const test = base.extend<{ t3: T3 }>({
  t3: async ({ app, browser }, use) => {
    const baseUrl = app.baseUrl ?? "";
    const { state, cleanup } = makeState(baseUrl);
    await use({
      ...state,
      open: async (target = "/", settings) => {
        if (settings) {
          await browser.addInitScript(
            (value) => localStorage.setItem("t3code:client-settings:v1", value),
            JSON.stringify(settings),
          );
        }
        await browser.setCookies(await runPromise(signIn(baseUrl)));
        await app.open(
          typeof target === "string"
            ? target
            : `/${await runPromise(environmentId(baseUrl))}/${target.threadId}`,
        );
      },
    });
    await runPromise(cleanup);
  },
});
