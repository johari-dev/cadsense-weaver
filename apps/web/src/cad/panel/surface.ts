/** For whatever floats over the model. No blur: it would cost a pass on every frame the model moves. */
export const CAD_SURFACE_CLASS = "rounded-lg border border-input bg-popover/90 shadow-lg";

/** Notes at the bottom of the model. */
export const CAD_NOTE_CLASS = `${CAD_SURFACE_CLASS} max-w-full px-3 py-2 text-center`;

/** A yellow-green plus for additions, distinct from emerald checks and orange differences. */
export const CAD_ADDED_CLASS = "text-lime-800 dark:text-lime-400";

/** A stable measure, including while a timer ticks. Long notices scroll above the same bottom edge. */
export const CAD_STATUS_CLASS =
  "pointer-events-auto mr-(--cad-rail) flex w-75 max-w-[calc(100%-var(--cad-rail))] flex-col items-center gap-1.5 overflow-y-auto overscroll-contain wrap-anywhere tabular-nums empty:hidden *:w-full *:shrink-0";
