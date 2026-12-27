/** Answers the server's calls to Onshape. This is the one place that picks a route. */
import {
  DesktopOnshapeCommand,
  DesktopOnshapeEvent,
  type OnshapeCall,
  type OnshapeError,
  OnshapeSignedOutError,
  type OnshapeUnavailableError,
  OnshapeWrongAccountError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as OnshapeExplorer from "./explorer/OnshapeExplorer.ts";
import * as OnshapeProfile from "./OnshapeProfile.ts";
import {
  isServerRead,
  limitBytes,
  MAX_REFUSAL_BYTES,
  type OnshapeAnswer,
  unavailable,
} from "./onshapeReads.ts";

/** Bodies travel in pieces this long, so a large answer cannot hold up a small one. */
const PIECE_BYTES = 48 * 1024;
/** Pieces waiting for the server. Reading from Onshape pauses while it is full. */
const OUTBOX_SIZE = 8;
/** Tessellating a large Part Studio can take Onshape a while. The apply route has limits of its own. */
const READ_TIMEOUT = "3 minutes";

const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(DesktopOnshapeCommand));
const decodeId = Schema.decodeUnknownOption(
  Schema.fromJsonString(DesktopOnshapeCommand.mapFields(({ id }) => ({ id }))),
);
const encodeEvent = Schema.encodeEffect(Schema.fromJsonString(DesktopOnshapeEvent));

const pieces = function* (bytes: Uint8Array) {
  for (let start = 0; start < bytes.length; start += PIECE_BYTES) {
    yield Buffer.from(bytes.subarray(start, start + PIECE_BYTES)).toString("base64");
  }
};

/**
 * Lets a caller that is cut off go at once, while `work` is cut off in its own time. A write under way
 * holds its turn until Onshape answers, which must not hold up stopping the server.
 */
const inOwnTime = <A, E>(work: Effect.Effect<A, E>) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const working = yield* Effect.forkDetach(work);
      return yield* restore(Fiber.join(working)).pipe(
        Effect.onInterrupt(() => Effect.sync(() => working.interruptUnsafe())),
      );
    }),
  );

export interface OnshapeConnection {
  readonly events: Stream.Stream<Uint8Array>;
  readonly handleCommandLine: (line: string) => Effect.Effect<void>;
}

export class OnshapeHost extends Context.Service<
  OnshapeHost,
  {
    /** One server's connection. Closing its scope drops the calls that server was waiting for. */
    readonly connect: Effect.Effect<OnshapeConnection, never, Scope.Scope>;
  }
>()("@t3tools/desktop/onshape/OnshapeHost") {}

const make = Effect.gen(function* () {
  const profile = yield* OnshapeProfile.OnshapeProfile;

  const electronWindow = yield* ElectronWindow.ElectronWindow;
  /** The apply route works in a page of one sign-in's session, and ends with it. */
  const explorers = new WeakMap<Electron.Session, OnshapeExplorer.OnshapeExplorer>();
  // A server can stop waiting for a list while its download continues here.
  // Keep three pinned lists in flight across scans. The workspace list has
  // its own single slot on the apply route.
  const studioLists = yield* Semaphore.make(3);
  const opening = yield* Semaphore.make(1);
  const explorerIn = Effect.fnUntraced(function* ({
    session,
    scope,
  }: OnshapeProfile.SignInSession) {
    const existing = explorers.get(session);
    if (existing !== undefined) return existing;
    const explorer = yield* OnshapeExplorer.make(session, profile.guard).pipe(
      Scope.provide(scope),
      Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
    );
    explorers.set(session, explorer);
    return explorer;
  }, opening.withPermits(1));

  const send = (
    current: OnshapeProfile.SignInSession,
    call: OnshapeCall,
    confirm: Effect.Effect<void, OnshapeError>,
  ): Effect.Effect<OnshapeAnswer, OnshapeError> => {
    if (call.route === "apply") {
      return explorerIn(current).pipe(
        // The user may switch accounts on Onshape's page while a write waits for its turn.
        Effect.flatMap((explorer) => explorer.call(call, confirm)),
        inOwnTime,
        Effect.map(({ body, ...answer }) => ({
          ...answer,
          bytes:
            body === undefined
              ? Stream.empty
              : Stream.encodeText(Stream.succeed(JSON.stringify(body))),
        })),
      );
    }
    return profile.read(current.session, call);
  };

  /** What was wrong with the answer that ended in this error, or undefined when there was none. */
  const answerIn = (error: OnshapeError): OnshapeUnavailableError["answer"] => {
    switch (error._tag) {
      case "OnshapeUnavailableError":
        return error.answer;
      case "OnshapeVersionMismatchError":
      case "OnshapeTooLargeError":
        return "unreadable";
      case "OnshapeBlockedError":
      case "OnshapeSignedOutError":
      case "OnshapeWrongAccountError":
        return "failed";
    }
  };

  /** Asking who is signed in may have been sent. The call itself was not. */
  const couldNotAsk = {
    OnshapeUnavailableError: ({ answer }: OnshapeUnavailableError) =>
      unavailable(false, "Onshape did not say who is signed in.", answer && { answer }),
  };

  const connect = Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const outbox = yield* Queue.bounded<DesktopOnshapeEvent>(OUTBOX_SIZE);
    yield* profile.changes.pipe(
      Stream.runForEach((session) => Queue.offer(outbox, { type: "session", session })),
      Effect.forkScoped,
    );

    const answer = Effect.fn("OnshapeHost.answer")(function* (
      { id, call, maxBytes }: DesktopOnshapeCommand,
      onSend: () => void,
    ) {
      if (call.route === "read" && !isServerRead(call)) {
        return yield* unavailable(false, "This path is not one the app reads.");
      }
      const signIn = yield* profile.signedIn.pipe(Effect.catchTags(couldNotAsk));
      if (call.accountId !== undefined && call.accountId !== signIn.accountId) {
        return yield* new OnshapeWrongAccountError({
          expected: call.accountId,
          actual: signIn.accountId,
        });
      }
      // Checked after taking the session, so this call stays with this sign-in if another follows.
      const current = yield* profile.current;
      const isStillSignedIn = profile.confirmCurrent(signIn);
      const confirm = Effect.gen(function* () {
        if (!(yield* Effect.catchTags(isStillSignedIn, couldNotAsk))) {
          return yield* new OnshapeSignedOutError();
        }
      });
      yield* confirm;
      onSend();
      const { bytes, ...response } = yield* send(current, call, confirm).pipe(
        Effect.catchTags({
          OnshapeSignedOutError: Effect.fnUntraced(function* (error) {
            yield* profile.recheck(signIn);
            if (!(yield* profile.isCurrent(signIn))) return yield* error;
            return yield* unavailable(true, "Onshape refused the call but not the sign-in.", {
              answer: "failed",
            });
          }),
        }),
      );
      const refused = response.status >= 400;
      yield* limitBytes(bytes, refused ? MAX_REFUSAL_BYTES : maxBytes).pipe(
        Stream.flatMap((part) => Stream.fromIterable(pieces(part))),
        Stream.runForEach((base64) => Queue.offer(outbox, { type: "body", id, base64 })),
        // A refusal without its whole message is still an answer.
        Effect.catchTags({
          OnshapeTooLargeError: (error) => {
            if (refused) return Effect.void;
            // Whatever its answer, a write is done.
            return call.route === "apply" && call.method !== "GET"
              ? unavailable(true, "Onshape's answer to a write is too large.", {
                  answer: "unreadable",
                })
              : Effect.fail(error);
          },
        }),
      );
      const stillSignedIn = yield* isStillSignedIn.pipe(
        Effect.catch((error) => {
          const answer = answerIn(error);
          const reason = "Onshape did not say who is signed in after this call.";
          return unavailable(true, reason, answer && { answer });
        }),
      );
      if (!stillSignedIn) {
        return yield* unavailable(true, "The Onshape sign-in changed during this call.");
      }
      yield* Queue.offer(outbox, { type: "response", id, ...response });
    });

    return {
      events: Stream.fromQueue(outbox).pipe(
        Stream.mapEffect((event) => Effect.orDie(encodeEvent(event))),
        Stream.map((line) => `${line}\n`),
        Stream.encodeText,
      ),
      handleCommandLine: Effect.fn("OnshapeHost.handleCommandLine")(function (line: string) {
        const command = decodeCommand(line);
        const id = decodeId(line);
        if (Option.isNone(id)) return Effect.logWarning("Ignored an unreadable Onshape command.");
        let maybeSent = false;
        const run = Effect.gen(function* () {
          if (Option.isNone(command)) return yield* unavailable(false, "The call is not valid.");
          const answered = answer(command.value, () => {
            maybeSent = true;
          });
          // A write may wait for others, and must not be given up on while it does.
          if (command.value.call.route === "apply") return yield* answered;
          const { path } = command.value.call;
          const read =
            path.startsWith("/partstudios/") && path.endsWith("/features")
              ? studioLists.withPermit(answered)
              : answered;
          return yield* Effect.timeoutOrElse(read, {
            duration: READ_TIMEOUT,
            orElse: () => unavailable(maybeSent, "Onshape took too long to answer."),
          });
        });
        return run.pipe(
          Effect.catchDefect((cause) =>
            unavailable(maybeSent, "The call failed unexpectedly.", { cause }),
          ),
          Effect.catch((error) => Queue.offer(outbox, { type: "error", id: id.value.id, error })),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
      }),
    } satisfies OnshapeConnection;
  });

  return OnshapeHost.of({ connect });
});

export const layer = Layer.effect(OnshapeHost, make);
