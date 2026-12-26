/** For whatever floats over the model. No blur: it would cost a pass on every frame the model moves. */
export const CAD_SURFACE_CLASS = "rounded-lg border border-input bg-popover/90 shadow-lg";

/** Notes at the bottom of the model. */
export const CAD_NOTE_CLASS = `${CAD_SURFACE_CLASS} max-w-full px-3 py-2 text-center`;

/** The viewer's orange mark, darkened on light backgrounds for small text. */
export const CAD_NEW_PART_CLASS = "font-medium tabular-nums text-[#974909] dark:text-[#f08a24]";
