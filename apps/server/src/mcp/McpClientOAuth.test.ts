// oxlint-disable effecttsgo/node-builtin-import -- the fake OAuth server is a plain node:http server the client reaches over a real socket
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { McpServerName, type ResolvedMcpServer } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import { storeSignIn } from "./McpClientOAuth.testkit.ts";

interface TokenRequest {
  readonly basic: boolean;
  readonly secretInBody: boolean;
}

/** A sign-in server's token endpoint, which rotates the token it is asked to refresh. */
const oauthServer = () =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly base: string;
          readonly url: string;
          readonly tokenRequests: Array<TokenRequest>;
          /** What the next refresh answers; a normal grant when unset. */
          refresh: { readonly status: number; readonly body: unknown } | undefined;
          /** A refresh with a set answer says it arrived, and sends it once released. */
          held: { readonly arrived: () => void; readonly release: Promise<void> } | undefined;
          readonly close: () => void;
        }>((resolve) => {
          const tokenRequests: Array<TokenRequest> = [];
          const server = NodeHttp.createServer((request, response) => {
            let body = "";
            request.on("data", (chunk) => (body += chunk));
            request.on("end", () => {
              const json = (status: number, value: unknown) => {
                response.writeHead(status, { "content-type": "application/json" });
                response.end(JSON.stringify(value));
              };
              const form = new URLSearchParams(body);
              if (request.url !== "/token" || form.get("grant_type") !== "refresh_token") {
                return json(404, {});
              }
              tokenRequests.push({
                basic: (request.headers.authorization ?? "").startsWith("Basic "),
                secretInBody: form.has("client_secret"),
              });
              const { refresh, held } = mock;
              const answer = () =>
                json(
                  refresh?.status ?? 200,
                  refresh?.body ?? { access_token: "second", expires_in: 3600 },
                );
              if (held === undefined) return answer();
              held.arrived();
              return void held.release.then(answer);
            });
          });
          const mock = {
            base: "",
            url: "",
            tokenRequests,
            refresh: undefined as { readonly status: number; readonly body: unknown } | undefined,
            held: undefined as
              | { readonly arrived: () => void; readonly release: Promise<void> }
              | undefined,
            close: () => server.close(),
          };
          server.listen(0, "127.0.0.1", () => {
            mock.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            mock.url = `${mock.base}/mcp`;
            resolve(mock);
          });
        }),
    ),
    (server) => Effect.sync(server.close),
  );

const layer = McpClientOAuth.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-oauth-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

it.effect("reads a sign-in an earlier version stored, and refreshes it before it expires", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "logs",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    assert.isFalse(yield* oauth.holdsToken(server));
    yield* storeSignIn(server, mock.base);
    assert.isTrue(yield* oauth.holdsToken(server));

    // The first token is inside the refresh margin, so reading it refreshes it once.
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.strictEqual(mock.tokenRequests.length, 1);
    // The token is bound to the URL it was granted for.
    const moved: ResolvedMcpServer = {
      ...server,
      transport: { type: "http", url: `${mock.url}/elsewhere`, headers: [] },
    };
    assert.isUndefined(yield* oauth.accessToken(moved));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("sends a configured client secret only to the sign-in server settings trust", () =>
  Effect.gen(function* () {
    const elsewhere = yield* oauthServer();
    const mock = yield* oauthServer();
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const confidential = (trusted: {
      readonly issuer?: string;
      readonly tokenEndpoint?: string;
    }): ResolvedMcpServer => ({
      name: "mail",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: {
          clientId: "mine",
          clientSecret: { value: "client-secret", sensitive: true },
          ...trusted,
        },
      },
    });
    // Signed in at another origin, which settings pinned.
    const pinned = confidential({ issuer: elsewhere.base });
    yield* storeSignIn(pinned, elsewhere.base);
    // Unpinned or pinned elsewhere, it is retired before its secret goes anywhere.
    assert.isUndefined(yield* oauth.accessToken(confidential({})));
    assert.isUndefined(yield* oauth.accessToken(confidential({ issuer: "https://other.example" })));
    assert.deepStrictEqual(elsewhere.tokenRequests, []);
    assert.strictEqual(yield* oauth.accessToken(pinned), "second");

    // The issuer is the server's own, but its token endpoint is on another origin. A pin matches
    // only that exact address.
    const endpoint = `${elsewhere.base}/token`;
    const split = confidential({ tokenEndpoint: endpoint });
    yield* storeSignIn(split, mock.base, { tokenEndpoint: endpoint });
    const before = elsewhere.tokenRequests.length;
    assert.isUndefined(yield* oauth.accessToken(confidential({})));
    assert.isUndefined(yield* oauth.accessToken(confidential({ tokenEndpoint: `${endpoint}/` })));
    assert.strictEqual(elsewhere.tokenRequests.length, before);
    assert.strictEqual(yield* oauth.accessToken(split), "second");
    assert.deepStrictEqual(mock.tokenRequests, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refreshes a Basic-only client with Basic, and not for another client ID", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server = (clientId: string): ResolvedMcpServer => ({
      name: "basic",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: { clientId, clientSecret: { value: "client-secret", sensitive: true } },
      },
    });
    yield* storeSignIn(server("mine"), mock.base, { basicAuth: true });
    assert.isUndefined(yield* oauth.accessToken(server("someone-else")));
    assert.strictEqual(yield* oauth.accessToken(server("mine")), "second");
    assert.deepStrictEqual(mock.tokenRequests, [{ basic: true, secretInBody: false }]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refreshes at a token endpoint on another host than the issuer", () =>
  Effect.gen(function* () {
    // As PlanetScale does. Without a secret in settings, nothing of the user's goes there.
    const elsewhere = yield* oauthServer();
    const mock = yield* oauthServer();
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "split",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    yield* storeSignIn(server, mock.base, { tokenEndpoint: `${elsewhere.base}/token` });
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.strictEqual(elsewhere.tokenRequests.length, 1);
    assert.deepStrictEqual(mock.tokenRequests, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps a grant through a token-endpoint outage, and forgets one the issuer refuses", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "flaky",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    yield* storeSignIn(server, mock.base);

    // The upstream refused "first" and the token endpoint is down: no token now, grant kept.
    mock.refresh = { status: 503, body: {} };
    assert.isUndefined(yield* oauth.accessToken(server, "first"));
    assert.isTrue(yield* oauth.holdsToken(server));

    // Back up, and answering without `expires_in`: the new token carries no old expiry.
    mock.refresh = { status: 200, body: { access_token: "third" } };
    assert.strictEqual(yield* oauth.accessToken(server, "first"), "third");
    assert.strictEqual(yield* oauth.accessToken(server), "third");

    // A refused client is a settings problem: the grant stays for when it's fixed.
    mock.refresh = { status: 401, body: { error: "invalid_client" } };
    assert.isUndefined(yield* oauth.accessToken(server, "third"));
    assert.isTrue(yield* oauth.holdsToken(server));
    assert.isFalse(yield* oauth.hasEnded(server));

    // The issuer says the grant is gone for good: it is forgotten.
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };
    assert.isUndefined(yield* oauth.accessToken(server, "third"));
    assert.isFalse(yield* oauth.holdsToken(server));
    assert.isTrue(yield* oauth.hasEnded(server));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("doesn't call a sign-in ended while the secret store can't be read", () =>
  Effect.gen(function* () {
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "unreadable",
      transport: { type: "http", url: "https://unreadable.example/mcp", headers: [] },
    };
    assert.isUndefined(yield* oauth.accessToken(server));
    assert.isFalse(yield* oauth.hasEnded(server));
  }).pipe(
    Effect.provide(
      McpClientOAuth.layer.pipe(
        Layer.provide(
          Layer.effect(
            ServerSecretStore.ServerSecretStore,
            Effect.map(ServerSecretStore.ServerSecretStore, (store) => ({
              ...store,
              get: () => store.get("\u0000/not/a/name"),
            })),
          ).pipe(Layer.provide(ServerSecretStore.layer)),
        ),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-oauth-test-" })),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
      ),
    ),
  ),
);

it.effect("keeps a rotated grant when the request that started its refresh is cancelled", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "rotating",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    yield* storeSignIn(server, mock.base);

    // The issuer retires "r" as it answers, and the caller stops before that answer lands.
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    mock.refresh = {
      status: 200,
      body: { access_token: "second", refresh_token: "r2", expires_in: 3600 },
    };
    mock.held = { arrived: arrived.resolve, release: release.promise };
    const request = yield* oauth.accessToken(server).pipe(Effect.forkChild);
    yield* Effect.promise(() => arrived.promise);
    const waiting = yield* oauth.accessToken(server).pipe(Effect.forkChild);
    const cancelling = yield* Fiber.interrupt(request).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    mock.held = undefined;
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };
    release.resolve();
    yield* Fiber.join(cancelling);

    // The refresh finished and saved: a caller waiting behind it never presents "r" again.
    assert.strictEqual(yield* Fiber.join(waiting), "second");
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.strictEqual(mock.tokenRequests.length, 1);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refreshes an idle sign-in ahead of its expiry", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "idle",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    /** Resolves once the next refresh reaches the token endpoint, with no caller asking. */
    const nextRefresh = (accessToken: string) => {
      const arrived = Promise.withResolvers<void>();
      mock.refresh = { status: 200, body: { access_token: accessToken, expires_in: 3600 } };
      mock.held = { arrived: arrived.resolve, release: Promise.resolve() };
      return Effect.promise(() => arrived.promise);
    };
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    yield* storeSignIn(server, mock.base);

    // Used once, it is kept fresh from then on.
    assert.strictEqual(yield* oauth.accessToken(server), "second");

    // That token lasts an hour, so the next refresh comes five minutes before it ends.
    const third = nextRefresh("third");
    yield* TestClock.adjust("55 minutes");
    yield* third;
    assert.strictEqual(yield* oauth.accessToken(server), "third");
    assert.strictEqual(mock.tokenRequests.length, 2);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("signs out of every address one name was signed in at, and no other name", () =>
  Effect.gen(function* () {
    const first = yield* oauthServer();
    const second = yield* oauthServer();
    const named = (name: string, url: string): ResolvedMcpServer => ({
      name,
      transport: { type: "http", url, headers: [] },
    });
    // Two projects can each have one, or a variable in the address changed since.
    const notes = [named("notes", first.url), named("notes", second.url)];
    const other = named("other", first.url);
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    yield* storeSignIn(notes[0]!, first.base);
    yield* storeSignIn(notes[1]!, second.base);
    yield* storeSignIn(other, first.base);
    for (const server of notes) assert.isTrue(yield* oauth.holdsToken(server));

    yield* oauth.signOutOf(McpServerName.make("notes"));
    for (const server of notes) assert.isFalse(yield* oauth.holdsToken(server));
    assert.isTrue(yield* oauth.holdsToken(other));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
