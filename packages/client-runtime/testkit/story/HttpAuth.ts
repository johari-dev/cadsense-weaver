import { expect } from "@effect/vitest";
import {
  type AuthSessionState,
  type EnvironmentId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  type OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadBoundedSnapshot,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadTranscript,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { FetchHttpClient, type HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { PreparedConnection } from "../../src/connection/model.ts";
import * as RpcHttp from "../../src/rpc/http.ts";
import { fetchEnvironmentBoundedThreadSnapshot } from "../../src/state/boundedThreadSnapshotHttp.ts";
import { v2Projection } from "../../src/state/orchestrationV2TestFixtures.ts";
import { resolvePreviewStreamAccess } from "../../src/state/previewStreamAccess.ts";
import { fetchEnvironmentSessionState } from "../../src/state/session.ts";
import { fetchEnvironmentShellSnapshot } from "../../src/state/shellSnapshotHttp.ts";
import { fetchEnvironmentThreadHistoryPage } from "../../src/state/threadHistoryHttp.ts";
import { fetchEnvironmentThreadTranscript } from "../../src/state/threadTranscriptHttp.ts";
import { doStep, expectStep } from "./Actors.ts";
import { createStoryStore, type ClientStoryState, type HostRef, type StoryStep } from "./Runner.ts";

const encodeBoundedSnapshot = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot),
);
const encodeThreadTranscript = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadTranscript),
);

const AUTH = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie", "bearer-access-token"],
  sessionCookieName: "t3_session",
} satisfies AuthSessionState["auth"];
const THREAD = {
  snapshotSequence: 2,
  projection: v2Projection,
} satisfies OrchestrationV2ThreadDetailSnapshot;
const TRANSCRIPT = {
  threadId: v2Projection.thread.id,
  title: v2Projection.thread.title,
  updatedAt: v2Projection.updatedAt,
  items: v2Projection.visibleTurnItems,
} satisfies OrchestrationV2ThreadTranscript;

const FIXTURES = {
  SESSION: {
    authenticated: true,
    auth: AUTH,
    scopes: ["orchestration:read", "orchestration:operate"],
    sessionMethod: "bearer-access-token",
  } satisfies AuthSessionState,
  SHELL: {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: [],
    threads: [],
    archivedThreads: [],
  } satisfies OrchestrationV2ShellSnapshot,
  BOUNDED_THREAD: {
    ...THREAD,
    historyCursor: "older-page",
    hasMoreHistory: true,
    latestLocalTurnOrdinal: 3,
  } satisfies OrchestrationV2ThreadBoundedSnapshot,
  THREAD_HISTORY: {
    snapshotSequence: 2,
    items: [],
    nextCursor: null,
    hasMoreHistory: false,
  } satisfies OrchestrationV2ThreadHistoryPage,
  MCP_THREAD_ID: ThreadId.make("mcp:3534bc83-1c17-4a1e-9118-601c2766d355"),
};

const THREAD_ID = THREAD.projection.thread.id;

type LoadOptions = { readonly threadId?: ThreadId; readonly timeoutMs?: number };
interface LoaderDef {
  readonly path: string;
  readonly expected: unknown;
  readonly wire?: unknown;
  readonly load: (
    prepared: PreparedConnection,
    options: LoadOptions,
  ) => Effect.Effect<unknown, RpcHttp.RemoteEnvironmentRequestError, HttpClient.HttpClient>;
}

const LOADERS = {
  session: {
    path: "/api/auth/session",
    expected: FIXTURES.SESSION,
    load: (prepared, { timeoutMs }) =>
      fetchEnvironmentSessionState({
        prepared,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      }),
  },
  shell: {
    path: "/api/orchestration/shell",
    expected: FIXTURES.SHELL,
    load: (prepared) => fetchEnvironmentShellSnapshot({ prepared }),
  },
  "thread-transcript": {
    path: `/api/orchestration/threads/${THREAD_ID}/transcript`,
    expected: TRANSCRIPT,
    wire: encodeThreadTranscript(TRANSCRIPT),
    load: (prepared) => fetchEnvironmentThreadTranscript({ prepared, threadId: THREAD_ID }),
  },
  "bounded-thread": {
    path: `/api/orchestration/threads/${THREAD_ID}/bounded`,
    expected: FIXTURES.BOUNDED_THREAD,
    wire: encodeBoundedSnapshot(FIXTURES.BOUNDED_THREAD),
    load: (prepared, { threadId = THREAD_ID }) =>
      fetchEnvironmentBoundedThreadSnapshot({ prepared, threadId }),
  },
  "thread-history": {
    path: `/api/orchestration/threads/${THREAD_ID}/history`,
    expected: FIXTURES.THREAD_HISTORY,
    load: (prepared) =>
      fetchEnvironmentThreadHistoryPage({ prepared, threadId: THREAD_ID, cursor: "older-page" }),
  },
  "preview-stream": {
    path: "/api/auth/websocket-ticket/media",
    expected: undefined,
    load: (prepared) => resolvePreviewStreamAccess(prepared),
  },
} satisfies Record<string, LoaderDef>;

type LoaderKind = keyof typeof LOADERS;
const loaderFor = (kind: LoaderKind): LoaderDef => LOADERS[kind];

/** Loaders that read a document; `preview-stream` mints a ticket instead. */
const DOCUMENT_LOADERS = (Object.keys(LOADERS) as ReadonlyArray<LoaderKind>).filter(
  (kind) => kind !== "preview-stream",
);

type EndpointResponse =
  | { readonly kind: "hang-first-gate-second" }
  | { readonly kind: "gate-then-ok" }
  | { readonly kind: "status"; readonly status: number; readonly body: unknown };

interface FetchCall {
  readonly url: string;
  readonly credentials: RequestCredentials | undefined;
}

interface PendingCall {
  readonly host: HostRef;
  readonly fetchCalls: ReadonlyArray<FetchCall>;
  readonly fiber: Fiber.Fiber<Exit.Exit<unknown, unknown>>;
}

const httpAuthStore = createStoryStore(() => ({
  gates: new Map<
    string,
    { readonly requests: Queue.Queue<number>; readonly gate: Deferred.Deferred<void> }
  >(),
  pending: new Map<string, PendingCall>(),
  last: undefined as
    | (Omit<PendingCall, "fiber"> & { readonly outcome: Exit.Exit<unknown, unknown> })
    | undefined,
}));

type HttpAuthContext = ReturnType<typeof httpAuthStore.get>;

const step = <E = never>(
  label: string,
  fn: (state: ClientStoryState, ctx: HttpAuthContext) => Effect.Effect<void, E, Scope.Scope> | void,
): StoryStep => doStep(label, (state) => fn(state, httpAuthStore.get(state)));

const requireValue = <A>(value: A | undefined, message: string): A => {
  if (value === undefined) throw new Error(message);
  return value;
};

const gateKey = (environmentId: EnvironmentId, kind: LoaderKind) => `${environmentId}:${kind}`;

interface FetchOptions extends LoadOptions {
  /** Prepares the request with the browser's cookie instead of the connection's bearer token. */
  readonly cookie?: boolean;
}

const start = Effect.fnUntraced(function* (
  state: ClientStoryState,
  host: HostRef,
  kind: LoaderKind,
  options: FetchOptions,
): Effect.fn.Return<PendingCall, never, Scope.Scope> {
  const current = requireValue(
    yield* state.currentPrepared(host.environmentId),
    `No prepared connection for '${host.environmentId}'`,
  );
  const fetchCalls: Array<FetchCall> = [];
  const observedFetch: typeof globalThis.fetch = (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    fetchCalls.push({ url, credentials: init?.credentials });
    return state.fetchFn(input, init);
  };
  const fiber = yield* loaderFor(kind)
    .load(options.cookie === true ? { ...current, httpAuthorization: null } : current, options)
    .pipe(
      Effect.provide(
        Layer.merge(
          RpcHttp.layerRemoteHttpClient(observedFetch),
          Layer.succeed(FetchHttpClient.Fetch, observedFetch),
        ),
      ),
      Effect.exit,
      Effect.forkScoped({ startImmediately: true }),
    );
  return { host, fetchCalls, fiber };
});

export const HttpAuth = {
  ...FIXTURES,
  DOCUMENT_LOADERS,

  serveAllLoaders: (host: HostRef): StoryStep =>
    step(`host ${host.environmentId} serves all HTTP loaders`, (state) => {
      const fakeHost = state.host(host);
      for (const kind of DOCUMENT_LOADERS) {
        const loader = loaderFor(kind);
        const body = loader.wire ?? loader.expected;
        fakeHost.setHttpHandler(loader.path, () => Effect.succeed(Response.json(body)));
      }
      fakeHost.setHttpPatternHandler(
        "bounded-mcp",
        (pathname) => pathname.includes("/mcp%3A") && pathname.endsWith("/bounded"),
        () => Effect.succeed(Response.json(encodeBoundedSnapshot(FIXTURES.BOUNDED_THREAD))),
      );
      fakeHost.setHttpHandler("/api/auth/websocket-ticket/media", () =>
        Effect.succeed(
          Response.json({ ticket: "media-ticket", expiresAt: "2030-01-01T00:00:00.000Z" }),
        ),
      );
    }),

  respond: (host: HostRef, kind: LoaderKind, mode: EndpointResponse): StoryStep =>
    step(`host ${host.environmentId} ${kind} -> ${mode.kind}`, (state, ctx) =>
      Effect.gen(function* () {
        const loader = loaderFor(kind);
        const fakeHost = state.host(host);
        if (mode.kind === "status") {
          fakeHost.setHttpHandler(loader.path, () =>
            Effect.succeed(Response.json(mode.body, { status: mode.status })),
          );
          return;
        }
        const requests = yield* Queue.unbounded<number>();
        const gate = yield* Deferred.make<void>();
        ctx.gates.set(gateKey(host.environmentId, kind), { requests, gate });
        let attempt = 0;
        fakeHost.setHttpHandler(loader.path, () =>
          Effect.gen(function* () {
            attempt += 1;
            const hangs = mode.kind === "hang-first-gate-second" && attempt === 1;
            yield* Queue.offer(requests, attempt);
            if (hangs) return yield* Effect.never;
            yield* Deferred.await(gate);
            return Response.json(loader.wire ?? loader.expected);
          }),
        );
      }),
    ),

  startFetch: (
    name: string,
    host: HostRef,
    kind: LoaderKind,
    options: FetchOptions = {},
  ): StoryStep =>
    step(`start ${kind} fetch '${name}'`, (state, ctx) =>
      start(state, host, kind, options).pipe(
        Effect.map((call) => {
          ctx.pending.set(name, call);
        }),
      ),
    ),

  awaitFetch: (name: string): StoryStep =>
    step(`await fetch '${name}'`, (_state, ctx) =>
      Effect.gen(function* () {
        const { fiber, ...call } = requireValue(ctx.pending.get(name), `No fetch '${name}'`);
        ctx.pending.delete(name);
        ctx.last = { ...call, outcome: yield* Fiber.join(fiber) };
      }),
    ),

  fetch: (host: HostRef, kind: LoaderKind, options: FetchOptions = {}): StoryStep =>
    step(`fetch ${kind} on ${host.environmentId}`, (state, ctx) =>
      Effect.gen(function* () {
        const { fiber, ...call } = yield* start(state, host, kind, options);
        ctx.last = { ...call, outcome: yield* Fiber.join(fiber) };
      }),
    ),

  awaitRequest: (host: HostRef, kind: LoaderKind): StoryStep =>
    step(`await ${kind} request`, (_state, ctx) =>
      Queue.take(
        requireValue(ctx.gates.get(gateKey(host.environmentId, kind)), "No gate").requests,
      ).pipe(Effect.asVoid),
    ),

  releaseGate: (host: HostRef, kind: LoaderKind): StoryStep =>
    step(`release ${kind} gate`, (_state, ctx) =>
      Deferred.succeed(
        requireValue(ctx.gates.get(gateKey(host.environmentId, kind)), "No gate").gate,
        undefined,
      ).pipe(Effect.asVoid),
    ),

  expectSuccess: (expected: unknown): StoryStep =>
    expectStep("last fetch succeeded", (state) => {
      const { outcome } = requireValue(httpAuthStore.get(state).last, "No fetch recorded");
      if (!Exit.isSuccess(outcome)) {
        throw new Error(`Expected success, failed with: ${Cause.pretty(outcome.cause)}`);
      }
      expect(outcome.value).toEqual(expected);
    }),

  expectLoaded: (kind: LoaderKind): StoryStep => HttpAuth.expectSuccess(loaderFor(kind).expected),

  expectFailure: (expected: Record<string, unknown>): StoryStep =>
    expectStep("last fetch failed", (state) => {
      const { outcome } = requireValue(httpAuthStore.get(state).last, "No fetch recorded");
      if (!Exit.isFailure(outcome)) throw new Error("Expected the fetch to fail");
      expect(Option.getOrThrow(Cause.findErrorOption(outcome.cause))).toMatchObject(expected);
    }),

  /** Checks every HTTP request the last fetch sent. */
  expectRequests: (expected: {
    readonly count: number;
    readonly authorization?: string | undefined;
    readonly credentials?: RequestCredentials | undefined;
    readonly pathnameContains?: string;
    readonly aborted?: ReadonlyArray<boolean>;
  }): StoryStep =>
    expectStep("last fetch's requests", (state) => {
      const call = requireValue(httpAuthStore.get(state).last, "No fetch recorded");
      const requests = state
        .host(call.host)
        .httpRequests.filter((request) => call.fetchCalls.some(({ url }) => url === request.url))
        .slice(-call.fetchCalls.length);
      expect(requests).toHaveLength(expected.count);
      for (const request of requests) {
        if ("authorization" in expected) {
          expect(request.headers.authorization).toBe(expected.authorization);
        }
        if (expected.pathnameContains !== undefined) {
          expect(request.pathname).toContain(expected.pathnameContains);
        }
        if (request.pathname.startsWith("/api/orchestration/")) {
          expect(request.headers[ORCHESTRATION_PROTOCOL_HEADER.toLowerCase()]).toBe(
            ORCHESTRATION_PROTOCOL_VERSION_TEXT,
          );
        }
      }
      if ("credentials" in expected) {
        for (const { credentials } of call.fetchCalls) {
          expect(credentials).toBe(expected.credentials);
        }
      }
      if (expected.aborted !== undefined) {
        expect(requests.map((request) => request.aborted)).toEqual(expected.aborted);
      }
    }),
};
