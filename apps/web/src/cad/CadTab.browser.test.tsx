import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { create } from "zustand";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// Its first transform is slow; importing it here keeps that out of the tests' timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { draftOf, installFakeCad } from "../../test/fakeCad";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { installFakeSocket } from "../../test/fakeSocket";
import { act, render } from "../../test/render";
import { type CadModelSlotProps, cadPanelSlots } from "./panel/slots";
import { loadCadPanel, loadedCadPanel } from "./store/cadPanelModule";

vi.mock(import("./store/cadPanelModule"), { spy: true });

// Failures these guard against: a crash in the CAD panel takes the chat or the whole app with it;
// nothing says that the draft is safe; "Try again" does nothing, or loses the keyboard's place; one
// thread's crash shows in another; a file that an update removed is asked for again in vain; the
// keyboard goes to a tab that is still empty.

installFakeSocket();

/** What the panel throws while it draws, null while it works. */
const useCrash = create<{ readonly error: Error | null }>(() => ({ error: null }));

function Model({ children }: CadModelSlotProps) {
  const { error } = useCrash();
  if (error !== null) throw error;
  return <>{children("live", null, null)}</>;
}

const thread = threadWithHistory("thread-crash", 1);
const other = threadWithHistory("thread-fine", 1);

async function openPanel() {
  const stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment([thread, other]));
  stack.use(installFakeCad({ draft: draftOf([], 1) }));
  const shipped = { ...cadPanelSlots };
  Object.assign(cadPanelSlots, { Model });
  stack.defer(() => void Object.assign(cadPanelSlots, shipped));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1500, 700);
  for (const { id } of [thread, other]) {
    useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, id), "cad");
  }
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  return {
    goTo: (next: typeof thread) =>
      act(() => router.navigate({ href: `/${ENVIRONMENT_ID}/${next.id}` })),
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

const panel = page.getByRole("region", { name: "CAD: Gearbox plate" });
const crash = page.getByRole("alert").filter({ hasText: "The CAD panel stopped working" });
const retry = page.getByRole("button", { name: "Try again" });

// The first test, because nothing has loaded the panel yet.
it("leaves the tab empty while the panel loads, and offers only a reload when its code is broken", async () => {
  vi.mocked(loadedCadPanel).mockReturnValue(null);
  const loading = Promise.withResolvers<never>();
  vi.mocked(loadCadPanel).mockReturnValueOnce(loading.promise);
  await using _app = await openPanel();
  await vi.waitFor(() => expect(loadCadPanel).toHaveBeenCalled());
  const tab = document.querySelector("[data-right-panel-surface-content]");
  expect(tab).not.toBeNull();
  expect(tab!.childNodes.length).toBe(0);
  await act(() => loading.reject(new SyntaxError("Unexpected token")));
  await expect.element(crash).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Reload app" })).toBeVisible();
  await expect.element(retry).not.toBeInTheDocument();
  vi.mocked(loadedCadPanel).mockRestore();
  await loadCadPanel();
});

it("keeps the chat when the panel crashes, and starts the panel again on request", async () => {
  await using app = await openPanel();
  await expect.element(panel).toBeVisible();

  await act(() => useCrash.setState({ error: new Error("A bug while drawing.") }));
  await expect.element(crash).toMatchTextContent(/Your draft is safe/);
  await expect.element(page.getByText("Something went wrong.")).not.toBeInTheDocument();
  const composer = page.getByTestId("composer-editor");
  await composer.click();
  await userEvent.keyboard("Still here");
  await expect.element(composer).toMatchTextContent(/Still here/);
  await page.screenshot({ path: "__screenshots__/cad-panel/crashed.png" });

  // It may well crash again, and says so as often as that happens.
  await retry.click();
  await expect.element(crash).toBeVisible();

  // Another thread's panel has nothing to do with it.
  await act(() => app.goTo(other));
  await expect.element(crash).toBeVisible();
  await act(() => useCrash.setState({ error: null }));
  await act(() => app.goTo(thread));
  await expect.element(panel).toBeVisible();
  await expect.element(crash).not.toBeInTheDocument();

  await act(() => useCrash.setState({ error: new Error("A bug while drawing.") }));
  await expect.element(crash).toBeVisible();
  await act(() => useCrash.setState({ error: null }));
  retry.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(panel).toBeVisible();
  const tab = panel.element().parentElement!;
  expect(tab.contains(document.activeElement)).toBe(true);
});

it("offers to load the app again when an update removed one of its files", async () => {
  await using _app = await openPanel();
  await act(() =>
    useCrash.setState({
      error: new TypeError("Failed to fetch dynamically imported module: /assets/gone.js"),
    }),
  );
  await expect.element(crash).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Reload app" })).toBeVisible();
  await expect.element(retry).not.toBeInTheDocument();
  await act(() => useCrash.setState({ error: null }));
});
