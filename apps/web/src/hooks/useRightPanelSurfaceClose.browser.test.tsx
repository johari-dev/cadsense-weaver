import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../test/render";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { useRightPanelSurfaceClose } from "./useRightPanelSurfaceClose";

const fixture = vi.hoisted(() => ({
  confirm: (): Promise<boolean> => Promise.resolve(false),
  closed: [] as string[],
}));
vi.mock("../components/ChatView.logic", () => ({
  agentControlledBrowserCloseConfirmation: () => "An agent is using this browser. Close it?",
}));
vi.mock("../localApi", () => ({ readLocalApi: () => ({ dialogs: { confirm: fixture.confirm } }) }));
vi.mock("../previewStateStore", () => ({
  readThreadPreviewState: () => ({ sessions: {}, desktopByTabId: {} }),
  setActivePreviewTab: () => {},
}));
vi.mock("../components/preview/closePreviewSession", () => ({
  closePreviewSession: async ({ threadRef }: { threadRef: ScopedThreadRef }) => {
    fixture.closed.push(threadRef.threadId);
  },
}));
vi.mock("../state/session", () => ({
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../state/entities", () => ({
  readThreadShell: () => null,
  waitForThreadShellRemoval: async () => true,
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Success" }),
}));
// The commands are replaced above; importing their runtime would connect a client.
vi.mock("../state/preview", () => ({ previewEnvironment: { close: {} } }));
vi.mock("../state/threads", () => ({ threadEnvironment: { delete: {} } }));

const environmentId = EnvironmentId.make("environment-a");
const original: ScopedThreadRef = { environmentId, threadId: ThreadId.make("thread-a") };
const other: ScopedThreadRef = { environmentId, threadId: ThreadId.make("thread-b") };

function setup(mode: "single" | "all") {
  fixture.closed = [];
  useRightPanelStore.setState({ byThreadKey: {} });
  for (const ref of [original, other]) useRightPanelStore.getState().openBrowser(ref, "tab-1");
  const surface = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, original)
    .surfaces[0]!;
  const confirmation = Promise.withResolvers<boolean>();
  fixture.confirm = () => confirmation.promise;
  function Harness({ threadRef }: { threadRef: ScopedThreadRef }) {
    const { closeSurface, closeAllSurfaces } = useRightPanelSurfaceClose({ threadRef });
    return (
      <button onClick={() => (mode === "all" ? closeAllSurfaces() : closeSurface(surface))}>
        Close original browser
      </button>
    );
  }
  return { Harness, resolve: confirmation.resolve };
}

it.each([
  { mode: "single", confirmed: true },
  { mode: "all", confirmed: true },
  { mode: "single", confirmed: false },
] as const)(
  "applies a pending $mode close to the thread it was asked on, confirmed=$confirmed",
  async ({ mode, confirmed }) => {
    const { Harness, resolve } = setup(mode);
    await using screen = await render(<Harness threadRef={original} />);
    await screen.getByRole("button").click();
    expect(fixture.closed).toEqual([]);
    await screen.rerender(<Harness threadRef={other} />);
    await act(async () => {
      resolve(confirmed);
    });
    const panels = useRightPanelStore.getState().byThreadKey;
    expect(fixture.closed).toEqual(confirmed ? ["thread-a"] : []);
    expect(selectThreadRightPanelState(panels, original).surfaces).toHaveLength(confirmed ? 0 : 1);
    expect(selectThreadRightPanelState(panels, other).surfaces).toHaveLength(1);
  },
);
