import * as Context from "effect/Context";

/**
 * Whether agents are offered the CAD tools and the desktop app connects to Onshape. Nothing ties it to
 * the web app's own `CAD_ENABLED`: change both by hand.
 */
export const CAD_ENABLED: boolean = true;
/** Whether agents can place parts on the robot, which the user then sends. */
export const CAD_PLACING_ENABLED: boolean = true;
/**
 * Whether a new part can be held to one that is there. Off until real Onshape has shown that sending such a part
 * moves nothing else.
 */
export const CAD_HOLDS_ENABLED: boolean = false;
/** The same for everything that keeps or sends such parts, so that tests can turn it on. */
export const CanHold = Context.Reference<boolean>("t3/cad/CanHold", {
  defaultValue: () => CAD_HOLDS_ENABLED,
});

/** Read-only previews are always available. Saving mates awaits the Onshape trial. */
export const CanMate = Context.Reference<boolean>("t3/cad/CanMate", {
  defaultValue: () => false,
});
