import { CAD_ENABLED } from "~/cad/enabled";
import { isElectron } from "~/env";
import { isMacPlatform, normalizeSearchText } from "~/lib/utils";
import { STATIC_KEYBINDING_COMMANDS, type KeybindingCommand } from "@t3tools/contracts";
import { DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Schema from "effect/Schema";
import { mSource, msg, useMessages, type Msg } from "gt-react";
import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../../appearanceFonts";
import { writeLocalStorageValue } from "../../hooks/useLocalStorage";
import type { MessageResolver } from "../../i18n/messages";
import { commandLabel } from "./KeybindingsSettings.logic";
import type { ResolvedSettingsScope } from "./settingsScope";

export type SettingsPath =
  | "/settings/general"
  | "/settings/appearance"
  | "/settings/chat"
  | "/settings/keybindings"
  | "/settings/providers"
  | "/settings/tools"
  | "/settings/threads"
  | "/settings/browser"
  | "/settings/projects"
  | "/settings/secrets"
  | "/settings/storage"
  | "/settings/diagnostics"
  | "/settings/archived"
  | "/settings/about";

/**
 * What a row can be changed for: all projects at once, all projects or one of them, or one project
 * only. A row without a scope is available everywhere.
 */
export type SettingsSearchScope = "all" | "project-defaults" | "project";

export interface SettingsSearchItem {
  readonly id: string;
  readonly title: string | Msg;
  readonly to: SettingsPath;
  readonly targetId?: string;
  readonly keybindingCommand?: KeybindingCommand;
  readonly searchTerms?: ReadonlyArray<string | Msg>;
  readonly scope?: SettingsSearchScope;
  readonly desktopOnly?: boolean;
  readonly macOnly?: boolean;
  readonly secretProvidersOnly?: boolean;
  readonly providerSettingsOnly?: boolean;
  readonly cadOnly?: boolean;
  readonly secondary?: boolean;
}

export interface SettingsSearchAvailability {
  readonly hasProviderSettings: boolean;
  readonly hasSecretProviders: boolean;
}

export const SETTINGS_SECTION_LABELS: Readonly<Record<SettingsPath, string>> = {
  "/settings/general": msg("General"),
  "/settings/appearance": msg("Appearance"),
  "/settings/chat": msg("Chat"),
  "/settings/keybindings": msg("Keybindings"),
  "/settings/providers": msg("Providers"),
  "/settings/tools": msg("Tools"),
  "/settings/threads": msg("Threads"),
  "/settings/browser": msg("Browser"),
  "/settings/projects": msg("Projects"),
  "/settings/secrets": msg("Secrets"),
  "/settings/storage": msg("Storage"),
  "/settings/diagnostics": msg("Diagnostics"),
  "/settings/archived": msg("Archive"),
  "/settings/about": msg("About"),
};

type SettingsNavGroup = {
  readonly heading: string;
  readonly headingHidden?: true;
  readonly paths: ReadonlyArray<SettingsPath>;
};

/** Sidebar order. A group with a hidden heading is set apart on screen by space alone. */
const ALL_SETTINGS_NAV_GROUPS: ReadonlyArray<SettingsNavGroup> = [
  {
    heading: msg("Preferences"),
    headingHidden: true,
    paths: ["/settings/general", "/settings/appearance", "/settings/chat", "/settings/keybindings"],
  },
  {
    heading: msg("Agents"),
    paths: [
      "/settings/providers",
      "/settings/tools",
      "/settings/threads",
      "/settings/browser",
      "/settings/projects",
      "/settings/secrets",
    ],
  },
  {
    heading: msg("More"),
    headingHidden: true,
    paths: ["/settings/storage", "/settings/diagnostics", "/settings/archived", "/settings/about"],
  },
];

/** Built once, so the sidebar gets a stable list. */
const NAV_GROUPS_WITHOUT_SECRETS = ALL_SETTINGS_NAV_GROUPS.map((group) => ({
  ...group,
  paths: group.paths.filter((path) => path !== "/settings/secrets"),
}));

/** Secrets shows only when the server enables secret providers. */
export function settingsNavGroups(hasSecretProviders: boolean) {
  return hasSecretProviders ? ALL_SETTINGS_NAV_GROUPS : NAV_GROUPS_WITHOUT_SECRETS;
}

export function keybindingSearchAnchorId<Command extends KeybindingCommand>(command: Command) {
  return `keybinding-${command}` as const;
}

const untranslated = ((message) => message) as MessageResolver;

const KEYBINDING_SEARCH_ITEMS = STATIC_KEYBINDING_COMMANDS.toSorted((left, right) =>
  commandLabel(left).localeCompare(commandLabel(right)),
).map((command) => {
  const defaultKeys = DEFAULT_KEYBINDINGS.filter((binding) => binding.command === command).map(
    (binding) => binding.key,
  );
  return {
    id: keybindingSearchAnchorId(command),
    title: commandLabel(command, untranslated),
    to: "/settings/keybindings" as const,
    keybindingCommand: command,
    searchTerms: [command, ...defaultKeys],
    secondary: true,
  };
});

const SETTINGS_SEARCH_ITEMS = [
  {
    id: "storage-delete-now",
    title: msg("Delete now"),
    to: "/settings/storage",
    scope: "all",
    searchTerms: [msg("storage cleanup run now results report removed kept failed")],
  },
  {
    id: "storage-artifacts",
    title: msg("Artifacts and logs"),
    to: "/settings/storage",
    scope: "all",
    searchTerms: [
      msg("disk storage delete old browser artifacts screenshots rotated logs cleanup retention"),
    ],
  },
  {
    id: "project-defaults",
    title: msg("Project defaults and overrides"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [msg("model permissions projects inheritance")],
  },
  {
    id: "project-overview",
    title: msg("Project overview"),
    to: "/settings/projects",
    searchTerms: [
      msg("Pin"),
      msg("Pinned projects come first in project pickers."),
      msg("name icon emoji image folder remove delete"),
    ],
  },
  {
    id: "default-model",
    title: msg("Default model"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [msg("new thread project provider reasoning effort")],
  },
  {
    id: "default-permissions",
    title: msg("Permissions"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [
      msg("new thread default runtime mode supervised approvals auto accept edits full access"),
    ],
  },
  {
    id: "color-scheme",
    title: msg("Color scheme"),
    to: "/settings/appearance",
    searchTerms: [msg("appearance light dark system mode")],
    targetId: "appearance",
  },
  {
    // Prefixed because the slider control already owns the `appearance-contrast` id.
    id: "setting-appearance-contrast",
    title: msg("Contrast"),
    to: "/settings/appearance",
    searchTerms: [msg("colors borders interface")],
  },
  {
    // Prefixed because the slider control already owns the `glass-opacity` id.
    id: "setting-glass-opacity",
    title: msg("Glass opacity"),
    to: "/settings/appearance",
    searchTerms: [msg("transparent transparency solid menus dialogs composer")],
  },
  {
    id: "chat-width",
    title: msg("Chat width"),
    to: "/settings/appearance",
    searchTerms: [msg("wide full width column layout messages composer monitor")],
  },
  {
    id: "html-preview-width",
    title: msg("HTML preview width"),
    to: "/settings/appearance",
    searchTerms: [msg("wide full width inline page render chart dashboard artifact centered")],
  },
  {
    id: "thread-details-items",
    title: msg("Thread details"),
    to: "/settings/appearance",
    searchTerms: [msg("customize show hide panel card servers lineage tokens context window")],
  },
  {
    id: "sidebar-row-layout",
    title: msg("Sidebar thread rows"),
    to: "/settings/appearance",
    searchTerms: [msg("customize layout sidebar thread row card line project agents hide move")],
  },
  {
    id: "effort-display",
    title: msg("Effort display"),
    to: "/settings/appearance",
    searchTerms: [msg("reasoning effort thinking bars graph word label level composer")],
  },
  {
    id: "math-rendering",
    title: msg("Render math"),
    to: "/settings/appearance",
    searchTerms: [msg("latex tex katex equations formulas markdown")],
  },
  {
    id: "panel-animations",
    title: msg("Panel animations"),
    to: "/settings/appearance",
  },
  {
    id: "interface-font",
    title: msg("Interface font"),
    to: "/settings/appearance",
    searchTerms: [msg("typography family size system sans")],
  },
  {
    id: "prompt-font",
    title: msg("Prompt font"),
    to: "/settings/appearance",
    searchTerms: [msg("typography family size composer input")],
  },
  {
    id: "code-font",
    title: msg("Code font"),
    to: "/settings/appearance",
    searchTerms: [msg("typography family size monospace code blocks file previews")],
  },
  {
    id: "separate-fonts",
    title: msg("Separate fonts"),
    to: "/settings/appearance",
    searchTerms: [msg("typography advanced prompt font family size individually")],
  },
  {
    id: "font-smoothing",
    title: msg("Font smoothing"),
    to: "/settings/appearance",
    searchTerms: [msg("typography text grayscale anti aliasing macos thin")],
    macOnly: true,
  },
  {
    id: "word-wrap",
    title: msg("Word wrap"),
    to: "/settings/appearance",
    searchTerms: [msg("long lines code blocks file previews")],
  },
  {
    id: "shared-panel-width",
    title: msg("Shared panel width"),
    to: "/settings/appearance",
    searchTerms: [msg("right side panel browser resize size every all threads")],
  },
  {
    id: "project-order",
    title: msg("Project order"),
    to: "/settings/general",
    searchTerms: [msg("sort projects sidebar manual created recent")],
  },
  {
    id: "snooze-options",
    title: msg("Snooze options"),
    to: "/settings/threads",
    searchTerms: [msg("snooze presets times later tonight tomorrow next week remind")],
    scope: "all",
  },
  {
    id: "snooze-limited-threads",
    title: msg("Snooze until limits reset"),
    to: "/settings/threads",
    searchTerms: [msg("usage quota rate limit reset wake recover continue")],
  },
  {
    id: "auto-resume-limited-threads",
    title: msg("Resume after usage limits"),
    to: "/settings/threads",
    searchTerms: [msg("usage quota rate limit reset recover continue")],
  },
  {
    id: "folder-rows",
    title: msg("Two-line folder rows"),
    to: "/settings/general",
    searchTerms: [msg("sidebar project folders threads multiline details")],
  },
  {
    id: "broadcast-mode",
    title: msg("Broadcast mode"),
    to: "/settings/general",
    searchTerms: [msg("streaming screen sharing privacy secrets")],
  },
  {
    id: "thread-popout-windows",
    title: msg("Thread pop-out windows"),
    to: "/settings/general",
    searchTerms: [msg("popout pop out detach floating standalone thread window")],
    desktopOnly: true,
  },
  {
    id: "open-threads-at-last-user-message",
    title: msg("Open threads at your last message"),
    to: "/settings/chat",
    searchTerms: [msg("scroll position anchor jump bottom end last message reply start reading")],
  },
  {
    id: "tool-call-visibility",
    title: msg("Tool calls in chat"),
    to: "/settings/chat",
    searchTerms: [
      msg(
        "hide tool calls commands edits searches work log activity quiet chat zen final answers only",
      ),
    ],
  },
  {
    id: "screen-reader-announcements",
    title: msg("Screen reader announcements"),
    to: "/settings/chat",
    searchTerms: [
      msg(
        "accessibility a11y screen reader nvda jaws voiceover orca narrator speech announce read aloud messages activity steps",
      ),
    ],
  },
  {
    id: "screen-reader-window-title",
    title: msg("Screen reader window title"),
    to: "/settings/chat",
    searchTerms: [
      msg(
        "accessibility a11y screen reader nvda jaws voiceover orca narrator window title tab title alt tab taskbar thread status order working approval",
      ),
    ],
  },
  {
    id: "background-compaction-beta",
    title: msg("Background compaction"),
    to: "/settings/providers",
    scope: "all",
    searchTerms: [msg("compact compaction context window summarize pause codex claude opencode")],
  },
  {
    id: "mcp-gateway-beta",
    title: msg("MCP gateway"),
    to: "/settings/tools",
    scope: "all",
    searchTerms: [msg("mcp server gateway sign in oauth token claude codex connector proxy")],
  },
  {
    id: "onshape-sign-in",
    // oxlint-disable-next-line t3code/no-untranslated-copy -- product name
    title: "Onshape",
    to: "/settings/tools",
    scope: "all",
    searchTerms: [msg("cad sign in sign out account part studio connection")],
    cadOnly: true,
  },
  {
    id: "auto-settle-inactive-threads",
    title: msg("Auto-settle inactive threads"),
    to: "/settings/threads",
    searchTerms: [msg("sidebar inactivity days no activity automatically")],
    scope: "project-defaults",
  },
  {
    id: "compact-idle-threads",
    title: msg("Compact idle threads"),
    to: "/settings/providers",
    scope: "all",
    searchTerms: [msg("claude context compaction idle cache tokens usage summary resume")],
  },
  {
    id: "days-before-auto-settle",
    title: msg("Days of inactivity before auto-settle"),
    to: "/settings/threads",
    targetId: "auto-settle-inactive-threads",
    searchTerms: [msg("thread timeout activity sidebar")],
    scope: "project-defaults",
  },
  {
    id: "thread-notifications",
    title: msg("Thread notifications"),
    to: "/settings/general",
    searchTerms: [msg("notification sound alert completion input approval desktop")],
  },
  {
    id: "in-app-notifications",
    title: msg("In-app notifications"),
    to: "/settings/general",
    searchTerms: [msg("notification toast popup completion input approval failure")],
  },
  {
    id: "language",
    title: msg("Language"),
    to: "/settings/general",
    searchTerms: [
      msg(
        "locale translation english deutsch german español spanish français french português portuguese brasil brazilian chinese 中文 japanese 日本語 korean 한국어 russian русский swedish svenska sprache idioma langue 语言 言語 언어 язык",
      ),
    ],
  },
  {
    id: "time-format",
    title: msg("Time format"),
    to: "/settings/general",
    searchTerms: [msg("timestamp clock locale system browser os 12 hour 24 hour")],
  },
  {
    id: "response-streaming",
    title: msg("Response streaming"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [msg("output token paragraph buffered wait turn legacy")],
  },
  {
    id: "proactive-panels",
    title: msg("Open subagents proactively"),
    to: "/settings/chat",
    searchTerms: [msg("proactive automatically open subagents agents right panel")],
  },
  {
    id: "skills-in-slash-menu",
    title: msg("Show skills in slash menu"),
    to: "/settings/chat",
    searchTerms: [msg("command menu dollar $ slash /")],
  },
  {
    id: "composer-rich-text",
    title: msg("Rich text composer"),
    to: "/settings/chat",
    searchTerms: [msg("composer rich text tiptap bold italic markdown styled wysiwyg")],
  },
  {
    id: "send-shortcut",
    title: msg("Send shortcut"),
    to: "/settings/chat",
    searchTerms: [msg("enter return command ctrl multiline prompt new line composer")],
  },
  {
    id: "resize-image-attachments",
    title: msg("Resize image attachments"),
    to: "/settings/chat",
    searchTerms: [
      msg("downscale scale 2000px original full resolution photo screenshot upload composer"),
    ],
  },
  {
    id: "follow-up-behavior",
    title: msg("Follow-up behavior"),
    to: "/settings/chat",
    searchTerms: [
      msg("Follow-ups"),
      msg("queue steer running turn send default behavior composer"),
    ],
  },
  {
    id: "side-thread-open-target",
    title: msg("Open subagents and side chats in"),
    to: "/settings/chat",
    searchTerms: [
      msg("subagent side chat click right panel side panel main view command ctrl middle click"),
    ],
  },
  {
    id: "provider-update-checks",
    title: msg("Provider update checks"),
    to: "/settings/providers",
    searchTerms: [
      msg("installed cli versions newer available codex claude grok opencode antigravity"),
    ],
    scope: "all",
  },
  {
    id: "continue-threads-after-server-update",
    title: msg("Continue threads after restarts"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [msg("resume running active interrupted work restart reboot crash automatically")],
  },
  {
    id: "keep-awake-while-agents-work",
    title: msg("Keep awake while agents work"),
    to: "/settings/general",
    scope: "all",
    searchTerms: [msg("caffeinate sleep prevent stay awake power laptop lid inhibit")],
  },
  {
    id: "background-activity",
    title: msg("Background activity"),
    to: "/settings/general",
    scope: "all",
    searchTerms: [
      msg(
        "balanced performance battery saver advanced provider health refresh host power monitor idle policy",
      ),
    ],
  },
  {
    id: "add-project-starts-in",
    title: msg("Add project starts in"),
    to: "/settings/threads",
    scope: "all",
    searchTerms: [msg("New projects"), msg("base directory folder browser path home")],
  },
  {
    id: "unpin-confirmation",
    title: msg("Unpin confirmation"),
    to: "/settings/general",
    searchTerms: [msg("Confirmations"), msg("ask before thread pinned section")],
  },
  {
    id: "archive-confirmation",
    title: msg("Archive confirmation"),
    to: "/settings/general",
    searchTerms: [msg("Confirmations"), msg("ask before thread second click inline action")],
  },
  {
    id: "delete-confirmation",
    title: msg("Delete confirmation"),
    to: "/settings/general",
    searchTerms: [msg("Confirmations"), msg("ask before thread chat history")],
  },
  {
    id: "quit-confirmation",
    title: msg("Quit shortcut"),
    to: "/settings/general",
    searchTerms: [
      msg("Confirmations"),
      msg("confirmation desktop app exit direct hold double click press twice"),
    ],
    desktopOnly: true,
  },
  {
    id: "text-generation-model",
    title: msg("Text generation model"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [msg("generated thread titles content default provider")],
  },
  {
    id: "prompt-suggestions",
    title: msg("Suggest next prompt"),
    to: "/settings/threads",
    scope: "all",
    searchTerms: [
      msg(
        "tab complete autocomplete completion predict next prompt message claude codex ghost text",
      ),
    ],
  },
  {
    id: "thread-title-instructions",
    title: msg("Thread title instructions"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [msg("generated thread titles prompt custom style naming rename regenerate")],
  },
  {
    id: "app-version",
    title: msg("Version"),
    to: "/settings/about",
    searchTerms: [msg("about release")],
  },
  {
    id: "welcome-page",
    title: msg("Welcome page"),
    to: "/settings/about",
    searchTerms: [msg("onboarding setup first run getting started agents project folder")],
  },
  {
    id: "diagnostics",
    title: msg("Diagnostics"),
    to: "/settings/diagnostics",
    searchTerms: [
      msg("logs traces processes resource history failures spans cpu memory"),
      msg("Live Processes"),
      msg("Latest Failures"),
      msg("Most Common Failures"),
      msg("Slowest Spans"),
      msg("Top Span Names"),
      msg("Resource monitor"),
      msg("Host & collection"),
      msg("Resource timeline"),
      msg("Live process tree"),
      msg("Instrumented application I/O"),
    ],
  },
  {
    id: "open-source-licenses",
    title: msg("Open source licenses"),
    to: "/settings/about",
    searchTerms: [msg("Third-party notices")],
  },
  {
    id: "keybindings",
    title: msg("Keybindings"),
    to: "/settings/keybindings",
    searchTerms: [msg("keyboard shortcuts hotkeys commands bindings json")],
  },
  ...KEYBINDING_SEARCH_ITEMS,
  {
    id: "providers",
    title: msg("Providers"),
    to: "/settings/providers",
    searchTerms: [
      msg("ChatGPT account"),
      msg(
        "agents cli codex claude grok opencode antigravity google sign in sign out install subscription instances authentication api key models configuration binary path config directory codex_home shadow home endpoint arguments environment variables display name accent color custom favorite hidden auto compact",
      ),
    ],
  },
  {
    id: "text-generators",
    title: msg("Text generators"),
    to: "/settings/providers",
    searchTerms: [
      msg(
        "model api api key openai openrouter anthropic ollama lm studio custom endpoint base url thread titles",
      ),
    ],
    providerSettingsOnly: true,
  },
  {
    id: "provider-auto-update",
    title: msg("Automatically update provider CLIs"),
    to: "/settings/providers",
    providerSettingsOnly: true,
  },
  {
    id: "provider-health-check-interval",
    title: msg("Health check interval"),
    to: "/settings/providers",
    searchTerms: [
      msg("refresh availability versions auth state models background probes seconds off"),
    ],
    providerSettingsOnly: true,
  },
  {
    id: "mcp-servers",
    title: msg("MCP servers"),
    to: "/settings/tools",
    scope: "project-defaults",
    searchTerms: [
      msg("tools mcp server add edit remove sign in sign out oauth gateway connector token revoke"),
      msg("import mcp servers claude codex grok antigravity config"),
    ],
  },
  {
    id: "agent-browser-access",
    title: msg("Agent browser access"),
    to: "/settings/browser",
    scope: "project-defaults",
    searchTerms: [msg("allow disable enable open drive preview tools sessions project override")],
  },
  {
    id: "browser-profiles",
    title: msg("Browser profiles"),
    to: "/settings/browser",
    targetId: "browser",
    searchTerms: [msg("Browsing")],
  },
  {
    id: "browser-default-profile",
    title: msg("Default browser profile"),
    to: "/settings/browser",
    targetId: "browser-profiles",
  },
  {
    id: "browser-default-viewport",
    title: msg("Default browser viewport"),
    to: "/settings/browser",
    searchTerms: [msg("preview size width height device desktop rotate")],
  },
  {
    id: "browser-default-zoom",
    title: msg("Default browser zoom"),
    to: "/settings/browser",
    searchTerms: [msg("preview page scale tabs percent")],
  },
  {
    id: "browser-default-appearance",
    title: msg("Default browser appearance"),
    to: "/settings/browser",
    searchTerms: [msg("preview color scheme light dark system os")],
  },
  {
    id: "browser-link-target",
    title: msg("Open links in"),
    to: "/settings/browser",
    searchTerms: [msg("links default browser in-app browser external open")],
  },
  {
    id: "browser-search-engine",
    title: msg("Search engine"),
    to: "/settings/browser",
    searchTerms: [msg("address bar duckduckgo google bing brave kagi ecosia custom url")],
  },
  {
    id: "browser-auto-show-floating-preview",
    title: msg("Auto-show floating preview"),
    to: "/settings/browser",
    searchTerms: [msg("agent opens browser pop into view hide")],
  },
  {
    id: "secret-providers",
    title: msg("Secret providers"),
    to: "/settings/secrets",
    searchTerms: [msg("1password vault credentials api key")],
    secretProvidersOnly: true,
  },
  {
    id: "secret-providers-add",
    title: msg("Add secret provider"),
    to: "/settings/secrets",
    targetId: "secret-providers",
    searchTerms: [msg("new 1password vault op cli account")],
    secretProvidersOnly: true,
  },
  {
    id: "archive",
    title: msg("Archived threads"),
    to: "/settings/archived",
    searchTerms: [msg("restore reopen deleted history projects")],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;

export type SettingsSearchItemId = (typeof SETTINGS_SEARCH_ITEMS)[number]["id"];

const SEARCH_ITEMS_BY_ID = new Map(SETTINGS_SEARCH_ITEMS.map((item) => [item.id, item] as const));

const SETTINGS_CATEGORY_SCOPES: Partial<Readonly<Record<SettingsPath, SettingsSearchScope>>> = {
  "/settings/projects": "project",
  "/settings/archived": "project-defaults",
};

export function getSettingsSearchTargetScope(targetId: string) {
  const items: readonly SettingsSearchItem[] = SETTINGS_SEARCH_ITEMS;
  const item =
    items.find((candidate) => candidate.id === targetId) ??
    items.find((candidate) => candidate.targetId === targetId);
  return item
    ? { title: item.title, scope: item.scope ?? SETTINGS_CATEGORY_SCOPES[item.to] ?? null }
    : null;
}

export function isSettingsSearchScopeAvailable(
  requiredScope: SettingsSearchScope | null,
  scopeKind: ResolvedSettingsScope["kind"],
): boolean {
  switch (requiredScope) {
    case null:
      return true;
    case "all":
    case "project":
      return requiredScope === scopeKind;
    case "project-defaults":
      return scopeKind === "all" || scopeKind === "project";
  }
}

function searchableSetting(id: SettingsSearchItemId): {
  readonly id: string;
  readonly title: string | Msg;
} {
  const { id: anchorId, title } = SEARCH_ITEMS_BY_ID.get(id)!;
  return { id: anchorId, title };
}

/** `searchableSetting` with its title in the active language, for spreading onto a row. */
export function useSearchableSetting() {
  const m = useMessages();
  return (id: SettingsSearchItemId) => {
    const setting = searchableSetting(id);
    return { ...setting, title: m(setting.title) };
  };
}

export function filterAvailableSettingsSearchItems(
  availability: SettingsSearchAvailability,
): ReadonlyArray<SettingsSearchItem> {
  const items: ReadonlyArray<SettingsSearchItem> = SETTINGS_SEARCH_ITEMS;
  return items.filter(
    (item) =>
      (!item.providerSettingsOnly || availability.hasProviderSettings) &&
      (!item.secretProvidersOnly || availability.hasSecretProviders) &&
      (!item.cadOnly || CAD_ENABLED),
  );
}

/** The settings that exist on this platform. */
export function settingsForThisPlatform(
  items: ReadonlyArray<SettingsSearchItem>,
): ReadonlyArray<SettingsSearchItem> {
  const platform = typeof navigator === "undefined" ? "" : navigator.platform;
  return items.filter(
    (item) =>
      (isElectron || item.desktopOnly !== true) && (!item.macOnly || isMacPlatform(platform)),
  );
}

function titleMatchRank(title: string, query: string, queryTokens: ReadonlyArray<string>): number {
  if (title === query) return 5;
  if (title.startsWith(query)) return 4;
  if (title.includes(query)) return 3;
  return queryTokens.every((token) => title.includes(token)) ? 2 : 0;
}

export function searchSettings(
  query: string,
  items: ReadonlyArray<SettingsSearchItem> = SETTINGS_SEARCH_ITEMS,
  translate: (message: string | Msg) => string = mSource,
): ReadonlyArray<SettingsSearchItem> {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery.length === 0) return [];
  const queryTokens = normalizedQuery.split(" ");

  return settingsForThisPlatform(items)
    .flatMap((item, index) => {
      const title = normalizeSearchText(mSource(item.title));
      // The title as displayed, so search also works in the active language.
      const displayedTitle = normalizeSearchText(translate(item.title));
      const fields = [
        title,
        normalizeSearchText(SETTINGS_SECTION_LABELS[item.to]),
        displayedTitle,
        normalizeSearchText(translate(SETTINGS_SECTION_LABELS[item.to])),
        ...(item.searchTerms ?? []).map((term) => normalizeSearchText(mSource(term))),
        ...(item.searchTerms ?? []).map((term) => normalizeSearchText(translate(term))),
      ];
      if (!queryTokens.every((token) => fields.some((field) => field.includes(token)))) return [];

      const rank = Math.max(
        titleMatchRank(title, normalizedQuery, queryTokens),
        titleMatchRank(displayedTitle, normalizedQuery, queryTokens),
        fields.some((field) => field.includes(normalizedQuery)) ? 1 : 0,
      );
      return [{ item, index, rank }];
    })
    .toSorted(
      (left, right) =>
        Number(left.item.secondary ?? false) - Number(right.item.secondary ?? false) ||
        right.rank - left.rank ||
        left.index - right.index,
    )
    .map(({ item }) => item);
}

// These rows only exist with separate fonts on, so a search jump to one turns them on.
const ADVANCED_TYPOGRAPHY_TARGET_IDS: ReadonlySet<string> = new Set(["prompt-font"]);

export function isAdvancedTypographyTarget(targetId: string): boolean {
  return ADVANCED_TYPOGRAPHY_TARGET_IDS.has(targetId);
}

/**
 * Opens the persisted section a search result lives in before jumping to it, so
 * its row is mounted to scroll to.
 */
export function revealSettingsSearchTarget(targetId: string): void {
  if (isAdvancedTypographyTarget(targetId)) {
    writeLocalStorageValue(TYPOGRAPHY_ADVANCED_STORAGE_KEY, true, false, Schema.Boolean);
  }
}
