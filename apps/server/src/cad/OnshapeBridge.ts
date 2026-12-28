import {
  type CadLocalError,
  CadNotAvailableError,
  DesktopOnshapeCommand,
  DesktopOnshapeEvent,
  type OnshapeCall,
  type OnshapeError,
  type OnshapeResponse,
  type OnshapeSession,
  OnshapeSignedOutError,
  OnshapeUnavailableError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Ndjson from "effect/encoding/Ndjson";

import * as ServerConfig from "../config.ts";
import { readDesktopFd } from "../preview/DesktopBrowserChannel.ts";
import { writeAllToFileDescriptor } from "../resourceTelemetry/DesktopTelemetryReceiver.ts";

// Trace only fixed endpoint words. IDs, feature names and configuration values stay out.
const endpointWords = new Set([
  "documents",
  "assemblies",
  "variables",
  "parts",
  "partstudios",
  "elements",
  "thumbnails",
  "d",
  "w",
  "v",
  "m",
  "e",
  "s",
  "currentmicroversion",
  "documenthistory",
  "versions",
  "features",
  "featurescript",
  "featurescriptrepresentation",
  "gltf",
  "tessellatededges",
  "configuration",
  "workspaces",
  "merge",
  "featureid",
  "updates",
  "300x300",
]);
const pathTemplate = (path: string) =>
  path
    .split("/")
    .map((word) => (!word || endpointWords.has(word) ? word : "*"))
    .join("/");

/** The server's only way to reach Onshape. */
export class OnshapeBridge extends Context.Service<
  OnshapeBridge,
  {
    readonly call: (call: OnshapeCall) => Effect.Effect<OnshapeResponse, OnshapeError>;
    readonly session: Stream.Stream<OnshapeSession, CadLocalError>;
    readonly canReadAhead?: () => boolean;
  }
>()("t3/cad/OnshapeBridge") {}

/** Who is signed in now. Whatever is read or sent for them names them, so that it fails for anybody else. */
export const signedInAccount = Effect.fn("OnshapeBridge.signedInAccount")(function* (
  bridge: OnshapeBridge["Service"],
) {
  const session = Option.getOrUndefined(yield* Stream.runHead(bridge.session));
  return session?._tag === "signed-in" ? session.accountId : yield* new OnshapeSignedOutError();
});

/** Parsing stops everything else the server does. This much takes under a second. */
const MAX_PARSED_BYTES = 64 * 1024 * 1024;
const MAX_UNPARSED_BYTES = 256 * 1024 * 1024;

const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(DesktopOnshapeCommand));
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeEvent = Schema.decodeUnknownOption(DesktopOnshapeEvent);

/** The contract's error has no room for the reason, so that goes to the log. */
const unavailable = (
  error: Pick<OnshapeUnavailableError, "maybeSent" | "answer">,
  reason: string,
) =>
  Effect.logWarning("Onshape call failed.", { reason }).pipe(
    Effect.andThen(Effect.fail(new OnshapeUnavailableError(error))),
  );

/** For an answer without what was asked for: a refusal, or a success that this app does not know. */
export const unusableAnswer = (status: number) =>
  new OnshapeUnavailableError({
    maybeSent: true,
    answer: status >= 200 && status < 300 ? "unreadable" : "failed",
  });

type ResponseEvent = Extract<DesktopOnshapeEvent, { readonly type: "response" }>;

interface WaitingCall {
  /** The body so far. */
  readonly pieces: Array<Uint8Array>;
  readonly answered: Deferred.Deferred<ResponseEvent, OnshapeError>;
}

/** Carries calls to the desktop app, which holds the sign-in and decides what may be sent. */
const makeFromInput = Effect.fn("OnshapeBridge.makeFromInput")(function* (
  input: Stream.Stream<Uint8Array, Error>,
  writeLine: (line: string) => Effect.Effect<void, Error>,
) {
  const session = yield* SubscriptionRef.make(Option.none<OnshapeSession>());
  const waiting = new Map<number, WaitingCall>();
  const writing = yield* Semaphore.make(1);
  let nextId = 0;
  let connected = true;

  const onEvent = Effect.fnUntraced(function* (event: DesktopOnshapeEvent) {
    if (event.type === "session") {
      return yield* SubscriptionRef.set(session, Option.some(event.session));
    }
    const call = waiting.get(event.id);
    // Its caller stopped waiting.
    if (call === undefined) return;
    switch (event.type) {
      case "body":
        call.pieces.push(Buffer.from(event.base64, "base64"));
        return;
      case "response":
        yield* Deferred.succeed(call.answered, event);
        return;
      case "error":
        yield* Deferred.fail(call.answered, event.error);
        return;
    }
  });

  const disconnect = Effect.suspend(() => {
    connected = false;
    return Effect.forEach(
      waiting.values(),
      ({ answered }) => Deferred.fail(answered, new OnshapeUnavailableError({ maybeSent: true })),
      { discard: true },
    );
  });

  yield* input.pipe(
    Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
    Stream.runForEach((value) =>
      Option.match(decodeEvent(value), {
        onNone: () => Effect.logWarning("Ignored an unreadable Onshape event."),
        onSome: onEvent,
      }),
    ),
    Effect.catchCause((cause) => Effect.logWarning("Onshape channel stopped", { cause })),
    Effect.ensuring(disconnect),
    Effect.forkScoped,
  );

  const call = Effect.fn("OnshapeBridge.call")(function* (request: OnshapeCall) {
    const level = request.query?.["precomputedLevelOfDetail"];
    yield* Effect.annotateCurrentSpan({
      "http.request.method": request.method,
      "http.route": pathTemplate(request.path),
      "onshape.route": request.route,
      ...(level && ["FINE", "MEDIUM", "COARSE"].includes(level)
        ? { "onshape.detail": level }
        : request.query?.["angleTolerance"] !== undefined && { "onshape.detail": "tolerance" }),
    });
    if (!connected)
      return yield* unavailable({ maybeSent: false }, "The desktop app disconnected.");
    const id = nextId++;
    const unparsed =
      request.route === "read" && request.method === "GET" && request.accept !== undefined;
    const maxBytes = !unparsed
      ? MAX_PARSED_BYTES
      : request.accept === "image/*"
        ? 512 * 1024
        : MAX_UNPARSED_BYTES;
    const line = yield* encodeCommand({ id, call: request, maxBytes }).pipe(
      Effect.catch(() => unavailable({ maybeSent: false }, "The call is not valid.")),
    );
    const pieces: Array<Uint8Array> = [];
    const answered = yield* Deferred.make<ResponseEvent, OnshapeError>();
    const { status, headers } = yield* Effect.gen(function* () {
      waiting.set(id, { pieces, answered });
      yield* writeLine(`${line}
`).pipe(
        // A line left half written would swallow the next one.
        Effect.uninterruptible,
        Effect.tapError(() => disconnect),
        writing.withPermits(1),
        // The desktop app acts only on whole lines.
        Effect.catch(() => unavailable({ maybeSent: false }, "The call was not sent.")),
      );
      return yield* Deferred.await(answered);
    }).pipe(Effect.ensuring(Effect.sync(() => waiting.delete(id))));
    yield* Effect.annotateCurrentSpan({
      "http.response.status_code": status,
      "http.response.body.size": pieces.reduce((size, piece) => size + piece.byteLength, 0),
    });
    if (unparsed && status < 300) return { status, headers, bytes: Buffer.concat(pieces) };
    if (pieces.length === 0) return { status, headers };
    const body = yield* decodeJson(Buffer.concat(pieces).toString()).pipe(
      // A refusal without its whole message is still an answer.
      Effect.catch(() =>
        status >= 400
          ? Effect.undefined
          : unavailable({ maybeSent: true, answer: "unreadable" }, "Onshape's answer is not JSON."),
      ),
    );
    return { status, headers, ...(body === undefined ? {} : { body }) };
  });

  return OnshapeBridge.of({
    call,
    session: SubscriptionRef.changes(session).pipe(
      Stream.filter(Option.isSome),
      Stream.map((current) => current.value),
    ),
  });
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const inputFd = config.desktopOnshapeFd;
  const controlFd = config.desktopOnshapeControlFd;
  if (inputFd === undefined || controlFd === undefined) {
    return OnshapeBridge.of({
      call: Effect.fn("OnshapeBridge.call")(function () {
        return Effect.fail(new OnshapeUnavailableError({ maybeSent: false }));
      }),
      session: Stream.fail(new CadNotAvailableError()),
    });
  }
  return yield* makeFromInput(yield* readDesktopFd(inputFd), (line) =>
    writeAllToFileDescriptor(controlFd, Buffer.from(line)),
  );
});

/** Leave the last few calls for real work. A refusal or low allowance on any
 * endpoint ends speculative reads for this server session, even after a pause expires. */
export const withReadBudget = (bridge: OnshapeBridge["Service"]) => {
  let allowed = true;
  return OnshapeBridge.of({
    ...bridge,
    canReadAhead: () => allowed,
    call: Effect.fn("OnshapeBridge.observeAllowance")((request: OnshapeCall) =>
      bridge.call(request).pipe(
        Effect.tap(({ headers, status }) =>
          Effect.sync(() => {
            const left = Number.parseInt(headers["x-rate-limit-remaining"] ?? "", 10);
            if (left <= 5 || status === 402 || status === 429) allowed = false;
          }),
        ),
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (error._tag === "OnshapeBlockedError") allowed = false;
          }),
        ),
      ),
    ),
  });
};

export const layer = Layer.effect(OnshapeBridge, Effect.map(make, withReadBudget));
