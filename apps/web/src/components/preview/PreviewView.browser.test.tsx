import {
  BUILT_IN_BROWSER_PROFILES,
  DEFAULT_BROWSER_PROFILE_ID,
  DEFAULT_PREVIEW_APPEARANCE,
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  EnvironmentId,
  FILL_PREVIEW_VIEWPORT,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(async (_tabId: string, _url: string): Promise<void> => undefined),
  rememberPreviewUrl: vi.fn(),
  readPreparedConnection: vi.fn(() => ({ httpBaseUrl: "http://172.25.85.75:3773" })),
  readEnvironmentScope: vi.fn((_environmentId?: unknown, _scope?: unknown) => true),
  openPictureInPicture: vi.fn(async (_tabId: string): Promise<void> => undefined),
  closePictureInPicture: vi.fn(async (_tabId: string): Promise<void> => undefined),
  addImage: vi.fn(),
  pictureInPicture: false,
  showEmptyState: false,
  idleServerTab: false,
  idleDesktopTab: false,
  idleDesktopOverlay: false,
  loading: false,
  nativeServerTab: false,
  streamedServerTab: false,
  serverEpoch: null as string | null,
  recordVisitForThread: vi.fn(),
  captureScreenshot: vi.fn(),
  readArtifact: vi.fn(async (_path: string) => new Uint8Array([1, 2, 3])),
}));

const STUB_BROWSER_DEFAULTS = {
  viewport: FILL_PREVIEW_VIEWPORT,
  zoomFactor: DEFAULT_PREVIEW_ZOOM_FACTOR,
  appearance: DEFAULT_PREVIEW_APPEARANCE,
  autoShowFloatingPreview: true,
  profiles: BUILT_IN_BROWSER_PROFILES,
  profileId: DEFAULT_BROWSER_PROFILE_ID,
};

// The desktop bridge only exists inside Electron; the view reads it once at import.
vi.mock(import("./previewBridge"), async (original) => ({
  ...(await original()),
  previewBridge: {
    navigate: mocks.navigate,
    captureScreenshot: mocks.captureScreenshot,
    readArtifact: mocks.readArtifact,
    revealArtifact: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    goBack: vi.fn(async () => undefined),
    goForward: vi.fn(async () => undefined),
    hardReload: vi.fn(async () => undefined),
    openDevTools: vi.fn(async () => undefined),
    setColorScheme: vi.fn(async () => undefined),
    zoomIn: vi.fn(async () => undefined),
    zoomOut: vi.fn(async () => undefined),
    resetZoom: vi.fn(async () => undefined),
    clearCookies: vi.fn(async () => undefined),
    clearCache: vi.fn(async () => undefined),
    pictureInPicture: {
      open: mocks.openPictureInPicture,
      close: mocks.closePictureInPicture,
    },
    findInPage: vi.fn(async () => undefined),
    stopFindInPage: vi.fn(async () => undefined),
    onFindResult: vi.fn(() => () => undefined),
  } as never,
}));
vi.mock(import("~/browserHistoryStore"), async (original) => ({
  ...(await original()),
  recordVisitForThread: mocks.recordVisitForThread,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readPreparedConnection: mocks.readPreparedConnection as never,
  readEnvironmentScope: mocks.readEnvironmentScope,
  useEnvironmentScope: mocks.readEnvironmentScope,
}));
vi.mock(import("~/browser/browserDefaults"), async (original) => ({
  ...(await original()),
  useBrowserDefaults: () => STUB_BROWSER_DEFAULTS,
  getBrowserDefaults: () => STUB_BROWSER_DEFAULTS,
}));
vi.mock(import("~/previewStateStore"), async (original) => ({
  ...(await original()),
  rememberPreviewUrl: mocks.rememberPreviewUrl,
  useThreadPreviewState: (() => ({
    activeTabId: "tab-1",
    serverEpoch: mocks.serverEpoch,
    desktopByTabId: {
      "tab-1": {
        hasWebContents: true,
        navStatus: mocks.idleDesktopOverlay
          ? { _tag: "Idle" }
          : { _tag: "Success", url: "http://example.com/", title: "Example" },
        canGoBack: false,
        canGoForward: false,
        loading: mocks.loading,
        zoomFactor: 1,
        pictureInPicture: mocks.pictureInPicture,
        colorScheme: "system",
        audioMuted: false,
        audible: false,
        controller: "none",
      },
    },
    recentlySeenUrls: [],
    sessions: mocks.showEmptyState
      ? {}
      : mocks.idleServerTab || mocks.idleDesktopTab
        ? {
            "tab-1": {
              threadId: "thread-1",
              tabId: "tab-1",
              runtime: mocks.idleDesktopTab ? "desktop" : "server",
              navStatus: { _tag: "Idle" },
              canGoBack: false,
              canGoForward: false,
              updatedAt: "2026-07-13T00:00:00.000Z",
            },
          }
        : {
            "tab-1": {
              threadId: "thread-1",
              tabId: "tab-1",
              runtime: mocks.nativeServerTab || mocks.streamedServerTab ? "server" : "desktop",
              navStatus: { _tag: "Success", url: "http://example.com/", title: "Example" },
              canGoBack: false,
              canGoForward: false,
              updatedAt: "2026-07-13T00:00:00.000Z",
            },
          },
  })) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: () => "http://172.25.85.75:3773",
}));
vi.mock(import("./usePreviewSession"), async (original) => ({
  ...(await original()),
  usePreviewSession: () => {},
}));

// Capture toasts belong to the capture's thread and only render while it is open.
vi.mock(import("~/hooks/useThreadRouteTarget"), async (original) => ({
  ...(await original()),
  useThreadRouteTarget: () => ({
    kind: "server" as const,
    threadRef: { environmentId: "environment-1", threadId: "thread-1" } as never,
  }),
}));

vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  useRendersServerTabNatively: () => mocks.nativeServerTab,
}));

vi.mock(import("~/browser/browserViewportActions"), { spy: true });
// The real surface opens a preview stream to the server; only its box matters here.
vi.mock(import("~/browser/ServerBrowserSurface"), async (original) => ({
  ...(await original()),
  ServerBrowserSurface: ((props: { className?: string }) => (
    <div data-testid="server-browser-surface" className={props.className} />
  )) as never,
}));

import { useComposerDraftStore } from "~/composerDraftStore";
import { useBrowserPointerStore } from "~/browser/browserPointerStore";
import { usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { PreviewView } from "./PreviewView";
import { ToastProvider } from "~/components/ui/toast";
import { ComposerHandleContext } from "~/composerHandleContext";
import type { ChatComposerHandle } from "../chat/ChatComposer";

const TEST_THREAD_REF = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
} as const;

const view = () => <PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible />;

// The mocked modules and stores are shared by the whole file, so every test starts by
// resetting them.
function setup() {
  vi.clearAllMocks();
  mocks.readEnvironmentScope.mockReset().mockReturnValue(true);
  mocks.pictureInPicture = false;
  mocks.showEmptyState = false;
  mocks.idleServerTab = false;
  mocks.idleDesktopTab = false;
  mocks.idleDesktopOverlay = false;
  mocks.loading = false;
  mocks.nativeServerTab = false;
  mocks.streamedServerTab = false;
  mocks.serverEpoch = null;
  useComposerDraftStore.setState({
    addImage: mocks.addImage,
  });
  usePreviewMiniPlayerStore.setState({ byThreadKey: {} });
  useBrowserPointerStore.setState({ byTabId: {} });
}

describe("PreviewView", () => {
  const renderWithComposer = (handle: Partial<ChatComposerHandle>) =>
    render(
      <ComposerHandleContext value={{ current: handle as ChatComposerHandle }}>
        <ToastProvider timeout={0}>{view()}</ToastProvider>
      </ComposerHandleContext>,
    );

  it("stages a saved screenshot in its chat from Attach to chat", async () => {
    setup();
    const artifact = {
      id: "shot",
      path: "/artifacts/shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    mocks.captureScreenshot.mockResolvedValue(artifact);
    const attachFilesToThread = vi.fn(async (_threadRef: unknown, _files: File[]) => true);
    const attachmentLimitFor = vi.fn(() => ({ maxBytes: 1024 }));
    await using _screen = await renderWithComposer({ attachFilesToThread, attachmentLimitFor });
    await userEvent.click(page.getByRole("button", { name: "Capture screenshot" }));
    await expect.element(page.getByText("Screenshot saved")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Copy path" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Copy image" })).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Attach to chat" }));

    await vi.waitFor(() => expect(attachFilesToThread).toHaveBeenCalledOnce());
    expect(attachmentLimitFor).toHaveBeenCalledWith(TEST_THREAD_REF, {
      name: artifact.path.slice(11),
      type: artifact.mimeType,
    });
    expect(mocks.readArtifact).toHaveBeenCalledWith(artifact.id, 1024);
    const [threadRef, [file]] = attachFilesToThread.mock.calls[0]!;
    expect(threadRef).toBe(TEST_THREAD_REF);
    expect(file).toMatchObject({ name: artifact.path.slice(11), type: artifact.mimeType, size: 3 });

    attachmentLimitFor.mockReturnValue(null as never);
    await userEvent.click(page.getByRole("button", { name: "Attach to chat" }));
    await expect
      .element(page.getByText("Open the chat this capture came from and try again."))
      .toBeVisible();
    expect(mocks.readArtifact).toHaveBeenCalledOnce();
  });
});
