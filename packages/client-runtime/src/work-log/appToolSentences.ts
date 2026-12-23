import { msg, select, type Msg } from "gt-i18n";

/**
 * Whole sentences for each T3 MCP tool row, keyed by the tool's labels from
 * `@t3tools/shared/appMcpToolPresentation`.
 */
export interface AppToolSentence {
  readonly detail: (values: { status: string }) => string | Msg;
}

export function appToolSentence(labels: ReadonlyArray<string>): AppToolSentence | undefined {
  return T3_TOOL_SENTENCES.get(labels.join("\n"));
}

const T3_TOOL_SENTENCES: ReadonlyMap<string, AppToolSentence> = new Map<string, AppToolSentence>([
  [
    "Ask for\nAsking for\nAsked for\na secret",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Asking for a secret",
            completed: "Asked for a secret",
            failed: "Failed to ask for a secret",
            declined: "Declined to ask for a secret",
            stopped: "Stopped asking for a secret",
            other: "Asking for a secret",
          },
        )}`,
    },
  ],
  [
    "Read\nReading\nRead\na thread",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Reading a thread",
            completed: "Read a thread",
            failed: "Failed to read a thread",
            declined: "Declined to read a thread",
            stopped: "Stopped reading a thread",
            other: "Reading a thread",
          },
        )}`,
    },
  ],
  [
    "Update\nUpdating\nUpdated\nbackground waits",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Updating background waits",
            completed: "Updated background waits",
            failed: "Failed to update background waits",
            declined: "Declined to update background waits",
            stopped: "Stopped updating background waits",
            other: "Updating background waits",
          },
        )}`,
    },
  ],
  [
    "Get\nGetting\nGot\npreview browser status",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Getting preview browser status",
            completed: "Got preview browser status",
            failed: "Failed to get preview browser status",
            declined: "Declined to get preview browser status",
            stopped: "Stopped getting preview browser status",
            other: "Getting preview browser status",
          },
        )}`,
    },
  ],
  [
    "Open\nOpening\nOpened\na page in the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Opening a page in the preview browser",
            completed: "Opened a page in the preview browser",
            failed: "Failed to open a page in the preview browser",
            declined: "Declined to open a page in the preview browser",
            stopped: "Stopped opening a page in the preview browser",
            other: "Opening a page in the preview browser",
          },
        )}`,
    },
  ],
  [
    "Navigate\nNavigating\nNavigated\nthe preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Navigating the preview browser",
            completed: "Navigated the preview browser",
            failed: "Failed to navigate the preview browser",
            declined: "Declined to navigate the preview browser",
            stopped: "Stopped navigating the preview browser",
            other: "Navigating the preview browser",
          },
        )}`,
    },
  ],
  [
    "Respond\nResponding\nResponded\nto a preview browser dialog",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Responding to a preview browser dialog",
            completed: "Responded to a preview browser dialog",
            failed: "Failed to respond to a preview browser dialog",
            declined: "Declined to respond to a preview browser dialog",
            stopped: "Stopped responding to a preview browser dialog",
            other: "Responding to a preview browser dialog",
          },
        )}`,
    },
  ],
  [
    "Take a snapshot of\nTaking a snapshot of\nTook a snapshot of\nthe preview page",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Taking a snapshot of the preview page",
            completed: "Took a snapshot of the preview page",
            failed: "Failed to take a snapshot of the preview page",
            declined: "Declined to take a snapshot of the preview page",
            stopped: "Stopped taking a snapshot of the preview page",
            other: "Taking a snapshot of the preview page",
          },
        )}`,
    },
  ],
  [
    "Use\nUsing\nUsed\nthe preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Using the preview browser",
            completed: "Used the preview browser",
            failed: "Failed to use the preview browser",
            declined: "Declined to use the preview browser",
            stopped: "Stopped using the preview browser",
            other: "Using the preview browser",
          },
        )}`,
    },
  ],
  [
    "Click\nClicking\nClicked\nin the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Clicking in the preview browser",
            completed: "Clicked in the preview browser",
            failed: "Failed to click in the preview browser",
            declined: "Declined to click in the preview browser",
            stopped: "Stopped clicking in the preview browser",
            other: "Clicking in the preview browser",
          },
        )}`,
    },
  ],
  [
    "Press\nPressing\nPressed\na key in the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Pressing a key in the preview browser",
            completed: "Pressed a key in the preview browser",
            failed: "Failed to press a key in the preview browser",
            declined: "Declined to press a key in the preview browser",
            stopped: "Stopped pressing a key in the preview browser",
            other: "Pressing a key in the preview browser",
          },
        )}`,
    },
  ],
  [
    "Type\nTyping\nTyped\nin the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Typing in the preview browser",
            completed: "Typed in the preview browser",
            failed: "Failed to type in the preview browser",
            declined: "Declined to type in the preview browser",
            stopped: "Stopped typing in the preview browser",
            other: "Typing in the preview browser",
          },
        )}`,
    },
  ],
  [
    "Hover\nHovering\nHovered\nin the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Hovering in the preview browser",
            completed: "Hovered in the preview browser",
            failed: "Failed to hover in the preview browser",
            declined: "Declined to hover in the preview browser",
            stopped: "Stopped hovering in the preview browser",
            other: "Hovering in the preview browser",
          },
        )}`,
    },
  ],
  [
    "Choose\nChoosing\nChose\nan option in the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Choosing an option in the preview browser",
            completed: "Chose an option in the preview browser",
            failed: "Failed to choose an option in the preview browser",
            declined: "Declined to choose an option in the preview browser",
            stopped: "Stopped choosing an option in the preview browser",
            other: "Choosing an option in the preview browser",
          },
        )}`,
    },
  ],
  [
    "Drag\nDragging\nDragged\nin the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Dragging in the preview browser",
            completed: "Dragged in the preview browser",
            failed: "Failed to drag in the preview browser",
            declined: "Declined to drag in the preview browser",
            stopped: "Stopped dragging in the preview browser",
            other: "Dragging in the preview browser",
          },
        )}`,
    },
  ],
  [
    "Upload\nUploading\nUploaded\nfiles to the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Uploading files to the preview browser",
            completed: "Uploaded files to the preview browser",
            failed: "Failed to upload files to the preview browser",
            declined: "Declined to upload files to the preview browser",
            stopped: "Stopped uploading files to the preview browser",
            other: "Uploading files to the preview browser",
          },
        )}`,
    },
  ],
  [
    "Scroll\nScrolling\nScrolled\nthe preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Scrolling the preview browser",
            completed: "Scrolled the preview browser",
            failed: "Failed to scroll the preview browser",
            declined: "Declined to scroll the preview browser",
            stopped: "Stopped scrolling the preview browser",
            other: "Scrolling the preview browser",
          },
        )}`,
    },
  ],
  [
    "Evaluate\nEvaluating\nEvaluated\nscript in the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Evaluating script in the preview browser",
            completed: "Evaluated script in the preview browser",
            failed: "Failed to evaluate script in the preview browser",
            declined: "Declined to evaluate script in the preview browser",
            stopped: "Stopped evaluating script in the preview browser",
            other: "Evaluating script in the preview browser",
          },
        )}`,
    },
  ],
  [
    "Wait\nWaiting\nWaited\nfor the preview page",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Waiting for the preview page",
            completed: "Waited for the preview page",
            failed: "Failed to wait for the preview page",
            declined: "Declined to wait for the preview page",
            stopped: "Stopped waiting for the preview page",
            other: "Waiting for the preview page",
          },
        )}`,
    },
  ],
  [
    "Search\nSearching\nSearched\nthread content",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Searching thread content",
            completed: "Searched thread content",
            failed: "Failed to search thread content",
            declined: "Declined to search thread content",
            stopped: "Stopped searching thread content",
            other: "Searching thread content",
          },
        )}`,
    },
  ],
  [
    "List\nListing\nListed\npreview tabs",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Listing preview tabs",
            completed: "Listed preview tabs",
            failed: "Failed to list preview tabs",
            declined: "Declined to list preview tabs",
            stopped: "Stopped listing preview tabs",
            other: "Listing preview tabs",
          },
        )}`,
    },
  ],
  [
    "Close\nClosing\nClosed\na preview tab",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Closing a preview tab",
            completed: "Closed a preview tab",
            failed: "Failed to close a preview tab",
            declined: "Declined to close a preview tab",
            stopped: "Stopped closing a preview tab",
            other: "Closing a preview tab",
          },
        )}`,
    },
  ],
  [
    "List\nListing\nListed\nMCP servers",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Listing MCP servers",
            completed: "Listed MCP servers",
            failed: "Failed to list MCP servers",
            declined: "Declined to list MCP servers",
            stopped: "Stopped listing MCP servers",
            other: "Listing MCP servers",
          },
        )}`,
    },
  ],
  [
    "Set up\nSetting up\nSet up\nan MCP server",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Setting up an MCP server",
            completed: "Set up an MCP server",
            failed: "Failed to set up an MCP server",
            declined: "Declined to set up an MCP server",
            stopped: "Stopped setting up an MCP server",
            other: "Setting up an MCP server",
          },
        )}`,
    },
  ],
  [
    "Remove\nRemoving\nRemoved\nan MCP server",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Removing an MCP server",
            completed: "Removed an MCP server",
            failed: "Failed to remove an MCP server",
            declined: "Declined to remove an MCP server",
            stopped: "Stopped removing an MCP server",
            other: "Removing an MCP server",
          },
        )}`,
    },
  ],
  [
    "List\nListing\nListed\nprojects",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Listing projects",
            completed: "Listed projects",
            failed: "Failed to list projects",
            declined: "Declined to list projects",
            stopped: "Stopped listing projects",
            other: "Listing projects",
          },
        )}`,
    },
  ],
  [
    "Preview\nPreviewing\nPreviewed\nan HTML page",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Previewing an HTML page",
            completed: "Previewed an HTML page",
            failed: "Failed to preview an HTML page",
            declined: "Declined to preview an HTML page",
            stopped: "Stopped previewing an HTML page",
            other: "Previewing an HTML page",
          },
        )}`,
    },
  ],
  [
    "Render\nRendering\nRendered\nan HTML page",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Rendering an HTML page",
            completed: "Rendered an HTML page",
            failed: "Failed to render an HTML page",
            declined: "Declined to render an HTML page",
            stopped: "Stopped rendering an HTML page",
            other: "Rendering an HTML page",
          },
        )}`,
    },
  ],
  [
    "Read\nReading\nRead\nthe CAD draft",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Reading the CAD draft",
            completed: "Read the CAD draft",
            failed: "Failed to read the CAD draft",
            declined: "Declined to read the CAD draft",
            stopped: "Stopped reading the CAD draft",
            other: "Reading the CAD draft",
          },
        )}`,
    },
  ],
  [
    "Edit\nEditing\nEdited\nthe CAD draft",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Editing the CAD draft",
            completed: "Edited the CAD draft",
            failed: "Failed to edit the CAD draft",
            declined: "Declined to edit the CAD draft",
            stopped: "Stopped editing the CAD draft",
            other: "Editing the CAD draft",
          },
        )}`,
    },
  ],
  [
    "Check\nChecking\nChecked\nthe CAD draft",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Checking the CAD draft",
            completed: "Checked the CAD draft",
            failed: "Failed to check the CAD draft",
            declined: "Declined to check the CAD draft",
            stopped: "Stopped checking the CAD draft",
            other: "Checking the CAD draft",
          },
        )}`,
    },
  ],
  [
    "Start\nStarting\nStarted\na new CAD part",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Starting a new CAD part",
            completed: "Started a new CAD part",
            failed: "Failed to start a new CAD part",
            declined: "Declined to start a new CAD part",
            stopped: "Stopped starting a new CAD part",
            other: "Starting a new CAD part",
          },
        )}`,
    },
  ],
  [
    "Save\nSaving\nSaved\na CAD milestone",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Saving a CAD milestone",
            completed: "Saved a CAD milestone",
            failed: "Failed to save a CAD milestone",
            declined: "Declined to save a CAD milestone",
            stopped: "Stopped saving a CAD milestone",
            other: "Saving a CAD milestone",
          },
        )}`,
    },
  ],
  [
    "Send\nSending\nSent\na message",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Sending a message",
            completed: "Sent a message",
            failed: "Failed to send a message",
            declined: "Declined to send a message",
            stopped: "Stopped sending a message",
            other: "Sending a message",
          },
        )}`,
    },
  ],
  [
    "List\nListing\nListed\nthreads",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Listing threads",
            completed: "Listed threads",
            failed: "Failed to list threads",
            declined: "Declined to list threads",
            stopped: "Stopped listing threads",
            other: "Listing threads",
          },
        )}`,
    },
  ],
  [
    "Search\nSearching\nSearched\napp tools",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Searching tools",
            completed: "Searched tools",
            failed: "Failed to search tools",
            declined: "Declined to search tools",
            stopped: "Stopped searching tools",
            other: "Searching tools",
          },
        )}`,
    },
  ],
]);
