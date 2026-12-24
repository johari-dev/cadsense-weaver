/**
 * Whether agents are offered the CAD tools and the desktop app connects to Onshape. Nothing ties it to
 * the web app's own `CAD_ENABLED`: change both by hand.
 */
export const CAD_ENABLED: boolean = true;
/**
 * Whether agents can place parts on the robot. Not before the send is proven to put them there and nothing
 * else.
 */
export const CAD_PLACING_ENABLED: boolean = false;
