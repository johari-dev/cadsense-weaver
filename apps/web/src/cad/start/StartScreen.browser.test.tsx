import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  CAD_WS_METHODS,
  type CadError,
  type CadLink,
  type CadOpenLinkInput,
  type CadReadLinkInput,
  CadRequestError,
  OnshapeSignedOutError,
  OnshapeUserId,
  ProjectId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// Its first transform is slow; importing it here keeps that out of the tests' timeout.
import "~/components/ChatView";
import { openCommandPalette } from "~/commandPaletteBus";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { startSlots } from "./startSlots";
import { installFakeCad } from "../../../test/fakeCad";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { installFakeSocket } from "../../../test/fakeSocket";
import { act, render } from "../../../test/render";

// The failures (S1 to S12) are in the lane's list for the first screen.

installFakeSocket();

const ROBOT = ProjectId.make("project-robot");
const SCRATCH = ProjectId.make("project-scratch");
const SIGNED_IN = {
  _tag: "signed-in",
  accountId: OnshapeUserId.make("4".repeat(24)),
  name: "Test user",
} as const;
const LINK = "https://cad.onshape.com/documents/robot";
const TAB: CadLink = {
  _tag: "tab",
  url: LINK,
  name: "Practice robot",
  isViewOnly: false,
  hasConfiguration: false,
};

const field = page.getByRole("textbox", { name: "Onshape link" });
const button = (name: string) => page.getByRole("button", { name, exact: true });
const heading = (name: string) => page.getByRole("heading", { name });
const shot = (name: string) =>
  page.screenshot({ path: `./__screenshots__/start-screen/${name}.png` });

async function openScreen(at = "/new", hasProjects = true) {
  const stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment(hasProjects ? [threadWithHistory("thread-before", 1)] : [], {
      withoutProject: !hasProjects,
      extraProjects: !hasProjects
        ? []
        : [
            { id: ROBOT, title: "Practice robot" },
            { id: SCRATCH, title: "scratch" },
          ],
      scratchWorkspaceRoot: "/workspace/scratch",
    }),
  );
  const scratch = { wait: Effect.void as Effect.Effect<void> };
  stack.use(
    answerRpc(WS_METHODS.projectsEnsureScratch, () =>
      Effect.suspend(() => scratch.wait).pipe(Effect.as({ projectId: SCRATCH })),
    ),
  );
  const cad = stack.use(installFakeCad({}));
  const server = {
    /** What it is asked, in order. */
    asked: [] as Array<{ readonly read: string } | { readonly open: CadOpenLinkInput }>,
    link: (_url: string): CadLink | CadError => TAB,
    refusal: null as CadError | null,
    /** Before a link is open. */
    wait: Effect.void as Effect.Effect<void>,
    cancelled: 0,
  };
  stack.use(
    answerRpc(CAD_WS_METHODS.readLink, ({ url }: CadReadLinkInput) =>
      Effect.suspend((): Effect.Effect<CadLink, CadError> => {
        // Nobody but the user signs in, so nothing is asked of Onshape before.
        if (cad.now().session._tag === "signed-out")
          return Effect.fail(new OnshapeSignedOutError());
        server.asked.push({ read: url });
        const answer = server.link(url);
        return "message" in answer ? Effect.fail(answer) : Effect.succeed(answer);
      }),
    ),
  );
  stack.use(
    answerRpc(CAD_WS_METHODS.openLink, (input: CadOpenLinkInput) =>
      Effect.gen(function* () {
        server.asked.push({ open: input });
        yield* server.wait;
        return server.refusal === null ? { projectId: ROBOT } : yield* server.refusal;
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => (server.cancelled += 1)))),
    ),
  );
  const shipped = { ...startSlots };
  stack.defer(() => void Object.assign(startSlots, shipped));
  /** Onshape's window, which the desktop app opens. */
  const signIn = vi.fn<typeof startSlots.signIn>();
  const signOut = vi.fn(() => cad.set({ session: { _tag: "signed-out" } }));
  Object.assign(startSlots, { isOffered: true, signIn, signOut });
  const before = useComposerDraftStore.getState();
  stack.defer(() => void useComposerDraftStore.setState(before, true));
  stack.defer(() => localStorage.removeItem("weaver:start-link:v1"));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  localStorage.setItem("t3code:theme-appearance-mode", "dark");
  await page.viewport(1440, 900);
  const router = getRouter(createMemoryHistory({ initialEntries: [at] }));
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  if (at !== "/") await expect.element(field).toBeVisible();
  return Object.assign(stack, {
    cad,
    server,
    scratch,
    signIn,
    signOut,
    router,
    path: () => router.state.location.pathname,
    /** The chat that is open, if it is one that waits for its first message. */
    chat: () => {
      const id = /^\/draft\/(.+)$/.exec(router.state.location.pathname)?.[1];
      return id === undefined
        ? null
        : useComposerDraftStore.getState().getDraftSession(DraftId.make(id));
    },
  });
}

/** As Ctrl+V, which a test cannot press without the machine's own clipboard. */
const paste = (target: Element, text: string) => {
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  return act(() => {
    target.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
  });
};

it("S1 S5 opens a pasted link in a new chat of its project, without another click", async () => {
  await using app = await openScreen();
  await shot("first");
  // Text that waits in another chat of the project stays where it is.
  const other = DraftId.make("with-text");
  const project = scopeProjectRef(ENVIRONMENT_ID, ROBOT);
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(project, other, { threadId: ThreadId.make("with-text-thread") });
  useComposerDraftStore.getState().setPrompt(other, "Not sent yet");
  // Nothing has the text cursor.
  await paste(document.body, `  ${LINK}\n`);
  await vi.waitFor(() => expect(app.chat()).not.toBeNull());
  const [read, open] = app.server.asked;
  expect(read).toEqual({ read: LINK });
  expect(open).toMatchObject({ open: { url: LINK, name: "Practice robot" } });
  expect(app.chat()).toMatchObject({
    projectId: ROBOT,
    threadId: (open as { open: CadOpenLinkInput }).open.threadId,
    // The panel fills it in, once it knows what the thread has.
    cad: expect.anything(),
  });
  await expect.element(page.getByRole("region", { name: /^CAD/ })).toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(other)?.prompt).toBe("Not sent yet");
  // S6: the next time, the field is empty.
  await act(() => app.router.navigate({ to: "/new" }));
  await expect.element(field).toHaveValue("");
});

it("S13 keeps the link going when its project is the first one, and is there before the answer", async () => {
  await using app = await openScreen("/", false);
  expect(app.path()).toBe("/new");
  const opened = Promise.withResolvers<void>();
  app.server.wait = Effect.promise(() => opened.promise);
  await paste(document.body, LINK);
  await expect.element(page.getByText("Opening Practice robot")).toBeVisible();
  using _ = installFakeEnvironment([], {
    withoutProject: true,
    extraProjects: [{ id: ROBOT, title: "Practice robot" }],
  });
  await expect.element(page.getByText("No projects yet")).not.toBeInTheDocument();
  expect(app.server.cancelled).toBe(0);
  await act(async () => opened.resolve());
  await vi.waitFor(() => expect(app.chat()?.projectId).toBe(ROBOT));
  await expect.element(page.getByRole("region", { name: /^CAD/ })).toBeVisible();
});

it("S2 S6 asks for the sign-in when it is needed, and goes on by itself", async () => {
  await using app = await openScreen();
  await act(() => app.cad.set({ session: { _tag: "signed-out" } }));
  await act(() => field.element().focus());
  await paste(field.element(), LINK);
  await expect.element(heading("Sign in to Onshape to open it")).toBeVisible();
  expect(app.server.asked).toEqual([]);
  await shot("sign-in");
  // It is there again after a restart.
  expect(localStorage.getItem("weaver:start-link:v1")).toContain(LINK);

  app.signIn.mockResolvedValueOnce("closed");
  await button("Sign in").click();
  // S18: with the keyboard one goes on from there.
  await vi.waitFor(() => expect(document.activeElement).not.toBe(document.body));
  await expect
    .element(page.getByText("The Onshape window closed before you signed in."))
    .toBeVisible();
  await expect.element(field).toHaveValue(LINK);

  app.signIn.mockImplementationOnce(async () => {
    await app.cad.set({ session: SIGNED_IN });
    return "signed-in";
  });
  await button("Sign in").click();
  await vi.waitFor(() => expect(app.chat()?.projectId).toBe(ROBOT));
});

it("S2 S3 keeps the link when the session ends while it opens", async () => {
  await using app = await openScreen();
  app.server.refusal = new OnshapeSignedOutError();
  await paste(document.body, LINK);
  await expect.element(heading("Sign in to Onshape to open it")).toBeVisible();
  await expect.element(field).toHaveValue(LINK);
  expect(app.path()).toBe("/new");
});

it("S4 opens nothing for a user who cancelled, went elsewhere or pasted another link", async () => {
  await using app = await openScreen();
  const opened = Promise.withResolvers<void>();
  app.server.wait = Effect.promise(() => opened.promise);
  await paste(document.body, LINK);
  await expect.element(page.getByText("Opening Practice robot")).toBeVisible();
  await shot("opening");
  await button("Cancel").click();
  await expect.element(button("Just chat")).toBeVisible();
  await expect.element(field).toHaveValue(LINK);
  await vi.waitFor(() => expect(app.server.cancelled).toBe(1));

  await userEvent.click(field);
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Opening Practice robot")).toBeVisible();
  // Another one, into the field that still has the focus.
  const other = `${LINK}/other`;
  app.server.link = () => ({ ...TAB, url: other, name: "Other robot" });
  await paste(field.element(), other);
  await expect.element(page.getByText("Opening Other robot")).toBeVisible();
  await vi.waitFor(() => expect(app.server.cancelled).toBe(2));
  await act(() => app.router.navigate({ to: "/settings/about" }));
  await vi.waitFor(() => expect(app.server.cancelled).toBe(3));
  await act(async () => opened.resolve());
  expect(app.path()).toBe("/settings/about");
});

it("S15 brings the chat with the open CAD at the next try, and opens nothing twice", async () => {
  await using app = await openScreen();
  const { navigate } = app.router;
  app.router.navigate = () => Promise.reject(new Error("The page did not load."));
  await paste(document.body, LINK);
  await expect.element(page.getByRole("alert")).toBeVisible();
  await expect.element(field).toHaveValue(LINK);
  app.router.navigate = navigate;
  await button("Try again").click();
  await vi.waitFor(() => expect(app.chat()?.projectId).toBe(ROBOT));
  const opened = app.server.asked.flatMap((one) => ("open" in one ? [one.open.threadId] : []));
  expect(opened).toEqual([app.chat()?.threadId]);
  // And one chat has it, which knows of its CAD.
  const drafts = Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey);
  expect(drafts.filter(({ threadId }) => threadId === opened[0])).toHaveLength(1);
  expect(app.chat()?.cad).toBeDefined();
});

it("N14 shows the way on for a link that was typed, and only for a link", async () => {
  await using app = await openScreen();
  const go = button("Open the link");
  await field.fill("a bracket");
  await expect.element(go).not.toBeInTheDocument();
  await field.fill(LINK);
  await shot("typed");
  await go.click();
  await vi.waitFor(() => expect(app.chat()).not.toBeNull());
  expect(app.server.asked).toHaveLength(2);
});

it("S14 S15 cannot be cancelled on the way to the chat, and Enter tries only that again", async () => {
  await using app = await openScreen();
  const { navigate } = app.router;
  const moved = Promise.withResolvers<void>();
  app.router.navigate = () => moved.promise;
  await paste(document.body, LINK);
  await vi.waitFor(() => expect(app.server.asked).toHaveLength(2));
  await expect.element(page.getByText("Opening Practice robot")).toBeVisible();
  await expect.element(button("Cancel")).not.toBeInTheDocument();
  // Too late for another one.
  await paste(document.body, `${LINK}/other`);
  await act(async () => moved.reject(new Error("The page did not load.")));
  await expect.element(page.getByRole("alert")).toBeVisible();
  await expect.element(field).toHaveValue(LINK);
  app.router.navigate = navigate;
  await userEvent.click(field);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.chat()?.projectId).toBe(ROBOT));
  expect(app.server.asked).toHaveLength(2);
});

it("S15 forgets an open CAD when its link is taken away, and asks again", async () => {
  await using app = await openScreen();
  app.server.link = () => ({
    _tag: "document",
    name: "Practice robot",
    isViewOnly: false,
    tabs: [
      { url: LINK, name: "Whole robot", kind: "assembly" },
      { url: `${LINK}/plate`, name: "Side plate", kind: "part-studio" },
    ],
  });
  const { navigate } = app.router;
  app.router.navigate = () => Promise.reject(new Error("The page did not load."));
  await paste(document.body, LINK);
  await page.getByRole("button", { name: /Whole robot/ }).click();
  await expect.element(page.getByRole("alert")).toBeVisible();
  app.router.navigate = navigate;
  await button("Remove the link").click();
  await paste(document.body, LINK);
  await page.getByRole("button", { name: /Side plate/ }).click();
  await vi.waitFor(() => expect(app.chat()?.projectId).toBe(ROBOT));
  expect(app.server.asked.at(-1)).toMatchObject({ open: { url: `${LINK}/plate` } });
});

it("S16 S17 goes on with the link that is in the field when somebody has signed in", async () => {
  await using app = await openScreen();
  app.server.link = () => new CadRequestError({ reason: "no-access" });
  await paste(document.body, LINK);
  const signedOut = Promise.withResolvers<void>();
  app.signOut.mockImplementationOnce(() => signedOut.promise);
  await button("Switch account").click();
  await button("Remove the link").click();
  await act(async () => signedOut.resolve());
  await expect.element(button("Just chat")).toBeVisible();
  expect(app.signIn).not.toHaveBeenCalled();

  await act(() => app.cad.set({ session: { _tag: "signed-out" } }));
  app.server.link = () => TAB;
  const closed = Promise.withResolvers<"signed-in">();
  app.signIn.mockImplementation(() => closed.promise);
  await paste(document.body, `${LINK}/first`);
  await button("Sign in").click();
  await paste(document.body, LINK);
  const asks = page.getByRole("button", { name: /^(Sign in|Show window)$/ });
  await asks.click();
  await act(() => app.cad.set({ session: SIGNED_IN }));
  await act(async () => closed.resolve("signed-in"));
  await vi.waitFor(() => expect(app.chat()?.projectId).toBe(ROBOT));
  expect(app.server.asked.filter((one) => "open" in one)).toMatchObject([{ open: { url: LINK } }]);
});

it("S7 leaves other text and other fields alone", async () => {
  await using app = await openScreen();
  await paste(document.body, "a sentence that somebody copied");
  await expect.element(field).toHaveValue("");
  const search = document.createElement("input");
  document.body.append(search);
  await paste(search, LINK);
  search.remove();
  await expect.element(field).toHaveValue("");
  expect(app.server.asked).toEqual([]);
});

it("S3 says what a link is that does not open, with the one thing to do about it", async () => {
  await using app = await openScreen();
  app.server.link = () => new CadRequestError({ reason: "no-access" });
  await paste(document.body, LINK);
  // Its title has the user's name, when the app knows it. Here it can still have what an earlier test left.
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent("Ask the owner to share the document with you");
  await shot("no-access");
  await shot("no-access");
  app.server.link = () => TAB;
  app.signIn.mockImplementationOnce(async () => {
    await app.cad.set({ session: { ...SIGNED_IN, name: "Other user" } });
    return "signed-in";
  });
  await button("Switch account").click();
  await vi.waitFor(() => expect(app.chat()?.projectId).toBe(ROBOT));
  expect(app.signOut).toHaveBeenCalledOnce();

  await act(() => app.router.navigate({ to: "/new" }));
  app.server.link = () => new CadRequestError({ reason: "not-a-document" });
  await field.fill("my robot");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent("not the link of an Onshape document");
  await field.fill("");
  await expect.element(button("Just chat")).toBeVisible();
  expect(app.path()).toBe("/new");
});

it("lets the user choose a tab, and leads from a version to the main workspace", async () => {
  await using app = await openScreen();
  const plate = `${LINK}/plate`;
  app.server.link = (url) =>
    url.endsWith("/v")
      ? { _tag: "version", mainUrl: LINK, name: "Practice robot" }
      : {
          _tag: "document",
          name: "Practice robot",
          isViewOnly: false,
          tabs: [
            { url: LINK, name: "Whole robot", kind: "assembly" },
            { url: plate, name: "Side plate", kind: "part-studio" },
          ],
        };
  await paste(document.body, `${LINK}/v`);
  await expect.element(heading("This link is of a saved version")).toBeVisible();
  await shot("version");
  await button("Open the main workspace").click();
  await expect.element(heading("What should open?")).toBeVisible();
  await shot("choose");
  await page.getByRole("button", { name: /Side plate/ }).click();
  await vi.waitFor(() => expect(app.chat()?.projectId).toBe(ROBOT));
  expect(app.server.asked.at(-1)).toMatchObject({ open: { url: plate, name: "Practice robot" } });
});

it("S11 says before it opens what is not as the user may think", async () => {
  await using app = await openScreen();
  app.server.link = () => ({ ...TAB, isViewOnly: true, hasConfiguration: true });
  await paste(document.body, LINK);
  await expect.element(heading("You can only view this document")).toBeVisible();
  await expect.element(page.getByText(/Weaver opens the default configuration/)).toBeVisible();
  await shot("view-only");
  expect(app.server.asked).toHaveLength(1);
  await button("Open").click();
  await vi.waitFor(() => expect(app.chat()?.projectId).toBe(ROBOT));
});

it("S9 S12 is the first screen of all, and leads to a part, a chat and the agents", async () => {
  await using app = await openScreen("/welcome");
  await shot("welcome");
  await button("New part").click();
  await vi.waitFor(() => expect(app.chat()?.projectId).toBe(SCRATCH));
  const { threadId } = app.chat()!;
  expect(app.cad.calls).toEqual([{ method: "startPart", input: { threadId } }]);
  await expect.element(page.getByRole("region", { name: /^CAD/ })).toBeVisible();

  await act(() => app.router.navigate({ to: "/new" }));
  await button("Just chat").click();
  await vi.waitFor(() => expect(app.chat()?.projectId).toBe(SCRATCH));
  expect(app.chat()?.threadId).not.toBe(threadId);

  await act(() => app.router.navigate({ to: "/welcome", search: { agents: true } }));
  await expect.element(page.getByRole("heading", { name: "Agents" })).toBeVisible();
  await expect.element(field).not.toBeInTheDocument();
});

it("S4 leaves the user alone who did something else while a plain chat was on its way", async () => {
  await using app = await openScreen();
  const ready = Promise.withResolvers<void>();
  app.scratch.wait = Effect.promise(() => ready.promise);
  app.server.link = () => new CadRequestError({ reason: "no-access" });
  await button("Just chat").click();
  await paste(document.body, LINK);
  await expect.element(page.getByRole("alert")).toBeVisible();
  await act(async () => ready.resolve());
  // The server answers in order, so by the next answer the chat would be there.
  const asked = app.server.asked.length;
  await button("Try again").click();
  await vi.waitFor(() => expect(app.server.asked).toHaveLength(asked + 1));
  await expect.element(page.getByRole("alert")).toBeVisible();
  expect(app.path()).toBe("/new");
  await expect.element(field).toHaveValue(LINK);
});

it("S8 does not come back at a start with projects", async () => {
  await using app = await openScreen();
  await act(() => app.router.navigate({ to: "/" }));
  await vi.waitFor(() => expect(app.path()).toMatch(/^\/draft\//));
  expect([PROJECT_ID, ROBOT, SCRATCH]).toContain(app.chat()?.projectId);
});

/** As with the mouse. Tells whether the app has taken it. */
const dropped = (target: Element, type: string, data: string) => {
  const dataTransfer = new DataTransfer();
  dataTransfer.setData(type, data);
  const event = new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event.defaultPrevented;
};
const drop = async (target: Element, type: string, data: string) => {
  let isTaken = false;
  await act(() => void (isTaken = dropped(target, type, data)));
  return isTaken;
};

it("W1 W2 opens a link that is pasted into Add project", async () => {
  await using app = await openScreen("/");
  await vi.waitFor(() => expect(app.path()).toMatch(/^\/draft\//));
  const before = app.path();
  await act(() => openCommandPalette({ open: "add-project" }));
  const input = page.getByRole("dialog").getByRole("combobox");
  await expect.element(input).toHaveValue("~/");
  await input.fill(`~/${LINK}`);
  await expect
    .element(page.getByRole("option", { name: "Open this Onshape link in a project" }))
    .toBeVisible();
  await shot("add-project");
  // W10: nothing takes it for a folder.
  await expect
    .element(page.getByRole("button", { name: /^(Create & )?Add/ }))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.chat()?.projectId).toBe(ROBOT));
  expect(app.path()).not.toBe(before);
  expect(app.server.asked[0]).toEqual({ read: LINK });
  // W6: it was for that one time.
  await act(() => app.router.navigate({ to: "/new" }));
  await expect.element(field).toHaveValue("");
  expect(app.server.asked).toHaveLength(2);
});

it("W3 leaves paths and searches alone that are no link", async () => {
  await using app = await openScreen("/");
  await vi.waitFor(() => expect(app.path()).toMatch(/^\/draft\//));
  await act(() => openCommandPalette());
  const input = page.getByRole("dialog").getByRole("combobox");
  for (const text of [
    "onshape",
    "onshape.com/documents/robot",
    "~/projects/cad.onshape.com/documents/robot",
    "https://notonshape.com/documents/robot",
    "https://example.com/?next=https://cad.onshape.com/documents/robot",
    `look at ${LINK}`,
    "/cad.onshape.com/documents/robot",
    "\\\\cad.onshape.com\\documents\\robot",
  ]) {
    await input.fill(text);
    await expect.element(input).toHaveValue(text);
    expect(page.getByRole("option", { name: /Onshape link/ }).elements(), text).toEqual([]);
  }
  const offer = page.getByRole("option", { name: /Onshape link/ });
  await input.fill(LINK.replace("https://", ""));
  await expect.element(offer).toBeVisible();
  // W7: where nobody can sign in, the palette is as before.
  startSlots.isOffered = false;
  await input.fill(LINK);
  await expect.element(input).toHaveValue(LINK);
  expect(offer.elements()).toEqual([]);
});

it("W4 W5 opens a link that is dropped on the window, and no other drop", async () => {
  await using app = await openScreen("/");
  await vi.waitFor(() => expect(app.path()).toMatch(/^\/draft\//));
  const chat = app.path();
  const composer = page.getByTestId("composer-editor");
  await expect.element(composer).toBeVisible();
  expect(await drop(document.body, "text/uri-list", "https://example.com/part")).toBe(false);
  expect(await drop(document.body, "text/plain", LINK)).toBe(false);
  const comment = `# ${LINK}\r\nhttps://example.com/part`;
  expect(await drop(document.body, "text/uri-list", comment)).toBe(false);
  await drop(composer.element(), "text/uri-list", LINK);
  expect(app.path()).toBe(chat);
  expect(app.server.asked).toEqual([]);

  // While another one is still opening.
  app.server.wait = Effect.never;
  await drop(document.body, "text/uri-list", LINK);
  await expect.element(page.getByText("Opening Practice robot")).toBeVisible();
  app.server.wait = Effect.void;
  const other = `${LINK}/other`;
  app.server.link = () => ({ ...TAB, url: other, name: "Other robot" });
  expect(await drop(document.body, "text/uri-list", other)).toBe(true);
  await vi.waitFor(() => expect(app.chat()?.projectId).toBe(ROBOT));
  expect(app.server.asked.at(-1)).toMatchObject({ open: { url: other } });
});

it("W8 opens a link that is dropped on the very first screen", async () => {
  await using app = await openScreen("/welcome");
  await drop(document.body, "text/uri-list", LINK);
  await vi.waitFor(() => expect(app.chat()?.projectId).toBe(ROBOT));
  expect(app.server.asked.at(-1)).toMatchObject({ open: { url: LINK } });
});

it("W9 forgets a link whose way to the screen was blocked", async () => {
  await using app = await openScreen("/");
  await vi.waitFor(() => expect(app.path()).toMatch(/^\/draft\//));
  const unblock = app.router.history.block({ blockerFn: () => true });
  await drop(document.body, "text/uri-list", LINK);
  unblock();
  await act(() => app.router.navigate({ to: "/new" }));
  await expect.element(button("Just chat")).toBeVisible();
  await expect.element(field).toHaveValue("");
  expect(app.server.asked).toEqual([]);
});

it("W13 leaves nothing in the history of a link that another one overtook", async () => {
  await using app = await openScreen();
  // A page that is there for good, unlike an empty chat of the same project.
  const before = "/settings/about";
  await act(() => app.router.navigate({ to: before }));
  const second = `${LINK}/second`;
  app.server.link = (url) => ({ ...TAB, url });
  // Both before the screen is there.
  await act(() => {
    dropped(document.body, "text/uri-list", LINK);
    dropped(document.body, "text/uri-list", second);
  });
  await vi.waitFor(() => expect(app.chat()?.projectId).toBe(ROBOT));
  await act(() => app.router.history.back());
  await vi.waitFor(() => expect(app.path()).toBe(before));
  expect(app.server.asked.filter((one) => "open" in one)).toMatchObject([
    { open: { url: second } },
  ]);
});
