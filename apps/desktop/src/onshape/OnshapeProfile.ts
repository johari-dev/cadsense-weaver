/**
 * The separate browser profile that holds the user's Onshape sign-in. Its partition is not one of
 * BrowserSession's, so preview tabs cannot be opened in it, and CdpRelay keeps their debuggers out.
 * It lives in memory: Chromium would otherwise store its cookies, unencrypted where the system has no
 * key. OnshapeSavedSignIn is the only thing kept between runs.
 */
import {
  type OnshapeError,
  type OnshapeSession,
  OnshapeSignedOutError,
  OnshapeUserId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Electron from "electron";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  lowEntropyClientHints,
  presentAsChrome,
  withNavigationClientHints,
} from "../preview/BrowserSession.ts";
import * as OnshapeGate from "./OnshapeGate.ts";
import {
  BrowserSessionError,
  limitBytes,
  MAX_REFUSAL_BYTES,
  ONSHAPE_ORIGIN,
  type OnshapeAnswer,
  read,
  type ReadCall,
  unavailable,
} from "./onshapeReads.ts";
import * as OnshapeSavedSignIn from "./OnshapeSavedSignIn.ts";

const PARTITION_PREFIX = "cadsense-weaver-onshape-";
const SIGN_IN_URL = `${ONSHAPE_ORIGIN}/signin`;
const SAVED_SIGN_IN_FILE = "onshape-sign-in";
const SESSION_INFO_TIMEOUT = "20 seconds";
/** How long a user who wants to sign in waits to hear that they still are. */
const CONFIRM_BEFORE_SIGN_IN = "3 seconds";
/** How soon to ask again when Onshape could not be asked right after a sign-in. */
const RETRY_SECONDS = 5;
/** A sign-in sets cookies and moves through several pages; ask who it is once that settles. */
const SETTLE_TIME = "500 millis";
/**
 * The firewall may stop our first question while the user is still at its challenge. Moving on to
 * another page then asks once more, but the challenge moves on by itself too. So all pages within this
 * time share one question, and one opening of the page gets only a few. One that fails for another
 * reason is not repeated until the page moves on again.
 */
const ASK_PAST_BLOCK_AFTER = "3 seconds";
const ASKS_PAST_BLOCK = 5;
/** Nobody uses the old session any more, so signing out goes on without it. */
const CLEAR_SESSION_TIMEOUT = "2 seconds";
/** The most a crash can take from the saved sign-in. */
export const RefreshSavedEvery = Context.Reference<Duration.Input>(
  "@t3tools/desktop/onshape/OnshapeProfile/RefreshSavedEvery",
  { defaultValue: () => "3 minutes" },
);
/**
 * How long Onshape may send no new cookie before we ask who is signed in, only to get one. It stops
 * accepting a value after some hours: one was still good after 2 h 19 min, and another not after 5 h.
 */
export const AskWhenQuietFor = Context.Reference<Duration.Input>(
  "@t3tools/desktop/onshape/OnshapeProfile/AskWhenQuietFor",
  { defaultValue: () => "30 minutes" },
);

export type SignedIn = Extract<OnshapeSession, { readonly _tag: "signed-in" }>;

/**
 * `checking` until Onshape first answers about a saved sign-in, `unreachable` when it did not.
 * Compared by identity, so every change makes a new object.
 */
type State = OnshapeSession | "checking" | "unreachable";
const isUnconfirmed = (state: State) => state === "checking" || state === "unreachable";
const isSignedOut = (state: State) => typeof state === "object" && state._tag === "signed-out";
const signedInAs = (state: State): SignedIn | undefined =>
  typeof state === "object" && state._tag === "signed-in" ? state : undefined;

const SESSION_INFO: ReadCall = { route: "read", method: "GET", path: "/users/sessioninfo" };
const decodeUser = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ id: OnshapeUserId, name: Schema.String })),
);

export interface SignInSession {
  readonly session: Electron.Session;
  readonly scope: Scope.Closeable;
}

export class OnshapeSignInWindowError extends Schema.TaggedError<OnshapeSignInWindowError>()(
  "OnshapeSignInWindowError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "The Onshape sign-in page could not be opened.";
  }
}

export class OnshapeSignOutError extends Schema.TaggedError<OnshapeSignOutError>()(
  "OnshapeSignOutError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Your Onshape sign-in could not be fully removed from this computer.";
  }
}

export class OnshapeProfile extends Context.Service<
  OnshapeProfile,
  {
    /**
     * The current sign-in's browser session, and the scope for everything that works in it. The scope
     * closes when the sign-in ends, and the next sign-in has its own of both.
     */
    readonly current: Effect.Effect<SignInSession>;
    /** Who is signed in now, then every change. Waits while a saved sign-in is being checked. */
    readonly changes: Stream.Stream<OnshapeSession>;
    /** The current sign-in. A later sign-in is a different object, even for the same user. */
    readonly signedIn: Effect.Effect<SignedIn, OnshapeError>;
    readonly isCurrent: (signIn: SignedIn) => Effect.Effect<boolean>;
    /**
     * The same, but asks Onshape first if its page has been open since we last asked, because the user
     * can change accounts there. A call needs this before and after.
     */
    readonly confirmCurrent: (signIn: SignedIn) => Effect.Effect<boolean, OnshapeError>;
    /**
     * Asks Onshape whether a sign-in it just refused is still good, and ends it if not. One refused
     * call is not proof: Onshape also answers 401 to a write with a stale XSRF token.
     */
    readonly recheck: (signIn: SignedIn) => Effect.Effect<void>;
    /** Sends a read. The caller decides which ones are allowed. */
    readonly read: (
      session: Electron.Session,
      call: ReadCall,
    ) => Effect.Effect<OnshapeAnswer, OnshapeError>;
    /** Runs a call on another route under the same stops and pauses as reads. */
    readonly guard: OnshapeGate.OnshapeGate["guard"];
    /**
     * Shows Onshape's own sign-in page, which closes by itself once the user has signed in. Waits
     * for it to close, and returns whether the user is signed in by then.
     */
    readonly openSignIn: Effect.Effect<boolean, OnshapeSignInWindowError>;
    /**
     * Brings the saved copy up to date with the newest value the app has received. Runs by itself every
     * few minutes. The app also runs it before it quits.
     */
    readonly refreshSaved: Effect.Effect<void>;
    /** Forgets the sign-in on this computer: saved copy, cookies, storage and open pages. */
    readonly signOut: Effect.Effect<void, OnshapeSignOutError>;
  }
>()("@t3tools/desktop/onshape/OnshapeProfile") {}

const isOnshapePage = (rawUrl: string) => {
  const url = URL.parse(rawUrl);
  return url?.protocol === "https:" && /(?:^|\.)onshape\.com$/.test(url.hostname);
};

const make = Effect.gen(function* () {
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Scope.Scope;
  const context = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ElectronSafeStorage.ElectronSafeStorage
  >();
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const gate = OnshapeGate.make();
  const refreshSavedEvery = yield* RefreshSavedEvery;
  const askWhenQuietFor = Duration.toMillis(yield* AskWhenQuietFor);
  const state = yield* SubscriptionRef.make<State>("checking");
  const signInActivity = yield* Queue.sliding<void>(1);
  /** How often the sign-in page has opened, and up to which of those Onshape has confirmed the user since. */
  let timesOpened = 0;
  let confirmedUpTo = 0;
  /** When Onshape last sent the sign-in cookie or said who is signed in, by the computer's clock. */
  let lastHeard = 0;
  /** Lets a second caller use the first one's answer about who is signed in. */
  const confirming = yield* Semaphore.make(1);
  /** Whether the user's page has moved on since we last asked because of it. */
  let pageMoved = false;
  let askedPastBlock = 0;
  let signInWindow: {
    readonly window: Electron.BrowserWindow;
    readonly closed: Deferred.Deferred<boolean>;
  } | null = null;

  const ours = new WeakSet<Electron.Session>();
  /**
   * Every sign-in gets a new session. An answer that is still on its way when a sign-in ends sets that
   * sign-in's cookie again, and must not do so where the next user is signed in.
   */
  const openSession = Effect.gen(function* () {
    const sessionScope = yield* Scope.fork(scope);
    const session = Electron.session.fromPartition(
      `${PARTITION_PREFIX}${yield* Effect.orDie(random.uuidV4())}`,
    );
    ours.add(session);
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.setPermissionCheckHandler(() => false);
    session.on("will-download", (event) => event.preventDefault());
    session.webRequest.onBeforeRequest(
      { urls: ["<all_urls>"], types: ["mainFrame"] },
      ({ url }, callback) => callback({ cancel: !isOnshapePage(url) }),
    );
    const clientHints = lowEntropyClientHints(process.versions.chrome, platform);
    session.webRequest.onBeforeSendHeaders({ urls: ["https://*/*"] }, (details, callback) =>
      callback({ requestHeaders: withNavigationClientHints(details, clientHints) }),
    );
    const onCookieChanged = (
      _event: Electron.Event,
      cookie: Electron.Cookie,
      cause: string,
      removed: boolean,
    ) => {
      // Onshape replaces the cookie with every answer: an "overwrite" removal, then an insert.
      if (cookie.name !== OnshapeSavedSignIn.SIGN_IN_COOKIE || cause === "overwrite") return;
      runFork(
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state);
          const signIn = signedInAs(current);
          if (!removed) lastHeard = yield* Clock.currentTimeMillis;
          // Onshape removes it when the user signs out on its own pages.
          if (removed && signIn !== undefined) yield* end(signIn);
          if (!removed && signIn === undefined && !isUnconfirmed(current)) {
            yield* Queue.offer(signInActivity, undefined);
          }
        }),
      );
    };
    session.cookies.on("changed", onCookieChanged);
    yield* Scope.addFinalizer(
      sessionScope,
      Effect.sync(() => session.cookies.off("changed", onCookieChanged)),
    );
    return { session, scope: sessionScope } satisfies SignInSession;
  });

  /** Opens the profile on first use, and puts back a saved sign-in. */
  const profile: Effect.Effect<{
    current: SignInSession;
    readonly saved: OnshapeSavedSignIn.OnshapeSavedSignIn;
  }> = yield* Effect.cached(
    Effect.gen(function* () {
      presentAsChrome();
      const current = yield* openSession;
      // Only our own windows belong here, whatever partition a page's <webview> asked for.
      yield* electronApp.on(
        "web-contents-created",
        (_event: Electron.Event, contents: Electron.WebContents) => {
          if (ours.has(contents.session) && contents.getType() === "webview") contents.close();
        },
      );
      const saved = yield* OnshapeSavedSignIn.make(
        path.join(Electron.app.getPath("userData"), SAVED_SIGN_IN_FILE),
      );
      const restored = yield* saved
        .restore(current.session)
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("Could not restore the Onshape sign-in.").pipe(Effect.as(false)),
          ),
        );
      if (!restored) yield* SubscriptionRef.set(state, { _tag: "signed-out" });
      return { current, saved };
    }).pipe(
      Scope.provide(scope),
      Effect.provideContext(context),
      Effect.withSpan("OnshapeProfile.open"),
    ),
  );

  /** Leaves the ended sign-in's session behind: stops its work, closes its pages, and opens a new one. */
  const replaceSession = Effect.gen(function* () {
    const opened = yield* profile;
    const old = opened.current;
    opened.current = yield* openSession;
    yield* Scope.close(old.scope, Exit.void);
    for (const contents of Electron.webContents.getAllWebContents()) {
      if (contents.session !== old.session) continue;
      Electron.BrowserWindow.fromWebContents(contents)?.destroy();
    }
    yield* Effect.tryPromise({
      try: () => old.session.clearStorageData(),
      catch: (cause) => new BrowserSessionError({ cause }),
    }).pipe(Effect.timeout(CLEAR_SESSION_TIMEOUT), Effect.ignore({ log: true }));
  });

  /** Both at once, so that the saved copy goes even if the session cannot be cleared. */
  const forget = Effect.gen(function* () {
    const { saved } = yield* profile;
    const [, removed] = yield* Effect.all([replaceSession, Effect.exit(saved.remove)], {
      concurrency: "unbounded",
    });
    yield* removed;
  });

  /**
   * Onshape no longer accepts the sign-in that `ended` describes. Not interruptible, like signing out:
   * the call that noticed may be cut off, but the sign-in must not be left half ended.
   */
  const end = Effect.fn("OnshapeProfile.end")(function* (ended: State) {
    if ((yield* SubscriptionRef.get(state)) !== ended) return;
    yield* SubscriptionRef.set(state, { _tag: "signed-out", ended: true });
    yield* forget.pipe(
      Effect.catch(() => Effect.logWarning("Could not delete the saved Onshape sign-in.")),
    );
  }, Effect.uninterruptible);

  /** The user Onshape says is signed in, if any. */
  const askWhoIsSignedIn = Effect.fnUntraced(
    function* (guard: OnshapeGate.OnshapeGate["guard"]) {
      const { session } = (yield* profile).current;
      const { status, bytes } = yield* read(session, { ...gate, guard }, SESSION_INFO);
      if (status === 204) return undefined;
      const text = yield* Stream.mkString(Stream.decodeText(limitBytes(bytes, MAX_REFUSAL_BYTES)));
      const user = decodeUser(text);
      if (Option.isSome(user)) return user.value;
      return yield* unavailable(true, "Onshape's answer about the sign-in is not one we know.", {
        answer: status < 300 ? "unreadable" : "failed",
      });
    },
    Effect.catchTags({ OnshapeSignedOutError: () => Effect.undefined }),
    Effect.timeoutOrElse({
      duration: SESSION_INFO_TIMEOUT,
      orElse: () => unavailable(true, "Onshape took too long to say who is signed in."),
    }),
  );

  /** Brings the state in line with Onshape, unless it changed while we asked. */
  const checkThrough = Effect.fn("OnshapeProfile.check")(function* (
    guard: OnshapeGate.OnshapeGate["guard"],
  ) {
    const asked = yield* SubscriptionRef.get(state);
    yield* settle(asked, yield* askWhoIsSignedIn(guard));
  });
  const check = checkThrough(gate.guard);

  const settle = Effect.fnUntraced(function* (
    asked: State,
    user: Option.Option.Value<ReturnType<typeof decodeUser>> | undefined,
  ) {
    if ((yield* SubscriptionRef.get(state)) !== asked) return;
    if (isSignedOut(asked)) {
      if (user === undefined) return;
    } else {
      const before = signedInAs(asked);
      if (user === undefined || (before !== undefined && before.accountId !== user.id)) {
        return yield* end(asked);
      }
      if (before !== undefined) return;
    }
    const signIn: SignedIn = { _tag: "signed-in", accountId: user.id, name: user.name };
    yield* SubscriptionRef.set(state, signIn);
    const { current, saved } = yield* profile;
    if (isSignedOut(asked)) {
      yield* saved.save(current.session, isCurrent(signIn)).pipe(
        // The cause could quote the cookie.
        Effect.catch(() => Effect.logWarning("Could not save the Onshape sign-in.")),
      );
    } else {
      yield* refreshSaved;
    }
    yield* Effect.sleep(refreshSavedEvery).pipe(
      Effect.andThen(askWhenQuiet(signIn)),
      Effect.andThen(refreshSaved),
      Effect.forever,
      Effect.forkIn(current.scope),
    );
  }, Effect.uninterruptible);

  /** Not interruptible, so that signing out waits for it and then removes what it wrote. */
  const refreshSaved = Effect.gen(function* () {
    const signIn = signedInAs(yield* SubscriptionRef.get(state));
    if (signIn === undefined) return;
    const { current, saved } = yield* profile;
    // While Onshape's page is open, and until the next call confirms the account after that, the session
    // may already be another user's.
    const isConfirmed = Effect.map(
      isCurrent(signIn),
      (stillCurrent) => stillCurrent && confirmedUpTo === timesOpened,
    );
    yield* saved
      .refresh(current.session, isConfirmed)
      .pipe(Effect.catch(() => Effect.logWarning("Could not update the saved Onshape sign-in.")));
  }).pipe(Effect.uninterruptible, Effect.withSpan("OnshapeProfile.refreshSaved"));

  /**
   * Keeps the sign-in from getting old while nobody uses Onshape. A question that fails changes nothing,
   * and the next turn asks again, so this also does the right thing offline, after a limit and after the
   * computer slept. When the sign-in has ended, that closes the scope this runs in, so the question must
   * not be part of it: each would wait for the other.
   */
  const askWhenQuiet: (signIn: SignedIn) => Effect.Effect<void> = Effect.fnUntraced(
    function* (signIn) {
      // Either way, in case the computer's clock was set back.
      const quietFor = Math.abs((yield* Clock.currentTimeMillis) - lastHeard);
      if (quietFor < askWhenQuietFor) return;
      // Without the permit, so that no call has to wait for an answer that may never come.
      const asking = yield* confirm(signIn).pipe(Effect.ignore, Effect.forkIn(scope));
      yield* Fiber.join(asking);
    },
  );

  const isCurrent = (signIn: SignedIn) =>
    Effect.map(SubscriptionRef.get(state), (current) => current === signIn);

  const confirmRestored = Effect.gen(function* () {
    if (!isUnconfirmed(yield* SubscriptionRef.get(state))) return;
    yield* check.pipe(
      Effect.tapError(() =>
        SubscriptionRef.update(state, (current) =>
          current === "checking" ? ("unreachable" as const) : current,
        ),
      ),
    );
  }).pipe(confirming.withPermits(1));

  const confirm = Effect.fnUntraced(function* (signIn: SignedIn) {
    if (!(yield* isCurrent(signIn))) return;
    const upTo = signInWindow === null ? timesOpened : confirmedUpTo;
    yield* check;
    // A question from before the page last opened may be the later one to end.
    confirmedUpTo = Math.max(confirmedUpTo, upTo);
    lastHeard = yield* Clock.currentTimeMillis;
  });

  /** Calls that wait here together share one answer, unless the page is still open. */
  const confirmSincePage = Effect.fnUntraced(function* (signIn: SignedIn) {
    if (confirmedUpTo !== timesOpened) yield* confirm(signIn);
  }, confirming.withPermits(1));

  const start = yield* Effect.cached(
    Effect.gen(function* () {
      yield* profile;
      yield* confirmRestored.pipe(
        // The computer may start offline. The last tries are over an hour apart.
        Effect.retry({
          schedule: Schedule.exponential("2 seconds"),
          times: 12,
          while: (error) => error._tag === "OnshapeUnavailableError",
        }),
        Effect.catch((error) =>
          Effect.logWarning("Could not check the saved Onshape sign-in.", { error: error._tag }),
        ),
        Effect.forkIn(scope),
      );
    }),
  );

  const signedIn = Effect.gen(function* () {
    yield* start;
    yield* confirmRestored;
    return signedInAs(yield* SubscriptionRef.get(state)) ?? (yield* new OnshapeSignedOutError());
  });

  /**
   * Gives a new sign-in a session of its own when the saved one cannot be confirmed. The saved copy
   * stays until the new sign-in replaces it.
   */
  const setAsideUnconfirmed = Effect.gen(function* () {
    if (!isUnconfirmed(yield* SubscriptionRef.get(state))) return;
    yield* SubscriptionRef.set(state, { _tag: "signed-out" });
    yield* replaceSession;
  }).pipe(Effect.uninterruptible);

  const openSignIn = Effect.gen(function* () {
    yield* profile;
    gate.userActed();
    askedPastBlock = 0;
    if (isUnconfirmed(yield* SubscriptionRef.get(state))) {
      yield* confirmRestored.pipe(Effect.timeout(CONFIRM_BEFORE_SIGN_IN), Effect.ignore);
      if (signedInAs(yield* SubscriptionRef.get(state)) !== undefined) return true;
      yield* setAsideUnconfirmed;
    }
    if (signInWindow !== null) {
      yield* electronWindow.reveal(signInWindow.window);
      // Calls may have been stopped until now, and with them the question of who signed in.
      yield* Queue.offer(signInActivity, undefined);
      return yield* Deferred.await(signInWindow.closed);
    }
    const { session } = (yield* profile).current;
    const closed = yield* Deferred.make<boolean>();
    const parent = yield* electronWindow.main;
    const window = yield* electronWindow
      .create(
        {
          width: 1000,
          height: 800,
          autoHideMenuBar: true,
          // Closes with the main window, so it cannot keep the app running alone.
          ...(Option.isSome(parent) ? { parent: parent.value } : {}),
          webPreferences: {
            session,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            devTools: false,
          },
        },
        { auxiliary: true },
      )
      .pipe(Effect.mapError((cause) => new OnshapeSignInWindowError({ cause })));
    signInWindow = { window, closed };
    pageMoved = false;
    timesOpened += 1;
    window.once("closed", () => {
      signInWindow = null;
      runFork(
        SubscriptionRef.get(state).pipe(
          Effect.flatMap((current) => Deferred.succeed(closed, signedInAs(current) !== undefined)),
        ),
      );
    });
    const contents = window.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    // Stay on the page rather than show the error page that the session's own block leads to.
    const stayOnOnshape = (event: Electron.Event<{ readonly url: string }>) => {
      if (!isOnshapePage(event.url)) event.preventDefault();
    };
    contents.on("will-navigate", stayOnOnshape);
    contents.on("will-redirect", stayOnOnshape);
    const onNavigated = (isMainFrame: boolean) => {
      pageMoved ||= isMainFrame;
      runFork(Queue.offer(signInActivity, undefined));
    };
    contents.on("did-navigate", () => onNavigated(true));
    contents.on("did-navigate-in-page", (_event, _url, isMainFrame) => onNavigated(isMainFrame));
    // Chromium shows its own page when this fails, and a sign-in redirect also rejects.
    contents.loadURL(SIGN_IN_URL).catch(() => undefined);
    return yield* Deferred.await(closed);
  }).pipe(Effect.withSpan("OnshapeProfile.openSignIn"));

  const signOut = Effect.gen(function* () {
    yield* profile;
    // First, so nothing that is still running can act for this sign-in.
    yield* SubscriptionRef.set(state, { _tag: "signed-out" });
    yield* forget.pipe(Effect.mapError((cause) => new OnshapeSignOutError({ cause })));
  }).pipe(Effect.uninterruptible, Effect.withSpan("OnshapeProfile.signOut"));

  /** Asks who is signed in, also past the firewall's block if the user's page has moved on. */
  const checkPage = Effect.gen(function* () {
    const opened = signInWindow;
    const mayAskPastBlock =
      pageMoved && opened !== null && gate.isBlocked() && askedPastBlock < ASKS_PAST_BLOCK;
    if (mayAskPastBlock) {
      yield* Effect.sleep(ASK_PAST_BLOCK_AFTER);
      // Closed meanwhile. If it was opened again too, what happened there still waits its turn.
      if (signInWindow !== opened) return;
      yield* Queue.clear(signInActivity);
    }
    pageMoved = false;
    if (!mayAskPastBlock) return yield* check;
    askedPastBlock += 1;
    yield* checkThrough(gate.pastBlock);
  });

  yield* Queue.take(signInActivity).pipe(
    Effect.andThen(Effect.sleep(SETTLE_TIME)),
    Effect.andThen(
      Effect.gen(function* () {
        const before = signedInAs(yield* SubscriptionRef.get(state));
        yield* checkPage;
        const after = signedInAs(yield* SubscriptionRef.get(state));
        // Left open when it was opened while signed in: the user wants to see Onshape.
        if (before !== undefined || after === undefined) return;
        signInWindow?.window.destroy();
        // The page also moved on after signing in. With the answer known, that is no reason to ask again.
        yield* Queue.clear(signInActivity);
      }),
    ),
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* Effect.logWarning("Could not check the Onshape sign-in.", { error: error._tag });
        const seconds =
          error._tag === "OnshapeBlockedError" ? error.retryAfterSeconds : RETRY_SECONDS;
        if (seconds === undefined) return;
        // On its own, so that a new page or cookie can ask sooner.
        yield* Effect.sleep(`${seconds} seconds`).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              signInWindow === null ? Effect.void : Queue.offer(signInActivity, undefined),
            ),
          ),
          Effect.forkIn(scope),
        );
      }),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  return OnshapeProfile.of({
    current: Effect.map(profile, ({ current }) => current),
    changes: Stream.unwrap(Effect.as(start, SubscriptionRef.changes(state))).pipe(
      Stream.filter((current) => current !== "checking"),
      Stream.map((current): OnshapeSession =>
        current === "unreachable" ? { _tag: "signed-out" } : current,
      ),
      Stream.changes,
    ),
    signedIn,
    isCurrent: Effect.fn("OnshapeProfile.isCurrent")(isCurrent),
    confirmCurrent: Effect.fn("OnshapeProfile.confirmCurrent")(function* (signIn) {
      yield* confirmSincePage(signIn);
      return yield* isCurrent(signIn);
    }),
    recheck: Effect.fn("OnshapeProfile.recheck")(function* (signIn) {
      // When Onshape cannot be asked, the next refusal asks again.
      if (yield* isCurrent(signIn)) yield* Effect.ignore(check);
    }),
    read: Effect.fn("OnshapeProfile.read")(function (session, call) {
      return read(session, gate, call);
    }),
    guard: gate.guard,
    openSignIn,
    refreshSaved,
    signOut,
  });
});

export const layer = Layer.effect(OnshapeProfile, make);
