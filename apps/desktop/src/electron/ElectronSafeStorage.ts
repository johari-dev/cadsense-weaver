import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Electron from "electron";
import * as HostProcess from "@t3tools/shared/HostProcess";

export class ElectronSafeStorage extends Context.Service<
  ElectronSafeStorage,
  {
    /** The Linux keyring Chromium encrypts cookies with. None on other platforms. */
    readonly selectedStorageBackend: Effect.Effect<Option.Option<string>>;
    /** None when the system has no key of its own to encrypt with. Then the secret must not be saved. */
    readonly encrypt: (secret: string) => Effect.Effect<Option.Option<Uint8Array>>;
    /** None when the system's key is unavailable or did not encrypt this. */
    readonly decrypt: (encrypted: Uint8Array) => Effect.Effect<Option.Option<string>>;
  }
>()("@t3tools/desktop/electron/ElectronSafeStorage") {}

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;

  const selectedStorageBackend = Effect.sync(() => {
    if (platform !== "linux") {
      return Option.none();
    }
    try {
      return Option.fromNullishOr(Electron.safeStorage.getSelectedStorageBackend());
    } catch {
      return Option.none();
    }
  });
  // Without a keyring, Linux "encrypts" with a password that is in Chromium's source.
  const hasSystemKey = Effect.map(
    selectedStorageBackend,
    (backend) =>
      (platform !== "linux" ||
        (Option.isSome(backend) && /^(?:gnome_libsecret|kwallet\d?)$/.test(backend.value))) &&
      Electron.safeStorage.isEncryptionAvailable(),
  );
  const withSystemKey = <A>(use: () => A) =>
    hasSystemKey.pipe(
      Effect.map((available) => (available ? Option.some(use()) : Option.none())),
      // Electron throws when the key is gone or the data is not ours. The cause may quote the data.
      Effect.catchDefect(() => Effect.succeedNone),
    );

  return ElectronSafeStorage.of({
    selectedStorageBackend,
    encrypt: Effect.fn("ElectronSafeStorage.encrypt")(function (secret) {
      return withSystemKey(() => Electron.safeStorage.encryptString(secret));
    }),
    decrypt: Effect.fn("ElectronSafeStorage.decrypt")(function (encrypted) {
      return withSystemKey(() => Electron.safeStorage.decryptString(Buffer.from(encrypted)));
    }),
  });
});

export const layer = Layer.effect(ElectronSafeStorage, make);
