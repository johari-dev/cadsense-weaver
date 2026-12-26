import { isElectron } from "../env";

/**
 * Whether any CAD UI can be reached. To turn CAD off, set this and the server's own `CAD_ENABLED` to
 * false: nothing ties the two together.
 */
export const CAD_ENABLED: boolean = true;

/** Only the desktop app can sign in to Onshape, so only there does a first screen make sense that asks for a link. */
export const CAN_START_FROM_LINK = CAD_ENABLED && isElectron;
