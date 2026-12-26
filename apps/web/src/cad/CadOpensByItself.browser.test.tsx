import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// Its first transform is slow; importing it here keeps that out of the tests' timeout.
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { CHANGES, draftOf, installFakeCad } from "../../test/fakeCad";
import {
  agentUses,
  ENVIRONMENT_ID,
  type FakeThread,
  installFakeEnvironment,
  streamReply,
  threadWithHistory,
  toolItem,
} from "../../test/fakeEnvironment";
import { installFakeSocket } from "../../test/fakeSocket";
import { act, render } from "../../test/render";
import { type CadModelSlotProps, cadPanelSlots } from "./panel/slots";

// Failures these guard against: the agent makes a part and nothing of it is on screen; the panel comes back
// after the user closed it, moves the text they are typing, or takes the keyboard; an old chat, a chat in
// the background, or a tool that changes nothing opens it.

installFakeSocket();

const Model = ({ facts, children }: CadModelSlotProps) => children("live", null, facts, null);
const EDIT = "mcp__t3-code__cad_edit";
const panel = page.getByRole("region", { name: /^CAD/ });
const composer = page.getByTestId("composer-editor");
let replies = 0;

async function openChat(thread: FakeThread, options: { readonly width?: number } = {}) {
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment([threadWithHistory("thread-other", 1), thread]));
  stack.use(installFakeCad({ draft: draftOf(CHANGES, 3) }));
  const shipped = { ...cadPanelSlots };
  Object.assign(cadPanelSlots, { Model });
  stack.defer(() => void Object.assign(cadPanelSlots, shipped));
  const before = useRightPanelStore.getState();
  stack.defer(() => void useRightPanelStore.setState(before, true));
  useComposerDraftStore.getState().clearComposerContent(ref);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  localStorage.setItem("t3code:theme-appearance-mode", "dark");
  await page.viewport(options.width ?? 1500, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  await expect.element(composer).toBeVisible();
  const state = () => selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
  return Object.assign(stack, {
    ref,
    uses: (...tool: [name: string, options?: Parameters<typeof toolItem>[2]]) =>
      act(() => agentUses(thread, ...tool)),
    /** The agent goes on with a reply. Once that is on screen, the app has dealt with all before it. */
    goesOn: async () => {
      replies += 1;
      const text = `Reply number ${replies}.`;
      await act(() => streamReply(thread.id, text));
      await expect.element(page.getByText(text)).toBeVisible();
    },
    kinds: () => state().surfaces.map(({ kind }) => kind),
    active: () => state().surfaces.find(({ id }) => id === state().activeSurfaceId)?.kind,
    isOpen: () => state().isOpen,
    panels: useRightPanelStore.getState(),
  });
}

it("O1 O2 O6 shows the part when the agent makes one, and not again after the user closed it", async () => {
  await using app = await openChat(threadWithHistory("thread-makes", 1));
  await composer.click();
  await app.uses("mcp__t3-code__cad_start");
  await expect.element(panel).toBeVisible();
  await expect.element(composer).toHaveFocus();
  await page.screenshot({ path: "__screenshots__/cad-panel/opens-by-itself.png" });

  await act(() => app.panels.close(app.ref));
  await expect.element(panel).not.toBeInTheDocument();
  await app.uses(EDIT);
  await app.goesOn();
  expect(app.isOpen()).toBe(false);
  // Nor when its tab was closed, and the chat has no panel left to remember.
  await act(() => app.panels.closeSurface(app.ref, "cad"));
  await app.uses(EDIT);
  await app.goesOn();
  expect(app.kinds()).toEqual([]);
});

it("O2 leaves it closed for whoever had opened it before", async () => {
  await using app = await openChat(threadWithHistory("thread-had", 1));
  await act(() => app.panels.open(app.ref, "cad"));
  await act(() => app.panels.closeSurface(app.ref, "cad"));
  await app.uses(EDIT);
  await app.goesOn();
  expect(app.isOpen()).toBe(false);
});

it("O5 waits while the user types, until the text is gone", async () => {
  await using app = await openChat(threadWithHistory("thread-typing", 1));
  await composer.click();
  await userEvent.keyboard("Make it");
  await app.uses(EDIT);
  await app.goesOn();
  expect(app.isOpen()).toBe(false);
  await userEvent.keyboard(" 5 mm wider");
  await app.goesOn();
  expect(app.isOpen()).toBe(false);
  await userEvent.keyboard("{Control>}a{/Control}{Backspace}");
  await expect.element(panel).toBeVisible();
});

it("O5 waits while the user types, until they leave the message box", async () => {
  await using app = await openChat(threadWithHistory("thread-leaves", 1));
  await composer.click();
  await userEvent.keyboard("Make it");
  await app.uses(EDIT);
  await app.goesOn();
  expect(app.isOpen()).toBe(false);
  await page.getByText("thread-leaves: question 0").first().click();
  await expect.element(panel).toBeVisible();
});

it("O10 O11 stays closed for tools that change no part, and for edits that failed", async () => {
  await using app = await openChat(threadWithHistory("thread-reads", 1));
  await app.uses("mcp__t3-code__cad_read");
  await app.uses("mcp__t3-code__cad_check");
  await app.uses("mcp__someone__cad_edit");
  await app.uses(EDIT, { status: "failed" });
  await app.goesOn();
  expect(app.isOpen()).toBe(false);
});

it("O7 comes in front of another tab", async () => {
  await using app = await openChat(threadWithHistory("thread-files", 1));
  await act(() => app.panels.open(app.ref, "files"));
  await app.uses(EDIT);
  await expect.element(panel).toBeVisible();
  expect(app.kinds()).toEqual(["files", "cad"]);
});

it("O6 O7 stays behind the tab that the user is in", async () => {
  await using app = await openChat(threadWithHistory("thread-in-files", 1));
  await act(() => app.panels.open(app.ref, "files"));
  const inFiles = page.getByRole("region", { name: "Workspace panel" }).getByRole("button").last();
  await expect.element(inFiles).toBeVisible();
  await act(() => (inFiles.element() as HTMLElement).focus());
  await app.uses(EDIT);
  await expect.poll(app.kinds).toEqual(["files", "cad"]);
  expect(app.active()).toBe("files");
});

it("O8 does not cover the chat of a narrow window", async () => {
  await using app = await openChat(threadWithHistory("thread-narrow", 1), { width: 900 });
  await app.uses(EDIT);
  await app.goesOn();
  expect(app.isOpen()).toBe(false);
});

it("O3 O4 shows what the agent made while the user was away, in that chat alone", async () => {
  const away = threadWithHistory("thread-away", 2);
  await using app = await openChat({ ...away, items: [...away.items, toolItem(away, EDIT)] });
  await expect.element(panel).toBeVisible();
  const other = scopeThreadRef(ENVIRONMENT_ID, threadWithHistory("thread-other", 1).id);
  const { byThreadKey } = useRightPanelStore.getState();
  expect(byThreadKey[scopedThreadKey(other)]).toBeUndefined();
  expect(app.active()).toBe("cad");
});

it("O3 shows nothing from before the user's last message", async () => {
  const old = threadWithHistory("thread-old", 2);
  const before = [...old.items.slice(0, 2), toolItem(old, EDIT, { run: 0 }), ...old.items.slice(2)];
  await using app = await openChat({ ...old, items: before });
  await app.goesOn();
  expect(app.isOpen()).toBe(false);
});
