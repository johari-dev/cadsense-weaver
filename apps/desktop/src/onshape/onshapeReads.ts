import {
  OnshapeApiVersion,
  OnshapeBlockedError,
  type OnshapeCall,
  type OnshapeError,
  type OnshapeResponse,
  OnshapeSignedOutError,
  OnshapeTooLargeError,
  OnshapeUnavailableError,
  OnshapeVersionMismatchError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { DEFAULT_PAUSE_SECONDS, type OnshapeGate } from "./OnshapeGate.ts";

export const ONSHAPE_ORIGIN = "https://cad.onshape.com";
export type ReadCall = Extract<OnshapeCall, { readonly route: "read" }>;
const API_VERSION = OnshapeApiVersion.literal;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

const ID = "[0-9a-f]{24}";
const paths = (...shapes: ReadonlyArray<string>) => shapes.map((shape) => new RegExp(`^${shape}$`));
/** Everything the server may read. Ids match exactly, so no path can climb out of its endpoint. */
const SERVER_READS: Record<ReadCall["method"], ReadonlyArray<RegExp>> = {
  GET: paths(
    // What a document is called and what the user may do in it.
    `/documents/${ID}`,
    `/documents/d/${ID}/w/${ID}/(?:currentmicroversion|documenthistory)`,
    `/documents/d/${ID}/[vm]/${ID}/elements`,
    `/documents/d/${ID}/versions`,
    `/variables/d/${ID}/w/${ID}/e/${ID}/variables`,
    `/assemblies/d/${ID}/w/${ID}/e/${ID}`,
    `/thumbnails/d/${ID}/w/${ID}/e/${ID}/s/300x300`,
    // As it was at one version, with its mates and what they were given.
    `/assemblies/d/${ID}/m/${ID}/e/${ID}(?:/features)?`,
    `/parts/d/${ID}/[vm]/${ID}/e/${ID}`,
    `/elements/d/${ID}/m/${ID}/e/${ID}/configuration`,
    `/featurestudios/d/${ID}/[vm]/${ID}/e/${ID}`,
    `/partstudios/d/${ID}/m/${ID}/e/${ID}/(?:features|featurescriptrepresentation)`,
    // At a version for a part that an assembly takes from another document.
    `/partstudios/d/${ID}/[vm]/${ID}/e/${ID}/(?:gltf|tessellatededges)`,
  ),
  // Evaluates a script against the model and cannot change it.
  POST: paths(`/partstudios/d/${ID}/[wvm]/${ID}/e/${ID}/featurescript`),
};

export const isServerRead = ({ method, path }: ReadCall) =>
  SERVER_READS[method].some((shape) => shape.test(path));

/** The path without its ids and kind of version, which is how Onshape describes its endpoints. */
export const endpointOf = ({ method, path }: OnshapeCall) =>
  `${method} ${path.replace(/(?:[wvm]\/)?[0-9a-f]{24}/g, "*").replace(/(\/featureid\/).+/, "$1*")}`;

/** Fails with the contract's error, which has no room for the reason, so that goes to the log. */
export const unavailable = (
  maybeSent: boolean,
  reason: string,
  about: Pick<OnshapeUnavailableError, "answer"> & { readonly cause?: unknown } = {},
) => {
  const { cause, answer } = about;
  return Effect.logWarning("Onshape call failed.", {
    reason,
    ...(cause === undefined ? {} : { cause }),
  }).pipe(
    Effect.andThen(
      Effect.fail(new OnshapeUnavailableError({ maybeSent, ...(answer && { answer }) })),
    ),
  );
};

/** The browser session failed us, before or while reaching Onshape. */
export class BrowserSessionError extends Schema.TaggedError<BrowserSessionError>()(
  "BrowserSessionError",
  { cause: Schema.Defect() },
) {}

/** An answer whose body has not been read yet. */
export interface OnshapeAnswer extends Omit<OnshapeResponse, "body" | "bytes"> {
  readonly bytes: Stream.Stream<Uint8Array, OnshapeUnavailableError>;
}

/** Enough for any message that explains a refusal. */
export const MAX_REFUSAL_BYTES = 1024 * 1024;

/** Fails with `OnshapeTooLargeError` once more than `limit` bytes have arrived. */
export const limitBytes = <E>(bytes: Stream.Stream<Uint8Array, E>, limit: number) =>
  Stream.suspend(() => {
    let length = 0;
    return Stream.tap(bytes, (part) =>
      (length += part.length) > limit
        ? Effect.fail(new OnshapeTooLargeError({ limitBytes: limit }))
        : Effect.void,
    );
  });

/** `Retry-After` is a number of seconds or a date. */
export const retryAfterSeconds = (value: string | null, now: number) => {
  const seconds = /^\d+$/.test(value ?? "")
    ? Number(value)
    : (Date.parse(value ?? "") - now) / 1000;
  return Number.isFinite(seconds) ? Math.max(0, Math.ceil(seconds)) : DEFAULT_PAUSE_SECONDS;
};

const rejectFailure = Effect.fnUntraced(function* ({ status, headers, ok }: Response) {
  if (status === 401) return yield* new OnshapeSignedOutError();
  // The account is out of calls. No wait helps, unlike with a 429, which is about one endpoint.
  if (status === 402) return yield* new OnshapeBlockedError({ reason: "limited" });
  if (status === 429) {
    const now = yield* Clock.currentTimeMillis;
    return yield* new OnshapeBlockedError({
      reason: "limited",
      retryAfterSeconds: retryAfterSeconds(headers.get("retry-after"), now),
    });
  }
  // Onshape refuses in JSON. The firewall in front of it answers with a page or this header.
  const isJson = /^application\/json\b/i.test(headers.get("content-type") ?? "");
  if (headers.has("x-amzn-waf-action") || ((status === 403 || status === 405) && !isJson)) {
    return yield* new OnshapeBlockedError({ reason: "blocked" });
  }
  if (status >= 500)
    return yield* unavailable(true, `Onshape answered with status ${status}.`, {
      answer: "failed",
    });
  const version = headers.get("x-api-version");
  // Error answers may leave the version out. Anything we would use must name it.
  if (version === null ? ok : version !== API_VERSION) {
    return yield* new OnshapeVersionMismatchError({
      expected: API_VERSION,
      actual: version ?? "unknown",
    });
  }
});

const cancelBody = (response: Response) =>
  Effect.promise(async () => {
    await response.body?.cancel().catch(() => undefined);
  });

/**
 * The headers Onshape's own pages send with a POST. It refuses one that does not repeat the profile's
 * XSRF cookie, which must never leave this process.
 */
const postHeaders = Effect.fnUntraced(function* (session: Electron.Session) {
  const [token] = yield* Effect.tryPromise({
    try: () => session.cookies.get({ url: ONSHAPE_ORIGIN, name: "XSRF-TOKEN" }),
    catch: (cause) => new BrowserSessionError({ cause }),
  }).pipe(Effect.orElseSucceed(() => []));
  if (token === undefined) return yield* unavailable(false, "Onshape has not set an XSRF cookie.");
  return { "Content-Type": "application/json", "X-XSRF-TOKEN": token.value };
});

const send = Effect.fn("onshape.read")(function* (
  session: Electron.Session,
  gate: OnshapeGate,
  call: ReadCall,
): Effect.fn.Return<OnshapeAnswer, OnshapeError> {
  const url = new URL(`${ONSHAPE_ORIGIN}/api/${API_VERSION}${call.path}`);
  for (const [name, value] of Object.entries(call.query ?? {})) url.searchParams.set(name, value);
  const post =
    call.method === "POST"
      ? { headers: yield* postHeaders(session), body: yield* Effect.orDie(encodeJson(call.body)) }
      : undefined;
  const response = yield* Effect.tryPromise({
    try: (signal) =>
      session.fetch(url.href, {
        method: call.method,
        headers: {
          Accept: (call.method === "GET" ? call.accept : undefined) ?? "application/json",
          ...post?.headers,
        },
        ...(post === undefined ? {} : { body: post.body }),
        credentials: "include",
        cache: "no-store",
        // The API never redirects, so a redirect would carry the session somewhere unexpected.
        redirect: "error",
        signal,
      }),
    catch: (cause) => new BrowserSessionError({ cause }),
  }).pipe(Effect.catch(({ cause }) => unavailable(true, "The request failed.", { cause })));
  const remaining = response.headers.get("x-rate-limit-remaining");
  yield* gate.remaining(endpointOf(call), remaining);
  yield* rejectFailure(response).pipe(Effect.tapError(() => cancelBody(response)));
  const version = response.headers.get("x-api-version");
  const { body } = response;
  return {
    status: response.status,
    headers: {
      ...(version === null ? {} : { "x-api-version": version }),
      ...(remaining === null ? {} : { "x-rate-limit-remaining": remaining }),
    },
    bytes:
      body === null
        ? Stream.empty
        : Stream.fromReadableStream({
            evaluate: () => body,
            onError: () => new OnshapeUnavailableError({ maybeSent: true }),
          }),
  };
});

/** Sends one read with the profile's cookies, unless calls are stopped. Callers must have checked `call.path`. */
export const read = (session: Electron.Session, gate: OnshapeGate, call: ReadCall) =>
  gate.guard(endpointOf(call), send(session, gate, call));
