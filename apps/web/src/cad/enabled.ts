import { isElectron } from "../env";

/**
 * Whether any CAD UI can be reached. To turn CAD off, set this and the server's own `CAD_ENABLED` to
 * false: nothing ties the two together.
 */
export const CAD_ENABLED: boolean = true;

/** Whether this app offers to open CAD. A browser has no window for Onshape's sign-in. */
export const CAD_OFFERED = CAD_ENABLED && isElectron;
