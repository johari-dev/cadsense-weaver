import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CadRequestError,
  OnshapeBlockedError,
  OnshapeUserId,
  OnshapeWrongAccountError,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// Its first transform is slow; importing it here keeps that out of the tests' timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { openOnshapeSignIn } from "~/state/onshape";
import { getRouter } from "~/router";
import { batchOf, CHANGES, draftOf, installFakeCad } from "../../../test/fakeCad";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { installFakeSocket } from "../../../test/fakeSocket";
import { act, render, stubGlobal } from "../../../test/render";
import { type CadModelSlotProps, cadPanelSlots } from "./slots";

// In a file of its own: the app keeps who is signed in for a server, also from one test to the next.
// Failures: the error does not say who is signed in; signing out loses the link; it opens although nobody
// signed in; "Try again" is offered while it can only fail; an error that no account can end offers one.

installFakeSocket();

const thread = threadWithHistory("thread-account", 1);
const Model = ({ facts, children }: CadModelSlotProps) => children("live", null, facts, null);
const button = (name: string) => page.getByRole("button", { name, exact: true });

async function openPanel() {
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const stack = new AsyncDisposableStack();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  localStorage.setItem("t3code:theme-appearance-mode", "dark");
  await page.viewport(1500, 700);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${ref.threadId}`] }),
  );
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  await act(() => useRightPanelStore.getState().open(ref, "cad"));
  return stack;
}

/** What the app can do about the account, until the test is over. */
function withSlots(slots: Partial<typeof cadPanelSlots>): Disposable {
  const shipped = { ...cadPanelSlots };
  Object.assign(cadPanelSlots, { Model, signIn: () => {}, ...slots });
  return { [Symbol.dispose]: () => void Object.assign(cadPanelSlots, shipped) };
}

const otherUser = {
  _tag: "signed-in",
  accountId: OnshapeUserId.make("5".repeat(24)),
  name: "Other user",
} as const;
const noAccess = new CadRequestError({ reason: "no-access" });
const PRIVATE_LINK = "https://cad.onshape.com/part";

it("goes on with the same link after signing in with another account", async () => {
  using _environment = installFakeEnvironment([thread]);
  using cad = installFakeCad({});
  const signingIn = Promise.withResolvers<typeof otherUser | null>();
  const change = vi.fn(async () => {
    await cad.set({ session: { _tag: "signed-out" } });
    const user = await signingIn.promise;
    if (user !== null) await cad.set({ session: user });
    return user !== null;
  });
  using _slots = withSlots({ changeAccount: change });
  await using _app = await openPanel();
  const link = page.getByLabelText("Onshape link");
  cad.refuse(noAccess);
  await link.fill(PRIVATE_LINK);
  await button("Open").click();
  await expect.element(page.getByRole("alert")).toMatchTextContent(/can't open this link/);
  await expect.element(page.getByText("Signed in as Test user")).toBeVisible();
  await page.screenshot({ path: "__screenshots__/cad-panel/other-account.png" });
  await button("Switch account").click();
  await expect.element(page.getByText("Sign in to open a Part Studio")).toBeVisible();
  cad.refuse(null);
  cad.calls.length = 0;
  await act(() => signingIn.resolve(otherUser));
  await vi.waitFor(() =>
    expect(cad.calls).toMatchObject([{ method: "import", input: { url: PRIVATE_LINK } }]),
  );
  expect(change).toHaveBeenCalledOnce();
});

it("does not open the link over what the user has begun since, and forgets why an older one failed", async () => {
  using _environment = installFakeEnvironment([thread]);
  using cad = installFakeCad({});
  const signingIn = Promise.withResolvers<void>();
  using _slots = withSlots({
    changeAccount: async () => {
      await cad.set({ session: { _tag: "signed-out" } });
      await signingIn.promise;
      await cad.set({ session: otherUser });
      return true;
    },
  });
  await using _app = await openPanel();
  const link = page.getByLabelText("Onshape link");
  cad.refuse(noAccess);
  await link.fill(PRIVATE_LINK);
  await button("Open").click();
  await expect.element(button("Switch account")).toBeVisible();
  // What was said is about another link.
  await link.fill(`${PRIVATE_LINK}s`);
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await expect.element(button("Switch account")).not.toBeInTheDocument();
  await button("Open").click();
  await button("Switch account").click();
  await expect.element(page.getByText("Sign in to open a Part Studio")).toBeVisible();
  // A part is there by the time somebody has signed in.
  cad.refuse(null);
  cad.calls.length = 0;
  await act(() => cad.set({ draft: draftOf([], 1) }));
  await expect.element(link).not.toBeInTheDocument();
  await act(() => signingIn.resolve());
  await vi.waitFor(() => expect(cad.now().session).toEqual(otherUser));
  await expect.element(page.getByRole("region", { name: /^CAD: Gearbox plate/ })).toBeVisible();
  expect(cad.calls).toEqual([]);
});

it("opens the link once when the user opens it before the sign-in window has closed", async () => {
  using _environment = installFakeEnvironment([thread]);
  using cad = installFakeCad({});
  const closed = Promise.withResolvers<boolean>();
  using _slots = withSlots({
    changeAccount: async () => {
      await cad.set({ session: { _tag: "signed-out" } });
      return closed.promise;
    },
  });
  await using _app = await openPanel();
  cad.refuse(noAccess);
  await page.getByLabelText("Onshape link").fill(PRIVATE_LINK);
  await button("Open").click();
  await button("Switch account").click();
  await expect.element(page.getByText("Sign in to open a Part Studio")).toBeVisible();
  cad.refuse(null);
  cad.calls.length = 0;
  await act(() => cad.set({ session: otherUser }));
  await button("Open").click();
  await vi.waitFor(() => expect(cad.calls).toHaveLength(1));
  await act(() => closed.resolve(true));
  await expect.element(page.getByLabelText("Onshape link")).toHaveValue(PRIVATE_LINK);
  expect(cad.calls).toHaveLength(1);
});

it("keeps the link when the user closes the sign-in, and opens nothing by itself", async () => {
  using _environment = installFakeEnvironment([thread]);
  using cad = installFakeCad({});
  const change = async () => {
    await cad.set({ session: { _tag: "signed-out" } });
    return false;
  };
  using _slots = withSlots({ changeAccount: change });
  await using _app = await openPanel();
  const link = page.getByLabelText("Onshape link");
  cad.refuse(noAccess);
  await link.fill(PRIVATE_LINK);
  await button("Open").click();
  await button("Switch account").click();
  await expect.element(page.getByText("Sign in to open a Part Studio")).toBeVisible();
  cad.calls.length = 0;
  await act(() => cad.set({ session: otherUser }));
  await expect.element(link).toHaveValue(PRIVATE_LINK);
  expect(cad.calls).toEqual([]);
  // One that no account can end.
  cad.refuse(new OnshapeBlockedError({ reason: "blocked" }));
  await button("Open").click();
  await expect.element(page.getByRole("alert")).toMatchTextContent(/Onshape blocked/);
  await expect.element(button("Switch account")).not.toBeInTheDocument();
  await expect.element(page.getByText(/^Signed in as/)).not.toBeInTheDocument();
});

it("offers another account instead of a new try that can only fail", async () => {
  const [expected, actual] = [otherUser.accountId, OnshapeUserId.make("4".repeat(24))];
  const error = new OnshapeWrongAccountError({ expected, actual });
  const batch = batchOf({
    _tag: "failed",
    failure: { _tag: "onshape", error, during: "applying" },
  });
  using _environment = installFakeEnvironment([thread]);
  using cad = installFakeCad({ draft: draftOf(CHANGES, batch.plan.draftRevision), batch });
  using _slots = withSlots({ changeAccount: async () => true });
  await using _app = await openPanel();
  await expect.element(button("Switch account")).toBeVisible();
  await expect.element(page.getByText("Signed in as Test user")).toBeVisible();
  await expect.element(button("Try again")).not.toBeInTheDocument();
  await page.screenshot({ path: "__screenshots__/cad-panel/other-account-send.png" });
  await act(() => cad.set({ session: otherUser }));
  await expect.element(button("Try again")).toBeEnabled();
  await expect.element(button("Switch account")).not.toBeInTheDocument();
});

it("says who is signed in, without a button where this app cannot sign in", async () => {
  using _environment = installFakeEnvironment([thread]);
  using cad = installFakeCad({});
  using _slots = withSlots({ signIn: null, changeAccount: null });
  await using _app = await openPanel();
  cad.refuse(noAccess);
  await page.getByLabelText("Onshape link").fill(PRIVATE_LINK);
  await button("Open").click();
  await expect.element(page.getByText("Signed in as Test user")).toBeVisible();
  await expect.element(button("Switch account")).not.toBeInTheDocument();
});

// The failures (N1 to N8, A1 to A4) are in the lane's list.
it("N1 to N7 says that it waits for as long as Onshape's window is open, whoever opened it", async () => {
  using _environment = installFakeEnvironment([thread]);
  using cad = installFakeCad({ session: { _tag: "signed-out" }, draft: draftOf([], 2) });
  let close = (_isSignedIn: boolean) => {};
  // One window, however often it is asked for.
  let shown: Promise<boolean> | null = null;
  const open = vi.fn(() => (shown ??= new Promise<boolean>((resolve) => (close = resolve))));
  /** Only for the call, because the app asks the desktop for much more. */
  const signIn = () => {
    using _bridge = stubGlobal("desktopBridge", { openOnshapeSignIn: open });
    return openOnshapeSignIn();
  };
  using _slots = withSlots({ signIn: () => void signIn() });
  await using _app = await openPanel();
  const panel = page.getByRole("region", { name: /^CAD/ });
  const waiting = panel.getByText("Waiting for you to sign in on Onshape's page…");
  await expect.element(waiting).not.toBeInTheDocument();
  await button("Sign in to Onshape").click();
  await expect.element(waiting).toBeVisible();
  await expect.element(button("Sign in to Onshape")).not.toBeInTheDocument();
  await panel.screenshot({ path: "__screenshots__/cad-panel/waiting-for-sign-in.png" });
  // It is behind the app by now.
  await button("Show window").click();
  expect(open).toHaveBeenCalledTimes(2);
  await act(() => close(false));
  await expect.element(button("Sign in to Onshape")).toBeVisible();
  await expect.element(waiting).not.toBeInTheDocument();

  // From the settings.
  shown = null;
  let opened = Promise.resolve<unknown>(null);
  await act(() => void (opened = signIn()));
  await expect.element(waiting).toBeVisible();
  await act(() => cad.set({ session: otherUser }));
  await expect.element(waiting).not.toBeInTheDocument();
  await expect.element(button("Show window")).not.toBeInTheDocument();
  await act(() => close(true));
  await opened;
});

it("A1 A2 A4 says at Sync and at Send who is signed in, and nothing about it signed out", async () => {
  using _environment = installFakeEnvironment([thread]);
  using cad = installFakeCad({ session: otherUser, draft: draftOf(CHANGES, 60) });
  using _slots = withSlots({});
  await using _app = await openPanel();
  const tooltip = () => document.querySelector('[data-slot="tooltip-popup"]')?.textContent;
  await button("Send to Onshape and merge").hover();
  await expect.poll(tooltip).toBe("Send to Onshape and merge\nSigned in as Other user");
  await button("3 changes").click();
  const sync = page.getByRole("button", { name: /^Synced .*\. Sync$/ });
  await sync.hover();
  await expect.poll(tooltip).toMatch(/^Synced .*\. Click to sync again\nSigned in as Other user$/);

  await act(() => cad.set({ draft: draftOf([], 61) }));
  await expect.element(button("3 changes")).not.toBeInTheDocument();
  await sync.hover();
  await expect.poll(tooltip).toMatch(/^Synced .*\. Click to sync again\nSigned in as Other user$/);
  await act(() => cad.set({ session: { _tag: "signed-out" } }));
  await expect.poll(() => tooltip() ?? "").not.toContain("Signed in as");
});
