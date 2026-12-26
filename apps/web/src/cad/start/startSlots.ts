import { isElectron } from "../../env";
import { openOnshapeSignIn } from "../../state/onshape";
import { CAD_ENABLED } from "../enabled";

/** What the first screen needs of the desktop app. Tests put their own in here. */
export const startSlots = {
  /** Only the desktop app can sign in to Onshape, so only there does a first screen make sense that asks for a link. */
  isOffered: CAD_ENABLED && isElectron,
  signIn: openOnshapeSignIn,
  signOut: async () => window.desktopBridge?.signOutOfOnshape(),
};
