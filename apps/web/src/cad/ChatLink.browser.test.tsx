import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CAD_WS_METHODS,
  type CadAssemblyStatus,
  type CadError,
  type CadOpenAssemblyInput,
  CadRequestError,
  type DesktopBridge,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeMicroversionId,
  OnshapeUserId,
  OnshapeWorkspaceId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// Its first transform is slow; importing it here keeps that out of the tests' timeout.
import "~/components/ChatView";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { composerTargetKey, DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { useRightPanelStore } from "~/rightPanelStore";
import { openOnshapeSignIn } from "~/state/onshape";
import { getRouter } from "~/router";
import { CHANGES, draftOf, installFakeCad } from "../../test/fakeCad";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  projectionOf,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { installFakeSocket } from "../../test/fakeSocket";
import { act, render } from "../../test/render";
import { type CadModelSlotProps, cadPanelSlots } from "./panel/slots";
import { startSlots } from "./start/startSlots";

// The failures (C1 to C14) are in the lane's list for a link in a chat.

const socket = installFakeSocket();

const LINK = "https://cad.onshape.com/documents/robot";
const Model = ({ facts, children }: CadModelSlotProps) => children("live", null, facts, null);
const signedOut = { _tag: "signed-out" } as const;
const SCRATCH = ProjectId.make("project-scratch");
const id = (digit: string) => digit.repeat(24);
/** An assembly of which it is known what is in it, and whose shapes are still coming. */
const LOADING: CadAssemblyStatus = {
  url: LINK,
  name: "Practice robot",
  ref: {
    documentId: OnshapeDocumentId.make(id("d")),
    workspaceId: OnshapeWorkspaceId.make(id("9")),
    elementId: OnshapeElementId.make(id("a")),
    microversionId: OnshapeMicroversionId.make(id("1")),
  },
  revision: 7001,
  syncedAt: "2026-03-17T19:12:28.000Z",
  isLoading: true,
  shapes: ["waiting"],
  robot: null,
  isDrawingBroken: false,
  stoppedBy: null,
};
const { name, ref, revision } = LOADING;
const pieces = {
  revision,
  assembly: {
    formatVersion: 1 as const,
    name,
    ref,
    sources: [
      {
        documentId: ref.documentId,
        elementId: OnshapeElementId.make(id("4")),
        microversionId: ref.microversionId,
        versionId: null,
        configuration: "default",
      },
    ],
    pieces: [
      {
        path: ["arm"],
        name: "Arm <1>",
        kind: "part" as const,
        state: "shown" as const,
        isHidden: false,
        transform: null,
        shape: { source: 0, partId: "JHD" },
      },
    ],
  },
};

const box = page.getByTestId("composer-editor");
const button = (name: string) => page.getByRole("button", { name, exact: true });
const beside = button("Open beside this chat");
const inProject = button("Open in a new project");
const keepAsText = button("Keep it as text");
const opening = page.getByText("The link opens beside this chat");
const waiting = page.getByText("Sending once the CAD is open");
const panel = page.getByRole("region", { name: /^CAD: Gearbox plate/ });
const field = page.getByRole("textbox", { name: "Onshape link" });
const shot = (name: string) => page.screenshot({ path: `./__screenshots__/chat-link/${name}.png` });

async function openChat(kind: "empty" | "started", name: string, isOffered = true) {
  const stack = new AsyncDisposableStack();
  const started = threadWithHistory(`thread-${name}`, 1);
  const other = threadWithHistory(`other-${name}`, 1);
  stack.use(
    installFakeEnvironment([started, other], {
      acceptCommands: true,
      extraProjects: [{ id: SCRATCH, title: "scratch" }],
      scratchWorkspaceRoot: "/workspace/scratch",
    }),
  );
  stack.use(
    answerRpc(WS_METHODS.projectsEnsureScratch, () => Effect.succeed({ projectId: SCRATCH })),
  );
  const cad = stack.use(installFakeCad({}));
  const draftId = DraftId.make(`draft-${name}`);
  const threadId = kind === "empty" ? ThreadId.make(`thread-of-${name}`) : started.id;
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, threadId);
  await cad.set({ onlyIn: threadId });
  const server = {
    /** The links that were opened, oldest first. */
    opened: [] as CadOpenAssemblyInput[],
    /** Before one is open. */
    wait: Effect.void as Effect.Effect<void>,
    refusal: null as CadError | null,
    /** The assembly that loads until then. */
    shows: null as ReturnType<typeof cad.now>["assembly"],
    /** What the thread has once it answers. */
    gives: { draft: draftOf(CHANGES, 3) } as Parameters<typeof cad.set>[0],
    cancelled: 0,
  };
  stack.use(
    answerRpc(CAD_WS_METHODS.openAssembly, (input: CadOpenAssemblyInput) =>
      Effect.gen(function* () {
        server.opened.push(input);
        if (server.shows !== null) yield* Effect.promise(() => cad.set({ assembly: server.shows }));
        yield* server.wait;
        if (server.refusal !== null) return yield* server.refusal;
        yield* Effect.promise(() => cad.set(server.gives));
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.promise(async () => {
            server.cancelled += 1;
            if (server.shows !== null) await cad.set({ assembly: null });
          }),
        ),
      ),
    ),
  );
  /** First messages, each of which starts its thread. */
  const launched: unknown[] = [];
  const hasThread = Promise.withResolvers<void>();
  stack.use(
    answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input: unknown) =>
      Effect.gen(function* () {
        launched.push(input);
        yield* Effect.promise(() => hasThread.promise);
        const projection = projectionOf(threadWithHistory(threadId, 1));
        return { threadId, projection, resumed: false };
      }),
    ),
  );
  const shipped = { model: { ...cadPanelSlots }, start: { ...startSlots } };
  Object.assign(cadPanelSlots, { Model });
  Object.assign(startSlots, { isOffered });
  stack.defer(() => {
    Object.assign(cadPanelSlots, shipped.model);
    Object.assign(startSlots, shipped.start);
  });
  const before = useComposerDraftStore.getState();
  stack.defer(() => void useComposerDraftStore.setState(before, true));
  stack.defer(() => localStorage.removeItem("weaver:start-link:v1"));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  localStorage.setItem("t3code:theme-appearance-mode", "dark");
  await page.viewport(1500, 900);
  if (kind === "empty")
    before.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId,
    });
  const path = kind === "empty" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${threadId}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  // As the app starts it: takes the keyboard into a panel that the user opens.
  stack.defer(startWorkspaceFocus());
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  // The socket spans tests. Answer any held launch before a later disconnect
  // can replay this chat's first message into another test.
  const answerLaunch = () => act(() => hasThread.resolve());
  stack.defer(answerLaunch);
  // It is on screen a moment before it takes text.
  await userEvent.click(box);
  await expect.element(box).toHaveFocus();
  const target = kind === "empty" ? draftId : threadRef;
  return Object.assign(stack, {
    cad,
    server,
    router,
    threadRef,
    /** The server answers the first message. */
    hasThread: answerLaunch,
    path: () => router.state.location.pathname,
    text: () => useComposerDraftStore.getState().getComposerDraft(target)?.prompt.trim() ?? "",
    write: (text: string) => act(() => useComposerDraftStore.getState().setPrompt(target, text)),
    goTo: (to: string) => act(() => router.navigate({ to })),
    here: path,
    other: `/${ENVIRONMENT_ID}/${other.id}`,
    /** The messages that have gone out with this in them. */
    sent: (text: string) =>
      [...launched, ...dispatchedCommands()].filter((command) =>
        JSON.stringify(command).includes(text),
      ).length,
  });
}

/** Only for one call: with it, the app would look for everything else of the desktop there too. */
const withDesktop = (bridge: Partial<DesktopBridge>): Disposable => {
  const before = window.desktopBridge;
  Object.assign(window, { desktopBridge: bridge });
  return { [Symbol.dispose]: () => void Object.assign(window, { desktopBridge: before }) };
};

/** As Ctrl+V, which a test cannot press without the machine's own clipboard. */
const dispatchPaste = (text: string) => {
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  box
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
};
const paste = async (text: string) => {
  await act(() => (box.element() as HTMLElement).focus());
  await act(() => dispatchPaste(text));
};
/** What a paste opens is asked for in the same moment, so an answer to this comes after it. */
const settle = () => act(async () => void (await fetch("data:,")));

it("checks the last robot at startup and prepares a pasted link before the user chooses where to open it", async () => {
  await using app = await openChat("started", "preload");
  await expect.poll(() => app.cad.preloads).toEqual([{}]);
  await paste(`What about ${LINK}?`);
  await settle();
  expect(app.cad.preloads).toEqual([{}]);
  await paste(` ${LINK}/second `);
  await expect.poll(() => app.cad.preloads).toEqual([{}, { url: `${LINK}/second` }]);
  expect(app.server.opened).toHaveLength(0);
});

it("C1 C14 opens a link that is pasted into an empty chat beside it, and leaves the message alone", async () => {
  await using app = await openChat("empty", "paste");
  const there = Promise.withResolvers<void>();
  app.server.wait = Effect.promise(() => there.promise);
  await paste(` ${LINK}\n`);
  await expect.element(opening).toBeVisible();
  await expect
    .poll(() => app.server.opened)
    .toEqual([
      {
        threadId: app.threadRef.threadId,
        url: LINK,
        onlyIfEmpty: true,
        openingId: expect.any(String),
      },
    ]);
  expect(app.text()).toBe(LINK);
  await expect.element(box).toHaveFocus();
  await expect.element(beside).not.toBeInTheDocument();
  await shot("empty-opening");
  // Away and back while it loads.
  await app.goTo(app.other);
  await expect.element(opening).not.toBeInTheDocument();
  await app.goTo(app.here);
  await expect.element(opening).toBeVisible();

  await act(() => there.resolve());
  await expect.element(panel).toBeVisible();
  await expect.element(opening).not.toBeInTheDocument();
  // Nor is it offered as a project now that it is here.
  await expect.element(inProject).not.toBeInTheDocument();
  expect(app.server.opened).toHaveLength(1);
  expect(app.text()).toBe(LINK);
  expect(app.path()).toBe(app.here);
});

it("C1 C5 keeps the keyboard in the message while the panel opens", async () => {
  await using app = await openChat("empty", "keyboard");
  const there = Promise.withResolvers<void>();
  app.server.wait = Effect.promise(() => there.promise);
  await paste(LINK);
  // The panel is there with all of its buttons, one of which closes it.
  await expect.element(page.getByRole("heading", { name: "Opening the link" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Close CAD" })).toBeInTheDocument();
  await expect.element(box).toHaveFocus();
  await userEvent.keyboard(" Set the width");
  expect(app.text()).toBe(`${LINK} Set the width`);
  await expect.element(opening).toBeVisible();
  await act(() => there.resolve());
  await expect.element(panel).toBeVisible();
  await expect.element(box).toHaveFocus();
});

it("C1 does not come back over the message where the panel filled the window before", async () => {
  await using app = await openChat("empty", "maximized");
  const panels = useRightPanelStore.getState();
  await act(() => panels.open(app.threadRef, "cad"));
  await act(() => panels.setMaximized(app.threadRef, true));
  await act(() => panels.closeSurface(app.threadRef, "cad"));
  app.server.wait = Effect.never;
  await userEvent.click(box);
  await paste(LINK);
  await expect.element(page.getByRole("heading", { name: "Opening the link" })).toBeVisible();
  await expect.element(box).toHaveFocus();
  await userEvent.keyboard(" Set the width");
  expect(app.text()).toBe(`${LINK} Set the width`);
});

it("C1 C7 does not cover the chat with the panel in a narrow window, unless asked to", async () => {
  await using app = await openChat("empty", "narrow");
  await act(() => page.viewport(900, 800));
  await paste(LINK);
  await expect.element(beside).toBeVisible();
  await settle();
  expect(app.server.opened).toEqual([]);
  await expect.element(box).toHaveFocus();
  await beside.click();
  await expect.poll(() => app.server.opened).toHaveLength(1);
});

it("C1 C7 keeps the chat visible when a link arrives as the window narrows", async () => {
  await using app = await openChat("empty", "narrowing");
  // The new width is already in effect, but the media query and ResizeObserver have yet to notify React.
  window.addEventListener("resize", () => dispatchPaste(LINK), { once: true });
  await act(() => page.viewport(900, 800));
  await expect.element(beside).toBeVisible();
  expect(app.text()).toBe(LINK);
  expect(app.server.opened).toEqual([]);
  await expect.element(box).toHaveFocus();
});

it("C3 C11 opens nothing by itself that is not a paste of just a link", async () => {
  await using app = await openChat("empty", "words");
  await paste("https://example.com/onshape.com/documents/1");
  await settle();
  await expect.element(inProject).not.toBeInTheDocument();
  await app.write("");
  await paste(`Is this one long enough? (${LINK}).`);
  await expect.element(beside).toBeVisible();
  await expect.element(inProject).toBeVisible();
  await settle();
  expect(app.server.opened).toEqual([]);
  await shot("empty-offer");
  // Without what stands around it in the sentence.
  await beside.click();
  await expect.poll(() => app.server.opened.map(({ url }) => url)).toEqual([LINK]);
  expect(app.text()).toBe(`Is this one long enough? (${LINK}).`);
});

it("C2 never takes the place of a CAD in an empty chat", async () => {
  await using app = await openChat("empty", "has-one");
  await act(() => useRightPanelStore.getState().open(app.threadRef, "cad"));
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 3) }));
  await expect.element(panel).toBeVisible();
  await paste(LINK);
  await expect.element(inProject).toBeVisible();
  await expect.element(beside).not.toBeInTheDocument();
  await settle();
  expect(app.server.opened).toEqual([]);
});

it("C2 waits for what the panel opens already, and leaves that alone", async () => {
  await using app = await openChat("empty", "from-field");
  const there = Promise.withResolvers<void>();
  app.server.wait = Effect.promise(() => there.promise);
  await act(() => useRightPanelStore.getState().open(app.threadRef, "cad"));
  await field.fill(`${LINK}/first`);
  await button("Open").click();
  await expect.poll(() => app.server.opened).toHaveLength(1);
  await paste(LINK);
  await expect.element(opening).toBeVisible();
  await expect.element(field).toHaveValue(`${LINK}/first`);
  await act(() => there.resolve());
  await expect.element(panel).toBeVisible();
  await expect.element(opening).not.toBeInTheDocument();
  await settle();
  expect(app.server.opened.map(({ url }) => url)).toEqual([`${LINK}/first`]);
});

it("C3 pasted as plain text, a link is only text", async () => {
  await using app = await openChat("empty", "plain-text");
  await act(() => (box.element() as HTMLElement).focus());
  await act(() => {
    const keys = { key: "V", code: "KeyV", ctrlKey: true, shiftKey: true, bubbles: true };
    box.element().dispatchEvent(new KeyboardEvent("keydown", keys));
  });
  await paste(LINK);
  await expect.element(beside).toBeVisible();
  await settle();
  expect(app.server.opened).toEqual([]);
});

it("C2 leaves a second link as text while the first one opens", async () => {
  await using app = await openChat("empty", "second");
  app.server.wait = Effect.never;
  await paste(LINK);
  await expect.element(opening).toBeVisible();
  await paste(` ${LINK}/other`);
  await settle();
  expect(app.server.opened.map(({ url }) => url)).toEqual([LINK]);
  await expect.element(opening).toBeVisible();
});

it("C4 goes on by itself once somebody has signed in", async () => {
  await using app = await openChat("empty", "signed-out");
  await act(() => app.cad.set({ session: signedOut }));
  await paste(LINK);
  await expect
    .element(page.getByRole("heading", { name: "Sign in to Onshape to open it" }))
    .toBeVisible();
  await shot("signed-out");
  expect(app.cad.preloads.some((call) => call.url === LINK)).toBe(false);
  expect(app.server.opened).toEqual([]);
  const { session } = app.cad.now();
  expect(session).toEqual(signedOut);
  await act(() =>
    app.cad.set({
      session: { _tag: "signed-in", accountId: OnshapeUserId.make(id("4")), name: "Test user" },
    }),
  );
  await expect.element(panel).toBeVisible();
  expect(app.server.opened).toHaveLength(1);
});

it("C2 C4 forgets the link when the user starts a new part instead of signing in", async () => {
  await using app = await openChat("empty", "new-part");
  await act(() => app.cad.set({ session: signedOut }));
  await paste(LINK);
  await expect.element(opening).toBeVisible();
  await button("New part").click();
  await expect.element(opening).not.toBeInTheDocument();
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 3) }));
  await act(() =>
    app.cad.set({
      session: { _tag: "signed-in", accountId: OnshapeUserId.make(id("4")), name: "Test user" },
    }),
  );
  await settle();
  expect(app.server.opened).toEqual([]);
  expect(app.text()).toBe(LINK);
});

it.each(["Keep it as text", "Cancel"])("C5 %s ends it, and offers nothing again", async (name) => {
  await using app = await openChat("empty", `stop-${name.length}`);
  app.server.wait = Effect.never;
  await paste(LINK);
  await expect.poll(() => app.server.opened).toHaveLength(1);
  await button(name).click();
  await expect.element(opening).not.toBeInTheDocument();
  await expect.poll(() => app.server.cancelled).toBe(1);
  await settle();
  await expect.element(beside).not.toBeInTheDocument();
  expect(app.text()).toBe(LINK);
  // Whoever pastes it again wants it after all.
  await app.write("");
  app.server.wait = Effect.void;
  await paste(LINK);
  await expect.element(panel).toBeVisible();
});

it("C5 C14 closing the tab before the sign-in ends it too", async () => {
  await using app = await openChat("empty", "closed-tab");
  await act(() => app.cad.set({ session: signedOut }));
  await paste(LINK);
  await expect.element(opening).toBeVisible();
  await act(() => useRightPanelStore.getState().closeSurface(app.threadRef, "cad"));
  await expect.element(opening).not.toBeInTheDocument();
  expect(app.text()).toBe(LINK);
});

it("C6 a message that is sent early waits for the CAD, and then goes once", async () => {
  await using app = await openChat("empty", "early");
  const there = Promise.withResolvers<void>();
  app.server.wait = Effect.promise(() => there.promise);
  await paste(LINK);
  await expect.element(opening).toBeVisible();
  await userEvent.keyboard(" make the arm longer{Enter}");
  await expect.element(page.getByText("Sending once the CAD is open")).toBeVisible();
  await shot("message-waits");
  await settle();
  expect(app.sent("make the arm longer")).toBe(0);
  await act(() => there.resolve());
  await expect.element(panel).toBeVisible();
  await expect.poll(() => app.sent("make the arm longer")).toBe(1);
  await expect.element(page.getByText("Sending once the CAD is open")).not.toBeInTheDocument();
});

it.each(["failure", "stop"])(
  "C6 C13 a message does not go when the CAD does not come: %s",
  async (how) => {
    await using app = await openChat("empty", `held-${how}`);
    const there = Promise.withResolvers<void>();
    app.server.wait = Effect.promise(() => there.promise);
    await paste(LINK);
    await expect.element(opening).toBeVisible();
    await userEvent.keyboard(" make the arm longer{Enter}");
    await expect.element(waiting).toBeVisible();
    if (how === "stop") await keepAsText.click();
    else {
      app.server.refusal = new CadRequestError({ reason: "no-access" });
      await act(() => there.resolve());
      // The panel says why, with the link still there to try again.
      await expect.element(field).toHaveValue(LINK);
      await expect.element(page.getByRole("alert").first()).toBeVisible();
      // The first screen can do more with some links.
      await expect.element(inProject).toBeVisible();
      await shot("failed");
    }
    await expect.element(waiting).not.toBeInTheDocument();
    await settle();
    expect(app.sent("make the arm longer")).toBe(0);
    expect(app.text()).toBe(`${LINK} make the arm longer`);
  },
);

const early = async (text = " make the arm longer") => {
  await userEvent.keyboard(`${text}{Enter}`);
  await expect.element(waiting).toBeVisible();
};

it("C6 sends once the assembly list is saved, while the shapes are still loading", async () => {
  await using app = await openChat("empty", "assembly");
  const there = Promise.withResolvers<void>();
  app.server.wait = Effect.promise(() => there.promise);
  app.server.gives = { assembly: { status: LOADING, pieces } };
  await paste(LINK);
  await early();
  await expect.element(opening).toBeVisible();
  expect(app.sent("make the arm longer")).toBe(0);
  await act(() => there.resolve());
  await expect.poll(() => app.sent("make the arm longer")).toBe(1);
  await expect.element(waiting).not.toBeInTheDocument();
  await expect.element(page.getByRole("heading", { name: "Opening Practice robot" })).toBeVisible();
  expect(app.server.opened[0]?.untilShown).not.toBe(true);
  await act(() => useRightPanelStore.getState().closeSurface(app.threadRef, "cad"));
  await settle();
  expect(app.server.cancelled).toBe(0);
  expect(app.cad.calls.filter(({ method }) => method === "cancelAssembly")).toEqual([]);
  expect(app.cad.now().assembly?.status.isLoading).toBe(true);
  expect(app.sent("make the arm longer")).toBe(1);
});

it.each(["the panel's Cancel", "Keep it as text", "a failure"])(
  "C5 C6 an assembly stopped before the open call answers takes no message along: %s",
  async (how) => {
    await using app = await openChat("empty", `shapes-${how.length}`);
    const there = Promise.withResolvers<void>();
    app.server.wait = Effect.promise(() => there.promise);
    app.server.shows = { status: LOADING, pieces };
    await paste(LINK);
    await expect
      .element(page.getByRole("heading", { name: "Opening Practice robot" }))
      .toBeVisible();
    await early();
    if (how === "a failure") {
      app.server.refusal = new CadRequestError({ reason: "no-model" });
      await act(() => there.resolve());
    } else {
      // The message's own Cancel comes first.
      await (how === "Keep it as text" ? keepAsText : button("Cancel").last()).click();
      await expect.poll(() => app.server.cancelled).toBe(1);
      await act(() => there.resolve());
    }
    await expect.element(waiting).not.toBeInTheDocument();
    await expect.element(opening).not.toBeInTheDocument();
    await settle();
    expect(app.sent("make the arm longer")).toBe(0);
    expect(app.text()).toBe(`${LINK} make the arm longer`);
  },
);

it("C11 an address in capitals is a link too", async () => {
  await using app = await openChat("empty", "capitals");
  await paste(LINK.replace("cad.onshape.com", "CAD.ONSHAPE.COM"));
  await expect.element(panel).toBeVisible();
  expect(app.server.opened).toHaveLength(1);
});

it("C5 closing the tab while it opens ends it, and the message stays", async () => {
  await using app = await openChat("empty", "closed-late");
  app.server.wait = Effect.never;
  await paste(LINK);
  await expect.poll(() => app.server.opened).toHaveLength(1);
  await early();
  await act(() => useRightPanelStore.getState().closeSurface(app.threadRef, "cad"));
  await expect.element(waiting).not.toBeInTheDocument();
  await expect.poll(() => app.server.cancelled).toBe(1);
  const openingId = app.server.opened[0]!.openingId;
  expect(openingId).toBeTruthy();
  await expect
    .poll(() => app.cad.calls)
    .toContainEqual({
      method: "cancelAssembly",
      input: { threadId: app.threadRef.threadId, openingId },
    });
  expect(app.sent("make the arm longer")).toBe(0);
});

it("C2 what the thread got meanwhile stays, and the message with it", async () => {
  await using app = await openChat("empty", "taken");
  const there = Promise.withResolvers<void>();
  app.server.wait = Effect.promise(() => there.promise);
  app.server.refusal = new CadRequestError({ reason: "has-a-cad" });
  await paste(LINK);
  await early();
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 3) }));
  await act(() => there.resolve());
  await expect.element(panel).toBeVisible();
  await expect.element(inProject).toBeVisible();
  await expect.element(beside).not.toBeInTheDocument();
  expect(app.sent("make the arm longer")).toBe(0);
});

it.each(["before", "after"])(
  "C4 C6 closing Onshape's window ends the wait, also one that was opened %s the paste",
  async (when) => {
    await using app = await openChat("empty", `gave-up-${when}`);
    const closed = Promise.withResolvers<boolean>();
    const signInPage = () => {
      using _desktop = withDesktop({ openOnshapeSignIn: () => closed.promise });
      void openOnshapeSignIn();
    };
    Object.assign(cadPanelSlots, { signIn: signInPage });
    await act(() => app.cad.set({ session: signedOut }));
    const signIn = button("Sign in to Onshape");
    if (when === "before") {
      await act(() => useRightPanelStore.getState().open(app.threadRef, "cad"));
      await signIn.click();
    }
    await paste(LINK);
    await expect.element(opening).toBeVisible();
    if (when === "after") await signIn.click();
    await userEvent.click(box);
    await early();
    await act(() => closed.resolve(false));
    await expect.element(waiting).not.toBeInTheDocument();
    await expect.element(beside).toBeVisible();
    await act(() =>
      app.cad.set({
        session: { _tag: "signed-in", accountId: OnshapeUserId.make(id("4")), name: "Test user" },
      }),
    );
    await expect.element(field).toHaveValue(LINK);
    await settle();
    expect(app.server.opened).toEqual([]);
    expect(app.sent("make the arm longer")).toBe(0);
  },
);

it("C6 a message without the link still waits for its CAD", async () => {
  await using app = await openChat("empty", "tidied");
  const there = Promise.withResolvers<void>();
  app.server.wait = Effect.promise(() => there.promise);
  await paste(LINK);
  await expect.element(opening).toBeVisible();
  await app.write("");
  await expect.element(button("Cancel").first()).toBeVisible();
  await expect.element(keepAsText).not.toBeInTheDocument();
  await early("make the arm longer");
  await act(() => there.resolve());
  await expect.poll(() => app.sent("make the arm longer")).toBe(1);
  expect(app.sent(LINK)).toBe(0);
});

it("C3 C6 a chat whose first message is on the way is not empty, and the next one waits", async () => {
  await using app = await openChat("empty", "promoted");
  await userEvent.keyboard("hello{Enter}");
  await expect.poll(() => app.sent("hello")).toBe(1);
  await paste(LINK);
  await expect.element(beside).toBeVisible();
  await settle();
  expect(app.server.opened).toEqual([]);
  const there = Promise.withResolvers<void>();
  app.server.wait = Effect.promise(() => there.promise);
  await beside.click();
  await expect.poll(() => app.server.opened).toHaveLength(1);
  // Now the server has the thread.
  await using _thread = installFakeEnvironment([threadWithHistory(app.threadRef.threadId, 1)], {
    acceptCommands: true,
  });
  await app.hasThread();
  await app.goTo(`/${ENVIRONMENT_ID}/${app.threadRef.threadId}`);
  await expect.element(opening).toBeVisible();
  await userEvent.click(box);
  await early();
  expect(app.sent("make the arm longer")).toBe(0);
  await act(() => there.resolve());
  await expect.poll(() => app.sent("make the arm longer")).toBe(1);
});

it("C6 a message that waits for a picture also waits for a CAD that is asked for meanwhile", async () => {
  await using app = await openChat("started", "picture");
  await app.write(`Like this? ${LINK}`);
  const key = composerTargetKey(app.threadRef);
  const file = new File(["png"], "arm.png");
  const picture = { id: "arm", name: file.name, file, hidden: false };
  await act(() => addPreparingComposerImages(key, [picture]));
  await userEvent.click(box);
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
  const there = Promise.withResolvers<void>();
  app.server.wait = Effect.promise(() => there.promise);
  await beside.click();
  await act(() => void removePreparingComposerImages(key, new Set([picture.id])));
  await expect.element(waiting).toBeVisible();
  await settle();
  expect(app.sent("Like this?")).toBe(0);
  await act(() => there.resolve());
  await expect.poll(() => app.sent("Like this?")).toBe(1);
});

it("C7 a chat with messages offers both ways, and opens it beside", async () => {
  await using app = await openChat("started", "both");
  await paste(LINK);
  await expect.element(beside).toBeVisible();
  await expect.element(inProject).toBeVisible();
  await shot("started-offer");
  await settle();
  expect(app.server.opened).toEqual([]);
  await beside.click();
  await expect.element(panel).toBeVisible();
  expect(app.server.opened).toEqual([
    {
      threadId: app.threadRef.threadId,
      url: LINK,
      onlyIfEmpty: true,
      openingId: expect.any(String),
    },
  ]);
  expect(app.text()).toBe(LINK);
  await expect.element(inProject).not.toBeInTheDocument();
  expect(app.sent(LINK)).toBe(0);
});

it("C8 C9 a chat with a CAD offers only a new project, and stays as it is", async () => {
  await using app = await openChat("started", "with-cad");
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 3) }));
  await act(() => useRightPanelStore.getState().open(app.threadRef, "cad"));
  await expect.element(panel).toBeVisible();
  await paste(`Copy the hinge from ${LINK}`);
  await expect.element(inProject).toBeVisible();
  await expect.element(beside).not.toBeInTheDocument();
  await shot("with-cad");
  await inProject.click();
  await expect.poll(app.path).toBe("/new");
  expect(app.server.opened).toEqual([]);
  await app.goTo(app.here);
  await expect.element(box).toHaveTextContent(`Copy the hinge from ${LINK}`);
  await expect.element(panel).toBeVisible();
});

it("C8 says nothing before it is known whether there is a CAD", async () => {
  await using app = await openChat("started", "unknown");
  await act(() => app.cad.set({ isSilent: true, onlyIn: null }));
  await app.goTo(app.other);
  await paste(LINK);
  await settle();
  await expect.element(beside).not.toBeInTheDocument();
  await act(() => app.cad.set({ isSilent: false, draft: draftOf(CHANGES, 3) }));
  await expect.element(inProject).toBeVisible();
  await expect.element(beside).not.toBeInTheDocument();
});

it("C10 the line goes with the link, stays hidden, and is of one chat only", async () => {
  await using app = await openChat("started", "line");
  const hide = page.getByRole("button", { name: "Hide this. The link stays." });
  await app.write(LINK);
  await expect.element(beside).toBeVisible();
  await app.write("no link");
  await expect.element(beside).not.toBeInTheDocument();
  await app.write(LINK);
  await expect.element(beside).toBeVisible();
  const before = box.element().getBoundingClientRect().toJSON();
  await hide.click();
  await expect.element(beside).not.toBeInTheDocument();
  expect(box.element().getBoundingClientRect().toJSON()).toEqual(before);
  await app.goTo(app.other);
  await expect.element(beside).not.toBeInTheDocument();
  await app.goTo(app.here);
  await settle();
  await expect.element(beside).not.toBeInTheDocument();
  // Another link is another question.
  await app.write(`${LINK} or ${LINK}/second`);
  await expect.element(beside).toBeVisible();
  await beside.click();
  await expect.poll(() => app.server.opened.map(({ url }) => url)).toEqual([`${LINK}/second`]);
});

it("C12 leaves links alone where no CAD can open", async () => {
  await using app = await openChat("empty", "web", false);
  await paste(LINK);
  await settle();
  expect(app.server.opened).toEqual([]);
  expect(app.text()).toBe(LINK);
  await expect.element(inProject).not.toBeInTheDocument();
});

it("C6 a message that waits does not go once its chat has moved to another project", async () => {
  await using app = await openChat("empty", "moved");
  const there = Promise.withResolvers<void>();
  app.server.wait = Effect.promise(() => there.promise);
  await paste(LINK);
  await early();
  await page.getByRole("button", { name: "or start without a project" }).click();
  await expect.element(waiting).not.toBeInTheDocument();
  await act(() => there.resolve());
  await expect.element(panel).toBeVisible();
  await settle();
  expect(app.sent("make the arm longer")).toBe(0);
  expect(app.text()).toBe(`${LINK} make the arm longer`);
});

// Last, because the app takes a moment to connect again.
it("C6 a lost connection ends the wait, and the server takes the assembly away", async () => {
  await using app = await openChat("empty", "connection");
  app.server.wait = Effect.never;
  app.server.shows = { status: LOADING, pieces };
  await paste(LINK);
  await expect.element(page.getByRole("heading", { name: "Opening Practice robot" })).toBeVisible();
  await early();
  await act(() => socket.drop());
  await expect.element(waiting).not.toBeInTheDocument();
  await expect.poll(() => app.server.cancelled).toBe(1);
  expect(app.cad.now().assembly).toBeNull();
  expect(app.sent("make the arm longer")).toBe(0);
});
