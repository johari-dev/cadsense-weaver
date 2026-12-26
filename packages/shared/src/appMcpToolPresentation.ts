export type AppMcpToolLogo = "t3-code";

export interface AppMcpToolPresentation {
  readonly displayName: string;
  readonly logo: AppMcpToolLogo;
}

export type AppMcpToolSummaryAction =
  | "background-wait"
  | "browser"
  | "cad"
  | "html-preview"
  | "html-render"
  | "mcp-server-list"
  | "mcp-server-remove"
  | "mcp-server-update"
  | "project-list"
  | "secret-request"
  | "send-to-user"
  | "thread-list"
  | "thread-read"
  | "thread-search"
  | "tool-search";

export interface AppMcpToolDefinition {
  readonly displayName: string;
  readonly labels: readonly [action: string, running: string, completed: string, detail: string];
  readonly icon: "t3-code" | "browser";
  readonly summaryAction: AppMcpToolSummaryAction;
}

function tool(
  labels: AppMcpToolDefinition["labels"],
  summaryAction: AppMcpToolSummaryAction,
  icon: AppMcpToolDefinition["icon"] = "t3-code",
  displayName = `${labels[0]} ${labels[3]}`,
): AppMcpToolDefinition {
  return { displayName, labels, icon, summaryAction };
}

// Codex registers "t3-code-direct" for app tools kept out of Code Mode.
const APP_MCP_SERVER_ALIASES = new Set([
  "t3-code",
  "t3_code",
  "t3code",
  "t3-code-direct",
  "t3_code_direct",
]);

// `server: null` removes the server, so that call reads as a removal.
const MCP_SERVER_REMOVE = tool(
  ["Remove", "Removing", "Removed", "an MCP server"],
  "mcp-server-remove",
);

const APP_MCP_TOOL_DEFINITIONS = {
  request_secret: tool(["Ask for", "Asking for", "Asked for", "a secret"], "secret-request"),
  t3_thread_list: tool(["List", "Listing", "Listed", "threads"], "thread-list"),
  t3_thread_read: tool(["Read", "Reading", "Read", "a thread"], "thread-read"),
  t3_background_wait: tool(
    ["Update", "Updating", "Updated", "background waits"],
    "background-wait",
  ),
  preview_status: tool(["Get", "Getting", "Got", "preview browser status"], "browser", "browser"),
  preview_open: tool(
    ["Open", "Opening", "Opened", "a page in the preview browser"],
    "browser",
    "browser",
  ),
  preview_navigate: tool(
    ["Navigate", "Navigating", "Navigated", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_dialog: tool(
    ["Respond", "Responding", "Responded", "to a preview browser dialog"],
    "browser",
    "browser",
  ),
  preview_snapshot: tool(
    ["Take a snapshot of", "Taking a snapshot of", "Took a snapshot of", "the preview page"],
    "browser",
    "browser",
    "Snapshot the preview page",
  ),
  preview_act: tool(["Use", "Using", "Used", "the preview browser"], "browser", "browser"),
  preview_click: tool(
    ["Click", "Clicking", "Clicked", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_press: tool(
    ["Press", "Pressing", "Pressed", "a key in the preview browser"],
    "browser",
    "browser",
  ),
  preview_type: tool(["Type", "Typing", "Typed", "in the preview browser"], "browser", "browser"),
  preview_hover: tool(
    ["Hover", "Hovering", "Hovered", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_select: tool(
    ["Choose", "Choosing", "Chose", "an option in the preview browser"],
    "browser",
    "browser",
  ),
  preview_drag: tool(
    ["Drag", "Dragging", "Dragged", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_upload: tool(
    ["Upload", "Uploading", "Uploaded", "files to the preview browser"],
    "browser",
    "browser",
  ),
  preview_scroll: tool(
    ["Scroll", "Scrolling", "Scrolled", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_evaluate: tool(
    ["Evaluate", "Evaluating", "Evaluated", "script in the preview browser"],
    "browser",
    "browser",
  ),
  preview_wait_for: tool(
    ["Wait", "Waiting", "Waited", "for the preview page"],
    "browser",
    "browser",
  ),
  t3_thread_search: tool(["Search", "Searching", "Searched", "thread content"], "thread-search"),
  t3_preview_list: tool(["List", "Listing", "Listed", "preview tabs"], "browser", "browser"),
  t3_preview_close: tool(["Close", "Closing", "Closed", "a preview tab"], "browser", "browser"),
  t3_mcp_servers_read: tool(["List", "Listing", "Listed", "MCP servers"], "mcp-server-list"),
  t3_mcp_server_update: tool(
    ["Set up", "Setting up", "Set up", "an MCP server"],
    "mcp-server-update",
  ),
  t3_project_list: tool(["List", "Listing", "Listed", "projects"], "project-list"),
  html_preview: tool(["Preview", "Previewing", "Previewed", "an HTML page"], "html-preview"),
  html_render: tool(["Render", "Rendering", "Rendered", "an HTML page"], "html-render"),
  cad_start: tool(["Start", "Starting", "Started", "a new CAD part"], "cad"),
  cad_read: tool(["Read", "Reading", "Read", "the CAD draft"], "cad"),
  cad_edit: tool(["Edit", "Editing", "Edited", "the CAD draft"], "cad"),
  cad_view: tool(["Look at", "Looking at", "Looked at", "the CAD model"], "cad"),
  cad_read_robot: tool(["Read", "Reading", "Read", "the robot"], "cad"),
  cad_view_robot: tool(["Look at", "Looking at", "Looked at", "the robot"], "cad"),
  cad_check_drive: tool(["Check", "Checking", "Checked", "a drive path"], "cad"),
  cad_read_mates: tool(["Read", "Reading", "Read", "the mates"], "cad"),
  cad_read_drive: tool(["Read", "Reading", "Read", "the drive study"], "cad"),
  cad_propose_drive: tool(["Propose", "Proposing", "Proposed", "a drive study"], "cad"),
  cad_place: tool(["Place", "Placing", "Placed", "parts on the robot"], "cad"),
  cad_check: tool(["Check", "Checking", "Checked", "the CAD draft"], "cad"),
  cad_options: tool(["Compare", "Comparing", "Compared", "CAD options"], "cad"),
  cad_milestone: tool(["Save", "Saving", "Saved", "a CAD milestone"], "cad"),
  send_to_user: tool(["Send", "Sending", "Sent", "a message"], "send-to-user"),
  tool_search: tool(["Search", "Searching", "Searched", "app tools"], "tool-search"),
} satisfies Record<string, AppMcpToolDefinition>;

/** Every T3 MCP tool with row and summary copy; the server type-checks its toolkits against it. */
export type AppMcpToolId = keyof typeof APP_MCP_TOOL_DEFINITIONS;

const APP_MCP_TOOLS: Readonly<Record<string, AppMcpToolDefinition>> = APP_MCP_TOOL_DEFINITIONS;

export const APP_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(APP_MCP_TOOLS));

function normalizeAppMcpToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

// Timelines resolve every work row's tool name on each update; names repeat across updates.
// ACP titles can carry whole commands, so long labels are parsed but not kept.
const toolNameCache = new Map<string, string | null>();
const TOOL_NAME_CACHE_LIMIT = 10_000;
const TOOL_NAME_CACHE_MAX_KEY_LENGTH = 256;

function resolveAppMcpToolName(value: string): string | null {
  if (value.length > TOOL_NAME_CACHE_MAX_KEY_LENGTH) return parseAppMcpToolName(value);
  const cached = toolNameCache.get(value);
  if (cached !== undefined) return cached;
  const name = parseAppMcpToolName(value);
  if (toolNameCache.size >= TOOL_NAME_CACHE_LIMIT) toolNameCache.clear();
  toolNameCache.set(value, name);
  return name;
}

// ACP tool prefixes vary; match loosely but require a known display-name entry.
function parseAppMcpToolName(value: string): string | null {
  const label = normalizeAppMcpToolLabel(value);
  const mcpMatch = /^mcp__(?<server>.+?)__(?<tool>.+)$/i.exec(label);
  if (mcpMatch?.groups) {
    const { server, tool } = mcpMatch.groups;
    return server !== undefined &&
      tool !== undefined &&
      APP_MCP_SERVER_ALIASES.has(server.toLowerCase())
      ? tool
      : null;
  }

  const namespaceMatch =
    /^(?<server>t3[-_]code[-_]direct|t3-code|t3_code|t3code)(?:[.:/]|\s*·\s*)(?<tool>.+)$/i.exec(
      label,
    );
  if (namespaceMatch?.groups) {
    return namespaceMatch.groups.tool ?? null;
  }

  const prefixed =
    /^(?:mcp[-_]{1,2})?(?:t3[-_ ]?code|cadsense weaver)(?:__|[-_.:/ ])(?<tool>.+)$/i.exec(label);
  const candidate = prefixed?.groups?.tool ?? label;
  if (Object.hasOwn(APP_MCP_TOOLS, candidate)) return candidate;
  // OpenCode 2 thread prefixes can contain underscores; choose the longest known tool-name suffix.
  if (!/^t3-code-/i.test(label)) return null;
  let longest: string | null = null;
  for (const tool of Object.keys(APP_MCP_TOOLS)) {
    if (label.endsWith(`_${tool}`) && tool.length > (longest?.length ?? 0)) longest = tool;
  }
  return longest;
}

export function isAppMcpServerName(server: string): boolean {
  return APP_MCP_SERVER_ALIASES.has(server.toLowerCase());
}

export function resolveAppMcpToolId(toolName: string | null | undefined): string | null {
  const name = toolName == null ? null : resolveAppMcpToolName(toolName);
  return name !== null && Object.hasOwn(APP_MCP_TOOLS, name) ? name : null;
}

type SummaryInput = Readonly<Record<string, unknown>>;

const asSummaryInput = (input: unknown): SummaryInput | undefined =>
  typeof input === "object" && input !== null ? (input as SummaryInput) : undefined;

/** Pass the call's input so an action tool resolves to the labels and summary of its action. */
export function resolveAppMcpToolDefinition(
  toolName: string | null | undefined,
  input?: unknown,
): AppMcpToolDefinition | null {
  const name = toolName == null ? null : resolveAppMcpToolName(toolName);
  if (name === null || !Object.hasOwn(APP_MCP_TOOLS, name)) return null;
  const fields = asSummaryInput(input);
  if (name === "t3_mcp_server_update" && fields?.server === null) return MCP_SERVER_REMOVE;
  const action = fields?.action;
  const actionTool = `preview_${String(action)}`;
  return name === "preview_act" && Object.hasOwn(APP_MCP_TOOLS, actionTool)
    ? APP_MCP_TOOLS[actionTool]!
    : APP_MCP_TOOLS[name]!;
}

export function resolveAppMcpSummaryAction(
  toolName: string | null | undefined,
  input: unknown,
): AppMcpToolSummaryAction | null {
  return resolveAppMcpToolDefinition(toolName, input)?.summaryAction ?? null;
}

export function resolveAppMcpToolPresentation(
  toolName: string | null | undefined,
  input?: unknown,
): AppMcpToolPresentation | null {
  const definition = resolveAppMcpToolDefinition(toolName, input);
  return definition === null ? null : { displayName: definition.displayName, logo: "t3-code" };
}
