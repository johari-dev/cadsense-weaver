import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { CadMilestoneId, MessageId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// Its first transform is slow; importing it here keeps that out of the tests' timeout.
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import {
  migratePersistedRightPanelState,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { getRouter } from "~/router";
import { CHANGES, draftOf, installFakeCad, milestoneOf } from "../../test/fakeCad";
import {
  ENVIRONMENT_ID,
  type FakeThread,
  installFakeEnvironment,
  streamReply,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { installFakeSocket } from "../../test/fakeSocket";
import { act, render } from "../../test/render";
import { type CadModelSlotProps, cadPanelSlots } from "./panel/slots";

// Failures these guard against: the agent makes a part and nothing of it is on screen; the panel comes back
// after the user closed it, moves the text they are typing, or takes the keyboard; it opens for the user's
// own work, for what was taken back, or behind the user's back.

installFakeSocket();

const Model = ({ facts, children }: CadModelSlotProps) => children("live", null, facts, null);
const panel = page.getByRole("region", { name: /^CAD/ });
const composer = page.getByTestId("composer-editor");
let replies = 0;

async function openChat(thread: FakeThread, options: { readonly width?: number } = {}) {
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment([threadWithHistory("thread-other", 1), thread]));
  const cad = stack.use(installFakeCad({}));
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
  let edits = 0;
  return Object.assign(stack, {
    ref,
    cad,
    router,
    /** The agent makes the part for a message, or goes on with it. */
    edits: (fields: { readonly isInDraft?: boolean } = {}) => {
      edits += 1;
      const before = milestoneOf(null, 1, { milestoneId: CadMilestoneId.make("request-0") });
      const messageId = MessageId.make(`${thread.id}-user-0`);
      const request = { messageId, before, changes: edits, isInDraft: true, keptIn: null };
      return act(() =>
        cad.set({ draft: draftOf(CHANGES, 1 + edits), requests: [{ ...request, ...fields }] }),
      );
    },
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
  await app.edits();
  await expect.element(panel).toBeVisible();
  await expect.element(composer).toHaveFocus();
  await page.screenshot({ path: "__screenshots__/cad-panel/opens-by-itself.png" });

  await act(() => app.panels.close(app.ref));
  await expect.element(panel).not.toBeInTheDocument();
  await app.edits();
  await app.goesOn();
  expect(app.isOpen()).toBe(false);
  // Nor when its tab was closed, and the chat has no panel left to remember.
  await act(() => app.panels.closeSurface(app.ref, "cad"));
  await app.edits();
  await app.goesOn();
  expect(app.kinds()).toEqual([]);
});

it("O2 leaves it closed for whoever had opened it before", async () => {
  await using app = await openChat(threadWithHistory("thread-had", 1));
  await act(() => app.panels.open(app.ref, "cad"));
  await act(() => app.panels.closeSurface(app.ref, "cad"));
  await app.edits();
  await app.goesOn();
  expect(app.isOpen()).toBe(false);
});

it("O2 counts a tab that an older version saved", () => {
  const saved = (kind: "cad" | "files") => ({
    byThreadKey: {
      chat: { isOpen: true, activeSurfaceId: kind, surfaces: [{ id: kind, kind }] },
    },
  });
  const read = (kind: "cad" | "files") =>
    migratePersistedRightPanelState(saved(kind)).byThreadKey.chat?.cadSeen;
  expect(read("cad")).toBe(true);
  expect(read("files")).toBeUndefined();
});

it("O5 waits while the user types, until the text is gone", async () => {
  await using app = await openChat(threadWithHistory("thread-typing", 1));
  await composer.click();
  await userEvent.keyboard("Make it");
  await app.edits();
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
  await app.edits();
  await app.goesOn();
  expect(app.isOpen()).toBe(false);
  await page.getByText("thread-leaves: question 0").first().click();
  await expect.element(panel).toBeVisible();
});

it("O10 stays closed for the user's own work, and for what was taken back", async () => {
  await using app = await openChat(threadWithHistory("thread-own", 1));
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 9) }));
  await app.goesOn();
  expect(app.isOpen()).toBe(false);
  await app.edits({ isInDraft: false });
  await app.goesOn();
  expect(app.isOpen()).toBe(false);
});

it("O7 comes in front of another tab", async () => {
  await using app = await openChat(threadWithHistory("thread-files", 1));
  await act(() => app.panels.open(app.ref, "files"));
  await app.edits();
  await expect.element(panel).toBeVisible();
  expect(app.kinds()).toEqual(["files", "cad"]);
});

it("O7 takes the place of the list of what to open, which has the keyboard", async () => {
  await using app = await openChat(threadWithHistory("thread-choosing", 1));
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await expect.element(page.getByLabelText("Open a surface")).toBeVisible();
  await app.edits();
  await expect.element(panel).toBeVisible();
});

it("O6 O7 stays behind the tab that the user is in", async () => {
  await using app = await openChat(threadWithHistory("thread-in-files", 1));
  await act(() => app.panels.open(app.ref, "files"));
  const inFiles = () => document.querySelector<HTMLElement>("[data-preview-panel-mode] button");
  await expect.poll(inFiles).not.toBeNull();
  await act(() => inFiles()!.focus());
  await app.edits();
  await expect.poll(app.kinds).toEqual(["files", "cad"]);
  expect(app.active()).toBe("files");
});

it("O8 does not cover the chat of a narrow window, also after a panel that filled it", async () => {
  await using app = await openChat(threadWithHistory("thread-narrow", 1), { width: 900 });
  await act(() => {
    app.panels.open(app.ref, "files");
    app.panels.setMaximized(app.ref, true);
    app.panels.close(app.ref);
  });
  await app.edits();
  await app.goesOn();
  expect(app.isOpen()).toBe(false);
});

it("O8 leaves the chat beside it when the panel filled the window before it was closed", async () => {
  await using app = await openChat(threadWithHistory("thread-maximized", 1));
  await act(() => {
    app.panels.open(app.ref, "files");
    app.panels.setMaximized(app.ref, true);
    app.panels.close(app.ref);
  });
  await app.edits();
  await expect.element(panel).toBeVisible();
  await app.goesOn();
});

it("O4 waits for the user to come back from the settings, in that chat alone", async () => {
  await using app = await openChat(threadWithHistory("thread-away", 1));
  // They leave the message box with it, which it would else take for the moment to open.
  await composer.click();
  await userEvent.keyboard("Make it");
  await app.edits();
  await app.goesOn();
  await act(() => app.router.navigate({ to: "/settings/general" }));
  await expect.poll(() => app.router.state.location.pathname).toBe("/settings/general");
  await expect.element(page.getByRole("dialog").first()).toBeVisible();
  expect(app.isOpen()).toBe(false);
  await act(() => useComposerDraftStore.getState().clearComposerContent(app.ref));
  await act(() => app.router.navigate({ to: `/${ENVIRONMENT_ID}/${app.ref.threadId}` }));
  await expect.element(panel).toBeVisible();
  const other = scopeThreadRef(ENVIRONMENT_ID, threadWithHistory("thread-other", 1).id);
  expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(other)]).toBeUndefined();
});

it("splits the row with CAD until a drag and returns to half on double click", async () => {
  const thread = threadWithHistory("thread-split", 1);
  const key = `t3code:preview-panel-width:${scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id))}`;
  localStorage.setItem(key, "540");
  await using app = await openChat(thread, { width: 1440 });
  app.defer(() => localStorage.removeItem(key));
  await app.edits();
  await expect.element(panel).toBeVisible();
  const host = () => document.querySelector<HTMLElement>('[data-preview-panel-mode="inline"]')!;
  const width = () => host().getBoundingClientRect().width;
  const chat = () =>
    document.querySelector<HTMLElement>("[data-chat-column]")!.getBoundingClientRect();
  const equal = () => expect.poll(() => Math.abs(chat().width - width())).toBeLessThanOrEqual(1);
  await equal();
  await act(() => app.panels.open(app.ref, "files"));
  await expect.poll(width).toBe(540);
  await act(() => app.panels.open(app.ref, "cad"));
  await equal();
  const toggle = page.getByRole("button", { name: "Toggle main sidebar" });
  await toggle.click();
  await expect.poll(width).toBe(720);
  await toggle.click();
  await expect.poll(() => chat().left).toBeGreaterThan(200);
  await page.viewport(1920, 900);
  await expect.poll(width).toBeGreaterThan(760);
  await equal();

  // Even a deliberate drag to the old default now counts as a choice.
  const edge = () =>
    page.elementLocator(host().querySelector<HTMLElement>(':scope > [role="separator"]')!);
  const start = edge().element().getBoundingClientRect().left + 1;
  await userEvent.dragAndDrop(edge(), page.elementLocator(document.body), {
    force: true,
    sourcePosition: { x: 1, y: 300 },
    targetPosition: { x: start + width() - 540, y: 300 },
  });
  await expect.poll(width).toBe(540);
  await page.viewport(1280, 900);
  await expect.poll(width).toBe(540);
  await edge().dblClick();
  await equal();
  await page.viewport(1440, 900);
  await expect.poll(width).toBeGreaterThan(560);
  await equal();
});

it("uses a sheet when a wide sidebar leaves less than two working columns", async () => {
  localStorage.setItem("chat_thread_sidebar_width", "400");
  await using app = await openChat(threadWithHistory("thread-wide-sidebar", 1), { width: 1040 });
  app.defer(() => localStorage.removeItem("chat_thread_sidebar_width"));
  await app.edits();
  await app.goesOn();
  expect(app.isOpen()).toBe(false);
  await act(() => app.panels.open(app.ref, "cad"));
  await expect.element(panel).toBeVisible();
  await expect
    .poll(() =>
      panel.element().closest("[data-preview-panel-mode]")?.getAttribute("data-preview-panel-mode"),
    )
    .toBe("sheet");
  await page.viewport(1120, 900);
  await expect
    .poll(
      () => document.querySelector<HTMLElement>('[data-preview-panel-mode="inline"]')?.offsetWidth,
    )
    .toBe(360);
});
