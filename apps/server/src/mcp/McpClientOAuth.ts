// Sign-ins to saved MCP servers that an earlier version of Cadsense Weaver made, kept fresh in its
// secret store until the server is removed. Only the MCP gateway reads them, to add them to the
// upstream request; they never reach provider config, logs, transcripts or tool output.
import type { McpServerName, ResolvedMcpServer } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@t3tools/shared/KeyedLock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

/** Safe to show: never carries a URL with a code, a token or a secret. */
export class McpClientOAuthError extends Schema.TaggedError<McpClientOAuthError>()(
  "McpClientOAuthError",
  {
    server: Schema.String,
    detail: Schema.String,
    /** The authorization server refused the grant or client; retrying won't help. */
    rejected: Schema.optional(Schema.Boolean),
  },
) {}

const StoredToken = Schema.fromJsonString(
  Schema.Struct({
    accessToken: Schema.String,
    refreshToken: Schema.optional(Schema.String),
    /** Epoch milliseconds. */
    expiresAt: Schema.optional(Schema.Number),
    tokenEndpoint: Schema.String,
    clientId: Schema.String,
    /** Only a secret the server issued at registration; a registered client's stays in settings. */
    issuedClientSecret: Schema.optional(Schema.String),
    /** The client came from settings, so its secret is read from there and only for this client. */
    configuredClient: Schema.optional(Schema.Boolean),
    /** The authorization server that issued the grant; refresh only goes to its token endpoint. */
    issuer: Schema.String,
    /** The token endpoint takes the client secret only as HTTP Basic. */
    basicAuth: Schema.optional(Schema.Boolean),
    resource: Schema.String,
    /** The server's URL when it was signed in; a changed URL needs a new sign-in. */
    url: Schema.String,
  }),
);
type StoredToken = typeof StoredToken.Type;
const decodeStored = Schema.decodeUnknownOption(StoredToken);
const encodeStored = Schema.encodeEffect(StoredToken);
/** All it takes to tell whose sign-in it is, however damaged the rest. */
const decodeStoredUrl = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ url: Schema.String })),
);
const STORED_FILE = /^(mcp-client-oauth-[0-9a-f]{32})\.bin$/;
const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObject = Schema.decodeUnknownOption(JsonObject);
const REFRESH_MARGIN_MS = 5 * 60_000;
/** The background refresh waits at least this long, so a short-lived or unrefreshable token never spins. */
const BACKGROUND_RETRY_MS = 60_000;
/** RFC 6749 token error codes; anything else an upstream sends is not shown. */
const OAUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "access_denied",
  "server_error",
  "temporarily_unavailable",
]);
/** Metadata and token responses are small JSON; a larger body is not one T3 will hold. */
const MAX_RESPONSE_BYTES = 256 * 1024;
/**
 * Token errors that mean the grant itself is gone. A refused client (`invalid_client`,
 * `unauthorized_client`) is a settings problem: fixing the client recovers the same grant.
 */
const TERMINAL_OAUTH_ERRORS: ReadonlySet<string> = new Set(["invalid_grant"]);
const REQUEST_TIMEOUT = "15 seconds";

const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);

/** The body as text, or undefined once it passes `MAX_RESPONSE_BYTES`; it is read no further. */
const readCapped = <E>(body: Stream.Stream<Uint8Array, E>) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    let over = false;
    return body.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        over = size > MAX_RESPONSE_BYTES;
        if (!over) chunks.push(chunk);
        return !over;
      }),
      Stream.runDrain,
      Effect.map(() => {
        if (over) return undefined;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return new TextDecoder().decode(bytes);
      }),
    );
  });

/** Equal as identifiers: RFC 8414 and 9728 compare them exactly, a trailing slash aside. */
const sameIdentifier = (left: string, right: string) =>
  left.replace(/\/$/, "") === right.replace(/\/$/, "");

const configuredOAuth = (server: ResolvedMcpServer) =>
  server.transport.type === "http" ? server.transport.oauth : undefined;
const configuredSecret = (server: ResolvedMcpServer) =>
  configuredOAuth(server)?.clientSecret?.value || undefined;

/**
 * Where a client from settings may sign in: the issuer pinned in settings, else, when it has a
 * secret, only the server's own origin. Discovery alone never decides where a secret goes.
 */
const configuredIssuerAllowed = (server: ResolvedMcpServer, issuer: string) => {
  const pinned = configuredOAuth(server)?.issuer;
  if (pinned !== undefined) return sameIdentifier(pinned, issuer);
  if (configuredSecret(server) === undefined || server.transport.type !== "http") return true;
  return new URL(issuer).origin === new URL(server.transport.url).origin;
};

/**
 * A client secret from settings goes only to the issuer's own origin or the exact endpoint pinned
 * in settings. Without one, everything sent there (codes, verifiers, a secret the issuer itself
 * issued, refresh tokens) came from that issuer, so the token endpoint its verified metadata
 * names is trusted: providers such as PlanetScale serve it from another host.
 */
const tokenEndpointTrusted = (server: ResolvedMcpServer, issuer: string, endpoint: string) => {
  const pinned = configuredOAuth(server)?.tokenEndpoint;
  // Exactly the pinned address: secrets go where the request goes, slash and all.
  if (pinned !== undefined) return URL.canParse(pinned) && new URL(pinned).href === endpoint;
  if (configuredSecret(server) === undefined) return true;
  return new URL(endpoint).origin === new URL(issuer).origin;
};

/**
 * A grant serves the client and endpoints it was issued for: a settings change of client, issuer
 * or token endpoint retires it before anything is sent with it.
 */
const grantMatches = (
  server: ResolvedMcpServer,
  grant: {
    readonly configuredClient?: boolean | undefined;
    readonly clientId: string;
    readonly issuer: string;
    readonly tokenEndpoint: string;
  },
) => {
  const configured = configuredOAuth(server);
  if (!tokenEndpointTrusted(server, grant.issuer, grant.tokenEndpoint)) return false;
  if (grant.configuredClient !== true) return configured === undefined;
  return configured?.clientId === grant.clientId && configuredIssuerAllowed(server, grant.issuer);
};

export class McpClientOAuth extends Context.Service<
  McpClientOAuth,
  {
    /** A fresh access token; undefined when T3 holds no usable sign-in for the server's URL. */
    readonly accessToken: (
      server: ResolvedMcpServer,
      refused?: string,
    ) => Effect.Effect<string | undefined>;
    readonly holdsToken: (server: ResolvedMcpServer) => Effect.Effect<boolean>;
    /** Whether the sign-in is gone for good. False too while the secret store can't be read. */
    readonly hasEnded: (server: ResolvedMcpServer) => Effect.Effect<boolean>;
    /** Forgets every sign-in held under a server name, whatever address each was made for. */
    readonly signOutOf: (name: McpServerName) => Effect.Effect<void, McpClientOAuthError>;
  }
>()("t3/mcp/McpClientOAuth") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  // Per server, so one slow sign-in server never holds another server's requests.
  const refreshLock = yield* KeyedLock.make<string>();
  /** Grants a refresh rotated that couldn't be saved yet; they stay authoritative until saved. */
  const unsaved = new Map<string, StoredToken>();
  /**
   * The grant each background refresh waits on and the latest config to refresh it with. A read
   * that finds the grant unusable under newer settings removes it, so none goes out stale.
   */
  const backgroundGrants = new Map<
    string,
    { readonly server: ResolvedMcpServer; readonly expiresAt: number }
  >();
  const backgroundRefreshes = yield* FiberMap.make<string>();

  // Name and URL: two projects can give one name different servers, each with its own grant.
  const keyOf = (server: ResolvedMcpServer) =>
    digest
      .digestHex(
        Digest.sha256,
        new TextEncoder().encode(`${server.name}\u0000${urlOf(server) ?? ""}`),
      )
      .pipe(Effect.map((hex) => `mcp-client-oauth-${hex.slice(0, 32)}`));
  const urlOf = (server: ResolvedMcpServer) =>
    server.transport.type === "http" ? server.transport.url : undefined;
  const fail = (server: ResolvedMcpServer, detail: string) =>
    new McpClientOAuthError({ server: server.name, detail });
  /** Status and a JSON object body; redirects are never followed, so a token can't leave. */
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    http.execute(HttpClientRequest.acceptJson(request)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // Span attributes would record discovered and configured URLs.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.flatMap((response) =>
        readCapped(response.stream).pipe(
          Effect.map((text) => ({
            status: response.status,
            body: text === undefined ? undefined : Option.getOrUndefined(decodeJsonObject(text)),
          })),
        ),
      ),
      Effect.timeout(REQUEST_TIMEOUT),
    );

  const readStoredOrFail = Effect.fn("McpClientOAuth.readStored")(function* (
    server: ResolvedMcpServer,
  ) {
    const key = yield* keyOf(server);
    const held = unsaved.get(key);
    const stored =
      held !== undefined
        ? Option.some(held)
        : Option.flatMap(yield* store.get(key), (value) =>
            decodeStored(new TextDecoder().decode(value)),
          );
    return stored.pipe(
      Option.filter((token) => token.url === urlOf(server) && grantMatches(server, token)),
    );
  });
  const readStored = (server: ResolvedMcpServer) =>
    readStoredOrFail(server).pipe(Effect.orElseSucceed(() => Option.none<StoredToken>()));
  const writeStored = Effect.fn("McpClientOAuth.writeStored")(function* (
    server: ResolvedMcpServer,
    token: StoredToken,
  ) {
    const text = yield* encodeStored(token);
    yield* store.set(yield* keyOf(server), new TextEncoder().encode(text));
  });
  const forget = (server: ResolvedMcpServer) =>
    keyOf(server).pipe(
      Effect.tap((key) => Effect.sync(() => unsaved.delete(key))),
      Effect.flatMap(store.remove),
      Effect.ignore,
    );

  /** Only for a grant `readStored` matched to the current client. */
  const clientSecretOf = (server: ResolvedMcpServer, token: StoredToken) =>
    token.issuedClientSecret ??
    (token.configuredClient === true ? configuredSecret(server) : undefined);

  const tokenRequest = Effect.fn("McpClientOAuth.tokenRequest")(function* (
    server: ResolvedMcpServer,
    endpoint: string,
    form: Record<string, string>,
    client: { readonly id: string; readonly secret: string | undefined },
    basicAuthOnly: boolean,
  ) {
    const fields: Record<string, string> = { ...form, client_id: client.id };
    let request = HttpClientRequest.post(endpoint);
    if (client.secret !== undefined) {
      if (basicAuthOnly) {
        request = HttpClientRequest.basicAuth(
          request,
          encodeURIComponent(client.id),
          encodeURIComponent(client.secret),
        );
      } else {
        fields.client_secret = client.secret;
      }
    }
    const response = yield* send(HttpClientRequest.bodyUrlParams(request, fields)).pipe(
      Effect.mapError(() => fail(server, `Couldn't reach ${server.name}'s sign-in server.`)),
    );
    const accessToken = stringOf(response.body?.access_token);
    if (response.status === 200 && accessToken !== undefined) {
      const expiresIn = response.body?.expires_in;
      const refreshToken = stringOf(response.body?.refresh_token);
      const now = yield* Clock.currentTimeMillis;
      return {
        accessToken,
        ...(refreshToken === undefined ? {} : { refreshToken }),
        ...(typeof expiresIn === "number" ? { expiresAt: now + expiresIn * 1000 } : {}),
      };
    }
    // The server's error code only: some descriptions echo the request.
    const sent = stringOf(response.body?.error);
    const code = sent !== undefined && OAUTH_ERROR_CODES.has(sent) ? sent : "";
    return yield* new McpClientOAuthError({
      server: server.name,
      ...((response.status === 400 || response.status === 401) && TERMINAL_OAUTH_ERRORS.has(code)
        ? { rejected: true }
        : {}),
      detail:
        code === "invalid_client"
          ? `${server.name} didn't accept the client. Check its client ID and secret.`
          : `${server.name} didn't accept the sign-in${code ? ` (${code})` : ""}. Start again.`,
    });
  });

  /**
   * A token good for a few more minutes, refreshed when it isn't or when the upstream just
   * refused it; none once it can't be.
   */
  const freshToken = (
    server: ResolvedMcpServer,
    refused?: string,
  ): Effect.Effect<StoredToken | undefined> =>
    keyOf(server).pipe(
      Effect.flatMap((key) =>
        refreshLock
          .withLock(
            key,
            Effect.gen(function* () {
              const stored = yield* readStored(server);
              if (Option.isNone(stored)) return undefined;
              const token = stored.value;
              if (unsaved.has(key)) {
                yield* writeStored(server, token).pipe(
                  Effect.tap(() => Effect.sync(() => unsaved.delete(key))),
                  Effect.ignore,
                );
              }
              const now = yield* Clock.currentTimeMillis;
              const rejected = refused !== undefined && refused === token.accessToken;
              if (
                !rejected &&
                (token.expiresAt === undefined || token.expiresAt - now > REFRESH_MARGIN_MS)
              ) {
                return token;
              }
              if (token.refreshToken === undefined) {
                // A token that still works lasts until it expires; then the user signs in again.
                if (!rejected && token.expiresAt !== undefined && token.expiresAt > now)
                  return token;
                yield* forget(server);
                return undefined;
              }
              const refreshed = yield* tokenRequest(
                server,
                token.tokenEndpoint,
                {
                  grant_type: "refresh_token",
                  refresh_token: token.refreshToken,
                  resource: token.resource,
                },
                { id: token.clientId, secret: clientSecretOf(server, token) },
                token.basicAuth === true,
              ).pipe(Effect.result);
              if (refreshed._tag === "Failure") {
                // The request took time: the old token must still be good now, not when it began.
                const after = yield* Clock.currentTimeMillis;
                const usable =
                  !rejected && token.expiresAt !== undefined && token.expiresAt > after
                    ? token
                    : undefined;
                // Only a refused grant is forgotten; an outage keeps it for the next try.
                if (refreshed.failure.rejected === true && usable === undefined) {
                  yield* forget(server);
                }
                return usable;
              }
              // A refresh without `expires_in` leaves no expiry, not the old token's.
              const { expiresAt: _previous, ...kept } = token;
              const next: StoredToken = {
                ...kept,
                ...refreshed.success,
                refreshToken: refreshed.success.refreshToken ?? token.refreshToken,
              };
              // The issuer may already have retired the old refresh token: until the new grant is
              // saved, it stays the one this process uses.
              yield* writeStored(server, next).pipe(
                Effect.tap(() => Effect.sync(() => unsaved.delete(key))),
                Effect.catch(() =>
                  Effect.sync(() => unsaved.set(key, next)).pipe(
                    Effect.andThen(
                      Effect.logWarning("mcp-client-oauth.save-failed", { server: server.name }),
                    ),
                  ),
                ),
              );
              return next;
              // A caller that stops must not abandon a refresh between the issuer rotating the
              // grant and its save. Waiting for the lock stays interruptible, and each request
              // still ends at its own timeout.
            }).pipe(Effect.uninterruptible),
          )
          .pipe(Effect.tap((token) => keepFresh(key, server, token))),
      ),
    );

  /**
   * Refreshes a grant ahead of its expiry even while nothing calls the server, so a request
   * rarely waits on the issuer and an idle refresh token doesn't lapse. One per server, timed
   * to the newest grant; it ends when the grant can no longer be refreshed, and a sign-out stops it.
   */
  const keepFresh = (key: string, server: ResolvedMcpServer, token: StoredToken | undefined) =>
    Effect.suspend(() => {
      if (token?.refreshToken === undefined || token.expiresAt === undefined) {
        backgroundGrants.delete(key);
        return Effect.void;
      }
      const waitingOn = backgroundGrants.get(key)?.expiresAt;
      backgroundGrants.set(key, { server, expiresAt: token.expiresAt });
      if (waitingOn === token.expiresAt) return Effect.void;
      // Replaces the refresh timed to an older grant, even when this runs inside it.
      return FiberMap.run(backgroundRefreshes, key, refreshAhead(key, token.expiresAt)).pipe(
        Effect.asVoid,
      );
    });

  // Untraced: one span would last as long as the sign-in.
  const refreshAhead = Effect.fnUntraced(function* (key: string, expiresAt: number) {
    for (;;) {
      const due = expiresAt - REFRESH_MARGIN_MS - (yield* Clock.currentTimeMillis);
      yield* Effect.sleep(Duration.millis(Math.max(due, BACKGROUND_RETRY_MS)));
      const grant = backgroundGrants.get(key);
      if (grant?.expiresAt !== expiresAt) return;
      // Only an unchanged grant (the issuer was unreachable) is retried here; a new one has
      // its own refresh, and a lapsed one has none.
      if ((yield* freshToken(grant.server))?.expiresAt !== expiresAt) return;
    }
  });

  /** A token a request can carry now; one the upstream just refused is refreshed first. */
  const accessToken = Effect.fn("McpClientOAuth.accessToken")(function* (
    server: ResolvedMcpServer,
    refused?: string,
  ) {
    return (yield* freshToken(server, refused))?.accessToken;
  });

  /** Whether T3 holds a sign-in for this server at its current URL; reads only the store. */
  const holdsToken = Effect.fn("McpClientOAuth.holdsToken")(function* (server: ResolvedMcpServer) {
    return Option.isSome(yield* readStored(server).pipe(Effect.flatMap(stillUsable)));
  });
  const stillUsable = (stored: Option.Option<StoredToken>) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) =>
        Option.filter(
          stored,
          ({ expiresAt, refreshToken }) =>
            refreshToken !== undefined || expiresAt === undefined || expiresAt > now,
        ),
      ),
    );

  const hasEnded = Effect.fn("McpClientOAuth.hasEnded")(
    function* (server: ResolvedMcpServer) {
      return Option.isNone(yield* readStoredOrFail(server).pipe(Effect.flatMap(stillUsable)));
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => false)),
  );

  const signOut = Effect.fn("McpClientOAuth.signOut")(function* (server: ResolvedMcpServer) {
    const key = yield* keyOf(server);
    backgroundGrants.delete(key);
    yield* FiberMap.remove(backgroundRefreshes, key);
    yield* refreshLock.withLock(
      key,
      Effect.gen(function* () {
        // Unlike a lapsed grant's cleanup, a sign-out the user asked for must not pretend.
        yield* store
          .remove(key)
          .pipe(Effect.mapError(() => fail(server, `Couldn't sign out of ${server.name}.`)));
        // Only now: if the removal failed, a rotated grant held here is still the current one.
        unsaved.delete(key);
      }),
    );
  });

  const signOutOf = Effect.fn("McpClientOAuth.signOutOf")(function* (name: McpServerName) {
    const { directory } = store;
    if (directory === undefined) return;
    const unreadable = () =>
      new McpClientOAuthError({ server: name, detail: `Couldn't read the sign-ins of ${name}.` });
    const files = (yield* fileSystem.exists(directory).pipe(Effect.mapError(unreadable)))
      ? yield* fileSystem.readDirectory(directory).pipe(Effect.mapError(unreadable))
      : [];
    // All are read before the first goes, so one that can't be read leaves everything as it was.
    const theirs: Array<ResolvedMcpServer> = [];
    for (const file of files) {
      const key = STORED_FILE.exec(file)?.[1];
      if (key === undefined) continue;
      const stored = Option.flatMap(
        yield* store.get(key).pipe(Effect.mapError(unreadable)),
        (value) => decodeStoredUrl(new TextDecoder().decode(value)),
      );
      if (Option.isNone(stored)) continue;
      // The key names server and address, and the sign-in knows its address.
      const server: ResolvedMcpServer = {
        name,
        transport: { type: "http", url: stored.value.url, headers: [] },
      };
      if ((yield* keyOf(server)) === key) theirs.push(server);
    }
    yield* Effect.forEach(theirs, signOut, { discard: true });
  });

  return McpClientOAuth.of({ accessToken, holdsToken, hasEnded, signOutOf });
});

export const layer = Layer.effect(McpClientOAuth, make);
