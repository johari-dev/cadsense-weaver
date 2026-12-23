/**
 * Whether any CAD UI can be reached. Every build has it off until import, view, edit, apply and
 * merge all work. A dev server turns it on for a page with `localStorage["cad"] = "on"`.
 */
export const CAD_ENABLED =
  import.meta.env.DEV && typeof window !== "undefined" && localStorage.getItem("cad") === "on";
