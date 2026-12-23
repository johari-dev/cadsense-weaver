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

const SavedCookie = Schema.fromJsonString(
  Schema.Struct({
    value: Schema.NonEmptyString,
    domain: Schema.String.check(Schema.isPattern(/^\.?(?:cad\.)?onshape\.com$/)),
  }),
);
const encodeCookie = Schema.encodeEffect(SavedCookie);
const decodeCookie = Schema.decodeOption(SavedCookie);

/**
 * The saved sign-in, encrypted with the system's key. Written once per sign-in: Onshape replaces the
 * cookie with every answer, but we never renew the copy, so it lasts only as long as Onshape allows.
 */
export const make = Effect.fn("OnshapeSavedSignIn.make")(function* (file: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  /** Lets a removal wait for a save, so the save cannot land after it. */
  const oneAtATime = yield* Semaphore.make(1);
  const removeFile = fileSystem.remove(file, { force: true });

  const write = Effect.fnUntraced(
    function* (session: Electron.Session) {
      const [cookie] = yield* Effect.tryPromise({
        try: () => session.cookies.get({ url: ONSHAPE_ORIGIN, name: SIGN_IN_COOKIE }),
        catch: (cause) => new BrowserSessionError({ cause }),
      });
      const encrypted =
        cookie?.domain === undefined
          ? Option.none()
          : yield* safeStorage.encrypt(
              yield* encodeCookie({ value: cookie.value, domain: cookie.domain }),
            );
      if (Option.isNone(encrypted)) return yield* removeFile;
      yield* writeFileStringAtomically({
        filePath: file,
        contents: Base64.encode(encrypted.value),
      });
    },
    Effect.provideContext(context),
    Effect.tapError(() => removeFile),
  );

  return {
    remove: removeFile.pipe(oneAtATime.withPermits(1)),
    /**
     * Saves the session's cookie if `wanted` still holds. Without real encryption, or on any
     * failure, leaves nothing saved.
     */
    save: (session: Electron.Session, wanted: Effect.Effect<boolean>) =>
      Effect.flatMap(wanted, (stillWanted) => (stillWanted ? write(session) : Effect.void)).pipe(
        oneAtATime.withPermits(1),
      ),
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
      return true;
    }),
  };
});
export type OnshapeSavedSignIn = Effect.Success<ReturnType<typeof make>>;
