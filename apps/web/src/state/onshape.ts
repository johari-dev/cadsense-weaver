import { useAtomValue } from "@effect/atom-react";
import type { OnshapeSession } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { getMessages, msg } from "gt-react";

import { cadEnvironment } from "../cad/panel/cadEnvironment";
import { toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { waitForAtomValue } from "./waitForAtomValue";

/** Kept while no row is mounted, since the window outlives the page that opened it. */
const signInWindowOpenAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-onshape-sign-in-window-open"),
);

type OnshapeStatus =
  | OnshapeSession
  | { readonly _tag: "checking" }
  /** The server cannot tell who is signed in. */
  | { readonly _tag: "unavailable" }
  | { readonly _tag: "signing-in" };

export const onshapeStatusAtom = Atom.make((get): OnshapeStatus => {
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null) return { _tag: "checking" };
  const result = get(cadEnvironment.session({ environmentId, input: {} }));
  if (AsyncResult.isFailure(result)) return { _tag: "unavailable" };
  if (!AsyncResult.isSuccess(result)) return { _tag: "checking" };
  return result.value._tag === "signed-out" && get(signInWindowOpenAtom)
    ? { _tag: "signing-in" }
    : result.value;
}).pipe(Atom.withLabel("web-onshape-status"));

/** Who is signed in to Onshape in the desktop app. */
export const useOnshapeStatus = () => useAtomValue(onshapeStatusAtom);

/** Whether a request to sign in to Onshape is still in progress, wherever in the app it was made. */
export const useIsSignInWindowOpen = () => useAtomValue(signInWindowOpenAtom);

const STATUS_UPDATE_TIMEOUT_MS = 5_000;

/**
 * Opens Onshape's sign-in page in the desktop app, or brings it to the front. Resolves when the
 * window closes, and tells the user if it could not open. The desktop app first rechecks a saved
 * sign-in for a few seconds, and is signed in without a window if it still works.
 */
export async function openOnshapeSignIn(): Promise<"signed-in" | "closed" | "failed"> {
  appAtomRegistry.set(signInWindowOpenAtom, true);
  try {
    const signedIn = (await window.desktopBridge?.openOnshapeSignIn()) ?? false;
    // The status comes through the server, so it can arrive just after the window closes.
    if (signedIn) {
      await waitForAtomValue({
        registry: appAtomRegistry,
        atom: onshapeStatusAtom,
        predicate: (status) => status._tag === "signed-in",
        timeoutMs: STATUS_UPDATE_TIMEOUT_MS,
      });
    }
    return signedIn ? "signed-in" : "closed";
  } catch {
    const m = await getMessages();
    toastManager.add({
      type: "error",
      title: m(msg("Could not open the Onshape sign-in window")),
    });
    return "failed";
  } finally {
    appAtomRegistry.set(signInWindowOpenAtom, false);
  }
}

/** Ends the sign-in in the desktop app. Returns whether nothing of it is left. */
export async function signOutOfOnshape(): Promise<boolean> {
  try {
    await window.desktopBridge?.signOutOfOnshape();
    return true;
  } catch {
    // The desktop app is signed out by now, and only failed to delete what it saved.
    const m = await getMessages();
    toastManager.add({
      type: "error",
      title: m(msg("Your saved Onshape sign-in could not be deleted")),
      description: m(
        msg(
          "You may be signed in again when the app restarts. To try again, sign in and then sign out.",
        ),
      ),
    });
    return false;
  }
}

/** Signs out and opens the sign-in page. Returns whether somebody is signed in after it. */
export const changeOnshapeAccount = async () =>
  // With something of it left, the old account would come back without a page.
  (await signOutOfOnshape()) && (await openOnshapeSignIn()) === "signed-in";
