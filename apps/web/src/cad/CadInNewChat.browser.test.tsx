import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ProjectId, ThreadId, WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// Its first transform is slow; importing it here keeps that out of the tests' timeout.
import "~/components/ChatView";
import {
  DraftId,
  partializeComposerDraftStoreState,
  restoreFailedDraftThread,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { CHANGES, draftOf, installFakeCad, rebuiltHere } from "../../test/fakeCad";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { installFakeSocket } from "../../test/fakeSocket";
import { act, render } from "../../test/render";
import { CadOpenAnother } from "./panel/CadOpenAnother";
import { type CadModelSlotProps, cadPanelSlots } from "./panel/slots";

// Failures these guard against: a part that was opened in a chat without a message is gone after another
// chat or project was opened; the list shows a chat where nothing was opened, or does not say what one has.

installFakeSocket();

const Model = ({ facts, children }: CadModelSlotProps) => children("live", null, facts, null);
const SCRATCH = ProjectId.make("project-scratch");

async function openEmptyChat(name: string) {
  const stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment([threadWithHistory("thread-before", 1)], {
      extraProjects: [{ id: SCRATCH, title: "scratch" }],
      scratchWorkspaceRoot: "/workspace/scratch",
    }),
  );
  stack.use(
    answerRpc(WS_METHODS.projectsEnsureScratch, () => Effect.succeed({ projectId: SCRATCH })),
  );
  const cad = stack.use(installFakeCad({}));
  const shipped = { ...cadPanelSlots };
  Object.assign(cadPanelSlots, { Model });
  stack.defer(() => void Object.assign(cadPanelSlots, shipped));
  const before = useComposerDraftStore.getState();
  stack.defer(() => void useComposerDraftStore.setState(before, true));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  localStorage.setItem("t3code:theme-appearance-mode", "dark");
  await page.viewport(1500, 900);
  const draftId = DraftId.make(name);
  // Not the draft's own id, as in the app.
  const threadId = ThreadId.make(`thread-of-${name}`);
  const project = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  before.setProjectDraftThreadId(project, draftId, { threadId });
  const session = () => useComposerDraftStore.getState().getDraftSession(draftId);
  useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, threadId), "cad");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  return Object.assign(stack, {
    cad,
    draftId,
    threadId,
    session,
    /** As after the user has pasted a link. */
    openPart: () =>
      act(() =>
        cad.set({
          draft: draftOf(CHANGES, 3),
          rebuild: { rebuilding: null, result: rebuiltHere(3) },
        }),
      ),
    router,
    isOpen: () => router.state.location.pathname === `/draft/${draftId}`,
  });
}

const row = page.getByTestId("sidebar-draft-row");
const panel = page.getByRole("region", { name: /^CAD: Gearbox plate/ });

it("E3 E5 E6 E7 keeps a part that was opened before the first message, and lists it by name", async () => {
  await using app = await openEmptyChat("draft-with-part");
  await expect.element(page.getByLabelText("Onshape link")).toBeVisible();
  // Nothing is in it yet, so it is an empty chat like any other.
  await expect.element(row).not.toBeInTheDocument();
  expect(app.session()?.cad?.isThere).toBe(false);

  await app.openPart();
  await expect.element(panel).toBeVisible();
  await expect.element(row).toHaveAccessibleName(/^Gearbox plate, Unsent draft/);
  await page.screenshot({ path: "__screenshots__/cad-panel/new-chat-with-part.png" });
  // What is saved for the next start of the app.
  const saved = partializeComposerDraftStoreState(useComposerDraftStore.getState());
  expect(saved.draftThreadsByThreadKey[app.draftId]).toMatchObject({
    threadId: app.threadId,
    cad: { isThere: true, name: "Gearbox plate" },
  });

  // The one in the chat's header.
  await page.getByRole("button", { name: "New thread in render" }).last().click();
  await expect.poll(app.isOpen).toBe(false);
  await expect.element(panel).not.toBeInTheDocument();
  // By key, because the list ignores a click on a row for half a second after it came.
  row.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(app.isOpen).toBe(true);
  await expect.element(panel).toBeVisible();
  expect(app.session()?.threadId).toBe(app.threadId);
});

it("E3 E6 keeps one that still loads while another chat is open, and forgets one that never came", async () => {
  await using app = await openEmptyChat("draft-loading");
  await expect.element(page.getByLabelText("Onshape link")).toBeVisible();
  await act(() => app.cad.set({ syncing: true }));
  await expect.element(row).toHaveAccessibleName(/^CAD part, Unsent draft/);
  await page.getByRole("button", { name: "New thread in render" }).last().click();
  await expect.poll(app.isOpen).toBe(false);
  // Nobody has it on screen when it is there.
  await act(() => app.cad.set({ syncing: false, draft: draftOf(CHANGES, 3) }));
  await expect.element(row).toHaveAccessibleName(/^Gearbox plate, Unsent draft/);

  await act(() => app.cad.set({ draft: null }));
  await expect.element(row).not.toBeInTheDocument();
  // Nor is it there after a restart, once its project has the newer chat.
  const saved = partializeComposerDraftStoreState({
    ...useComposerDraftStore.getState(),
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  expect(saved.draftThreadsByThreadKey).not.toHaveProperty(app.draftId);
});

it("E3 E4 keeps a chat whose link Onshape has not answered yet, and takes it to another project", async () => {
  await using app = await openEmptyChat("draft-asking");
  await expect.element(page.getByLabelText("Onshape link")).toBeVisible();
  // Nothing says yet that something is on its way. The tab is open, which has to do.
  await page.getByRole("button", { name: "or start without a project" }).click();
  await expect.poll(() => app.session()?.projectId).toBe(SCRATCH);
  expect(app.isOpen()).toBe(true);
  await page
    .getByRole("button", { name: /^New thread in/ })
    .last()
    .click();
  await expect.poll(app.isOpen).toBe(false);
  await expect.element(row).not.toBeInTheDocument();
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 3) }));
  await expect.element(row).toHaveAccessibleName(/^Gearbox plate, Unsent draft/);
});

it("E6 a tab that is closed while it loads leaves no row when nothing comes", async () => {
  await using app = await openEmptyChat("draft-closed-tab");
  await act(() => app.cad.set({ syncing: true }));
  await expect.element(row).toBeVisible();
  const ref = scopeThreadRef(ENVIRONMENT_ID, app.threadId);
  await act(() => useRightPanelStore.getState().closeSurface(ref, "cad"));
  await expect.element(row).toBeVisible();
  await act(() => app.cad.set({ syncing: false }));
  await expect.element(row).not.toBeInTheDocument();
});

it("E3 E6 keeps a chat whose tab was closed before Onshape answered, and does not list it", async () => {
  await using app = await openEmptyChat("draft-closed-asking");
  await expect.poll(() => app.session()?.cad?.isThere).toBe(false);
  const ref = scopeThreadRef(ENVIRONMENT_ID, app.threadId);
  await act(() => useRightPanelStore.getState().closeSurface(ref, "cad"));
  await page.getByRole("button", { name: "New thread in render" }).last().click();
  await expect.poll(app.isOpen).toBe(false);
  await expect.element(row).not.toBeInTheDocument();
  // The answer comes when nobody waits for it any more.
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 3) }));
  await expect.element(row).toHaveAccessibleName(/^Gearbox plate, Unsent draft/);
});

it("E3 a new part counts before anything is in it", async () => {
  await using app = await openEmptyChat("draft-new-part");
  const nothing = { baseFeatures: [], workingFeatures: [], manifest: null };
  await act(() => app.cad.set({ draft: { ...draftOf([], 1), ...nothing } }));
  await expect.element(row).toHaveAccessibleName(/^CAD part, Unsent draft/);
});

it("E2 a chat that gets another id does not say that it still has the part", async () => {
  await using app = await openEmptyChat("draft-id-taken");
  await app.openPart();
  await expect.poll(() => app.session()?.cad).toEqual({ isThere: true, name: "Gearbox plate" });
  const session = app.session()!;
  await act(() => restoreFailedDraftThread(app.draftId, session, session.threadId));
  expect(app.session()?.cad).toEqual({ isThere: true, name: "Gearbox plate" });
  await act(() => restoreFailedDraftThread(app.draftId, session, ThreadId.make("another")));
  expect(app.session()).toMatchObject({ threadId: "another" });
  await expect.element(row).not.toBeInTheDocument();
});

it("E4 takes the part along to another project, or to none", async () => {
  await using app = await openEmptyChat("draft-moves");
  await app.openPart();
  await expect.element(panel).toBeVisible();
  await page.getByRole("button", { name: "or start without a project" }).click();
  await expect.poll(() => app.session()?.projectId).toBe(SCRATCH);
  expect(app.isOpen()).toBe(true);
  expect(app.session()).toMatchObject({
    threadId: app.threadId,
    cad: { isThere: true, name: "Gearbox plate" },
  });
  await expect.element(panel).toBeVisible();
});

it("E9 discarding it can be undone", async () => {
  await using app = await openEmptyChat("draft-discarded");
  await app.openPart();
  await expect.element(row).toBeVisible();
  // With the key, because the button shows up under the pointer only while the list stands still.
  (page.getByRole("button", { name: "Discard draft" }).element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(row).not.toBeInTheDocument();
  await page.getByRole("button", { name: /undo$/i }).click();
  await expect.element(row).toHaveAccessibleName(/^Gearbox plate, Unsent draft/);
  expect(app.session()).toMatchObject({
    threadId: app.threadId,
    cad: { isThere: true, name: "Gearbox plate" },
  });
});

// The button that opens another CAD. Failures: it is missing; the chat it is pressed in loses its part or
// its text; the new chat is in another project or is the same one; what is pasted next goes elsewhere.
const another = page.getByRole("button", { name: "Open another CAD in a new thread" });
const link = page.getByLabelText("Onshape link");

it("A2 A3 A4 A5 opens another CAD in a chat of its own, and leaves this one as it is", async () => {
  await using app = await openEmptyChat("draft-with-one");
  await act(() => app.cad.set({ onlyIn: app.threadId }));
  await app.openPart();
  await expect.element(panel).toBeVisible();
  const { getState } = useComposerDraftStore;

  await another.click();
  await expect.poll(app.isOpen).toBe(false);
  await expect.element(link).toHaveFocus();
  // As pasted right after the click.
  await userEvent.keyboard("https://cad.onshape.com");
  await expect.element(link).toHaveValue("https://cad.onshape.com");
  const openId = DraftId.make(app.router.state.location.pathname.replace("/draft/", ""));
  expect(getState().getDraftSession(openId)?.projectId).toBe(PROJECT_ID);

  // By key, because the list ignores a click on a row for half a second after it came.
  row.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(app.isOpen).toBe(true);
  await expect.element(panel).toBeVisible();
  expect(app.session()?.threadId).toBe(app.threadId);
  // Nor is its message lost.
  await act(() => getState().setPrompt(app.draftId, "Make it lighter"));
  await another.click();
  await expect.element(link).toHaveFocus();
  expect(getState().getComposerDraft(app.draftId)?.prompt).toBe("Make it lighter");
});

it.each([
  ["https://cad.onshape.com/documents/1/w/2/e/3", true],
  // As some browsers copy it.
  ["cad.onshape.com/documents/1/w/2/e/3", true],
  ["https://example.com/onshape.com/3", false],
  ["Make a gearbox", false],
])(
  "A4 before the panel was there, %s went into the message: a link is %s",
  async (text, isLink) => {
    await using app = await openEmptyChat(`draft-slow-${text.length}`);
    await app.openPart();
    await act(() => app.cad.set({ onlyIn: app.threadId }));
    await expect.element(panel).toBeVisible();
    await act(() => app.cad.set({ isSilent: true }));
    await another.click();
    const composer = page.getByTestId("composer-editor");
    await expect.element(composer).toHaveFocus();
    await userEvent.keyboard(text);
    await expect.element(composer).toHaveTextContent(text);
    await act(() => app.cad.set({ isSilent: false }));
    await expect.element(link).toHaveValue(isLink ? text : "");
    // A message goes on where it was begun.
    await expect.element(isLink ? link : composer).toHaveFocus();
    await expect.element(composer).toHaveTextContent(isLink ? "" : text);
  },
);

it("A1 A3 offers it in a chat with messages too, also for a part that is still empty", async () => {
  await using app = await openEmptyChat("draft-beside-thread");
  const thread = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("thread-before"));
  const nothing = { baseFeatures: [], workingFeatures: [], manifest: null };
  await act(() =>
    app.cad.set({ onlyIn: thread.threadId, draft: { ...draftOf([], 1), ...nothing } }),
  );
  await act(() => useRightPanelStore.getState().open(thread, "cad"));
  await act(() => app.router.navigate({ to: `/${ENVIRONMENT_ID}/${thread.threadId}` }));
  await another.click();
  await expect.element(link).toHaveFocus();
  await expect.poll(() => app.router.state.location.pathname).toMatch(/^\/draft\//);
});

it("A6 is not offered in a window of its own, where no other chat can open", async () => {
  await using _app = await openEmptyChat("draft-popped-out");
  const frame = document.createElement("iframe");
  document.body.append(frame);
  using _frame = { [Symbol.dispose]: () => frame.remove() };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("thread-before"));
  const button = <CadOpenAnother threadRef={threadRef} />;
  await using screen = await render(button);
  await expect.element(another).toBeVisible();
  await screen.rerender(
    <OwnerWindowContext value={frame.contentWindow}>{button}</OwnerWindowContext>,
  );
  await expect.element(another).not.toBeInTheDocument();
});
