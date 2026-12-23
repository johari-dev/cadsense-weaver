/**
 * Carries the calls between Apply and Merge or Discard through Onshape's own API Explorer page, using
 * that page's client. Nothing here retries: a call is sent once, or not at all.
 */
import {
  OnshapeApiVersion,
  OnshapeBlockedError,
  type OnshapeError,
  type OnshapeResponse,
  OnshapeSignedOutError,
  OnshapeUnavailableError,
  OnshapeVersionMismatchError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Electron from "electron";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as RcRef from "effect/RcRef";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { DEFAULT_PAUSE_SECONDS } from "../OnshapeGate.ts";
import { retryAfterSeconds } from "../onshapeReads.ts";
import { type Allowance, type ApplyCall, matchOperation } from "./allowedCalls.ts";
import {
  callPageClient,
  findPageClient,
  type PageAnswer,
  type PageCall,
  waitForPageClient,
} from "./pageScripts.ts";

export type { ApplyCall };

const ORIGIN = "https://cad.onshape.com";
const EXPLORER_URL = `${ORIGIN}/glassworks/explorer/`;
const API_VERSION = OnshapeApiVersion.literal;

const IDLE_TIME = "2 minutes";
const LOAD_TIMEOUT = "30 seconds";
/** Long, because a large Part Studio rebuilds before Onshape answers a write. */
const CALL_TIMEOUT = "2 minutes";

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export interface OnshapeExplorer {
  /**
   * Sends one call. `accountId` is the caller's to check, in `beforeSending`: it runs when the call's
   * turn has come and the page is ready, and nothing is sent if it fails.
   */
  readonly call: (
    call: ApplyCall,
    beforeSending?: Effect.Effect<void, OnshapeError>,
  ) => Effect.Effect<OnshapeResponse, OnshapeError>;
  /** Opens the page for the user to see. It then stays until they close it. */
  readonly show: Effect.Effect<void, OnshapeError>;
}

/** The error itself says only whether the call may have landed, so the reason goes to the log. */
const unavailable = (maybeSent: boolean, reason: string) =>
  Effect.logWarning(`Onshape Explorer: ${reason}`).pipe(
    Effect.andThen(Effect.fail(new OnshapeUnavailableError({ maybeSent }))),
  );

/** The functions run inside the page, so they travel as source and their input as JSON. */
const pageScript = <Args extends ReadonlyArray<unknown>>(
  run: (findClient: typeof findPageClient, ...args: Args) => Promise<unknown>,
  ...args: Args
) =>
  `(${run.toString()})(${findPageClient.toString()}, ...JSON.parse(${JSON.stringify(JSON.stringify(args))}))`;

/** Either may be destroyed slightly before the other, and a destroyed window throws when asked for its contents. */
interface Page {
  readonly window: Electron.BrowserWindow;
  readonly contents: Electron.WebContents;
  /** How Onshape last answered for the page itself. */
  readonly status: () => number;
}

/** Runs a script in the page, and fails instead of waiting forever if the page goes away. */
const evaluate = <A>({ contents }: Page, script: string, maybeSent: boolean) =>
  Effect.callback<A, OnshapeUnavailableError>((resume) => {
    if (contents.isDestroyed()) {
      resume(unavailable(false, "The page was closed."));
      return;
    }
    const settle = (result: Effect.Effect<A, OnshapeUnavailableError>) => {
      stopListening();
      resume(result);
    };
    const onDestroyed = () => settle(unavailable(maybeSent, "The page was closed."));
    const onNavigation = (
      details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
    ) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      settle(unavailable(maybeSent, "The page was reloaded."));
    };
    const stopListening = () => {
      contents.off("destroyed", onDestroyed);
      contents.off("did-start-navigation", onNavigation);
    };
    contents.on("destroyed", onDestroyed);
    contents.on("did-start-navigation", onNavigation);
    contents.executeJavaScript(script).then(
      (value: A) => settle(Effect.succeed(value)),
      (cause: unknown) =>
        settle(unavailable(maybeSent, `The page could not run the call. ${String(cause)}`)),
    );
    return Effect.sync(stopListening);
  });

/** Only a 429 ends by itself. A 402 means the account is out of calls. */
const limited = Effect.fnUntraced(function* (status: 402 | 429, retryAfter: string | null = null) {
  if (status === 402) return yield* new OnshapeBlockedError({ reason: "limited" });
  const seconds = retryAfterSeconds(retryAfter, yield* Clock.currentTimeMillis);
  return yield* new OnshapeBlockedError({
    reason: "limited",
    // Zero is no wait at all, so it is as good as no time.
    retryAfterSeconds: seconds || DEFAULT_PAUSE_SECONDS,
  });
});

/** What it means that the page, or something it needs to start, was answered with `status`. */
const pageRefusal = (status: number): Effect.Effect<void, OnshapeError> => {
  if (status === 200) return Effect.void;
  if (status === 401) return Effect.fail(new OnshapeSignedOutError());
  if (status === 402 || status === 429) return limited(status);
  return status >= 500 || status === 404 || status === 410
    ? unavailable(false, `The page did not load (status ${status}).`)
    : Effect.fail(new OnshapeBlockedError({ reason: "blocked" }));
};

/** Turns what the page received into the contract's response or error. */
const interpret = ({
  status,
  headers,
  text,
}: Extract<PageAnswer, { kind: "answered" }>): Effect.Effect<OnshapeResponse, OnshapeError> => {
  if (status === 401) return Effect.fail(new OnshapeSignedOutError());
  if (status === 402 || status === 429) return limited(status, headers["retry-after"]);
  const body = decodeJson(text);
  // Onshape refuses in JSON. The firewall in front of it answers with a page or this header.
  if (
    headers["x-amzn-waf-action"] !== undefined ||
    ((status === 403 || status === 405) && Option.isNone(body))
  ) {
    return Effect.fail(new OnshapeBlockedError({ reason: "blocked" }));
  }
  if (status >= 500 || (status < 300 && text !== "" && Option.isNone(body))) {
    return unavailable(true, `Onshape gave no usable answer (status ${status}).`);
  }
  return Effect.succeed({
    status,
    headers: {
      ...(headers["x-api-version"] === undefined
        ? {}
        : { "x-api-version": headers["x-api-version"] }),
      ...(headers["x-rate-limit-remaining"] === undefined
        ? {}
        : { "x-rate-limit-remaining": headers["x-rate-limit-remaining"] }),
    },
    ...(Option.isSome(body) ? { body: body.value } : {}),
  });
};

/**
 * The page opens in `session` on the first call and closes after a short idle time. Close the scope
 * when the sign-in ends: that also answers the calls still running or waiting, and refuses new ones.
 */
export const make = Effect.fn("OnshapeExplorer.make")(function* (session: Electron.Session) {
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const scope = yield* Effect.scope;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  /** There, a hidden page must not outlive the main window: it would keep the app running. */
  const quitsWithLastWindow = (yield* HostProcess.Platform) !== "darwin";
  const oneAtATime = yield* Semaphore.make(1);
  /** Why and until when nothing is sent. */
  const pauses = new Map<
    Allowance,
    { readonly reason: OnshapeBlockedError["reason"]; readonly until: number }
  >();

  let sending = false;

  const openPage = Effect.gen(function* () {
    const window = yield* Effect.acquireRelease(
      electronWindow
        .create(
          {
            width: 1280,
            height: 900,
            show: false,
            autoHideMenuBar: true,
            webPreferences: {
              session,
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              // A hidden page must still finish its calls promptly.
              backgroundThrottling: false,
            },
          },
          { auxiliary: true },
        )
        .pipe(
          Effect.catchTags({
            ElectronWindowCreateError: (error) => unavailable(false, error.message),
          }),
        ),
      (window) =>
        Effect.sync(() => {
          if (!window.isDestroyed()) window.destroy();
        }),
    );
    const contents = window.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("render-process-gone", () => window.destroy());
    contents.on("will-navigate", (event) => {
      if (event.url !== EXPLORER_URL) event.preventDefault();
    });

    const main = yield* electronWindow.main;
    if (quitsWithLastWindow && Option.isSome(main)) {
      const onMainClosed = () => {
        // A call already in the page finishes first, and a page the user has open is theirs to close.
        if (!sending && !window.isDestroyed() && !window.isVisible()) window.destroy();
        void runFork(RcRef.invalidate(pages));
      };
      main.value.once("closed", onMainClosed);
      yield* Effect.addFinalizer(() => Effect.sync(() => main.value.off("closed", onMainClosed)));
    }

    let status = 200;
    yield* Effect.callback<void, OnshapeUnavailableError>((resume) => {
      contents.on("did-navigate", (_event, _url, answered) => {
        // -1 is a navigation without HTTP, which says nothing about Onshape.
        if (answered > 0) status = answered;
        // A refusal is an answer, and a challenge may never finish loading.
        if (status !== 200) resume(Effect.void);
      });
      window.loadURL(EXPLORER_URL).then(
        () => resume(Effect.void),
        (cause: unknown) =>
          resume(unavailable(false, `The page could not be loaded. ${String(cause)}`)),
      );
    }).pipe(
      Effect.timeoutOrElse({
        duration: LOAD_TIMEOUT,
        orElse: () => unavailable(false, "The page took too long to load."),
      }),
    );
    return { window, contents, status: () => status };
  });
  const pages: RcRef.RcRef<Page, OnshapeError> = yield* RcRef.make({
    acquire: openPage,
    idleTimeToLive: IDLE_TIME,
  });

  /** The app quits once its main window closes, so nothing new may start. Closes a page just opened. */
  const refuseWhileQuitting = Effect.gen(function* () {
    if (!quitsWithLastWindow || Option.isSome(yield* electronWindow.main)) return;
    yield* RcRef.invalidate(pages);
    return yield* unavailable(false, "The main window is closed.");
  });

  /** The open page, or a new one if the last was closed. In use until the caller's scope closes. */
  const page = Effect.gen(function* () {
    yield* refuseWhileQuitting;
    const current = yield* RcRef.get(pages);
    if (!current.window.isDestroyed() && !current.contents.isDestroyed()) return current;
    yield* RcRef.invalidate(pages);
    return yield* RcRef.get(pages);
  }).pipe(
    // Closing the scope interrupts whoever is getting the page, and they need an answer.
    Effect.catchCauseIf(Cause.hasInterruptsOnly, () => unavailable(false, "The sign-in ended.")),
  );

  /** Fails unless the page loaded properly. Nothing has been sent yet. */
  const awaitClient = (current: Page) =>
    pageRefusal(current.status()).pipe(
      Effect.andThen(evaluate<number>(current, pageScript(waitForPageClient), false)),
      Effect.timeoutOrElse({
        duration: LOAD_TIMEOUT,
        // It may have been reloading into a refusal when the call arrived.
        orElse: () =>
          Effect.andThen(
            pageRefusal(current.status()),
            unavailable(false, "The page's client was not found."),
          ),
      }),
      Effect.flatMap(pageRefusal),
      // The next call starts from a fresh page.
      Effect.tapError(() => RcRef.invalidate(pages)),
    );

  const send = Effect.fn("OnshapeExplorer.send")(function* (current: Page, script: string) {
    sending = true;
    const answer = yield* evaluate<PageAnswer>(current, script, true).pipe(
      Effect.timeoutOrElse({
        duration: CALL_TIMEOUT,
        orElse: () => unavailable(true, "Onshape did not answer in time."),
      }),
      // The page may live on with the request still open, and the next call must not overlap it.
      Effect.tapError(() =>
        Effect.sync(() => {
          if (!current.window.isDestroyed()) current.window.destroy();
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          sending = false;
        }),
      ),
    );
    switch (answer.kind) {
      case "answered":
        return yield* interpret(answer);
      case "lost":
        return yield* unavailable(true, answer.reason);
      case "refused":
        return yield* unavailable(false, answer.reason);
      case "other-version":
        return yield* new OnshapeVersionMismatchError({
          expected: API_VERSION,
          actual: answer.version,
        });
    }
  });

  const startPause = Effect.fnUntraced(function* (
    error: OnshapeBlockedError,
    allowance: Allowance,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const seconds = error.retryAfterSeconds ?? DEFAULT_PAUSE_SECONDS;
    pauses.set(error.reason === "limited" ? allowance : "every call", {
      reason: error.reason,
      until: now + seconds * 1000,
    });
  });
  const refuseWhilePaused = Effect.fnUntraced(function* (allowance: Allowance) {
    const now = yield* Clock.currentTimeMillis;
    for (const [paused, { reason, until }] of pauses) {
      if (now >= until || (paused !== "every call" && paused !== allowance)) continue;
      return yield* new OnshapeBlockedError({
        reason,
        retryAfterSeconds: Math.ceil((until - now) / 1000),
      });
    }
  });

  const sendInPage = Effect.fnUntraced(function* (
    script: string,
    allowance: Allowance,
    beforeSending: Effect.Effect<void, OnshapeError>,
  ) {
    const current = yield* page.pipe(
      Effect.tap(awaitClient),
      Effect.tapErrorTag("OnshapeBlockedError", (error) => startPause(error, "every call")),
    );
    yield* beforeSending;
    yield* refuseWhileQuitting;
    // Not a child, so a caller that gives up still holds back the next call until this one is over.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const sending = yield* Effect.forkIn(
          send(current, script).pipe(
            Effect.tapErrorTag("OnshapeBlockedError", (error) => startPause(error, allowance)),
          ),
          scope,
        );
        const sent = yield* restore(Fiber.await(sending)).pipe(
          Effect.onInterrupt(() => Fiber.await(sending)),
        );
        // Only closing the scope interrupts it, and by then the page may have sent the call.
        if (Exit.hasInterrupts(sent)) return yield* unavailable(true, "The sign-in ended.");
        return yield* sent;
      }),
    );
  });

  const call = Effect.fn("OnshapeExplorer.call")(function* (
    request: ApplyCall,
    beforeSending: Effect.Effect<void, OnshapeError> = Effect.void,
  ) {
    const matched = matchOperation(request);
    if (matched === null) {
      return yield* unavailable(false, `${request.method} is not allowed on this path.`);
    }
    const { allowance, ...operation } = matched;
    const pageCall: PageCall = {
      ...operation,
      method: request.method,
      url: `${ORIGIN}/api/${API_VERSION}${request.path}`,
      server: `${ORIGIN}/api/${API_VERSION}`,
      page: EXPLORER_URL,
      ...(request.body === undefined ? {} : { body: request.body }),
    };
    // Written out before waiting for a turn, so what is sent is what was checked.
    const script = pageScript(callPageClient, pageCall);
    return yield* Effect.gen(function* () {
      yield* refuseWhilePaused(allowance);
      return yield* Effect.scoped(sendInPage(script, allowance, beforeSending));
    }).pipe(oneAtATime.withPermit);
  });

  const show = Effect.gen(function* () {
    const held = yield* Scope.fork(scope);
    const { window } = yield* page.pipe(
      Scope.provide(held),
      Effect.onError((cause) => Scope.close(held, Exit.failCause(cause))),
    );
    window.once("closed", () => void runFork(Scope.close(held, Exit.void)));
    yield* electronWindow.reveal(window);
  });

  return { call, show } satisfies OnshapeExplorer;
});
