import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import { BrowserSessionError, ONSHAPE_ORIGIN } from "./onshapeReads.ts";

/** The one cookie that keeps a user signed in. It ends when the app closes, so we keep a copy. */
export const SIGN_IN_COOKIE = "on";

/** Signing out waits for a save that is under way, so a save must always end. */
const READ_COOKIE_TIMEOUT = "2 seconds";

const SavedCookie = Schema.fromJsonString(
  Schema.Struct({
    value: Schema.NonEmptyString,
    domain: Schema.String.check(Schema.isPattern(/^\.?(?:cad\.)?onshape\.com$/)),
  }),
);
const encodeCookie = Schema.encodeEffect(SavedCookie);
const decodeCookie = Schema.decodeOption(SavedCookie);

/**
 * The saved sign-in, encrypted with the system's key. Onshape replaces the cookie with every answer and
 * stops accepting old values after some hours, so the copy has to follow the one in the session.
 */
export const make = Effect.fn("OnshapeSavedSignIn.make")(function* (file: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  /** Lets a removal or a newer save wait for a save, so that the older one cannot land last. */
  const oneAtATime = yield* Semaphore.make(1);
  /** The value in the file, if known. */
  let savedValue: string | undefined;
  const removeFile = Effect.suspend(() => {
    savedValue = undefined;
    return fileSystem.remove(file, { force: true });
  });

  /** Writes the session's cookie to the file, and returns whether it is there now. */
  const write = Effect.fnUntraced(function* (
    session: Electron.Session,
    wanted: Effect.Effect<boolean>,
  ) {
    const [cookie] = yield* Effect.tryPromise({
      try: () => session.cookies.get({ url: ONSHAPE_ORIGIN, name: SIGN_IN_COOKIE }),
      catch: (cause) => new BrowserSessionError({ cause }),
    }).pipe(Effect.timeout(READ_COOKIE_TIMEOUT));
    // Asked after reading the cookie, so that it is still the one that is wanted.
    if (cookie?.domain === undefined || !(yield* wanted)) return false;
    if (cookie.value === savedValue) return true;
    const encrypted = yield* safeStorage.encrypt(
      yield* encodeCookie({ value: cookie.value, domain: cookie.domain }),
    );
    if (Option.isNone(encrypted)) return false;
    yield* writeFileStringAtomically({
      filePath: file,
      contents: Base64.encode(encrypted.value),
    });
    savedValue = cookie.value;
    return true;
  }, Effect.provideContext(context));

  return {
    /** Deletes the copy at once, and again after a save that is under way. Only the second has to work. */
    remove: Effect.ignore(removeFile).pipe(
      Effect.andThen(removeFile.pipe(oneAtATime.withPermits(1))),
    ),
    /**
     * Saves a new sign-in if `wanted` still holds. Otherwise, without real encryption, or on any
     * failure, leaves nothing saved.
     */
    save: (session: Electron.Session, wanted: Effect.Effect<boolean>) =>
      write(session, wanted).pipe(
        Effect.tapError(() => removeFile),
        Effect.flatMap((saved) => (saved ? Effect.void : removeFile)),
        oneAtATime.withPermits(1),
      ),
    /** Replaces the copy of the same sign-in with its newest value, or leaves it as it is. */
    refresh: (session: Electron.Session, wanted: Effect.Effect<boolean>) =>
      write(session, wanted).pipe(Effect.asVoid, oneAtATime.withPermits(1)),
    /** Puts the saved cookie back in the session. Returns false when there is none we can use. */
    restore: Effect.fnUntraced(function* (session: Electron.Session) {
      const contents = yield* fileSystem.readFileString(file).pipe(Effect.option);
      if (Option.isNone(contents)) return false;
      const bytes = Base64.decode(contents.value);
      if (Result.isFailure(bytes)) return false;
      const cookie = Option.flatMap(yield* safeStorage.decrypt(bytes.success), decodeCookie);
      if (Option.isNone(cookie)) return false;
      yield* Effect.tryPromise({
        try: () =>
          session.cookies.set({
            url: ONSHAPE_ORIGIN,
            name: SIGN_IN_COOKIE,
            ...cookie.value,
            path: "/",
            httpOnly: true,
            secure: true,
          }),
        catch: (cause) => new BrowserSessionError({ cause }),
      });
      savedValue = cookie.value.value;
      return true;
    }),
  };
});
export type OnshapeSavedSignIn = Effect.Success<ReturnType<typeof make>>;
