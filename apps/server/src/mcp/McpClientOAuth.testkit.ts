import type { ResolvedMcpServer } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * Puts a sign-in in the secret store exactly as the versions that could sign in wrote it: token
 * "first", good for one more minute, with the refresh token "r". Nothing writes a new one any more,
 * so this format must stay readable.
 */
export const storeSignIn = Effect.fn("storeSignIn")(function* (
  server: ResolvedMcpServer,
  issuer: string,
  saved: {
    readonly tokenEndpoint?: string;
    readonly basicAuth?: true;
    readonly expiresAt?: number;
  } = {},
) {
  if (server.transport.type !== "http") return yield* Effect.die("Only HTTP servers sign in.");
  const { url, oauth } = server.transport;
  const store = yield* ServerSecretStore.ServerSecretStore;
  const digest = yield* Digest.Digest;
  const text = new TextEncoder();
  const hex = yield* digest.digestHex(Digest.sha256, text.encode(`${server.name}\u0000${url}`));
  yield* store.set(
    `mcp-client-oauth-${hex.slice(0, 32)}`,
    text.encode(
      yield* encode({
        accessToken: "first",
        refreshToken: "r",
        expiresAt: (yield* Clock.currentTimeMillis) + 60_000,
        tokenEndpoint: `${issuer}/token`,
        clientId: oauth?.clientId ?? "registered",
        issuer: `${issuer}/`,
        ...(oauth === undefined ? {} : { configuredClient: true }),
        resource: url,
        url,
        ...saved,
      }),
    ),
  );
});
