import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type CadContextRecord,
  CadMilestoneId,
  ComposerContextId,
  CadRequestError,
  type CadRequestState,
  MessageId,
  OnshapeElementId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { expect, it, onTestFinished } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// Its first transform is slow; importing it here keeps that out of the tests' timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { CHANGES, draftOf, installFakeCad, milestoneOf, rebuiltHere } from "../../test/fakeCad";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { installFakeSocket } from "../../test/fakeSocket";
import { act, render } from "../../test/render";
import { type CadModelSlotProps, cadPanelSlots } from "./panel/slots";

// Failures these guard against: a message that changed nothing gets a line, or one in a thread without
// CAD; the button shows another draft than the one from before that message, or none while the panel is
// closed or its pictures are folded away; going back loses what came later; the panel opens it again by
// itself; the keyboard cannot get there.

installFakeSocket();

/** Says which shape is on screen. */
const Model = ({ source, facts, children }: CadModelSlotProps) => (
  <>
    <p className="sr-only">
      {source._tag === "milestone" ? `Shape of ${source.milestoneId}` : `Shape ${source._tag}`}
    </p>
    {children("live", null, facts, null)}
  </>
);

const history = threadWithHistory("thread-asked", 3);
const selection = {
  version: 1,
  kind: "cad",
  contextId: ComposerContextId.make("cad_area"),
  label: "Circled area",
  source: null,
  faceIds: [],
  edgeIds: [],
  localShape: { draftRevision: 2, isOlder: false, missing: 0 },
  features: [],
  leftOut: 2,
} satisfies CadContextRecord;
const thread: typeof history = {
  ...history,
  items: history.items.map((item) =>
    item.type === "user_message" && item.ordinal === 2
      ? {
          ...item,
          text: `Check the rib here ${formatComposerContextReference(selection)}`,
          context: { version: 1 as const, records: [selection] },
        }
      : item,
  ),
};
const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
const other = threadWithHistory("thread-plain", 1);

const stateOf = (turn: number, fields: Partial<CadRequestState> = {}) => {
  const milestoneId = CadMilestoneId.make(`request-${turn}`);
  // It has other features than the draft, which is what the card compares.
  const before = milestoneOf(null, turn + 1, { milestoneId });
  return {
    messageId: MessageId.make(`${thread.id}-user-${turn}`),
    changes: turn + 1,
    isInDraft: true,
    keptIn: null,
    ...fields,
    before,
  };
};

async function openApp(isPanelOpen = true) {
  const stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment([thread, other]));
  const draft = draftOf(CHANGES, 9);
  const cad = stack.use(
    installFakeCad({
      draft,
      rebuild: { rebuilding: null, result: rebuiltHere(9) },
      requests: [stateOf(0), stateOf(2)],
      milestoneShapes: { "request-0": rebuiltHere(1), "request-2": rebuiltHere(3) },
    }),
  );
  const shipped = { ...cadPanelSlots };
  Object.assign(cadPanelSlots, { Model });
  stack.defer(() => void Object.assign(cadPanelSlots, shipped));
  localStorage.setItem(`t3code:preview-panel-width:${scopedThreadKey(ref)}`, "620");
  localStorage.setItem("t3code:theme-appearance-mode", "dark");
  localStorage.setItem("t3code:cad-shapes-folded", "true");
  stack.defer(() => localStorage.removeItem("t3code:cad-shapes-folded"));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1500, 900);
  useRightPanelStore.getState().open(ref, "cad");
  if (!isPanelOpen) useRightPanelStore.getState().close(ref);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  return {
    cad,
    goTo: (next: typeof thread) =>
      act(() => router.navigate({ href: `/${ENVIRONMENT_ID}/${next.id}` })),
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

const show = page.getByRole("button", { name: "Show before this" });
const showing = page.getByRole("button", { name: "Showing before this" });
const shapeOf = (id: string) => page.getByText(`Shape of ${id}`);

it("shows the part from before a message, and goes back there on request", async () => {
  await using app = await openApp();
  await expect.element(page.getByRole("img", { name: "3 changes to the model" })).toBeVisible();
  // The one in between changed nothing.
  await expect.poll(() => show.elements().length).toBe(2);

  const chip = page.getByRole("img", { name: /CAD selection, Circled area/ });
  await expect.element(chip).toMatchTextContent(/Circled area.*Local only.*2 more left out/);
  const count = page.getByRole("img", { name: "3 changes to the model" });
  await expect.element(count.getByText("3", { exact: true })).toBeVisible();
  // The timeline scrolls to the last reply on open. Otherwise the count can move off the pointer.
  const timeline = count.element().closest<HTMLElement>(".messages-timeline-scroll")!;
  await expect
    .poll(() => timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop)
    .toBeLessThanOrEqual(1);
  await page.screenshot({ path: "__screenshots__/cad-panel/request-lines.png" });
  await count.hover();
  await expect.element(count).toHaveAccessibleDescription("3 changes to the model");
  await show.last().hover();
  await expect.element(show.last()).toHaveAccessibleDescription("Show before this");
  await show.last().click();
  await expect.element(shapeOf("request-2")).toBeInTheDocument();
  await expect.element(showing).toHaveAttribute("aria-pressed", "true");
  const card = page.getByRole("region", { name: /^Before “thread-asked: question 2” compared/ });
  await expect
    .element(card)
    .toMatchTextContent(/just before the agent changed anything for this message/);
  await expect.element(card).toMatchTextContent(/stay saved as a milestone/);
  await page.screenshot({ path: "__screenshots__/cad-panel/before-request.png" });

  await card.getByRole("button", { name: "Continue from here" }).click();
  await expect.element(card).not.toBeInTheDocument();
  await expect.element(showing).not.toBeInTheDocument();
  const [kept] = app.cad.now().milestones ?? [];
  await act(() =>
    app.cad.set({
      requests: [stateOf(0), stateOf(2, { isInDraft: false, keptIn: kept!.milestoneId })],
      milestoneShapes: { [kept!.milestoneId]: rebuiltHere(9) },
    }),
  );
  await expect.element(page.getByText("Not in the model now")).toBeVisible();
  await page.screenshot({ path: "__screenshots__/cad-panel/before-request-gone.png" });
  await page.getByRole("button", { name: "Show what was there" }).click();
  await expect.element(shapeOf(kept!.milestoneId)).toBeInTheDocument();
  await expect
    .element(page.getByRole("region", { name: "Before going back compared with now" }))
    .toBeVisible();
});

it("names the model count and the history button without hovering on touch", async () => {
  await using _app = await openApp(false);
  const touch = (enabled: boolean) =>
    cdp().send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
  await touch(true);
  onTestFinished(async () => {
    await touch(false);
  });
  await expect.element(page.getByText("3 changes to the model", { exact: true })).toBeVisible();
  await expect.element(show.last().getByText("Show before this")).toBeVisible();
  expect(show.last().element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  await show.last().click();
  await expect.element(shapeOf("request-2")).toBeInTheDocument();
});

it("says only what is known of work that is not in the draft, and nothing of another part", async () => {
  await using app = await openApp();
  await expect.poll(() => show.elements().length).toBe(2);
  // Merged and synced since: the draft started over, and the work is in it all the same.
  await act(() => app.cad.set({ requests: [stateOf(0), stateOf(2, { isInDraft: false })] }));
  await expect.element(page.getByRole("img", { name: "3 changes to the model" })).toBeVisible();
  await expect.element(page.getByText("Not in the model now")).not.toBeInTheDocument();

  // From before a sync, and nobody has kept the shape before it. Then there is nothing to offer.
  await act(() =>
    app.cad.set({ requests: [stateOf(0), stateOf(2, { isInDraft: false, hasNoShape: true })] }),
  );
  await expect.poll(() => show.elements().length).toBe(1);
  await expect.element(page.getByRole("img", { name: "3 changes to the model" })).toBeVisible();

  const theirs = stateOf(2);
  const { source } = theirs.before;
  const elementId = OnshapeElementId.make("9".repeat(24));
  await act(() =>
    app.cad.set({
      requests: [
        stateOf(0),
        {
          ...theirs,
          before: { ...theirs.before, canRestore: false, source: { ...source!, elementId } },
        },
      ],
    }),
  );
  await expect.poll(() => show.elements().length).toBe(1);
});

it("tries a shape that could not be built again when it is asked for again", async () => {
  await using app = await openApp();
  const full = new CadRequestError({ reason: "storage-failed" });
  await act(() => app.cad.set({ milestoneShapes: { "request-0": full } }));
  await show.first().click();
  const card = page.getByRole("region", { name: /^Before “thread-asked: question 0” compared/ });
  await expect.element(card).toMatchTextContent(/The model does not show this milestone/);
  // This time the server answers, but it took too long to build.
  const stop = { featureId: null, reason: "out-of-time", message: "This took too long." } as const;
  await act(() =>
    app.cad.set({ milestoneShapes: { "request-0": { ...rebuiltHere(1), modelId: null, stop } } }),
  );
  await show.first().click();
  await expect.element(card).toMatchTextContent(/This took too long/);
  await act(() => app.cad.set({ milestoneShapes: { "request-0": rebuiltHere(1) } }));
  await expect.element(shapeOf("request-0")).not.toBeInTheDocument();
  await show.first().click();
  await expect.element(shapeOf("request-0")).toBeInTheDocument();
});

it("opens the panel for it with the keyboard, once, and says nothing in other threads", async () => {
  await using app = await openApp(false);
  await expect.element(show.first()).toBeVisible();
  show.first().element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(shapeOf("request-0")).toBeInTheDocument();
  await page.getByRole("button", { name: "Close", exact: true }).last().click();
  await expect.element(shapeOf("request-0")).not.toBeInTheDocument();

  await act(() => app.goTo(other));
  await expect.element(page.getByText(/^Answer 0 for thread-plain/)).toBeVisible();
  await expect.element(show).not.toBeInTheDocument();
  await act(() => app.goTo(thread));
  await expect.element(show.first()).toBeVisible();
  // Looked at and closed before, so it does not come back by itself.
  await expect.element(shapeOf("request-0")).not.toBeInTheDocument();
});
