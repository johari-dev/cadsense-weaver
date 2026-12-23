/**
 * Whether agents are offered the CAD tools. Off so that no thread spends context on tools for a panel
 * nobody can open. Nothing ties it to the web app's own `CAD_ENABLED`: change both by hand.
 */
export const CAD_ENABLED: boolean = false;
