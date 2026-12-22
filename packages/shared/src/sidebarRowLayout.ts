export const SIDEBAR_ROW_LINES = ["top", "middle", "bottom", "hidden"] as const;
export type SidebarRowLine = (typeof SIDEBAR_ROW_LINES)[number];

// Ids are stored in client settings, so never rename one.
const SIDEBAR_ROW_ITEM_IDS = [
  "title",
  "projectIcon",
  "projectName",
  // Stored as "agents" from before it was named; it is the provider running the thread.
  "agents",
  "subagents",
  "time",
  "spacer",
] as const;
export type SidebarRowItemId = (typeof SIDEBAR_ROW_ITEM_IDS)[number];
export type SidebarRowItemForm = "wide" | "compact" | "truncate" | "wrap";

/**
 * Items with more than one look; the first form is the default. The title stays on one line
 * ("truncate") or wraps onto a second ("wrap").
 */
export const SIDEBAR_ROW_ITEM_FORMS: Partial<
  Record<SidebarRowItemId, ReadonlyArray<SidebarRowItemForm>>
> = {
  title: ["truncate", "wrap"],
};

/** Lines that may collapse when a thread has nothing for them; the top line always shows. */
export type SidebarRowCollapsibleLine = "middle" | "bottom";

export type StoredSidebarRowLayout = Readonly<Record<string, ReadonlyArray<string>>>;
export type DefaultStoredSidebarRowLayout = Readonly<
  Record<SidebarRowLine, ReadonlyArray<string>>
> & {
  readonly keep?: ReadonlyArray<SidebarRowCollapsibleLine>;
};

// Stored as "id" or "id:form". Spacers may repeat; every other item appears once.
// The card as it looked before rows could be arranged, so nobody's sidebar changes until they edit
// it. Running subagents is new; it only shows while a thread runs some.
export const DEFAULT_STORED_SIDEBAR_ROW_LAYOUT: DefaultStoredSidebarRowLayout = {
  top: ["projectIcon", "projectName", "spacer", "time"],
  middle: ["title"],
  bottom: ["spacer", "subagents", "agents"],
  hidden: [],
};
